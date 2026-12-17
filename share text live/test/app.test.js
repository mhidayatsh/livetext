const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = 3457;
const ADMIN_SECRET = 'super-secret-admin-test-key';
const ROOT_DIR = path.join(__dirname, '..');

let serverProc;

async function waitForServerReady(port, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await httpRequest({ port, path: '/health' });
      if (res.status === 200) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Server did not start in time');
}

function httpRequest({ port = PORT, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function encodeWsFrame(payload, { opcode = 1, fin = true, masked = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let header;
  if (data.length < 126) {
    header = Buffer.from([firstByte, maskBit | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = maskBit | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = maskBit | 127;
    header.writeUInt32BE(Math.floor(data.length / 2 ** 32), 2);
    header.writeUInt32BE(data.length >>> 0, 6);
  }

  if (!masked) {
    return Buffer.concat([header, data]);
  }

  const mask = crypto.randomBytes(4);
  const maskedPayload = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    maskedPayload[i] = data[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, maskedPayload]);
}

function tryDecodeServerFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const high = buf.readUInt32BE(offset);
    const low = buf.readUInt32BE(offset + 4);
    len = high * 2 ** 32 + low;
    offset += 8;
  }
  if (buf.length < offset + len) return null;
  const payload = buf.subarray(offset, offset + len);
  return { fin, opcode, payload, bytesConsumed: offset + len };
}

function connectWs(reqPath = '/', extraHeaders = {}, port = PORT) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${PORT}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13'
      ];
      for (const [k, v] of Object.entries(extraHeaders)) {
        lines.push(`${k}: ${v}`);
      }
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });

    let handshakeDone = false;
    let rawBuf = Buffer.alloc(0);
    const messages = [];
    const frames = [];
    const waiters = [];
    let closed = false;

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.check()) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(w.result());
        }
      }
    };

    socket.on('data', (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const idx = rawBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = rawBuf.subarray(0, idx).toString('utf8');
        rawBuf = rawBuf.subarray(idx + 4);
        if (!head.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          reject(new Error(`Upgrade rejected: ${head.split('\r\n')[0]}`));
          return;
        }
        handshakeDone = true;
        client.upgradeHeaders = head;
        resolve(client);
      }

      while (rawBuf.length > 0) {
        const frame = tryDecodeServerFrame(rawBuf);
        if (!frame) break;
        rawBuf = rawBuf.subarray(frame.bytesConsumed);
        frames.push(frame);
        if (frame.opcode === 1) {
          try {
            messages.push(JSON.parse(frame.payload.toString('utf8')));
          } catch {}
        }
        notifyWaiters();
      }
    });

    socket.on('close', () => {
      closed = true;
      notifyWaiters();
    });
    socket.on('error', (err) => {
      if (!handshakeDone) reject(err);
    });

    const client = {
      socket,
      messages,
      frames,
      isClosed: () => closed,
      sendJson(obj, opts) {
        socket.write(encodeWsFrame(JSON.stringify(obj), opts));
      },
      sendRaw(buf) {
        socket.write(buf);
      },
      waitForMessage(predicate, timeoutMs = 2000) {
        const existingIdx = messages.findIndex(predicate);
        if (existingIdx !== -1) {
          return Promise.resolve(messages[existingIdx]);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex(w => w.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rej(new Error('Timed out waiting for WS message'));
          }, timeoutMs);
          let found = null;
          waiters.push({
            timer,
            check: () => {
              found = messages.find(predicate);
              return Boolean(found);
            },
            result: () => found,
            resolve: res
          });
        });
      },
      waitForFrame(predicate, timeoutMs = 2000) {
        const existing = frames.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex(w => w.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rej(new Error('Timed out waiting for WS frame'));
          }, timeoutMs);
          let found = null;
          waiters.push({
            timer,
            check: () => {
              found = frames.find(predicate);
              return Boolean(found);
            },
            result: () => found,
            resolve: res
          });
        });
      },
      waitForClose(timeoutMs = 3000) {
        if (closed) return Promise.resolve();
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            rej(new Error('Timed out waiting for WS close'));
          }, timeoutMs);
          waiters.push({
            timer,
            check: () => closed,
            result: () => undefined,
            resolve: res
          });
        });
      },
      close() {
        try { socket.write(encodeWsFrame('', { opcode: 8 })); } catch {}
        socket.destroy();
      }
    };
  });
}

test.before(async () => {
  serverProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT_DIR,
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      ADMIN_SECRET
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServerReady(PORT);
});

test.after(() => {
  if (serverProc && !serverProc.killed) {
    serverProc.kill('SIGTERM');
  }
});

test('HTTP security headers, static routing, gzip, and traversal protection', async () => {
  const health = await httpRequest({ path: '/health' });
  assert.equal(health.status, 200);
  assert.equal(health.body.toString(), 'OK');
  assert.equal(health.headers['x-content-type-options'], 'nosniff');
  assert.equal(health.headers['x-frame-options'], 'DENY');
  assert.ok(health.headers['content-security-policy']);

  const home = await httpRequest({ path: '/', headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(home.status, 200);
  assert.equal(home.headers['content-encoding'], 'gzip');
  const html = zlib.gunzipSync(home.body).toString('utf8');
  assert.match(html, /\/app\.js\?v=82/);
  assert.match(html, /\/styles\.css\?v=82/);
  assert.doesNotMatch(html, /user-scalable=0/);

  const blog = await httpRequest({ path: '/blog' });
  assert.equal(blog.status, 200);

  const traversal = await httpRequest({ path: '/%2e%2e/server.js' });
  assert.ok(traversal.status === 403 || traversal.status === 404);
  assert.doesNotMatch(traversal.body.toString(), /DEVELOPER_ADMIN_SECRET/);
});

test('Deployment status identifies backend and explicit WebSocket path cannot serve HTML', async t => {
  const status = await httpRequest({ path: '/api/status' });
  assert.equal(status.status, 200);
  assert.equal(status.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(status.body), { service: 'shareli', buildId: '82', protocol: 3, websocketPath: '/ws' });
  const normal = await httpRequest({ path: '/ws' });
  assert.equal(normal.status, 426);
  assert.equal(normal.headers['cache-control'], 'no-store');
  assert.doesNotMatch(normal.body.toString(), /<!DOCTYPE html>/i);
  const session = await httpRequest({ method: 'POST', path: '/api/session' });
  const Cookie = session.headers['set-cookie'][0].split(';')[0];
  const client = await connectWs('/ws?protocol=3&tabId=deployment-check', { Cookie });
  t.after(() => client.close());
  const hello = await client.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.buildId, '82');
  assert.equal(hello.customTimers, true);
  assert.match(hello.instanceId, /^[a-f0-9]{12}$/);
  const client2 = await connectWs('/ws?protocol=3&tabId=deployment-check-2', { Cookie });
  t.after(() => client2.close());
  assert.equal((await client2.waitForMessage(m => m.type === 'hello')).instanceId, hello.instanceId);
});

test('Malformed Cookie and malformed Host header do not crash server', async () => {
  const badCookie = await httpRequest({
    path: '/admin',
    headers: { Cookie: 'shareli_admin=%E0%A4%A; other=1' }
  });
  assert.equal(badCookie.status, 200);

  // Raw TCP HTTP request with malformed Host header
  const rawStatus = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
      sock.write('GET /admin HTTP/1.1\r\nHost: invalid host name!\r\nConnection: close\r\n\r\n');
    });
    let out = '';
    sock.on('data', (d) => { out += d.toString('utf8'); });
    sock.on('end', () => resolve(out.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.match(rawStatus, /^HTTP\/1\.1 200/);

  const healthAfter = await httpRequest({ path: '/health' });
  assert.equal(healthAfter.status, 200);
});

test('Admin login, CSRF protection, and GET action blocking', async () => {
  const unauthAction = await httpRequest({ method: 'POST', path: '/admin/action', body: 'action=pruneRooms' });
  assert.equal(unauthAction.status, 403);

  const loginRes = await httpRequest({
    method: 'POST',
    path: '/admin/login',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(ADMIN_SECRET)}`
  });
  assert.equal(loginRes.status, 302);
  const setCookie = loginRes.headers['set-cookie'][0];
  const adminCookie = setCookie.split(';')[0];
  assert.ok(adminCookie.startsWith('shareli_admin='));

  // GET /admin/action must be blocked with 405
  const getAction = await httpRequest({
    method: 'GET',
    path: '/admin/action?action=pruneRooms',
    headers: { Cookie: adminCookie }
  });
  assert.equal(getAction.status, 405);

  // POST /admin/action without CSRF must be blocked with 403
  const missingCsrf = await httpRequest({
    method: 'POST',
    path: '/admin/action',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'action=pruneRooms'
  });
  assert.equal(missingCsrf.status, 403);

  // Extract CSRF token from /admin HTML and perform valid POST action
  const dash = await httpRequest({ path: '/admin', headers: { Cookie: adminCookie } });
  assert.equal(dash.status, 200);
  const dashHtml = dash.body.toString('utf8');
  const match = dashHtml.match(/name="csrf" value="([a-f0-9]+)"/);
  assert.ok(match, 'CSRF token must be rendered in admin dashboard');

  const validAction = await httpRequest({
    method: 'POST',
    path: '/admin/action',
    headers: { Cookie: adminCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `csrf=${match[1]}&action=pruneRooms`
  });
  assert.equal(validAction.status, 302);
  assert.match(validAction.headers.location, /success=pruned_/);
});

test('Admin pause preserves history, survives reconnect, resumes and records content-free actions', async () => {
  const room = 'admin-pause-test';
  const client = await connectWs(`/?room=${room}`);
  let reconnected;
  try {
    await client.waitForMessage(m => m.type === 'hello');
    client.sendJson({ type: 'create', text: 'retained-sensitive-fixture', clientMsgId: 'before-pause', expiresInMs: 120000 });
    const original = await client.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'before-pause');
    const login = await httpRequest({ method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(ADMIN_SECRET)}` });
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const headers = { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' };
    const dash = await httpRequest({ path: '/admin', headers });
    const csrf = dash.body.toString().match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const action = (name, token = csrf) => httpRequest({ method: 'POST', path: '/admin/action', headers, body: new URLSearchParams({ csrf: token, action: name, room }).toString() });
    assert.equal((await action('pauseSharing', 'invalid')).status, 403);
    assert.equal((await action('unknownAction')).status, 400);
    assert.equal((await action('pauseSharing')).status, 302);
    client.sendJson({ type: 'create', text: 'blocked', clientMsgId: 'during-pause' });
    await client.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'during-pause' && /paused/.test(m.message));
    client.sendJson({ type: 'update', id: original.message.id, text: 'blocked-edit', clientMsgId: 'edit-pause' });
    await client.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'edit-pause');
    reconnected = await connectWs(`/?room=${room}`);
    const history = await reconnected.waitForMessage(m => m.type === 'history' && m.message.id === original.message.id);
    assert.equal(history.message.text, 'retained-sensitive-fixture');
    reconnected.sendJson({ type: 'create', text: 'blocked', clientMsgId: 'reconnect-pause' });
    await reconnected.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'reconnect-pause');
    assert.equal((await action('resumeSharing')).status, 302);
    reconnected.sendJson({ type: 'create', text: 'resumed', clientMsgId: 'after-pause', expiresInMs: 120000 });
    await reconnected.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'after-pause');
    const metrics = JSON.parse((await httpRequest({ path: '/admin/metrics', headers })).body);
    assert.deepEqual(metrics.adminActions.slice(0, 2).map(a => a.action), ['resumeSharing', 'pauseSharing']);
    assert.doesNotMatch(JSON.stringify(metrics.adminActions), /retained-sensitive-fixture|blocked-edit/);
    const maliciousBanner = await httpRequest({ path: '/admin?success=pruned_%3Cscript%3Ealert(1)%3C%2Fscript%3E', headers });
    assert.doesNotMatch(maliciousBanner.body.toString(), /<script>alert\(1\)<\/script>/);
  } finally { client.close(); if (reconnected) reconnected.close(); }
});

test('WebSocket upgrade rejects bad Origin and handles fragmented/split/ping frames', async () => {
  await assert.rejects(
    () => connectWs('/', { Origin: 'https://evil.example' }),
    /403 Forbidden/
  );
  await assert.rejects(
    () => connectWs('/', { Origin: 'null' }),
    /403 Forbidden/
  );

  const client = await connectWs('/?room=ws-framing-test', { Origin: `http://127.0.0.1:${PORT}` });
  const hello = await client.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.roomId, 'ws-framing-test');

  // 1. Send WebSocket Ping (opcode 9) -> expect Pong (opcode 10)
  client.sendRaw(encodeWsFrame('hi', { opcode: 9 }));
  const pong = await client.waitForFrame(f => f.opcode === 10);
  assert.equal(pong.payload.toString(), 'hi');

  // 2. Send fragmented JSON message across 2 frames (fin=false opcode=1, fin=true opcode=0)
  const payloadJson = JSON.stringify({ type: 'create', text: 'fragmented-hello', clientMsgId: 'frag-1', expiresInMs: 120000 });
  const half = Math.floor(payloadJson.length / 2);
  client.sendRaw(encodeWsFrame(payloadJson.slice(0, half), { opcode: 1, fin: false }));
  client.sendRaw(encodeWsFrame(payloadJson.slice(half), { opcode: 0, fin: true }));
  const fragMsg = await client.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'frag-1');
  assert.equal(fragMsg.message.text, 'fragmented-hello');

  // 3. Send a frame split across tiny TCP writes (1 byte, 2 bytes, rest)
  const splitFrame = encodeWsFrame(JSON.stringify({ type: 'create', text: 'split-hello', clientMsgId: 'split-1', expiresInMs: 120000 }));
  client.sendRaw(splitFrame.subarray(0, 1));
  await new Promise(r => setTimeout(r, 15));
  client.sendRaw(splitFrame.subarray(1, 3));
  await new Promise(r => setTimeout(r, 15));
  client.sendRaw(splitFrame.subarray(3));
  const splitMsg = await client.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'split-1');
  assert.equal(splitMsg.message.text, 'split-hello');

  client.close();
});

