const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(__dirname, '..');

const { createRespClient, parseRedisUrl } = require('../lib/resp-client');
const { createClusterState, detectClusterUrl } = require('../lib/cluster-state');
const { createR2Store } = require('../lib/r2-store');

function encodeResp(value) {
  if (value === null || value === undefined) return Buffer.from('$-1\r\n');
  if (value instanceof Error) return Buffer.from(`-ERR ${value.message}\r\n`);
  if (typeof value === 'number') return Buffer.from(`:${Math.trunc(value)}\r\n`);
  if (Array.isArray(value)) {
    const parts = [Buffer.from(`*${value.length}\r\n`)];
    for (const item of value) parts.push(encodeResp(item));
    return Buffer.concat(parts);
  }
  const buf = Buffer.from(String(value), 'utf8');
  return Buffer.concat([Buffer.from(`$${buf.length}\r\n`), buf, Buffer.from('\r\n')]);
}

function tryParseCommand(buf) {
  if (buf.length === 0) return null;
  if (buf[0] !== 42) {
    const end = buf.indexOf('\r\n');
    if (end === -1) return null;
    const args = buf.subarray(0, end).toString('utf8').trim().split(/\s+/).filter(Boolean);
    return { args, consumed: end + 2 };
  }
  let pos = 1;
  const lineEnd = buf.indexOf('\r\n', pos);
  if (lineEnd === -1) return null;
  const count = Number(buf.subarray(pos, lineEnd).toString('utf8'));
  pos = lineEnd + 2;
  const args = [];
  for (let i = 0; i < count; i++) {
    if (pos >= buf.length || buf[pos] !== 36) return null;
    const lenEnd = buf.indexOf('\r\n', pos + 1);
    if (lenEnd === -1) return null;
    const len = Number(buf.subarray(pos + 1, lenEnd).toString('utf8'));
    pos = lenEnd + 2;
    if (buf.length < pos + len + 2) return null;
    args.push(buf.subarray(pos, pos + len).toString('utf8'));
    pos += len + 2;
  }
  return { args, consumed: pos };
}

