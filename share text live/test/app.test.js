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

function connectWs(reqPath = '/', extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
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
      ...process.env,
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
  assert.match(html, /\/app\.js\?v=69/);
  assert.match(html, /\/styles\.css\?v=69/);
  assert.doesNotMatch(html, /user-scalable=0/);

  const blog = await httpRequest({ path: '/blog' });
  assert.equal(blog.status, 200);

  const traversal = await httpRequest({ path: '/%2e%2e/server.js' });
  assert.ok(traversal.status === 403 || traversal.status === 404);
  assert.doesNotMatch(traversal.body.toString(), /DEVELOPER_ADMIN_SECRET/);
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

  // 2. Spoofed isFile:false (>350KB) must be forced into media pool (isFile:true)
  const room = `mem-${crypto.randomBytes(4).toString('hex')}`;
  const clientA = await connectWs(`/?room=${room}&auth=h1&adminToken=a1`);
  await clientA.waitForMessage(m => m.type === 'hello');
  const clientB = await connectWs(`/?room=${room}&auth=h1`);
  await clientB.waitForMessage(m => m.type === 'hello');

  clientA.sendJson({ type: 'create', text: 'A'.repeat(360000), isFile: false, clientMsgId: 'spoof-1', expiresInMs: 120000 });
  const spoofRes = await clientA.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'spoof-1');
  assert.equal(spoofRes.message.isFile, true, 'Payloads > 350KB must be forced into media pool');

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

test('v69 cache validation and admin-only bandwidth metrics', async () => {
  const asset = await httpRequest({ path: '/app.js?v=69' });
  assert.match(asset.headers['cache-control'], /immutable/);
  const unchanged = await httpRequest({ path: '/app.js?v=69', headers: { 'If-None-Match': asset.headers.etag } });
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
  assert.equal(data.buildId, '69');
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
    showBrowserNotification() {}, renderMessages() {}, renderPinnedMessage() {}, stopAudioPlayer() {},
    syncPinnedPayload() {}, clearTimeout, setTimeout, debouncedRenderMessages() {},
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
  const handlers = new Map(); let fetches = 0; const writes = [];
  const cache = {
    async match(key) { return String(key.url || key).includes('app.js') ? new Response('cached bundle') : undefined; },
    async put(key) { writes.push(key); }
  };
  const ctx = {
    self: { addEventListener(type, fn) { handlers.set(type, fn); }, location: { origin: 'https://shareli.test', hostname: 'shareli.test' } },
    caches: { async open() { return cache; } }, URL, Response,
    async fetch() { fetches++; return { ok: true, type: 'basic', headers: new Headers({ 'Cache-Control': 'no-store' }), clone() { return this; } }; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT_DIR, 'public/sw.js'), 'utf8'), ctx);
  const handler = handlers.get('fetch');
  function event(path) {
    return { request: new Request('https://shareli.test' + path), result: null, pending: [], respondWith(value) { this.result = value; }, waitUntil(value) { this.pending.push(value); } };
  }
  for (const path of ['/admin', '/admin/metrics', '/admin/login', '/health', '/ping', '/api/test']) {
    const e = event(path); handler(e); assert.equal(e.result, null, path + ' must bypass SW');
  }
  const core = event('/app.js?v=69'); handler(core);
  assert.equal(await (await core.result).text(), 'cached bundle');
  assert.equal(fetches, 0);
  const shell = event('/?room=private-room'); handler(shell); await shell.result; await Promise.all(shell.pending);
  assert.deepEqual(writes, ['/']);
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