test('Public room cannot be hijacked and private room rejects wrong auth cleanly', async () => {
  // Attempt to set adminToken/auth on public room
  const attacker = await connectWs('/?room=public&adminToken=evil&auth=evilhash');
  const attackerHello = await attacker.waitForMessage(m => m.type === 'hello');
  assert.equal(attackerHello.roomId, 'public');
  assert.equal(attackerHello.isAdmin, false);
  assert.equal(attackerHello.hasAdmin, false);

  // Normal user joins public room without auth
  const normal = await connectWs('/?room=public');
  const normalHello = await normal.waitForMessage(m => m.type === 'hello');
  assert.equal(normalHello.roomId, 'public');
  attacker.close();
  normal.close();

  // Private room auth
  const room = `priv-${crypto.randomBytes(4).toString('hex')}`;
  const owner = await connectWs(`/?room=${room}&auth=goodhash&adminToken=admtok1`);
  const ownerHello = await owner.waitForMessage(m => m.type === 'hello');
  assert.equal(ownerHello.isAdmin, true);

  // Wrong auth receives authRequired and socket closes cleanly
  const intruder = await connectWs(`/?room=${room}&auth=wronghash`);
  const authReq = await intruder.waitForMessage(m => m.type === 'authRequired');
  assert.equal(authReq.isPasswordProtected, true);
  await intruder.waitForClose();

  // Correct auth succeeds
  const guest = await connectWs(`/?room=${room}&auth=goodhash`);
  const guestHello = await guest.waitForMessage(m => m.type === 'hello');
  assert.equal(guestHello.isAdmin, false);

  owner.close();
  guest.close();
});

test('Fragmented WebSocket OOM attack and memory ceiling bypass are blocked', async () => {
  // 1. Oversized fragmented message (> 15MB) should kill attacker socket, server stays alive
  const attacker = await connectWs('/?room=oom-test');
  await attacker.waitForMessage(m => m.type === 'hello');
  const chunk2MB = Buffer.alloc(2 * 1024 * 1024, 65);
  attacker.sendRaw(encodeWsFrame(chunk2MB, { opcode: 1, fin: false }));
  for (let i = 0; i < 8; i++) {
    if (attacker.isClosed()) break;
    try {
      attacker.sendRaw(encodeWsFrame(chunk2MB, { opcode: 0, fin: false }));
    } catch {}
    await new Promise(r => setTimeout(r, 20));
  }
  await attacker.waitForClose();

  // 2. Spoofed isFile:false (>350KB) must be rejected instead of bypassing media quotas
  const room = `mem-${crypto.randomBytes(4).toString('hex')}`;
  const clientA = await connectWs(`/?room=${room}&auth=h1&adminToken=a1`);
  await clientA.waitForMessage(m => m.type === 'hello');
  const clientB = await connectWs(`/?room=${room}&auth=h1`);
  await clientB.waitForMessage(m => m.type === 'hello');

  clientA.sendJson({ type: 'create', text: 'A'.repeat(360000), isFile: false, clientMsgId: 'spoof-1', expiresInMs: 120000 });
  const spoofRes = await clientA.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'spoof-1');
  assert.match(spoofRes.message, /Text is too large/, 'Oversized inline text must not bypass file quotas');

  // 3. Pinned text pool (<350KB, isFile:false) cannot exceed MAX_TEXT_POOL_BYTES (5MB) across clients
  const room2 = `mem2-${crypto.randomBytes(4).toString('hex')}`;
  const sender1 = await connectWs(`/?room=${room2}&auth=h2&adminToken=a2`);
  await sender1.waitForMessage(m => m.type === 'hello');
  const sender2 = await connectWs(`/?room=${room2}&auth=h2`);
  await sender2.waitForMessage(m => m.type === 'hello');

  const payload340k = 'B'.repeat(340000); // < 350,000 so stays in text pool; 16 * 340KB = 5.44MB > 5MB
  let gotMemFull = false;
  for (let i = 0; i < 18; i++) {
    const active = i % 2 === 0 ? sender1 : sender2;
    active.sendJson({ type: 'create', text: payload340k, isFile: false, clientMsgId: `m2-${i}`, expiresInMs: 120000 });
    const res = await active.waitForMessage(
      m => (m.type === 'newMessage' && m.clientMsgId === `m2-${i}`) || m.type === 'error'
    );
    if (res.type === 'error') {
      assert.match(res.message, /storage is full/i);
      gotMemFull = true;
      break;
    }
    active.sendJson({ type: 'pin', id: res.message.id });
    await active.waitForMessage(m => m.type === 'pinMessage' && m.pinnedMessageIds.includes(res.message.id));
  }
  assert.equal(gotMemFull, true, 'Server must reject pinned text pool overflow instead of bypassing memory cap');
  clientA.close();
  clientB.close();
  sender1.close();
  sender2.close();

  const health = await httpRequest({ path: '/health' });
  assert.equal(health.status, 200);
});

test('PBKDF2 512-bit key derivation splits cleanly and matches AES-256 decrypt', async () => {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode('test-pass-123'), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode('shareli-room-x'), iterations: 200000, hash: 'SHA-256' },
    baseKey,
    512
  );
  const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode('secret message'));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  assert.equal(new TextDecoder().decode(pt), 'secret message');
});

test('Message lifecycle: create, edit, pin, unpin, seen, delete, clear, and anti-spam notice', async () => {
  const room = `life-${crypto.randomBytes(4).toString('hex')}`;
  const admin = await connectWs(`/?room=${room}&auth=hlife&adminToken=alife`);
  const adminHello = await admin.waitForMessage(m => m.type === 'hello');
  assert.equal(adminHello.isAdmin, true);

  const guest = await connectWs(`/?room=${room}&auth=hlife`);
  const guestHello = await guest.waitForMessage(m => m.type === 'hello');
  assert.equal(guestHello.isAdmin, false);

  // Guest creates message
  guest.sendJson({ type: 'create', text: 'initial-text', clientMsgId: 'g-1', expiresInMs: 120000 });
  const created = await admin.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'g-1');
  const msgId = created.message.id;
  assert.equal(created.message.text, 'initial-text');

  // Admin cannot edit guest message
  admin.sendJson({ type: 'update', id: msgId, text: 'hacked-edit' });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(admin.messages.some(m => m.type === 'updateMessage' && m.message.text === 'hacked-edit'), false);

  // Guest edits own message
  guest.sendJson({ type: 'update', id: msgId, text: 'edited-text' });
  const updated = await admin.waitForMessage(m => m.type === 'updateMessage' && m.message.id === msgId);
  assert.equal(updated.message.text, 'edited-text');

  // Pin and unpin
  admin.sendJson({ type: 'pin', id: msgId });
  const pinned = await guest.waitForMessage(m => m.type === 'pinMessage' && m.pinnedMessageIds.includes(msgId));
  assert.deepEqual(pinned.pinnedMessageIds, [msgId]);

  admin.sendJson({ type: 'unpin', id: msgId });
  const unpinned = await guest.waitForMessage(m => m.type === 'pinMessage' && m.pinnedMessageIds.length === 0);
  assert.deepEqual(unpinned.pinnedMessageIds, []);

  // Seen receipt
  admin.sendJson({ type: 'seen', ids: [msgId] });
  const seenMsg = await guest.waitForMessage(m => m.type === 'messagesSeen' && m.updates.some(u => u.id === msgId));
  assert.equal(seenMsg.updates[0].seenCount, 2);

  // Admin deletes guest message
  admin.sendJson({ type: 'delete', id: msgId });
  const deleted = await guest.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === msgId);
  assert.equal(deleted.messageId, msgId);

  // Guest triggers spam mute with HTML name -> verify systemNotice fires and server handles safely
  guest.sendJson({ type: 'setName', name: '<img src=x onerror=alert(1)>' });
  await admin.waitForMessage(m => m.type === 'presence' && m.users.some(u => u.name.includes('<img')));

  for (let i = 0; i < 14; i++) {
    guest.sendJson({ type: 'create', text: `spam-${i}`, clientMsgId: `sp-${i}`, expiresInMs: 120000 });
  }
  const muted = await guest.waitForMessage(m => m.type === 'muted');
  assert.ok(muted.mutedUntil > Date.now());
  const notice = await admin.waitForMessage(m => m.type === 'systemNotice');
  assert.match(notice.message, /was muted for spamming/);

  // Admin clears private room
  admin.sendJson({ type: 'create', text: 'keep-before-clear', clientMsgId: 'a-1', expiresInMs: 120000 });
  await admin.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'a-1');
  admin.sendJson({ type: 'clear' });
  await guest.waitForMessage(m => m.type === 'clearMessages');

  admin.close();
  guest.close();
});