/** Minimal in-process RESP2 server supporting commands + Pub/Sub for Valkey/Redis cluster tests. */
async function startMockRespServer() {
  const kv = new Map();
  const hashes = new Map();
  const expiries = new Map();
  const channels = new Map();
  const sockets = new Set();

  const pruneIfExpired = key => {
    const exp = expiries.get(key);
    if (exp && Date.now() >= exp) {
      kv.delete(key);
      hashes.delete(key);
      expiries.delete(key);
    }
  };

  const server = net.createServer(socket => {
    sockets.add(socket);
    const subscribed = new Set();
    let buffer = Buffer.alloc(0);

    socket.on('close', () => {
      sockets.delete(socket);
      for (const ch of subscribed) {
        const set = channels.get(ch);
        if (set) {
          set.delete(socket);
          if (set.size === 0) channels.delete(ch);
        }
      }
    });

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        const parsed = tryParseCommand(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.consumed);
        const [rawCmd, ...args] = parsed.args;
        if (!rawCmd) continue;
        const cmd = rawCmd.toUpperCase();

        if (cmd === 'PING') {
          socket.write(Buffer.from('+PONG\r\n'));
        } else if (cmd === 'AUTH' || cmd === 'SELECT') {
          socket.write(Buffer.from('+OK\r\n'));
        } else if (cmd === 'SUBSCRIBE') {
          for (const ch of args) {
            subscribed.add(ch);
            if (!channels.has(ch)) channels.set(ch, new Set());
            channels.get(ch).add(socket);
            socket.write(encodeResp(['subscribe', ch, subscribed.size]));
          }
        } else if (cmd === 'UNSUBSCRIBE') {
          const list = args.length ? args : Array.from(subscribed);
          for (const ch of list) {
            subscribed.delete(ch);
            channels.get(ch)?.delete(socket);
            socket.write(encodeResp(['unsubscribe', ch, subscribed.size]));
          }
        } else if (cmd === 'PUBLISH') {
          const [ch, msg] = args;
          const subs = channels.get(ch);
          let delivered = 0;
          if (subs) {
            const push = encodeResp(['message', ch, msg]);
            for (const sub of subs) {
              if (!sub.destroyed) { sub.write(push); delivered++; }
            }
          }
          socket.write(encodeResp(delivered));
        } else if (cmd === 'GET') {
          const key = args[0];
          pruneIfExpired(key);
          socket.write(encodeResp(kv.has(key) ? kv.get(key) : null));
        } else if (cmd === 'SET') {
          const key = args[0];
          const val = args[1];
          pruneIfExpired(key);
          let nx = false;
          let ttlMs = null;
          for (let i = 2; i < args.length; i++) {
            const flag = String(args[i]).toUpperCase();
            if (flag === 'NX') nx = true;
            else if (flag === 'EX') ttlMs = Number(args[++i]) * 1000;
            else if (flag === 'PX') ttlMs = Number(args[++i]);
          }
          if (nx && (kv.has(key) || hashes.has(key))) {
            socket.write(encodeResp(null));
          } else {
            kv.set(key, val);
            if (ttlMs && ttlMs > 0) expiries.set(key, Date.now() + ttlMs);
            else expiries.delete(key);
            socket.write(Buffer.from('+OK\r\n'));
          }
        } else if (cmd === 'DEL') {
          let removed = 0;
          for (const key of args) {
            pruneIfExpired(key);
            const existed = kv.delete(key) || hashes.delete(key);
            expiries.delete(key);
            if (existed) removed++;
          }
          socket.write(encodeResp(removed));
        } else if (cmd === 'EXPIRE') {
          const [key, sec] = args;
          pruneIfExpired(key);
          if (kv.has(key) || hashes.has(key)) {
            expiries.set(key, Date.now() + Number(sec) * 1000);
            socket.write(encodeResp(1));
          } else {
            socket.write(encodeResp(0));
          }
        } else if (cmd === 'HGET') {
          const [key, field] = args;
          pruneIfExpired(key);
          const map = hashes.get(key);
          socket.write(encodeResp(map && map.has(field) ? map.get(field) : null));
        } else if (cmd === 'HSET') {
          const [key, ...pairs] = args;
          pruneIfExpired(key);
          if (!hashes.has(key)) hashes.set(key, new Map());
          const map = hashes.get(key);
          let added = 0;
          for (let i = 0; i < pairs.length; i += 2) {
            if (!map.has(pairs[i])) added++;
            map.set(pairs[i], pairs[i + 1]);
          }
          socket.write(encodeResp(added));
        } else if (cmd === 'HDEL') {
          const [key, ...fields] = args;
          pruneIfExpired(key);
          const map = hashes.get(key);
          let removed = 0;
          if (map) {
            for (const f of fields) {
              if (map.delete(f)) removed++;
            }
          }
          socket.write(encodeResp(removed));
        } else if (cmd === 'HGETALL') {
          const key = args[0];
          pruneIfExpired(key);
          const map = hashes.get(key);
          const flat = [];
          if (map) {
            for (const [k, v] of map.entries()) flat.push(k, v);
          }
          socket.write(encodeResp(flat));
        } else if (cmd === 'EVAL') {
          const [, numKeys, key, token] = args;
          if (Number(numKeys) === 1) {
            pruneIfExpired(key);
            if (kv.get(key) === token) {
              kv.delete(key);
              expiries.delete(key);
              socket.write(encodeResp(1));
            } else {
              socket.write(encodeResp(0));
            }
          } else {
            socket.write(encodeResp(0));
          }
        } else {
          socket.write(encodeResp(new Error(`unknown command '${cmd}'`)));
        }
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `valkey://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

function encodeWsFrame(payload, { opcode = 1, fin = true, masked = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (data.length < 126) header = Buffer.from([firstByte, maskBit | data.length]);
  else if (data.length < 65536) { header = Buffer.alloc(4); header[0] = firstByte; header[1] = maskBit | 126; header.writeUInt16BE(data.length, 2); }
  else { header = Buffer.alloc(10); header[0] = firstByte; header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(data.length), 2); }
  if (!masked) return Buffer.concat([header, data]);
  const mask = crypto.randomBytes(4);
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, out]);
}

function decodeWsFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(offset); offset += 2; }
  else if (len === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(offset)); offset += 8; }
  if (buf.length < offset + len) return null;
  return { fin, opcode, payload: buf.subarray(offset, offset + len), consumed: offset + len };
}

function connectWs(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const headerLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}`);
      socket.write([
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...headerLines,
        '', ''
      ].join('\r\n'));
    });

    let handshakeDone = false;
    let closed = false;
    let raw = Buffer.alloc(0);
    const messages = [];
    const waiters = [];
    let responseHeaders = '';

    const notify = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const hit = messages.find(w.pred);
        if (hit) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(hit); }
      }
    };

    socket.on('data', chunk => {
      raw = Buffer.concat([raw, chunk]);
      if (!handshakeDone) {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        responseHeaders = raw.subarray(0, idx).toString('utf8');
        raw = raw.subarray(idx + 4);
        if (!responseHeaders.startsWith('HTTP/1.1 101')) {
          socket.destroy();
          reject(new Error(`Rejected: ${responseHeaders.split('\r\n')[0]}`));
          return;
        }
        handshakeDone = true;
        resolve(client);
      }
      while (raw.length > 0) {
        const frame = decodeWsFrame(raw);
        if (!frame) break;
        raw = raw.subarray(frame.consumed);
        if (frame.opcode === 9) socket.write(encodeWsFrame(frame.payload, { opcode: 10 }));
        if (frame.opcode === 8) closed = true;
        if (frame.opcode === 1) {
          try { messages.push(JSON.parse(frame.payload.toString('utf8'))); } catch {}
        }
        notify();
      }
    });
    socket.on('close', () => { closed = true; });
    socket.on('error', err => { if (!handshakeDone) reject(err); });

    const client = {
      messages,
      getSetCookie: () => {
        const match = responseHeaders.match(/^Set-Cookie:\s*(.+)$/im);
        return match ? match[1].split(';')[0] : null;
      },
      isClosed: () => closed,
      sendJson: obj => socket.write(encodeWsFrame(JSON.stringify(obj))),
      waitForMessage: (pred, timeoutMs = 6000) => {
        const hit = messages.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex(w => w.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rej(new Error('Timed out waiting for WS message'));
          }, timeoutMs);
          waiters.push({ timer, pred, resolve: res });
        });
      },
      waitForClose: (timeoutMs = 5000) => new Promise((res, rej) => {
        if (closed) return res();
        const t = setTimeout(() => rej(new Error('Timed out waiting for socket close')), timeoutMs);
        socket.once('close', () => { clearTimeout(t); res(); });
      }),
      close: () => { try { socket.write(encodeWsFrame('', { opcode: 8 })); } catch {} socket.destroy(); }
    };
  });
}

function httpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), ...headers } : headers
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function startShareliNode(extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(ROOT_DIR, 'server.js')], {
    cwd: ROOT_DIR,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timeout. Logs: ${logs}`)), 10000);
    child.stdout.on('data', d => {
      logs += d.toString();
      const m = logs.match(/running on port (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', d => { logs += d.toString(); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). Logs: ${logs}`));
    });
  });

  return {
    port,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  };
}

test('detectClusterUrl and parseRedisUrl handle TLS rediss URLs with default ACL username', () => {
  const sqlUrl = ['postgres://', 'u', ':', 'p', '@db/app'].join('');
  const tlsUrl = ['rediss://', 'default', ':', 'p', '@host.invalid:6380'].join('');
  const customTlsUrl = ['rediss://', 'default', ':', 'sample%21', '@cache.example.invalid:6379'].join('');
  assert.equal(detectClusterUrl({ DATABASE_URL: sqlUrl }), '');
  assert.equal(detectClusterUrl({ DATABASE_URL: tlsUrl }), tlsUrl);
  assert.equal(detectClusterUrl({ VALKEY_URL: 'valkey://v:6379', REDIS_URL: 'redis://r:6379' }), 'valkey://v:6379');
  assert.deepEqual(parseRedisUrl(customTlsUrl), {
    host: 'cache.example.invalid',
    port: 6379,
    useTls: true,
    username: 'default',
    password: 'sample!',
    db: 0
  });
});