test('Frontend app.js and sw.js safety checks', async () => {
  const fs = require('node:fs');
  const appJs = fs.readFileSync(path.join(ROOT_DIR, 'public', 'app.js'), 'utf8');
  const fnMatch = appJs.match(/function showSystemNotice\(message\)[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'showSystemNotice must exist in app.js');
  assert.doesNotMatch(fnMatch[0], /\$\{message\}/, 'showSystemNotice must not interpolate message into innerHTML');
  assert.match(fnMatch[0], /createTextNode/, 'showSystemNotice must use createTextNode');

  const swJs = fs.readFileSync(path.join(ROOT_DIR, 'public', 'sw.js'), 'utf8');
  assert.match(swJs, /parsedUrl\.origin !== self\.location\.origin/, 'sw.js must skip cross-origin requests');

  const stylesCss = fs.readFileSync(path.join(ROOT_DIR, 'public', 'styles.css'), 'utf8');
  assert.match(stylesCss, /\.action-buttons-grid\s*\{[^}]*minmax\(0,\s*1fr\)/, 'action-buttons-grid must constrain tracks with minmax(0, 1fr)');
  assert.match(stylesCss, /\.expires-label\s*\{[^}]*white-space:\s*nowrap/, 'expires-label must not wrap onto two lines');

  assert.match(appJs, /function isNotificationApiSupported\(/, 'app.js must guard Notification API availability');
  assert.doesNotMatch(appJs, /navigator\.serviceWorker\.controller\s*\)/, 'showBrowserNotification must not require SW controller on first load');
  assert.match(appJs, /Notification\.permission\s*===\s*["']denied["']/, 'app.js must handle denied notification permission explicitly');
  assert.match(appJs, /function failPendingMessagesForSocket\(/, 'app.js must fail pending messages from closed sockets');
  assert.match(appJs, /function getPendingTimeoutMs\(/, 'app.js must scale timeout for large file uploads');
  assert.match(appJs, /function isConnectionHealthy\(/, 'app.js must protect active uploads from premature reconnect');
  assert.match(appJs, /function autoFenceCodeInText\(/, 'app.js must normalize mixed Python/Markdown code blocks');
});

test('Python comments inside mixed or unwrapped code snippets are fenced as Python instead of bold headings', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const appJs = fs.readFileSync(path.join(ROOT_DIR, 'public', 'app.js'), 'utf8');
  const start = appJs.indexOf('function detectCodeLanguage(');
  const end = appJs.indexOf('let markedRendererConfigured = false;');
  const helpersStart = appJs.indexOf('function isSingleHashComment(');
  const helpersEnd = appJs.indexOf('function parseMarkdown(');
  assert.ok(start !== -1 && end !== -1 && helpersStart !== -1 && helpersEnd !== -1);

  const snippet = appJs.slice(start, end) + '\n' + appJs.slice(helpersStart, helpersEnd);
  const ctx = vm.createContext({});
  vm.runInContext(snippet, ctx);

  // 1. Mixed raw Python (with # comments) + --- + ### heading + fenced ```python block
  const mixed = [
    'import pandas as pd',
    'from sklearn.preprocessing import StandardScaler',
    '',
    '# Dataset from Image 1',
    'data = {',
    '  "Age": [44, 27]',
    '}',
    '',
    '# Verify Normalization',
    'print(data)',
    '',
    '---',
    '',
    '### 2. Second Dataset (`Make`, `Model`)',
    '',
    '```python',
    'import pandas as pd',
    '# Second comment',
    'print("ok")',
    '```'
  ].join('\n');

  const outMixed = ctx.autoFenceCodeInText(mixed);
  assert.match(outMixed, /^```python\nimport pandas as pd[\s\S]*# Dataset from Image 1[\s\S]*# Verify Normalization\nprint\(data\)\n```/);
  assert.match(outMixed, /\n---\n\n### 2\. Second Dataset \(`Make`, `Model`\)\n\n```python/);

  // 2. Odd-fence copy (missing top ```python, orphan ``` before ---, then ```python ... ```)
  const oddFence = [
    'import pandas as pd',
    '',
    '# Verify Normalization',
    'print(normalized_df.max())',
    '```',
    '',
    '---',
    '### 2. Second Dataset (`Make`, `Model`)',
    '',
    '```python',
    'import pandas as pd',
    '# Dataset from the new image',
    '```'
  ].join('\n');

  const outOdd = ctx.autoFenceCodeInText(oddFence);
  assert.match(outOdd, /^```python\nimport pandas as pd[\s\S]*# Verify Normalization\nprint\(normalized_df\.max\(\)\)\n```/);
  assert.match(outOdd, /```\n\n---\n### 2\. Second Dataset[\s\S]*\n```python\nimport pandas as pd\n# Dataset from the new image\n```$/);

  // 3. Pure Python dict snippet starting with # comment (no imports)
  const dictOnly = '# Dataset from Image 1\ndata = {\n  "Country": ["France", "Spain"]\n}\ndf = pd.DataFrame(data)';
  const outDict = ctx.autoFenceCodeInText(dictOnly);
  assert.match(outDict, /^```python\n# Dataset from Image 1[\s\S]*\n```$/);

  // 4. Genuine Markdown with # heading and prose must NOT be turned into code
  const markdownDoc = '# Project Notes\nHere is the update for today:\n- Fix parser\n- Test edge cases';
  assert.equal(ctx.autoFenceCodeInText(markdownDoc), markdownDoc);

  // 5. Valid 2-block Markdown (untagged block + python block) stays untouched
  const twoValidBlocks = '```\necho hi\n```\n\nSome text\n\n```python\nprint(1)\n```';
  assert.equal(ctx.autoFenceCodeInText(twoValidBlocks), twoValidBlocks);

  // 6. Python with #no-space, # === dividers, leading intro prose, and CRLF line endings
  const mixedIntro = 'Here is the script:\r\n#section-1\r\nx = 10\r\n\r\n# =====\r\n\r\nprint(x)';
  const outIntro = ctx.autoFenceCodeInText(mixedIntro);
  assert.match(outIntro, /^Here is the script:\n```python\n#section-1\nx = 10\n\n# =====\n\nprint\(x\)\n```$/);
});

test('Large >1MB masked WebSocket frames with unaligned tail bytes round-trip cleanly', async () => {
  const room = `bigfile-${crypto.randomBytes(4).toString('hex')}`;
  const client = await connectWs(`/?room=${room}`);
  await client.waitForMessage(m => m.type === 'hello');

  // 1,600,003 bytes -> guarantees unaligned 4-byte XOR tail on server frame parser
  const payloadText = 'B'.repeat(1600003);
  client.sendJson({ type: 'create', text: payloadText, isFile: true, clientMsgId: 'big-1', expiresInMs: 120000 });
  const ack = await client.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'big-1', 10000);
  assert.equal(ack.message.isFile, true);
  assert.equal(ack.message.text.length, 1600003);

  client.close();
});

test('Multi-tab sessionId with distinct tabIds preserves both connections while same tabId replaces stale socket', async () => {
  const room = `multitab-${crypto.randomBytes(4).toString('hex')}`;
  const sessionId = `sess-${crypto.randomBytes(6).toString('hex')}`;

  const tab1 = await connectWs(`/?room=${room}&sessionId=${sessionId}&tabId=tabA`);
  const hello1 = await tab1.waitForMessage(m => m.type === 'hello');

  const tab2 = await connectWs(`/?room=${room}&sessionId=${sessionId}&tabId=tabB`);
  const hello2 = await tab2.waitForMessage(m => m.type === 'hello');
  assert.equal(hello1.clientId, hello2.clientId);

  // Presence count stays 1 (deduplicated by clientId) and tab1 stays alive & receives messages
  const presence = await tab2.waitForMessage(m => m.type === 'presence');
  assert.equal(presence.count, 1);

  tab2.sendJson({ type: 'create', text: 'from-tab-2', clientMsgId: 'mt-1', expiresInMs: 120000 });
  const recvOnTab1 = await tab1.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'mt-1');
  assert.equal(recvOnTab1.message.text, 'from-tab-2');

  // Reconnecting with same sessionId AND same tabId replaces tab1 cleanly while keeping tab2 alive
  const tab1Reconnected = await connectWs(`/?room=${room}&sessionId=${sessionId}&tabId=tabA`);
  await tab1Reconnected.waitForMessage(m => m.type === 'hello');
  tab2.sendJson({ type: 'create', text: 'after-reconnect', clientMsgId: 'mt-2', expiresInMs: 120000 });
  const recvOnReconnected = await tab1Reconnected.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'mt-2');
  assert.equal(recvOnReconnected.message.text, 'after-reconnect');

  tab1.close();
  tab2.close();
  tab1Reconnected.close();
});

test('Small files (isFile:true, <50KB) follow 15-file limit with clientMsgId error instead of text mute', async () => {
  const room = `files-${crypto.randomBytes(4).toString('hex')}`;
  const client = await connectWs(`/?room=${room}&auth=hf&adminToken=af`);
  await client.waitForMessage(m => m.type === 'hello');

  for (let i = 0; i < 15; i++) {
    client.sendJson({ type: 'create', text: `small-file-${i}`, isFile: true, clientMsgId: `sf-${i}`, expiresInMs: 120000 });
    const ack = await client.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === `sf-${i}`);
    assert.equal(ack.message.isFile, true);
  }

  // 16th file within 30s must return error with clientMsgId (NOT mute/delete all files)
  client.sendJson({ type: 'create', text: 'small-file-15', isFile: true, clientMsgId: 'sf-15', expiresInMs: 120000 });
  const err = await client.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'sf-15');
  assert.match(err.message, /Too many files/i);
  assert.equal(client.messages.some(m => m.type === 'muted'), false);

  client.close();
});


const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('v75 cache validation and admin-only bandwidth metrics', async () => {
  const asset = await httpRequest({ path: '/app.js?v=82' });
  assert.match(asset.headers['cache-control'], /immutable/);
  const unchanged = await httpRequest({ path: '/app.js?v=82', headers: { 'If-None-Match': asset.headers.etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body.length, 0);
  const unversioned = await httpRequest({ path: '/app.js' });
  assert.doesNotMatch(unversioned.headers['cache-control'], /immutable/);
  assert.equal((await httpRequest({ path: '/admin/metrics' })).status, 403);
  const login = await httpRequest({ method: 'POST', path: '/admin/login', body: `key=${ADMIN_SECRET}` });
  const metrics = await httpRequest({ path: '/admin/metrics', headers: { Cookie: login.headers['set-cookie'][0].split(';')[0] } });
  assert.equal(metrics.status, 200);
  assert.equal(metrics.headers['cache-control'], 'no-store');
  const data = JSON.parse(metrics.body);
  assert.equal(data.buildId, '82');
  assert.ok(data.traffic.outboundBytes > 0);
  assert.ok(data.memory.rss > 0);
});

test('Mute persists across reconnection and another tab in the same session', async t => {
  const url = '/?room=regression-mute&sessionId=regression-muted-session';
  const a = await connectWs(url + '&tabId=one'); t.after(() => a.close());
  await a.waitForMessage(m => m.type === 'hello');
  for (let i = 0; i < 14; i++) a.sendJson({ type: 'create', text: 'spam-' + i });
  const muted = await a.waitForMessage(m => m.type === 'muted');
  a.close();
  const b = await connectWs(url + '&tabId=two'); t.after(() => b.close());
  const hello = await b.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.mutedUntil, muted.mutedUntil);
  b.sendJson({ type: 'create', text: 'blocked', clientMsgId: 'blocked-reconnect' });
  await b.waitForMessage(m => m.type === 'muted' && m.clientMsgId === 'blocked-reconnect');
  assert.equal(b.messages.some(m => m.type === 'newMessage'), false);
});

test('Typing payload and update rate limits reject broadcast amplification', async t => {
  const client = await connectWs('/?room=regression-limits'); t.after(() => client.close());
  await client.waitForMessage(m => m.type === 'hello');
  client.sendJson({ type: 'typing', text: 'x'.repeat(16384) });
  await client.waitForMessage(m => m.type === 'error' && /preview is too large/.test(m.message));
  assert.equal(client.messages.some(m => m.type === 'typing' && m.drafts.some(d => d.text.length === 16384)), false);
  client.sendJson({ type: 'create', text: 'original' });
  const created = await client.waitForMessage(m => m.type === 'newMessage');
  for (let i = 0; i < 30; i++) client.sendJson({ type: 'update', id: created.message.id, text: 'edit-' + i });
  await client.waitForMessage(m => m.type === 'error' && /Too many edits/.test(m.message));
  await pause(40);
  assert.equal(client.messages.filter(m => m.type === 'updateMessage').length, 12);
});

test('Create retries are idempotent, scoped to sender, and cannot resurrect deleted messages', async t => {
  const a = await connectWs('/?room=regression-dedupe&sessionId=dedupe-one'); t.after(() => a.close());
  const b = await connectWs('/?room=regression-dedupe&sessionId=dedupe-two'); t.after(() => b.close());
  await a.waitForMessage(m => m.type === 'hello');
  const payload = { type: 'create', text: 'original', clientMsgId: 'same-id' };
  a.sendJson(payload);
  const first = await a.waitForMessage(m => m.type === 'newMessage');
  a.sendJson(payload);
  a.sendJson({ type: 'ping' });
  await a.waitForMessage(m => m.type === 'pong');
  assert.equal(a.messages.filter(m => m.type === 'newMessage').length, 2);
  assert.equal(new Set(a.messages.filter(m => m.type === 'newMessage').map(m => m.message.id)).size, 1);
  b.sendJson({ ...payload, text: 'different sender' });
  const other = await b.waitForMessage(m => m.type === 'newMessage' && m.message.text === 'different sender');
  assert.notEqual(other.message.id, first.message.id);
  a.sendJson({ type: 'delete', id: first.message.id });
  await a.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === first.message.id);
  a.sendJson(payload);
  await a.waitForMessage(m => m.type === 'error' && /already accepted/.test(m.message));
});

test('Protocol 2 file acknowledgements omit body; reconnect sync sends only changes', async t => {
  const url = '/?room=regression-sync&sessionId=sync-author&tabId=one&protocol=2';
  const a = await connectWs(url); t.after(() => a.close());
  const b = await connectWs('/?room=regression-sync&protocol=2'); t.after(() => b.close());
  await a.waitForMessage(m => m.type === 'hello');
  a.sendJson({ type: 'create', text: 'f'.repeat(1024 * 1024), isFile: true, clientMsgId: 'file-ack', expiresInMs: 0 });
  const ack = await a.waitForMessage(m => m.type === 'messageAck');
  const received = await b.waitForMessage(m => m.type === 'newMessage');
  assert.equal(Object.hasOwn(ack.message, 'text'), false);
  assert.equal(received.message.text.length, 1024 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(ack)) < 1024);
  a.close();
  const reconnected = await connectWs(url); t.after(() => reconnected.close());
  await reconnected.waitForMessage(m => m.type === 'hello');
  reconnected.sendJson({ type: 'sync', known: [{ id: ack.message.id, updatedAt: ack.message.updatedAt }] });
  const synced = await reconnected.waitForMessage(m => m.type === 'syncComplete');
  assert.deepEqual(synced.ids, [ack.message.id]);
  assert.equal(reconnected.messages.filter(m => m.type === 'history').length, 0);
  reconnected.sendJson({ type: 'update', id: ack.message.id, text: 'updated' });
  await reconnected.waitForMessage(m => m.type === 'updateMessage');
  reconnected.sendJson({ type: 'sync', known: [{ id: ack.message.id, updatedAt: ack.message.updatedAt }] });
  const changed = await reconnected.waitForMessage(m => m.type === 'history');
  assert.equal(changed.message.text, 'updated');
  assert.ok(changed.message.updatedAt > ack.message.updatedAt);
});

test('Rapid page reloads defer history explicitly and restore retained messages after cooldown', async t => {
  const session = await httpRequest({ method: 'POST', path: '/api/session' });
  const Cookie = session.headers['set-cookie'][0].split(';')[0];
  const url = '/ws?room=refresh-history-regression&protocol=3&tabId=refresh-test';
  let client = await connectWs(url, { Cookie });
  t.after(() => client.close());
  await client.waitForMessage(m => m.type === 'hello');
  client.sendJson({ type: 'create', text: 'retained across refreshes', expiresInMs: 0, clientMsgId: 'refresh-history-message' });
  const ack = await client.waitForMessage(m => m.type === 'messageAck');
  for (let reload = 0; reload < 6; reload++) {
    client.sendJson({ type: 'sync', known: [] });
    assert.ok((await client.waitForMessage(m => m.type === 'syncComplete')).ids.includes(ack.message.id));
    client.close();
    client = await connectWs(url, { Cookie });
    await client.waitForMessage(m => m.type === 'hello');
  }
  client.sendJson({ type: 'sync', known: [] });
  const deferred = await client.waitForMessage(m => m.type === 'syncDeferred');
  assert.ok(deferred.retryAfterMs > 0 && deferred.retryAfterMs <= 10100);
  assert.equal(client.messages.filter(m => m.type === 'history').length, 0);
  await new Promise(resolve => setTimeout(resolve, deferred.retryAfterMs + 50));
  client.sendJson({ type: 'sync', known: [] });
  const history = await client.waitForMessage(m => m.type === 'history');
  assert.equal(history.message.id, ack.message.id);
  assert.equal(history.message.text, 'retained across refreshes');
  assert.deepEqual((await client.waitForMessage(m => m.type === 'syncComplete')).ids, [ack.message.id]);
});

test('Opt-in protocol 3 delivers history without a separate sync request', async t => {
  const path = '/ws?protocol=3&bootstrap=1&room=startup-test';
  const sender = await connectWs(path);
  t.after(() => sender.close());
  assert.equal((await sender.waitForMessage(m => m.type === 'hello')).initialSync, false);
  sender.sendJson({ type: 'create', clientMsgId: 'auto', text: 'sample' });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  const reader = await connectWs(path + '&initialSync=1');
  t.after(() => reader.close());
  const hello = await reader.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.initialSync, true);
  assert.ok(hello.serverJoinMs >= 0);
  assert.equal((await reader.waitForMessage(m => m.type === 'history')).message.text, 'sample');
  assert.deepEqual((await reader.waitForMessage(m => m.type === 'syncComplete')).ids, [ack.message.id]);
});

test('Custom lifetime accepts whole seconds within the existing limits', async t => {
  const client = await connectWs('/?room=custom-lifetime');
  t.after(() => client.close());
  await client.waitForMessage(m => m.type === 'hello');
  for (const [value, expected] of [[47000,47000],[9999,120000],[10500,120000],[21601000,120000],[21600000,21600000],[0,21600000]]) {
    client.sendJson({ type: 'create', text: String(value), expiresInMs: value });
    const { message } = await client.waitForMessage(m => m.type === 'newMessage' && m.message.text === String(value));
    assert.equal(message.expiresAt - message.createdAt, expected);
  }
});

test('Expiry emits a small deletion instead of resending retained files', async t => {
  const a = await connectWs('/?room=regression-expiry'); t.after(() => a.close());
  await a.waitForMessage(m => m.type === 'hello');
  a.sendJson({ type: 'create', text: 'f'.repeat(1024 * 1024), isFile: true, expiresInMs: 0 });
  await a.waitForMessage(m => m.type === 'newMessage');
  a.sendJson({ type: 'create', text: 'expires', expiresInMs: 10000 });
  const short = await a.waitForMessage(m => m.type === 'newMessage' && m.message.text === 'expires');
  const deletion = await a.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === short.message.id, 14000);
  assert.ok(Buffer.byteLength(JSON.stringify(deletion)) < 1024);
  assert.equal(a.messages.some(m => m.type === 'messages'), false);
  console.log(`Expiry update: ${Buffer.byteLength(JSON.stringify(deletion))} JSON bytes with a retained 1 MiB file.`);
});

test('Growing a large message evicts a different eligible message and persists the edit', async t => {
  const a = await connectWs('/?room=regression-eviction&protocol=2'); t.after(() => a.close());
  await a.waitForMessage(m => m.type === 'hello');
  a.sendJson({ type: 'create', text: 'a'.repeat(2 * 1024 * 1024), isFile: true, expiresInMs: 0, clientMsgId: 'oldest' });
  const created = await a.waitForMessage(m => m.type === 'messageAck');
  for (let i = 0; i < 4; i++) {
    a.sendJson({ type: 'create', text: String(i).repeat(10 * 1024 * 1024), isFile: true, expiresInMs: 0, clientMsgId: 'large-' + i });
    await a.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'large-' + i);
  }
  a.sendJson({ type: 'update', id: created.message.id, text: 'b'.repeat(10 * 1024 * 1024) });
  const updated = await a.waitForMessage(m => m.type === 'updateMessage');
  assert.equal(updated.message.id, created.message.id);
  assert.equal(a.messages.some(m => m.type === 'deleteMessage' && m.messageId === created.message.id), false);
  a.sendJson({ type: 'sync', known: [{ id: created.message.id, updatedAt: updated.message.updatedAt }] });
  const sync = await a.waitForMessage(m => m.type === 'syncComplete');
  assert.ok(sync.ids.includes(created.message.id));
});

const vm = require('node:vm');
const fs = require('node:fs');
const appSource = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
function clientEventHarness(decryptText = async text => text) {
  let listener;
  const currentSocket = { addEventListener(type, fn) { if (type === 'message') listener = fn; } };
  const ctx = {
    socket: currentSocket, curSocket: currentSocket, currentRoomId: 'test', requestedRoom: 'test',
    lastPongTime: 0, boardScrollArea: null, decryptText,
    messages: [], pendingMessages: new Map(), clientId: 'ours', pinnedMessageIds: [], currentPinnedIndex: 0,
    settleAttachmentTransfer() {}, showBrowserNotification() {}, renderMessages() {}, renderPinnedMessage() {}, stopAudioPlayer() {},
    syncPinnedPayload() {}, clearTimeout, setTimeout, debouncedRenderMessages() {},
    window: { ShareliAttachments: { describe: value => value, get: async () => null, put: async () => {}, take: () => undefined } },
    console, forceReconnect() { throw new Error('Unexpected reconnect'); }
  };
  const source = appSource.slice(appSource.indexOf('  let receiveQueue = Promise.resolve();'), appSource.indexOf('  curSocket.addEventListener("close"'));
  vm.runInNewContext(source, ctx);
  return { ctx, deliver: payload => listener({ data: JSON.stringify(payload) }) };
}

test('Other authors and unrelated errors never consume an optimistic message', async () => {
  const h = clientEventHarness();
  const pending = { id: 'temp-ours', authorId: 'ours', text: 'our draft' };
  h.ctx.messages.push(pending); h.ctx.pendingMessages.set(pending.id, pending);
  await h.deliver({ type: 'newMessage', clientMsgId: pending.id, message: { id: 'other-real', authorId: 'other', text: 'their content' } });
  assert.equal(h.ctx.pendingMessages.size, 1);
  assert.ok(h.ctx.messages.some(m => m.id === pending.id));
  h.ctx.showToast = () => {};
  h.ctx.activeBatchRejectionHandler = null;
  await h.deliver({ type: 'error', message: 'Typing preview rejected' });
  assert.equal(h.ctx.pendingMessages.size, 1);
});

test('Metadata-only acknowledgement reconciles exactly once with local plaintext', async () => {
  const h = clientEventHarness(); let accepted = false;
  const pending = { id: 'temp-ours', authorId: 'ours', text: 'local file body', _settleDelivery(value) { accepted = value; } };
  h.ctx.messages.push(pending); h.ctx.pendingMessages.set(pending.id, pending);
  await h.deliver({ type: 'messageAck', clientMsgId: pending.id, message: { id: 'real', authorId: 'ours', updatedAt: 2 } });
  assert.equal(accepted, true);
  assert.equal(h.ctx.pendingMessages.size, 0);
  assert.equal(h.ctx.messages.length, 1);
  assert.equal(h.ctx.messages[0].text, 'local file body');
});

test('A new auto-received file leaves cache work to the bounded loader', async () => {
  const h = clientEventHarness();
  h.ctx.dataSaverEnabled = () => false;
  let reads = 0;
  h.ctx.window.ShareliAttachments.get = async () => { reads++; return null; };
  await h.deliver({ type: 'newMessage', message: { id: 'file', authorId: 'peer', updatedAt: 2, isFile: true, deferred: true } });
  assert.equal(reads, 0);
  assert.equal(h.ctx.messages[0].deferred, true);
});

test('Encrypted attachment descriptions and cached bodies hydrate before history rendering', async () => {
  const h = clientEventHarness(async value => value === 'encrypted-description' ? JSON.stringify({ name: 'example.py', type: 'text/plain', size: 10 }) : value === 'encrypted-body' ? 'decrypted file' : value);
  h.ctx.window.ShareliAttachments.get = async (room, message) => room === 'test' && message.updatedAt === 2 ? 'encrypted-body' : null;
  await h.deliver({ type: 'history', message: { id: 'file', updatedAt: 2, isFile: true, deferred: true, attachmentMeta: 'encrypted-description' } });
  assert.equal(h.ctx.messages[0].fileInfo.name, 'example.py');
  assert.equal(h.ctx.messages[0].deferred, false);
  assert.equal(h.ctx.messages[0].text, 'decrypted file');
  await h.deliver({ type: 'history', message: { id: 'new-version', updatedAt: 3, isFile: true, deferred: true } });
  assert.equal(h.ctx.messages[1].deferred, true);
});

test('Attachment descriptions classify safely', () => {
  const ctx = { window: {}, atob, TextDecoder };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/attachment-tools.js'), 'utf8'), ctx);
  const tools = ctx.window.ShareliAttachments;
  const file = tools.summary(JSON.stringify({ file: { name: 'script.py', type: 'text/plain', data: 'data:text/plain;base64,YQ==' } }));
  assert.equal(file.size, 1); assert.equal(tools.kind(file), 'Code');
  assert.equal(tools.describe({ name: 'x\u0000.png', size: -1 }).size, null);
  assert.equal(tools.describe({ name: 'x\u0000.png' }).name, 'x.png');
  assert.equal(typeof tools.createLoader, 'function');
});

test('Attachment cache never persists plaintext, expired content or oversized ciphertext', async () => {
  let opens = 0;
  const ctx = { window: {}, setTimeout, clearTimeout, indexedDB: { open() { opens++; throw new Error('Storage unavailable'); } } };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/attachment-tools.js'), 'utf8'), ctx);
  const cache = ctx.window.ShareliAttachments;
  const message = { id: 'safe', updatedAt: 1, expiresAt: Date.now() + 10000 };
  await cache.put('room', message, 'plaintext secret');
  await cache.put('room', { ...message, expiresAt: Date.now() - 1 }, 'AAAAAAAAAAAAAAAA:AAAA');
  await cache.put('room', message, 'AAAAAAAAAAAAAAAA:' + 'A'.repeat(13 * 1024 * 1024));
  assert.equal(opens, 0);
  assert.equal(await cache.get('room', message), null);
  assert.equal(opens, 1);
});

test('Decryption preserves wire order and ignores an old room after an async pause', async () => {
  let release;
  const h = clientEventHarness(text => new Promise(resolve => { release = () => resolve(text); }));
  const pending = h.deliver({ type: 'newMessage', message: { id: 'old', authorId: 'other', text: 'old' } });
  await Promise.resolve();
  const clearing = h.deliver({ type: 'clearMessages' });
  release(); await Promise.all([pending, clearing]);
  assert.equal(h.ctx.messages.length, 0);
  const second = h.deliver({ type: 'newMessage', message: { id: 'stale', authorId: 'other', text: 'secret' } });
  await Promise.resolve();
  h.ctx.currentRoomId = 'another-room';
  release(); await second;
  assert.equal(h.ctx.messages.length, 0);
});

test('Private encryption failures never return plaintext', async () => {
  const start = appSource.indexOf('async function encryptText(');
  const end = appSource.indexOf('// Helper to convert Uint8Array', start);
  const ctx = { roomCryptoKey: {}, currentRoomId: 'private', TextEncoder, console: { error() {} }, window: { crypto: { getRandomValues() { throw new Error('simulated failure'); } } } };
  const encrypt = vm.runInNewContext('(' + appSource.slice(start, end).trim() + ')', ctx);
  await assert.rejects(encrypt('private secret'), /Could not encrypt/);
  ctx.roomCryptoKey = null;
  await assert.rejects(encrypt('private secret'), /Encryption is not ready/);
});

test('An obsolete crypto setup cannot overwrite keys after switching rooms', async () => {
  let release;
  const ctx = {
    currentRoomId: 'public', connectGeneration: 1, roomCryptoKey: null, currentRoomAuthHash: '', atob,
    window: { crypto: { subtle: { importKey: () => new Promise(resolve => { release = resolve; }) } }, location: { hash: '' } }
  };
  const start = appSource.indexOf('async function setupCryptoKey(');
  const end = appSource.indexOf('// Shows a styled password prompt', start);
  const setup = vm.runInNewContext('(' + appSource.slice(start, end).trim() + ')', ctx);
  const pending = setup('public', 1);
  ctx.currentRoomId = 'private'; ctx.connectGeneration = 2;
  ctx.roomCryptoKey = 'private-key'; ctx.currentRoomAuthHash = 'private-auth';
  release('stale-public-key'); await pending;
  assert.equal(ctx.roomCryptoKey, 'private-key');
  assert.equal(ctx.currentRoomAuthHash, 'private-auth');
});

test('A retry interrupted by room switching never sends the previous room content', async () => {
  let release, started, sent = false;
  const encryptStarted = new Promise(resolve => { started = resolve; });
  const message = { id: 'temp-private', text: 'secret', authorId: 'ours' };
  const ctx = {
    currentRoomId: 'private', messages: [message], clientId: 'ours', myColor: 'blue',
    waitForConnection: async () => true, encryptText: () => new Promise(resolve => { release = resolve; started(); }),
    renderMessages() {}, showToast() {}, send() { sent = true; }, expirySelect: { value: '0' }
  };
  const start = appSource.indexOf('async function retryPendingMessage(');
  const end = appSource.indexOf('// ═', start);
  const retry = vm.runInNewContext('(' + appSource.slice(start, end).trim() + ')', ctx);
  const pending = retry(message.id); await encryptStarted;
  ctx.currentRoomId = 'public'; ctx.messages = [];
  release('encrypted-secret'); await pending;
  assert.equal(sent, false);
});

test('Service worker bypasses privileged endpoints and reuses immutable app assets', async () => {
  const handlers = new Map(); let fetches = 0, lastFetchOptions; const writes = [];
  const cache = {
    async match(key) { return String(key.url || key).includes('app.js') ? new Response('cached bundle') : undefined; },
    async put(key) { writes.push(key); }
  };
  const ctx = {
    self: { addEventListener(type, fn) { handlers.set(type, fn); }, location: { origin: 'https://shareli.test', hostname: 'shareli.test' } },
    caches: { async open() { return cache; } }, URL, Response,
    async fetch(request, options) { fetches++; lastFetchOptions = options; return { ok: true, type: 'basic', headers: new Headers({ 'Cache-Control': 'no-store' }), clone() { return this; } }; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/sw.js'), 'utf8'), ctx);
  const handler = handlers.get('fetch');
  function event(path) {
    return { request: new Request('https://shareli.test' + path), result: null, pending: [], respondWith(value) { this.result = value; }, waitUntil(value) { this.pending.push(value); } };
  }
  for (const path of ['/admin', '/admin/metrics', '/admin/login', '/health', '/ping', '/api/test']) {
    const e = event(path); handler(e); assert.equal(e.result, null, path + ' must bypass SW');
  }
  const core = event('/app.js?v=82'); handler(core);
  assert.equal(await (await core.result).text(), 'cached bundle');
  assert.equal(fetches, 0);
  const shell = event('/?room=private-room'); handler(shell); await shell.result; await Promise.all(shell.pending);
  assert.deepEqual(writes, [], 'responses containing room URLs must never enter the shell cache');
  const home = event('/'); handler(home); await home.result; await Promise.all(home.pending);
  assert.deepEqual(writes, ['/']);
  ctx.self.location.hostname = 'localhost';
  const development = event('/app.js?v=82'); handler(development); await development.result;
  assert.equal(lastFetchOptions.cache, 'no-store');
});

test('Slow viewers are disconnected before outgoing queue exceeds the cap', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  const start = source.indexOf('function writeJsonFrame(');
  const end = source.indexOf('function sendJson(', start);
  const stats = { slowClients: 0, outboundBytes: 0, byType: {} };
  const write = vm.runInNewContext('(' + source.slice(start, end).trim() + ')', { MAX_OUTGOING_BYTES: 1024, traffic: stats });
  let destroyed = false, writes = 0;
  const socket = { writable: true, destroyed: false, writableLength: 1000, destroy() { destroyed = true; }, write() { writes++; } };
  assert.equal(write(socket, Buffer.alloc(25), 'history'), false);
  assert.equal(destroyed, true); assert.equal(writes, 0); assert.equal(stats.slowClients, 1);
  socket.writableLength = 0; destroyed = false;
  assert.equal(write(socket, Buffer.alloc(100), 'messageAck'), true);
  assert.equal(stats.outboundBytes, 100); assert.equal(stats.byType.messageAck, 100);
});

test('Rejected capacity reservation leaves unpinned messages intact', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  const start = source.indexOf('function evictRoomMemoryIfNeeded(');
  const end = source.indexOf('function handleClientAction(', start);
  const deleted = [];
  const room = { messages: [{ id: 'pinned', bytes: 80, media: true }, { id: 'keep', bytes: 10, media: true }] };
  const reserve = vm.runInNewContext('(' + source.slice(start, end).trim() + ')', {
    MAX_ROOM_MEMORY_BYTES: 100, MAX_MEDIA_POOL_BYTES: 100, MAX_TEXT_POOL_BYTES: 10, MAX_ROOM_MESSAGES: 200,
    removeExpiredMessages() {}, getRoomTotalBytes: r => r.messages.reduce((n, m) => n + m.bytes, 0),
    getRoomPoolBytes: r => r.messages.reduce((n, m) => n + m.bytes, 0), isMediaMessage: m => m.media,
    isMessagePinned: (r, id) => id === 'pinned', calculateMessageBytes: m => m.bytes,
    broadcastDeleteMessage: (r, id) => deleted.push(id)
  });
  assert.equal(reserve(room, 30, true), false);
  assert.deepEqual(room.messages.map(m => m.id), ['pinned', 'keep']);
  assert.deepEqual(deleted, []);
});