test('RESP2 client and cross-node R2 ticket/tombstone store synchronize across nodes', async t => {
  const resp = await startMockRespServer();
  t.after(() => resp.close());

  const clusterA = createClusterState({ VALKEY_URL: resp.url, SHARELI_CLUSTER_PREFIX: 'test-r2:' });
  const clusterB = createClusterState({ VALKEY_URL: resp.url, SHARELI_CLUSTER_PREFIX: 'test-r2:' });
  const direct = createRespClient(resp.url);
  t.after(async () => {
    await clusterA.close();
    await clusterB.close();
    await direct.close();
  });

  const received = [];
  const unsub = await clusterB.subscribe(ev => received.push(ev));
  await clusterA.publish({ type: 'ping', seq: 1 });
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(received, [{ type: 'ping', seq: 1 }]);
  unsub();

  let now = 1000000;
  const objects = new Map();
  let deleteCalls = 0;
  const fetcher = async (url, opts = {}) => {
    const key = new URL(url).pathname.replace(/^\/+/, '');
    if (opts.method === 'HEAD') {
      const len = objects.get(key);
      return { ok: len !== undefined, status: len !== undefined ? 200 : 404, headers: { get: h => h.toLowerCase() === 'content-length' ? String(len) : null } };
    }
    if (opts.method === 'DELETE') {
      deleteCalls++;
      objects.delete(key);
      return { ok: true, status: 204 };
    }
    throw new Error('Unexpected fetch');
  };

  const env = { ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'bucket', R2_ACCESS_KEY_ID: 'k'.repeat(32), R2_SECRET_ACCESS_KEY: 's'.repeat(64) };
  const r2A = createR2Store(env, { fetch: fetcher, cluster: clusterA, now: () => now });
  const r2B = createR2Store(env, { fetch: fetcher, cluster: clusterB, now: () => now });

  // Upload prepared on Node A, verified/committed on Node B, downloaded on Node A
  const ticket = await r2A.prepare('user-1', 'room-z', 128);
  const ticketKey = decodeURIComponent(new URL(ticket.url).pathname.slice('/bucket/'.length));
  objects.set(`bucket/${ticketKey}`, 128);

  const verified = await r2B.verify(ticket.token, 'user-1', 'room-z');
  await r2B.commit(verified, now + 60000);
  const dl = await r2A.download(verified, now + 60000);
  assert.ok(dl.url.includes(encodeURIComponent(verified.key).replace(/%2F/g, '/')));

  // Deleted on Node B, swept cleanly after upload window expires
  await r2B.markDeleted(verified);
  now += 130000;
  await r2B.sweep();
  assert.equal(deleteCalls, 1);
  assert.equal(objects.size, 0);
});