async function newSignedSession() {
  const response = await httpRequest({ method: 'POST', path: '/api/session' });
  assert.equal(response.status, 204);
  assert.match(response.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  return response.headers['set-cookie'][0].split(';')[0];
}

test('Signed identities reject tampering and cannot be rotated by a query parameter', async t => {
  assert.equal((await httpRequest({ path: '/api/session' })).status, 405);
  assert.equal((await httpRequest({ method: 'POST', path: '/api/session', headers: { Origin: 'https://evil.test' } })).status, 403);
  await assert.rejects(() => connectWs('/?protocol=3'), /401/);
  const Cookie = await newSignedSession();
  await assert.rejects(() => connectWs('/?protocol=3', { Cookie: Cookie + 'bad' }), /401/);
  const first = await connectWs('/?room=signed-test&protocol=3&sessionId=chosen&tabId=a', { Cookie }); t.after(() => first.close());
  const hello = await first.waitForMessage(m => m.type === 'hello');
  assert.match(hello.clientId, /^signed-/);
  const second = await connectWs('/?room=signed-test&protocol=3&sessionId=rotated&tabId=b', { Cookie }); t.after(() => second.close());
  assert.equal((await second.waitForMessage(m => m.type === 'hello')).clientId, hello.clientId);
  const refreshed = await httpRequest({ method: 'POST', path: '/api/session', headers: { Cookie } });
  assert.equal(refreshed.status, 204);
  assert.equal(refreshed.headers['set-cookie'], undefined);
});

test('Protocol 3 attachment fan-out and history are metadata-only; body fetch is room and version scoped', async t => {
  const Cookie = await newSignedSession();
  const sender = await connectWs('/?room=lazy-files&protocol=2'); t.after(() => sender.close());
  const receiver = await connectWs('/?room=lazy-files&protocol=3&tabId=a', { Cookie }); t.after(() => receiver.close());
  await receiver.waitForMessage(m => m.type === 'hello');
  const body = 'encrypted-fixture-'.repeat(60000);
  sender.sendJson({ type: 'create', text: body, isFile: true, clientMsgId: 'lazy-file', expiresInMs: 120000 });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  const event = await receiver.waitForMessage(m => m.type === 'newMessage');
  assert.equal(event.message.deferred, true);
  assert.equal(event.message.text, undefined);
  assert.equal(event.message.transferBytes, Buffer.byteLength(body));
  assert.ok(JSON.stringify(event).length < 1500);
  receiver.sendJson({ type: 'sync', known: [] });
  const history = await receiver.waitForMessage(m => m.type === 'history');
  assert.equal(history.message.text, undefined);
  receiver.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  assert.equal((await receiver.waitForMessage(m => m.type === 'attachmentBody')).message.text, body);
  const other = await connectWs('/?room=other-lazy-room&protocol=3&tabId=b', { Cookie }); t.after(() => other.close());
  await other.waitForMessage(m => m.type === 'hello');
  other.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  await other.waitForMessage(m => m.type === 'attachmentError');
  sender.sendJson({ type: 'update', id: ack.message.id, text: body + 'changed' });
  const update = await receiver.waitForMessage(m => m.type === 'updateMessage');
  assert.equal(update.message.text, undefined);
  receiver.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  await receiver.waitForMessage(m => m.type === 'attachmentError');
  sender.sendJson({ type: 'delete', id: ack.message.id });
  await receiver.waitForMessage(m => m.type === 'deleteMessage');
  receiver.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: update.message.updatedAt });
  // Verify via a fresh socket so an earlier error cannot satisfy the assertion.
  const fresh = await connectWs('/?room=lazy-files&protocol=3&tabId=c', { Cookie }); t.after(() => fresh.close());
  await fresh.waitForMessage(m => m.type === 'hello');
  fresh.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: update.message.updatedAt });
  await fresh.waitForMessage(m => m.type === 'attachmentError');
});

test('Reports disclose no body, deduplicate, and targeted admin mute survives signed-session reconnect', async t => {
  const Cookie = await newSignedSession();
  const room = 'report-review';
  const author = await connectWs(`/?room=${room}&protocol=3&tabId=a`, { Cookie }); t.after(() => author.close());
  await author.waitForMessage(m => m.type === 'hello');
  author.sendJson({ type: 'create', text: 'PRIVATE-REPORT-CONTENT', clientMsgId: 'report-target', expiresInMs: 120000 });
  const target = await author.waitForMessage(m => m.type === 'messageAck');
  const reporter = await connectWs(`/?room=${room}`); t.after(() => reporter.close());
  await reporter.waitForMessage(m => m.type === 'hello');
  reporter.sendJson({ type: 'report', id: target.message.id, reason: 'spam', text: 'DO-NOT-STORE' });
  await reporter.waitForMessage(m => m.type === 'reportResult' && m.ok);
  const login = await httpRequest({ method: 'POST', path: '/admin/login', body: `key=${ADMIN_SECRET}` });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  const dash = (await httpRequest({ path: '/admin', headers })).body.toString();
  assert.doesNotMatch(dash, /PRIVATE-REPORT-CONTENT|DO-NOT-STORE/);
  const csrf = dash.match(/name="csrf" value="([a-f0-9]+)"/)[1];
  const report = dash.match(/name="report" value="([a-f0-9-]+)"/)[1];
  const mute = await httpRequest({ method: 'POST', path: '/admin/action', headers, body: new URLSearchParams({ action: 'muteReportedUser', csrf, report }).toString() });
  assert.equal(mute.status, 302);
  await author.waitForMessage(m => m.type === 'muted');
  const reconnect = await connectWs(`/?room=${room}&protocol=3&tabId=b&sessionId=new-query-id`, { Cookie }); t.after(() => reconnect.close());
  assert.ok((await reconnect.waitForMessage(m => m.type === 'hello')).mutedUntil > Date.now());
  reconnect.sendJson({ type: 'create', text: 'must-not-send', clientMsgId: 'muted-create' });
  await reconnect.waitForMessage(m => m.type === 'muted' && m.clientMsgId === 'muted-create');
  reporter.sendJson({ type: 'create', text: 'other-users-continue', clientMsgId: 'not-muted', expiresInMs: 120000 });
  await reporter.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'not-muted');
});

test('Named admin accounts enforce roles and revoke tokens when account credentials change', () => {
  const { createAdminAuth } = require('../lib/admin-auth');
  const config = {
    alice: { secret: 'owner-fixture-secret-123456789', role: 'owner' },
    mod: { secret: 'moderator-fixture-secret-123456789', role: 'moderator' },
    reader: { secret: 'viewer-fixture-secret-123456789', role: 'viewer' }
  };
  const auth = createAdminAuth('signing-fixture', JSON.stringify(config));
  assert.equal(auth.authenticate('alice', 'wrong'), null);
  const owner = auth.authenticate('alice', config.alice.secret);
  assert.equal(auth.can(owner, 'deleteRoom'), true);
  const moderator = auth.verify(auth.issue(auth.authenticate('mod', config.mod.secret)));
  assert.equal(auth.can(moderator, 'muteReportedUser'), true);
  assert.equal(auth.can(moderator, 'broadcast'), false);
  assert.equal(auth.can(moderator, 'enterRoom'), false);
  const viewer = auth.verify(auth.issue(auth.authenticate('reader', config.reader.secret)));
  assert.equal(auth.can(viewer, 'pauseSharing'), false);
  const token = auth.issue(owner);
  const dev = auth.issue(owner, 'dev2');
  assert.equal(auth.verify(dev), null);
  assert.equal(auth.verify(dev, 'dev2').role, 'owner');
  assert.equal(auth.verify(token, 'dev2'), null);
  assert.equal(auth.verify(token + 'x'), null);
  config.alice.secret += '-rotated';
  assert.equal(createAdminAuth('signing-fixture', JSON.stringify(config)).verify(token), null);
  assert.throws(() => createAdminAuth('fixture', '{broken'));
});

test('Optional admin audit persists a bounded history with restrictive file permissions', () => {
  const { createAdminAudit } = require('../lib/admin-audit');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shareli-audit-'));
  try {
    const file = path.join(dir, 'audit.json');
    const audit = createAdminAudit(file);
    for (let i = 0; i < 103; i++) audit.record({ at: new Date().toISOString(), actor: 'alice', action: 'pauseSharing', room: String(i), outcome: 'paused' });
    assert.equal(audit.entries.length, 100);
    assert.equal(audit.status().error, false);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const loaded = createAdminAudit(file);
    assert.equal(loaded.entries.length, 100);
    assert.equal(loaded.entries[0].room, '102');
    assert.equal(loaded.entries[0].actor, 'alice');
    const bad = createAdminAudit(path.join(dir, 'missing', 'audit.json'));
    bad.record({ at: '', actor: '', action: '', room: '', outcome: '' });
    assert.equal(bad.status().error, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Binary encrypted attachments round-trip exactly and reduce base64 wire overhead', async t => {
  const { packAttachment, unpackAttachment } = require('../lib/attachment-wire');
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const plaintext = Buffer.from('dummy-file-payload-'.repeat(50000));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const text = `${iv.toString('base64')}:${ciphertext.toString('base64')}`;
  const metaIv = crypto.randomBytes(12), metaCipher = crypto.createCipheriv('aes-256-gcm', key, metaIv);
  const metadata = Buffer.concat([metaCipher.update(JSON.stringify({ name: 'private-photo.png', type: 'image/png', size: plaintext.length, preview: 'private code preview ' + '界'.repeat(1000) })), metaCipher.final(), metaCipher.getAuthTag()]);
  const attachmentMeta = `${metaIv.toString('base64')}:${metadata.toString('base64')}`;
  assert.ok(attachmentMeta.length > 2048 && attachmentMeta.length <= 6144);
  const action = { type: 'create', isFile: true, text, attachmentMeta, clientMsgId: 'binary-create', expiresInMs: 120000 };
  const packed = packAttachment(action);
  assert.equal(unpackAttachment(packed).text, text);
  assert.ok(packed.length < Buffer.byteLength(JSON.stringify(action)) * 0.76);
  const invalid = Buffer.from(packed); invalid.writeUInt32BE(999999, 4);
  assert.throws(() => unpackAttachment(invalid));
  const Cookie = await newSignedSession();
  const sender = await connectWs('/?room=binary-attachment&protocol=3&tabId=a', { Cookie }); t.after(() => sender.close());
  await sender.waitForMessage(m => m.type === 'hello');
  sender.sendRaw(encodeWsFrame(packed, { opcode: 2 }));
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  sender.sendJson({ type: 'sync', known: [] });
  const description = (await sender.waitForMessage(m => m.type === 'history')).message;
  assert.equal(description.attachmentMeta, attachmentMeta);
  assert.equal(description.deferred, true);
  assert.equal(description.text, undefined);
  assert.equal(JSON.stringify(description).includes('private-photo.png'), false);
  assert.equal(JSON.stringify(description).includes('private code preview'), false);
  sender.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  const response = await sender.waitForFrame(f => f.opcode === 2);
  const bytes = response.payload;
  const headerLength = bytes.readUInt32BE(4), start = 8 + headerLength;
  assert.equal(JSON.parse(bytes.subarray(8, start)).type, 'attachmentBody');
  const receivedIv = bytes.subarray(start, start + 12), receivedCipher = bytes.subarray(start + 12);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, receivedIv);
  decipher.setAuthTag(receivedCipher.subarray(-16));
  const decrypted = Buffer.concat([decipher.update(receivedCipher.subarray(0, -16)), decipher.final()]);
  assert.deepEqual(decrypted, plaintext);
  const legacy = await connectWs('/?room=binary-attachment'); t.after(() => legacy.close());
  assert.equal((await legacy.waitForMessage(m => m.type === 'history')).message.text, text);
});

test('Named viewer cannot mutate via HTTP and moderator cannot obtain developer-mode cookie', async () => {
  const alternatePort = PORT + 2;
  const accounts = { owner: { secret: 'owner-integration-secret-123456', role: 'owner' }, viewer: { secret: 'viewer-integration-secret-123456', role: 'viewer' }, mod: { secret: 'moderator-integration-secret-123456', role: 'moderator' } };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT_DIR, env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(alternatePort), ADMIN_SECRET, ADMIN_USERS: JSON.stringify(accounts), ADMIN_AUDIT_PATH: '', NODE_ENV: 'test' }, stdio: 'ignore' });
  try {
    await waitForServerReady(alternatePort);
    for (const username of ['viewer', 'mod']) {
      const login = await httpRequest({ port: alternatePort, method: 'POST', path: '/admin/login', body: new URLSearchParams({ username, key: accounts[username].secret }).toString() });
      const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
      const dashboard = (await httpRequest({ port: alternatePort, path: '/admin', headers })).body.toString();
      assert.match(dashboard, new RegExp('Signed in as ' + username));
      const csrf = dashboard.match(/name="csrf" value="([a-f0-9]+)"/)[1];
      assert.equal((await httpRequest({ port: alternatePort, method: 'POST', path: '/admin/action', headers, body: `csrf=${csrf}&action=broadcast&message=test` })).status, 403);
      assert.equal((await httpRequest({ port: alternatePort, path: '/admin/enter', headers })).status, 403);
      if (username === 'viewer') assert.equal((await httpRequest({ port: alternatePort, method: 'POST', path: '/admin/action', headers, body: `csrf=${csrf}&action=pauseSharing&room=public` })).status, 403);
    }
  } finally { child.kill('SIGTERM'); }
});


test('Long encrypted pasted code stays inline on receipt, edit, history and reconnect', async t => {
  const senderCookie = await newSignedSession(), receiverCookie = await newSignedSession();
  const url = '/ws?room=inline-code-regression&protocol=3';
  const sender = await connectWs(url + '&tabId=sender', { Cookie: senderCookie }); t.after(() => sender.close());
  const receiver = await connectWs(url + '&tabId=receiver', { Cookie: receiverCookie }); t.after(() => receiver.close());
  await sender.waitForMessage(m => m.type === 'hello'); await receiver.waitForMessage(m => m.type === 'hello');
  const key = crypto.randomBytes(32);
  const encrypt = plain => {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return iv.toString('base64') + ':' + data.toString('base64');
  };
  const text = encrypt('print("hello")\n'.repeat(3000));
  assert.ok(text.length > 40000);
  sender.sendJson({ type: 'create', text, isFile: false, clientMsgId: 'long-code', expiresInMs: 0 });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  const received = (await receiver.waitForMessage(m => m.type === 'newMessage')).message;
  assert.equal(received.text, text); assert.equal(received.isFile, false); assert.notEqual(received.deferred, true);
  const updated = encrypt('print("updated")\n'.repeat(2500));
  sender.sendJson({ type: 'update', id: ack.message.id, text: updated });
  const edited = (await receiver.waitForMessage(m => m.type === 'updateMessage')).message;
  assert.equal(edited.text, updated); assert.equal(edited.isFile, false);
  sender.sendJson({ type: 'update', id: ack.message.id, text: 'x'.repeat(350001) });
  await sender.waitForMessage(m => m.type === 'error' && /Text is too large/.test(m.message));
  receiver.close();
  const refreshed = await connectWs(url + '&tabId=receiver', { Cookie: receiverCookie }); t.after(() => refreshed.close());
  await refreshed.waitForMessage(m => m.type === 'hello');
  refreshed.sendJson({ type: 'sync', known: [] });
  const history = (await refreshed.waitForMessage(m => m.type === 'history')).message;
  assert.equal(history.text, updated); assert.equal(history.isFile, false); assert.notEqual(history.deferred, true);
});

test('UTF-8 file previews are bounded, readable and exclude binary payloads', () => {
  const ctx = { window: {}, atob, TextDecoder };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/attachment-tools.js'), 'utf8'), ctx);
  const tools = ctx.window.ShareliAttachments;
  const summary = (content, name = 'example.py', type = 'text/plain') => tools.summary(JSON.stringify({ file: { name, type, data: 'data:application/octet-stream;base64,' + Buffer.from(content).toString('base64') } }));
  const small = summary('print("नमस्ते")\n');
  assert.equal(small.preview, 'print("नमस्ते")\n'); assert.equal(small.previewTruncated, false);
  const long = summary('const text = "hello";\n'.repeat(10000), 'example.js');
  assert.ok(long.preview.length <= 1200); assert.ok(long.preview.split('\n').length <= 24); assert.equal(long.previewTruncated, true);
  assert.equal(summary('binary\0content').preview, '');
  assert.equal(summary(Buffer.from([0xff, 0xfe, 0x01])).preview, '');
  assert.equal(summary('<script>alert(1)</script>', 'example.html').preview, '<script>alert(1)</script>');
  assert.equal(summary('text', 'notes.txt', '').preview, 'text');
  assert.equal(summary('not an image', 'picture.png', 'image/png').preview, '');
  assert.equal(tools.describe({ preview: 'a\u202eb' }).preview, 'ab');
  // Multi-byte UTF-8 ending at the prefix boundary must not erase the preview.
  assert.ok(summary('a' + '界'.repeat(2000)).preview.length > 0);
});


function attachmentLoaderHarness(options = {}) {
  const ctx = { window: {}, setTimeout, clearTimeout };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/attachment-tools.js'), 'utf8'), ctx);
  return ctx.window.ShareliAttachments.createLoader({ canRun: () => true, ...options });
}

test('Automatic attachment receiving deduplicates jobs and limits concurrent transfers', async () => {
  const started = [], finish = new Map();
  const loader = attachmentLoaderHarness();
  for (const key of ['code', 'image', 'video', 'unknown', 'code']) {
    loader.enqueue(key, { valid: () => true, run: () => { started.push(key); return new Promise(resolve => finish.set(key, resolve)); } });
  }
  await pause(0); assert.deepEqual(started, ['code', 'image']);
  finish.get('image')(); await pause(0); assert.deepEqual(started, ['code', 'image', 'video']);
  finish.get('code')(); await pause(0); assert.deepEqual(started, ['code', 'image', 'video', 'unknown']);
  finish.get('video')(); finish.get('unknown')(); await pause(0);
  assert.equal(loader.state('code'), null); loader.reset();
});

test('Receiving queue pauses in the background and discards invalid room/version jobs', async () => {
  let visible = false, valid = true, runs = 0;
  const loader = attachmentLoaderHarness({ canRun: () => visible });
  loader.enqueue('old-room', { valid: () => valid, run: async () => { runs++; } });
  await pause(0); assert.equal(runs, 0);
  valid = false; visible = true; loader.resume(); await pause(0); assert.equal(runs, 0);
  loader.enqueue('current-room', { valid: () => true, run: async () => { runs++; } });
  await pause(0); assert.equal(runs, 1); loader.reset();
});

test('Failed receiving does not loop; explicit retry works and reset isolates old transfers', async () => {
  let runs = 0, finishOld;
  const loader = attachmentLoaderHarness({ concurrency: 1 });
  const task = { valid: () => true, run: async () => { runs++; throw new Error('network unavailable'); } };
  loader.enqueue('failure', task); await pause(0);
  assert.equal(loader.state('failure').state, 'failed');
  loader.enqueue('failure', task); await pause(0); assert.equal(runs, 1);
  loader.enqueue('failure', { valid: () => true, run: async () => { runs++; } }, true);
  await pause(0); assert.equal(runs, 2); assert.equal(loader.state('failure'), null);
  loader.enqueue('old', { valid: () => true, run: () => new Promise(resolve => { finishOld = resolve; }) });
  await pause(0); loader.reset();
  loader.enqueue('new', { valid: () => true, run: async () => { runs++; } });
  finishOld(); await pause(0); assert.equal(runs, 3); assert.equal(loader.state('new'), null); loader.reset();
});

test('Download cooldown pauses automatic queue and retries without a manual click', async () => {
  let attempts = 0;
  const loader = attachmentLoaderHarness();
  loader.enqueue('limited', { valid: () => true, run: async () => { attempts++; if (attempts === 1) throw Object.assign(new Error('cooldown'), { retryAfterMs: 1000 }); } });
  await pause(0); assert.equal(loader.state('limited').state, 'queued');
  await pause(1100); assert.equal(attempts, 2); assert.equal(loader.state('limited'), null); loader.reset();
});

test('Stale or expired attachment bodies release their transfer without replacing current content', async () => {
  const h = clientEventHarness(); let settled = 0;
  h.ctx.settleAttachmentTransfer = () => { settled++; };
  h.ctx.nowFromServerClock = () => Date.now();
  h.ctx.messages.push({ id: 'file', updatedAt: 2, text: 'current', deferred: true });
  await h.deliver({ type: 'attachmentBody', message: { id: 'file', updatedAt: 1, text: 'stale', isFile: true } });
  await h.deliver({ type: 'attachmentBody', message: { id: 'file', updatedAt: 2, text: 'expired', isFile: true, expiresAt: Date.now() - 1000 } });
  assert.equal(settled, 2); assert.equal(h.ctx.messages[0].text, 'current');
});

test('Attachment read limits include a version-scoped automatic retry hint', async t => {
  const Cookie = await newSignedSession();
  const client = await connectWs('/ws?room=auto-receive-cooldown&protocol=3', { Cookie }); t.after(() => client.close());
  await client.waitForMessage(m => m.type === 'hello');
  client.sendJson({ type: 'create', text: 'file-body', isFile: true, clientMsgId: 'limit-file', expiresInMs: 120000 });
  const message = (await client.waitForMessage(m => m.type === 'messageAck')).message;
  for (let i = 0; i < 21; i++) client.sendJson({ type: 'fetchAttachment', id: message.id, updatedAt: message.updatedAt });
  const limited = await client.waitForMessage(m => m.type === 'attachmentError');
  assert.equal(limited.id, message.id); assert.equal(limited.updatedAt, message.updatedAt);
  assert.equal(limited.retryAfterMs, 61000);
  assert.equal(client.messages.filter(m => m.type === 'attachmentBody').length, 20);
});


test('Fast handshake issues a signed HttpOnly identity without a session POST and reuses it', async t => {
  const path = '/ws?protocol=3&bootstrap=1&room=fast-handshake&tabId=a';
  const a = await connectWs(path, { Origin: `http://127.0.0.1:${PORT}` }); t.after(() => a.close());
  const hello = await a.waitForMessage(m => m.type === 'hello');
  assert.match(hello.clientId, /^signed-/);
  assert.match(a.upgradeHeaders, /Set-Cookie: shareli_session=.*HttpOnly; SameSite=Strict/);
  const Cookie = a.upgradeHeaders.match(/Set-Cookie: ([^;]+)/)[1];
  a.sendJson({ type: 'create', text: 'retained', clientMsgId: 'fast-message', expiresInMs: 600000 });
  await a.waitForMessage(m => m.type === 'messageAck');
  const b = await connectWs(path.replace('tabId=a', 'tabId=b'), { Cookie }); t.after(() => b.close());
  // Send sync as soon as upgrade completes, before consuming hello.
  b.sendJson({ type: 'sync', known: [] });
  assert.equal((await b.waitForMessage(m => m.type === 'hello')).clientId, hello.clientId);
  assert.doesNotMatch(b.upgradeHeaders, /Set-Cookie:/);
  assert.equal((await b.waitForMessage(m => m.type === 'history')).message.text, 'retained');
  await b.waitForMessage(m => m.type === 'syncComplete');
  await assert.rejects(() => connectWs(path, { Origin: 'https://evil.test' }), /403/);
  await assert.rejects(() => connectWs(path, { 'Sec-Fetch-Site': 'cross-site' }), /403/);
});

test('R2 direct uploads verify ownership and size; files stay automatic, room scoped and legacy compatible', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shareli-r2-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const objects = new Map();
  const fake = http.createServer((req, res) => {
    const key = req.url.split('?')[0];
    if (req.method === 'PUT') {
      if (objects.has(key)) { res.writeHead(412); res.end(); return; }
      const chunks = []; req.on('data', b => chunks.push(b)); req.on('end', () => { objects.set(key, Buffer.concat(chunks)); res.end(); }); return;
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); res.end(); return; }
    const bytes = objects.get(key);
    if (!bytes) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Length', bytes.length); res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  const endpoint = `http://127.0.0.1:${fake.address().port}`;
  const preload = path.join(dir, 'transport.cjs');
  // Only this disposable child redirects its dummy R2 account to the local fixture.
  fs.writeFileSync(preload, `const real = global.fetch; global.fetch = (url, init) => { const u = new URL(url); if (u.hostname === '${'a'.repeat(32)}.r2.cloudflarestorage.com') url = '${endpoint}' + u.pathname + u.search; return real(url, init); };`);
  const port = 3467;
  const child = spawn(process.execPath, ['--require', preload, 'server.js'], { cwd: ROOT_DIR, env: { PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1', ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'shareli-test', R2_ACCESS_KEY_ID: 'dummy', R2_SECRET_ACCESS_KEY: 'dummy-secret', ADMIN_SECRET: 'r2-test-admin' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGTERM'));
  await waitForServerReady(port);
  const open = async (room, tab) => {
    const client = await connectWs(`/ws?protocol=3&bootstrap=1&files=r2-v1&room=${room}&tabId=${tab}`, {}, port);
    t.after(() => client.close()); await client.waitForMessage(m => m.type === 'hello'); return client;
  };
  const sender = await open('r2-room', 'sender');
  const receiver = await open('r2-room', 'receiver');
  const other = await open('r2-other', 'other');
  const bytes = crypto.randomBytes(2048);
  sender.sendJson({ type: 'prepareUpload', requestId: 'upload-one', bytes: bytes.length });
  const ticket = await sender.waitForMessage(m => m.type === 'uploadTicket');
  assert.ok(ticket.token);
  const signed = new URL(ticket.url);
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders'), /content-length/);
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders'), /if-none-match/);
  const upload = await fetch(endpoint + signed.pathname, { method: 'PUT', body: bytes }); assert.equal(upload.status, 200);
  other.sendJson({ type: 'create', uploadToken: ticket.token, clientMsgId: 'stolen', text: '', isFile: true });
  await other.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'stolen');
  sender.sendJson({ type: 'create', uploadToken: ticket.token, clientMsgId: 'owned', text: '', isFile: true, expiresInMs: 600000 });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  const received = await receiver.waitForMessage(m => m.type === 'newMessage');
  assert.equal(received.message.deferred, true);
  assert.equal(received.message.transferBytes, bytes.length);
  assert.equal(received.message.text, undefined);
  receiver.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  const location = await receiver.waitForMessage(m => m.type === 'attachmentLocation');
  assert.equal(location.bytes, bytes.length);
  assert.equal(new URL(location.url).searchParams.get('X-Amz-Expires'), '30');
  other.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  await other.waitForMessage(m => m.type === 'attachmentError');
  const legacy = await connectWs('/?room=r2-room', {}, port); t.after(() => legacy.close());
  const history = await legacy.waitForMessage(m => m.type === 'history');
  assert.equal(history.message.text, `${bytes.subarray(0, 12).toString('base64')}:${bytes.subarray(12).toString('base64')}`);
  sender.sendJson({ type: 'delete', id: ack.message.id }); await receiver.waitForMessage(m => m.type === 'deleteMessage');
  receiver.sendJson({ type: 'fetchAttachment', id: ack.message.id, updatedAt: ack.message.updatedAt });
  await receiver.waitForMessage(m => m.type === 'attachmentError');
  assert.equal(objects.size, 1, 'Tombstone retained until the upload URL expires; no resurrection window');
});