test('Two server processes sharing Valkey sync messages, auth, mutes, evictions and 2-node routing check', async t => {
  const resp = await startMockRespServer();
  t.after(() => resp.close());

  const adminSecret = 'cluster-admin-test-' + 'a'.repeat(24);
  // Deliberately omit SESSION_SECRET so auto-shared cluster session secret is also tested.
  const nodeA = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret });
  const nodeB = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret });
  t.after(async () => {
    await nodeA.stop();
    await nodeB.stop();
  });

  // 1. Signed session cookie issued on Node A works seamlessly on Node B
  const sRes = await httpRequest(nodeA.port, { method: 'POST', path: '/api/session', headers: { Origin: `http://127.0.0.1:${nodeA.port}`, Host: `127.0.0.1:${nodeA.port}` } });
  assert.equal(sRes.status, 204);
  const sessionCookie = sRes.headers['set-cookie'][0].split(';')[0];

  const room = `cluster-room-${crypto.randomUUID()}`;
  const auth = crypto.randomBytes(24).toString('hex');
  const adminToken = crypto.randomBytes(24).toString('hex');

  const c1 = await connectWs(nodeA.port, `/ws?protocol=3&room=${room}&auth=${auth}&adminToken=${adminToken}&sessionId=user-one&tabId=t1`, { Cookie: sessionCookie });
  t.after(() => c1.close());
  const h1 = await c1.waitForMessage(m => m.type === 'hello');

  const c2 = await connectWs(nodeB.port, `/ws?protocol=3&bootstrap=1&room=${room}&auth=${auth}&sessionId=user-two&tabId=t2`);
  t.after(() => c2.close());
  const h2 = await c2.waitForMessage(m => m.type === 'hello');
  const c2Cookie = c2.getSetCookie();
  assert.ok(c2Cookie, 'Bootstrap cookie should be returned on WebSocket 101');
  assert.notEqual(h1.instanceId, h2.instanceId);

  // Presence reaches 2 on both nodes
  await c1.waitForMessage(m => m.type === 'presence' && m.count === 2);
  await c2.waitForMessage(m => m.type === 'presence' && m.count === 2);

  // Cross-node typing preview
  c1.sendJson({ type: 'typing', text: 'hello from node A' });
  const typingOnB = await c2.waitForMessage(m => m.type === 'typing' && m.drafts.length === 1);
  assert.equal(typingOnB.drafts[0].text, 'hello from node A');

  // Cross-node create -> messageAck on Node A + newMessage on Node B + edit + pin + seen + delete
  c1.sendJson({ type: 'create', clientMsgId: 'm1', text: 'msg-one', isFile: false, expiresInMs: 60000 });
  const ack = await c1.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'm1');
  const onB = await c2.waitForMessage(m => m.type === 'newMessage' && m.clientMsgId === 'm1');
  assert.equal(onB.message.id, ack.message.id);

  c1.sendJson({ type: 'update', id: ack.message.id, text: 'msg-one-edited' });
  const updOnB = await c2.waitForMessage(m => m.type === 'updateMessage' && m.message.id === ack.message.id);
  assert.equal(updOnB.message.text, 'msg-one-edited');

  c1.sendJson({ type: 'pin', id: ack.message.id });
  const pinOnB = await c2.waitForMessage(m => m.type === 'pinMessage' && m.pinnedMessageIds.includes(ack.message.id));
  assert.equal(pinOnB.pinnedMessageId, ack.message.id);

  c2.sendJson({ type: 'seen', id: ack.message.id });
  const seenOnA = await c1.waitForMessage(m => m.type === 'messagesSeen' && m.updates.some(u => u.id === ack.message.id && u.seenCount === 2));
  assert.ok(seenOnA);

  // Late joiner connecting to Node B receives synced history
  const c3 = await connectWs(nodeB.port, `/ws?protocol=3&bootstrap=1&room=${room}&auth=${auth}&sessionId=user-three&tabId=t3`);
  t.after(() => c3.close());
  await c3.waitForMessage(m => m.type === 'hello');
  c3.sendJson({ type: 'sync', known: [] });
  const hist = await c3.waitForMessage(m => m.type === 'history' && m.message.id === ack.message.id);
  assert.equal(hist.message.text, 'msg-one-edited');
  await c3.waitForMessage(m => m.type === 'syncComplete');

  // Wrong password rejected on Node B
  const badAuth = await connectWs(nodeB.port, `/ws?protocol=3&bootstrap=1&room=${room}&auth=wrongpass&tabId=bad`);
  t.after(() => badAuth.close());
  await badAuth.waitForMessage(m => m.type === 'authRequired');

  // Cross-node same-tab reconnect eviction: reconnect c1's session+tab onto Node B -> old Node A socket closes cleanly
  const c1Reconnect = await connectWs(nodeB.port, `/ws?protocol=3&room=${room}&auth=${auth}&adminToken=${adminToken}&sessionId=user-one&tabId=t1`, { Cookie: sessionCookie });
  t.after(() => c1Reconnect.close());
  const h1r = await c1Reconnect.waitForMessage(m => m.type === 'hello');
  assert.equal(h1r.clientId, h1.clientId);
  await c1.waitForClose();

  // Cross-node admin report + mute propagation (report on Node A / B, resolve+mute via Node B HTTP admin -> Node B/A socket receives mute)
  c2.sendJson({ type: 'report', id: ack.message.id, reason: 'spam' });
  await c2.waitForMessage(m => m.type === 'reportResult' && m.ok);

  const login = await httpRequest(nodeB.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const adminCookie = login.headers['set-cookie'][0].split(';')[0];
  const dash = await httpRequest(nodeB.port, { path: '/admin', headers: { Cookie: adminCookie } });
  const csrf = dash.body.match(/name="csrf" value="([a-f0-9]+)"/)[1];
  const reportId = dash.body.match(/name="report" value="([a-f0-9-]+)"/)[1];
  assert.match(dash.body, /Cluster: Valkey\/Redis/);

  const muteRes = await httpRequest(nodeB.port, { method: 'POST', path: '/admin/action', headers: { Cookie: adminCookie }, body: new URLSearchParams({ csrf, action: 'muteReportedUser', report: reportId }).toString() });
  assert.equal(muteRes.status, 302);
  await c1Reconnect.waitForMessage(m => m.type === 'muted');

  // Reconnect muted user onto Node A -> mute persists across reconnect + cross-node!
  const c1OnA = await connectWs(nodeA.port, `/ws?protocol=3&room=${room}&auth=${auth}&sessionId=user-one&tabId=t1`, { Cookie: sessionCookie });
  t.after(() => c1OnA.close());
  const hMute = await c1OnA.waitForMessage(m => m.type === 'hello');
  assert.ok(hMute.mutedUntil > Date.now());
  c1OnA.sendJson({ type: 'create', clientMsgId: 'blocked', text: 'should-fail', isFile: false, expiresInMs: 60000 });
  await c1OnA.waitForMessage(m => m.type === 'muted');

  c1OnA.close();
  c2.close();
  c3.close();
  c1Reconnect.close();

  // 2. Round-robin TCP proxy reproducing 2-node load balancing -> verify scripts/check-routing.js passes!
  let nextTarget = 0;
  const proxySockets = new Set();
  const proxy = net.createServer(clientSock => {
    const targetPort = nextTarget++ % 2 === 0 ? nodeA.port : nodeB.port;
    const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort });
    proxySockets.add(clientSock);
    proxySockets.add(upstream);
    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
    const cleanup = () => {
      proxySockets.delete(clientSock);
      proxySockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSock.on('close', cleanup);
    upstream.on('close', cleanup);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of proxySockets) s.destroy();
    await new Promise(resolve => proxy.close(resolve));
  });
  const proxyPort = proxy.address().port;

  const { stdout } = await execFileAsync(process.execPath, [path.join(ROOT_DIR, 'scripts/check-routing.js'), `http://127.0.0.1:${proxyPort}`, '8', '2'], { cwd: ROOT_DIR });
  assert.match(stdout, /PASS: All 2 rounds \(8 concurrent clients \+ reconnect\) synchronized cleanly across 2 instance\(s\)\./);
  assert.match(stdout, /"multiNodeSynced":true/);
});