test('R2 tickets reject wrong sizes, expired/reused ownership, and clean abandoned objects after PUT expiry', async () => {
  const { createR2Store, MAX_BYTES } = require('../lib/r2-store');
  const env = { ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'b'.repeat(32), R2_BUCKET: 'test-bucket', R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test' };
  assert.equal(createR2Store({}), null);
  assert.throws(() => createR2Store({ ATTACHMENT_STORAGE: 'r2' }), /requires/);
  assert.throws(() => createR2Store({ ...env, R2_SECRET_ACCESS_KEY: '"quoted"' }), /Invalid R2 configuration/);
  assert.throws(() => createR2Store({ ...env, R2_SECRET_ACCESS_KEY: 'line1\nline2' }), /Invalid R2 configuration/);
  assert.ok(createR2Store({ ...env, R2_ACCESS_KEY_ID: ' test ', R2_SECRET_ACCESS_KEY: ' test ' }));
  let now = Date.now(), headSize = 50, deletes = 0;
  const store = createR2Store(env, { now: () => now, fetch: async (url, init) => {
    if (init.method === 'DELETE') { deletes++; return new Response(null, { status: 204 }); }
    return new Response(null, { headers: { 'content-length': String(headSize) } });
  } });
  await assert.rejects(store.prepare('owner', 'room', MAX_BYTES + 1), /limit/);
  const ticket = await store.prepare('owner', 'room', 50);
  await assert.rejects(store.verify(ticket.token, 'other', 'room'), /expired/);
  await assert.rejects(store.verify(ticket.token, 'owner', 'another'), /expired/);
  headSize = 51; await assert.rejects(store.verify(ticket.token, 'owner', 'room'), /verified/);
  headSize = 50;
  const record = await store.verify(ticket.token, 'owner', 'room');
  store.commit(record, now + 10000);
  await assert.rejects(store.verify(ticket.token, 'owner', 'room'), /processed/);
  const link = await store.download(record, now + 10000);
  assert.equal(new URL(link.url).searchParams.get('X-Amz-Expires'), '10');
  await store.sweep(new Set()); assert.equal(deletes, 0);
  now += 120001;
  await assert.rejects(store.download(record, now - 1), /expired/);
  await store.sweep(new Set()); assert.equal(deletes, 1);
  const abandoned = await store.prepare('owner', 'room', 50);
  now += 120001;
  await assert.rejects(store.verify(abandoned.token, 'owner', 'room'), /expired/);
  await store.sweep(new Set()); assert.equal(deletes, 2);
});

test('Browser R2 sending transfers ciphertext directly and never commits into a changed room', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const source = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  const helper = source.slice(source.indexOf('let directFileOrigin = null;'), source.indexOf('function requestAttachment('));
  const sent = [], cached = [], uploads = [];
  let duringFetch = () => {};
  const socket = { readyState: 1, send: value => sent.push(JSON.parse(value)) };
  const context = vm.createContext({ URL, Uint8Array, AbortController, setTimeout, clearTimeout, atob,
    WebSocket: { OPEN: 1 }, socket, currentRoomId: 'private-a',
    generateSecureToken: () => 'request-test',
    window: { ShareliAttachments: { remember: payload => cached.push(payload) } },
    send: payload => { if (payload.type === 'prepareUpload') queueMicrotask(() => vm.runInContext("{ const t = uploadTickets.get('request-test'); clearTimeout(t.timer); uploadTickets.delete('request-test'); t.resolve({ token: 'ticket', url: 'https://test.r2.cloudflarestorage.com/bucket/file' }); }", context)); else sent.push(payload); return true; },
    fetch: async (url, options) => { uploads.push(options.body); duringFetch(); return { ok: true }; }
  });
  vm.runInContext(helper + "\ndirectFileOrigin = 'https://test.r2.cloudflarestorage.com';", context);
  const bytes = crypto.randomBytes(80);
  const payload = { type: 'create', text: `${bytes.subarray(0, 12).toString('base64')}:${bytes.subarray(12).toString('base64')}`, clientMsgId: 'temp-r2', isFile: true };
  const sendCreate = vm.runInContext('sendCreate', context);
  await assert.rejects(sendCreate({ ...payload, expiresInMs: 13000 }, 'private-a'), /custom timers/);
  assert.equal(sent.length, 0);
  assert.equal(await sendCreate(payload, 'private-a'), true);
  assert.deepEqual(Buffer.from(uploads[0]), bytes);
  assert.equal(sent[0].text, ''); assert.equal(sent[0].uploadToken, 'ticket');
  assert.equal(cached[0].text, payload.text);
  duringFetch = () => { context.currentRoomId = 'private-b'; };
  await assert.rejects(sendCreate(payload, 'private-a'), /room changed/);
  assert.equal(sent.length, 1);
  vm.runInContext('for (const t of uploadTickets.values()) clearTimeout(t.timer);', context);
});

test('R2 receiving decrypts and caches automatically, but discards late results after room switches or edits', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const source = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  const helper = source.slice(source.indexOf('async function receiveRemoteAttachment('), source.indexOf('function requestAttachment('));
  for (const scenario of ['current', 'room-switch', 'edited']) {
    const bytes = crypto.randomBytes(60), events = [], cache = [];
    const original = { id: 'file-a', updatedAt: 123, expiresAt: Date.now() + 60000, deferred: true };
    const socket = {};
    const context = vm.createContext({ Uint8Array, AbortController, setTimeout, clearTimeout,
      socket, currentRoomId: 'room-a', messages: [original], fileTransfers: new Set(),
      attachmentRequests: new Map([['request', {}]]), attachmentKey: () => 'request',
      nowFromServerClock: Date.now, validateFileUrl: value => value,
      bufferToBase64: async value => Buffer.from(value).toString('base64'),
      decryptText: async encrypted => { assert.equal(encrypted, `${bytes.subarray(0, 12).toString('base64')}:${bytes.subarray(12).toString('base64')}`); return 'received code'; },
      window: { ShareliAttachments: { put: (...args) => cache.push(args) } },
      renderMessages: () => events.push('render'), renderPinnedMessage: () => {},
      settleAttachmentTransfer: event => events.push(event.type),
      fetch: async () => {
        if (scenario === 'room-switch') context.currentRoomId = 'room-b';
        if (scenario === 'edited') context.messages = [{ ...original, updatedAt: 124 }];
        return { ok: true, arrayBuffer: async () => bytes };
      }
    });
    vm.runInContext(helper, context);
    await vm.runInContext('receiveRemoteAttachment', context)({ id: 'file-a', updatedAt: 123, bytes: bytes.length, url: 'https://test.invalid/file' }, socket, 'room-a');
    if (scenario === 'current') {
      assert.equal(context.messages[0].text, 'received code');
      assert.equal(context.messages[0].deferred, false);
      assert.equal(cache.length, 1);
      assert.deepEqual(events, ['render', 'attachmentBody']);
    } else { assert.equal(cache.length, 0); assert.deepEqual(events, []); }
    assert.equal(context.fileTransfers.size, 0);
  }
});

test('Offline reconnect syncs new messages, edits, deletions, pins, and updated view counts', async t => {
  const room = `offline-sync-${crypto.randomUUID()}`;
  const sessionA = await httpRequest({ method: 'POST', path: '/api/session' });
  const cookieA = sessionA.headers['set-cookie'][0].split(';')[0];
  const sessionB = await httpRequest({ method: 'POST', path: '/api/session' });
  const cookieB = sessionB.headers['set-cookie'][0].split(';')[0];
  const a = await connectWs(`/?room=${room}&tabId=a&protocol=3`, { Cookie: cookieA });
  const b = await connectWs(`/?room=${room}&tabId=b&protocol=3`, { Cookie: cookieB });
  t.after(() => { a.close(); b.close(); });
  await a.waitForMessage(m => m.type === 'hello');
  await b.waitForMessage(m => m.type === 'hello');

  a.sendJson({ type: 'create', text: 'watch-views', clientMsgId: 'm1', isFile: false, expiresInMs: 60000 });
  const ack1 = await a.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm1');
  await b.waitForMessage(m => m.type === 'newMessage' && m.message.id === ack1.message.id);

  b.sendJson({ type: 'create', text: 'before-edit', clientMsgId: 'm2', isFile: false, expiresInMs: 60000 });
  const ack2 = await b.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm2');
  await a.waitForMessage(m => m.type === 'newMessage' && m.message.id === ack2.message.id);

  b.sendJson({ type: 'create', text: 'delete-while-offline', clientMsgId: 'm3', isFile: false, expiresInMs: 60000 });
  const ack3 = await b.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm3');
  await a.waitForMessage(m => m.type === 'newMessage' && m.message.id === ack3.message.id);

  a.close();

  // Changes occurring while user A is offline: view, edit, delete, new message, pin + unpin
  b.sendJson({ type: 'seen', id: ack1.message.id });
  b.sendJson({ type: 'update', id: ack2.message.id, text: 'after-edit' });
  await b.waitForMessage(m => m.type === 'updateMessage' && m.message.id === ack2.message.id);
  b.sendJson({ type: 'delete', id: ack3.message.id });
  await b.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === ack3.message.id);
  b.sendJson({ type: 'create', text: 'sent-while-offline', clientMsgId: 'm4', isFile: false, expiresInMs: 60000 });
  const ack4 = await b.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm4');
  b.sendJson({ type: 'pin', id: ack1.message.id });
  b.sendJson({ type: 'pin', id: ack4.message.id });
  b.sendJson({ type: 'unpin', id: ack1.message.id });
  await b.waitForMessage(m => m.type === 'pinMessage' && !m.pinnedMessageIds.includes(ack1.message.id) && m.pinnedMessageIds.includes(ack4.message.id));

  const a2 = await connectWs(`/?room=${room}&tabId=a&protocol=3`, { Cookie: cookieA });
  t.after(() => a2.close());
  await a2.waitForMessage(m => m.type === 'hello');
  a2.sendJson({
    type: 'sync',
    known: [
      { id: ack1.message.id, updatedAt: ack1.message.updatedAt, seenCount: 1 },
      { id: ack2.message.id, updatedAt: ack2.message.updatedAt, seenCount: 1 },
      { id: ack3.message.id, updatedAt: ack3.message.updatedAt, seenCount: 1 }
    ]
  });

  const seenSync = await a2.waitForMessage(m => m.type === 'messagesSeen');
  assert.deepEqual(seenSync.updates, [{ id: ack1.message.id, seenCount: 2 }]);
  const editedSync = await a2.waitForMessage(m => m.type === 'history' && m.message.id === ack2.message.id);
  assert.equal(editedSync.message.text, 'after-edit');
  const newSync = await a2.waitForMessage(m => m.type === 'history' && m.message.id === ack4.message.id);
  assert.equal(newSync.message.text, 'sent-while-offline');
  const done = await a2.waitForMessage(m => m.type === 'syncComplete');
  assert.deepEqual(done.ids, [ack1.message.id, ack2.message.id, ack4.message.id]);
  assert.deepEqual(done.pinnedMessageIds, [ack4.message.id]);
  assert.equal(a2.messages.some(m => m.type === 'history' && m.message.id === ack1.message.id), false);

  // Reconnecting again when nothing changed (including seenCount) sends zero history or seen deltas.
  const a3 = await connectWs(`/?room=${room}&tabId=a&protocol=3`, { Cookie: cookieA });
  t.after(() => a3.close());
  await a3.waitForMessage(m => m.type === 'hello');
  a3.sendJson({
    type: 'sync',
    known: [
      { id: ack1.message.id, updatedAt: ack1.message.updatedAt, seenCount: 2 },
      { id: ack2.message.id, updatedAt: editedSync.message.updatedAt, seenCount: 1 },
      { id: ack4.message.id, updatedAt: ack4.message.updatedAt, seenCount: 1 }
    ]
  });
  await a3.waitForMessage(m => m.type === 'syncComplete');
  assert.equal(a3.messages.some(m => m.type === 'history'), false);
  assert.equal(a3.messages.some(m => m.type === 'messagesSeen'), false);
});

test('Shared college NAT burst admits 220 concurrent connections without 429 or 503 and trusts CGNAT proxies', async t => {
  const proxySource = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  const fnStart = proxySource.indexOf('function isTrustedProxyAddress(');
  const fnEnd = proxySource.indexOf('// Developer admin secret', fnStart);
  const proxyCtx = vm.createContext({});
  vm.runInContext(proxySource.slice(fnStart, fnEnd), proxyCtx);
  assert.equal(proxyCtx.isTrustedProxyAddress('100.64.12.5'), true);
  assert.equal(proxyCtx.isTrustedProxyAddress('8.8.8.8'), false);
  assert.equal(proxyCtx.getRequestIp({ socket: { remoteAddress: '100.64.12.5' }, headers: { 'cf-connecting-ip': '203.0.113.42' } }), '203.0.113.42');

  const sockets = await Promise.all(Array.from({ length: 220 }, async (_, i) => {
    const client = await connectWs(`/ws?protocol=3&bootstrap=1&room=public&tabId=clg-${i}`, {
      'X-Forwarded-For': '198.51.100.10'
    });
    t.after(() => client.close());
    await client.waitForMessage(m => m.type === 'hello');
    client.sendJson({ type: 'sync', known: [] });
    await client.waitForMessage(m => m.type === 'syncComplete');
    return client;
  }));
  assert.equal(sockets.length, 220);
});

test('Client periodic watchdog ignores CONNECTING sockets and resets reconnectTimer cleanly', () => {
  const source = fs.readFileSync(path.join(ROOT_DIR, 'public/app.js'), 'utf8');
  assert.match(source, /if\s*\(\s*isConnecting\s*\|\|\s*\(\s*socket\s*&&\s*socket\.readyState\s*===\s*WebSocket\.CONNECTING\s*\)\s*\)\s*return;/);
  assert.match(source, /clearReconnectTimer\(\)/);
  assert.match(source, /peopleList\.replaceChildren\(fragment\)/);

  let intervalCb = null;
  let closedCount = 0;
  let reconnectCalls = 0;
  const ctx = vm.createContext({
    isAwaitingPassword: false,
    intentionalDisconnect: false,
    isConnecting: false,
    isConnected: false,
    reconnectTimer: null,
    navigator: { onLine: true },
    WebSocket: { CONNECTING: 0, OPEN: 1 },
    socket: { readyState: 0, close() { closedCount++; } },
    setInterval(fn) { intervalCb = fn; },
    forceReconnect() { reconnectCalls++; },
    console: { log() {} },
    document: { addEventListener() {} },
    window: { addEventListener() {} }
  });
  const blockStart = source.indexOf('// Periodic background watchdog:');
  const blockEnd = source.indexOf('// Register Service Worker', blockStart);
  vm.runInContext(source.slice(blockStart, blockEnd), ctx);
  assert.equal(typeof intervalCb, 'function');
  intervalCb();
  assert.equal(reconnectCalls, 0);
  assert.equal(closedCount, 0);
  ctx.socket = null;
  intervalCb();
  assert.equal(reconnectCalls, 1);
});

test('Admin telemetry reports accurate heap cap, file counts, bytes, and clean redesigned HTML', async t => {
  const room = `admin-metrics-${crypto.randomUUID().slice(0, 8)}`;
  const session = await httpRequest({ method: 'POST', path: '/api/session' });
  const sessionCookie = session.headers['set-cookie'][0].split(';')[0];
  const client = await connectWs(`/ws?protocol=3&room=${room}`, { Cookie: sessionCookie });
  t.after(() => client.close());
  await client.waitForMessage(m => m.type === 'hello');
  client.sendJson({ type: 'create', text: 'hello world', clientMsgId: 'm1', expiresInMs: 120000 });
  await client.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm1');
  client.sendJson({ type: 'create', text: 'file-inline-payload', isFile: true, clientMsgId: 'm2', expiresInMs: 120000 });
  await client.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm2');

  const login = await httpRequest({ method: 'POST', path: '/admin/login', body: `key=${ADMIN_SECRET}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];

  const metricsRes = await httpRequest({ path: '/admin/metrics', headers: { Cookie: cookie } });
  assert.equal(metricsRes.status, 200);
  const metrics = JSON.parse(metricsRes.body);
  assert.equal(metrics.buildId, '82');
  assert.equal(metrics.memory.heapLimitMB, 450);
  assert.equal(metrics.memory.heapLimitBytes, 450 * 1024 * 1024);
  assert.ok(metrics.memory.heapLimitPercent < 50, `Expected realistic heap percent vs 450MB cap, got ${metrics.memory.heapLimitPercent}`);
  assert.ok(metrics.summary.totalFiles >= 1);
  assert.ok(metrics.summary.totalContentBytes >= 30);
  const roomEntry = metrics.roomList.find(r => r.id === room);
  assert.ok(roomEntry, 'Expected custom room in metrics.roomList');
  assert.equal(roomEntry.msgCount, 2);
  assert.equal(roomEntry.fileCount, 1);
  assert.ok(roomEntry.totalBytes >= 30);
  assert.ok(roomEntry.lastActiveAt > 0);

  const dashRes = await httpRequest({ path: '/admin', headers: { Cookie: cookie } });
  assert.equal(dashRes.status, 200);
  const html = dashRes.body.toString('utf8');
  assert.match(html, /\/admin\.css\?v=82/);
  assert.match(html, /\/admin\.js\?v=82/);
  assert.match(html, /Heap .* \/ 450 MB cap/);
  assert.doesNotMatch(html.replace(/<noscript>[\s\S]*?<\/noscript>/g, ''), /<style>/);
});

test('WebSocket heartbeat ping/pong keeps active sockets alive and evicts silent zombie sockets', async t => {
  const { startShareliNode, httpRequest: nodeHttp } = require('./helpers/cluster');
  const adminSecret = 'heartbeat-test-admin-secret-long';
  const node = await startShareliNode({
    ADMIN_SECRET: adminSecret,
    ATTACHMENT_STORAGE: 'memory',
    WS_PING_IDLE_MS: '80',
    WS_EVICT_IDLE_MS: '200'
  });
  t.after(async () => { await node.stop(); });

  const openRawWs = (roomId, tabId) => new Promise((resolve, reject) => {
    const sock = net.connect(node.port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let resolved = false;
    let buf = Buffer.alloc(0);
    const opcodesSeen = [];
    let closed = false;
    const handle = { sock, opcodesSeen, isClosed: () => closed, close: () => sock.destroy() };
    sock.on('error', (err) => { if (!resolved) reject(err); });
    sock.on('close', () => { closed = true; if (!resolved) reject(new Error('Closed before WS upgrade')); });
    sock.on('connect', () => {
      sock.write(`GET /ws?protocol=3&bootstrap=1&room=${roomId}&tabId=${tabId} HTTP/1.1\r\nHost: 127.0.0.1:${node.port}\r\nOrigin: http://127.0.0.1:${node.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = buf.subarray(0, idx).toString('utf8');
        if (!head.startsWith('HTTP/1.1 101')) {
          reject(new Error(`Unexpected upgrade response: ${head.split('\r\n')[0]}`));
          sock.destroy();
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
      }
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
        if (buf.length < offset + len) break;
        const payload = buf.subarray(offset, offset + len);
        buf = buf.subarray(offset + len);
        opcodesSeen.push({ opcode, payload });
        if (!resolved && opcode === 1) {
          resolved = true;
          resolve(handle);
        }
        if (tabId === 'alive-tab' && opcode === 9) {
          sock.write(encodeWsFrame(payload, { opcode: 10 }));
        }
      }
    });
  });

  const room = 'hb-zombies';
  const zombie = await openRawWs(room, 'zombie-tab');
  const alive = await openRawWs(room, 'alive-tab');
  t.after(() => { zombie.close(); alive.close(); });

  await pause(450);
  assert.ok(alive.opcodesSeen.some(f => f.opcode === 9), 'Expected server to send WebSocket opcode 9 ping frames');
  assert.equal(alive.isClosed(), false, 'Pong-responding client should stay connected');
  assert.equal(zombie.isClosed(), true, 'Silent zombie socket should be evicted after idle timeout');

  const login = await nodeHttp(node.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const m1 = JSON.parse((await nodeHttp(node.port, { path: '/admin/metrics', headers: { Cookie: cookie } })).body);
  assert.ok(m1.traffic.staleClients >= 1, `Expected staleClients >= 1, got ${m1.traffic.staleClients}`);
  assert.equal(m1.summary.totalUsers, 1, 'Expected only the pong-responding user to remain online');
});

test('Private browser joins keep credentials out of URLs and never reflect proof headers', async t => {
  const path = '/ws?protocol=3&bootstrap=1&room=protected-browser-join';
  const auth = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomUUID();
  const join = async (proof, admin = '') => {
    const c = await connectWs(path, { 'Sec-WebSocket-Protocol': `shareli.v3, join.${proof}.${admin}` });
    t.after(() => c.close());
    assert.match(c.upgradeHeaders, /Sec-WebSocket-Protocol: shareli\.v3\r?$/m);
    assert.ok(!c.upgradeHeaders.includes(proof) && !c.upgradeHeaders.includes(token));
    return c;
  };
  const owner = await join(auth, token);
  assert.equal((await owner.waitForMessage(m => m.type === 'hello')).isAdmin, true);
  const guest = await join(auth);
  assert.equal((await guest.waitForMessage(m => m.type === 'hello')).isAdmin, false);
  const denied = await join('a'.repeat(64), token);
  await denied.waitForMessage(m => m.type === 'authRequired');
  assert.ok(!denied.messages.some(m => m.type === 'hello'));
  await assert.rejects(() => connectWs(path, { 'Sec-WebSocket-Protocol': 'shareli.v3, join.invalid' }), /400/);
  assert.doesNotMatch(appSource, /queryParams\.set\(["'](?:auth|adminToken|sessionId|name)["']/);
});

test('Room links exclude imported shares and keep only the correct fragment', () => {
  const source = appSource.slice(appSource.indexOf('function getRoomUrl('), appSource.indexOf('function updateRoomUi('));
  const location = new URL('https://shareli.online/index.html?room=mine&text=private&title=secret&utm_source=test#key=a%2Bb&extra=private');
  const getUrl = vm.runInNewContext('(' + source.trim() + ')', { URL, URLSearchParams, location, currentRoomId: 'mine' });
  assert.equal(getUrl(), 'https://shareli.online/?room=mine#key=a%2Bb');
  assert.equal(getUrl('other'), 'https://shareli.online/?room=other');
  assert.equal(getUrl('public'), 'https://shareli.online/');
});

test('Debounced typing cannot follow the sender into a new room', async () => {
  const source = appSource.slice(appSource.indexOf('async function sendTypingSoon('), appSource.indexOf('let lastRenderedPresenceKey'));
  const sent = [];
  const ctx = { socket: {}, currentRoomId: 'mine', messageInput: { value: 'draft' }, typingTimer: null,
    clearTimeout() {}, setTimeout(fn) { ctx.fire = fn; }, typingPreviewEnabled: () => true,
    lastTypingSentText: '', lastTypingSentTime: 0, encryptText: async value => value, send: value => sent.push(value) };
  const preview = vm.runInNewContext('(' + source.trim() + ')', ctx);
  await preview();
  ctx.currentRoomId = 'public'; ctx.socket = {};
  await ctx.fire();
  assert.deepEqual(sent, []);
  await preview(); await ctx.fire();
  assert.equal(sent.length, 1);
});

test('Local browser bundles enforce same-origin scripts and versioned cache policy', async () => {
  const page = await httpRequest({ path: '/' });
  assert.match(page.headers['content-security-policy'], /script-src 'self';/);
  const html = page.body.toString();
  assert.doesNotMatch(html, /<script[^>]*src="https?:/);
  for (const [, url] of html.matchAll(/(?:src|href)="(\/vendor\/[^"]+)"/g)) {
    const asset = await httpRequest({ path: url, headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(asset.status, 200, url);
    assert.match(asset.headers['cache-control'], /immutable/);
    if (url.includes('.woff2')) assert.equal(asset.headers['content-type'], 'font/woff2');
    else assert.ok(zlib.gunzipSync(asset.body).length > 100);
  }
  assert.equal((await httpRequest({ path: '/vendor/package.json' })).status, 404);
  assert.equal((await httpRequest({ path: '/app.js', headers: { 'Accept-Encoding': 'gzip;q=0' } })).headers['content-encoding'], undefined);
});

test('Private and operational URLs are excluded from indexing and offline storage', async () => {
  for (const path of ['/?room=secret', '/index.html?text=private', '/?shared_target=1', '/api/status', '/admin', '/health', '/ws']) {
    const response = await httpRequest({ path });
    assert.match(response.headers['x-robots-tag'], /noindex/, path);
    assert.match(response.headers['cache-control'], /no-store/, path);
  }
  assert.equal((await httpRequest({path: '/'})).headers['x-robots-tag'], undefined);
});

test('Every public page is in the sitemap with a matching canonical, unique title and valid structured data', async () => {
  const root = path.join(ROOT_DIR, 'public');
  const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  const pages = fs.readdirSync(root, {recursive:true}).filter(file => file.endsWith('.html'));
  assert.equal(urls.length, pages.length);
  const titles = new Set();
  for (const file of pages) {
    const route = file === 'index.html' ? '/' : '/' + file;
    const url = 'https://shareli.online' + route;
    assert.ok(urls.includes(url), file);
    const res = await httpRequest({path: route});
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-robots-tag'], undefined);
    const html = res.body.toString();
    assert.ok(html.includes('rel="canonical" href="' + url + '"'), file);
    assert.ok(html.includes('property="og:url" content="' + url + '"'), file);
    assert.match(html, /<meta name="description" content="[^"]+"/);
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
    assert.ok(title && !titles.has(title), file);
    titles.add(title);
    for (const [,json] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      assert.ok(JSON.parse(json)['@type'], file);
    }
  }
});
