// Verifies room delivery, presence consistency and reconnect recovery across single or clustered nodes.
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');

const target = new URL(process.argv[2] || 'http://localhost:3000');
if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
  throw new Error('Use an HTTP(S) origin without credentials');
}
const CLIENT_COUNT = Number(process.argv[3] || 8);
const ROUNDS = Number(process.argv[4] || 3);
if (!Number.isInteger(CLIENT_COUNT) || CLIENT_COUNT < 2 || CLIENT_COUNT > 20) throw new Error('Client count must be 2..20');
if (!Number.isInteger(ROUNDS) || ROUNDS < 1 || ROUNDS > 10) throw new Error('Rounds must be 1..10');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function encodeFrame(payload, { opcode = 1, fin = true, masked = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  let header;
  if (data.length < 126) header = Buffer.from([firstByte, maskBit | data.length]);
  else if (data.length < 65536) { header = Buffer.allocUnsafe(4); header[0] = firstByte; header[1] = maskBit | 126; header.writeUInt16BE(data.length, 2); }
  else { header = Buffer.allocUnsafe(10); header[0] = firstByte; header[1] = maskBit | 127; header.writeUInt32BE(Math.floor(data.length / 2 ** 32), 2); header.writeUInt32BE(data.length >>> 0, 6); }
  if (!masked) return Buffer.concat([header, data]);
  const mask = crypto.randomBytes(4);
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, out]);
}

function decodeServerFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(offset); offset += 2; }
  else if (len === 127) { if (buf.length < 10) return null; len = buf.readUInt32BE(offset) * 2 ** 32 + buf.readUInt32BE(offset + 4); offset += 8; }
  if (buf.length < offset + len) return null;
  return { fin, opcode, payload: buf.subarray(offset, offset + len), consumed: offset + len };
}

function connectWs(reqPath, proof) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const port = target.port ? Number(target.port) : (target.protocol === 'https:' ? 443 : 80);
    const onConnect = () => {
      socket.write([
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Protocol: shareli.v3, join.${proof}.`,
        `Origin: ${target.origin}`,
        '', ''
      ].join('\r\n'));
    };
    const socket = target.protocol === 'https:'
      ? tls.connect({ host: target.hostname, port, servername: target.hostname }, onConnect)
      : net.createConnection({ host: target.hostname, port }, onConnect);
    socket.setTimeout(20000, () => { socket.destroy(); reject(new Error('TLS/WS connection timeout')); });

    let handshakeDone = false, closed = false, raw = Buffer.alloc(0);
    const messages = [], waiters = [];
    const notify = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.check()) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(w.result()); }
      }
    };
    socket.on('data', chunk => {
      raw = Buffer.concat([raw, chunk]);
      if (!handshakeDone) {
        const idx = raw.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = raw.subarray(0, idx).toString('utf8');
        raw = raw.subarray(idx + 4);
        if (!head.startsWith('HTTP/1.1 101')) { socket.destroy(); reject(new Error(`Upgrade rejected: ${head.split('\r\n')[0]}`)); return; }
        if (!/^Sec-WebSocket-Protocol: shareli\.v3\r?$/im.test(head)) {
          socket.destroy();
          reject(new Error('Private room protocol missing. Verify the backend build and proxy headers.'));
          return;
        }
        handshakeDone = true;
        socket.setTimeout(0);
        resolve(client);
      }
      while (raw.length > 0) {
        const frame = decodeServerFrame(raw);
        if (!frame) break;
        raw = raw.subarray(frame.consumed);
        if (frame.opcode === 9) socket.write(encodeFrame(frame.payload, { opcode: 10 }));
        if (frame.opcode === 8) closed = true;
        if (frame.opcode === 1) {
          try { messages.push(JSON.parse(frame.payload.toString('utf8'))); } catch {}
        }
        notify();
      }
    });
    socket.on('close', () => { closed = true; notify(); });
    socket.on('error', err => { if (!handshakeDone) reject(err); });
    const client = {
      messages,
      isClosed: () => closed,
      sendJson: obj => socket.write(encodeFrame(JSON.stringify(obj))),
      waitFor: (pred, timeoutMs = 20000) => {
        const hit = messages.find(pred);
        if (hit) return Promise.resolve(hit);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex(w => w.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rej(new Error('Timed out waiting for WS message'));
          }, timeoutMs);
          let found = null;
          waiters.push({ timer, check: () => Boolean(found = messages.find(pred)), result: () => found, resolve: res });
        });
      },
      close: () => { try { socket.write(encodeFrame('', { opcode: 8 })); } catch {} socket.destroy(); }
    };
  });
}

async function runRound(round) {
  const room = `routing-check-${crypto.randomUUID()}`;
  const auth = crypto.randomBytes(32).toString('hex');
  const clients = [];
  const markerIds = [];
  let reconnected = null;
  try {
    for (let i = 0; i < CLIENT_COUNT; i++) {
      const qs = new URLSearchParams({ protocol: '3', bootstrap: '1', files: 'r2-v1', room, tabId: `probe-${i}` });
      const client = await connectWs(`/ws?${qs}`, auth);
      clients.push(client);
      await client.waitFor(m => m.type === 'hello');
      client.sendJson({ type: 'sync', known: [] });
      await client.waitFor(m => m.type === 'syncComplete');
    }
    await pause(600);
    const hellos = clients.map(c => c.messages.find(m => m.type === 'hello'));
    const instanceIds = [...new Set(hellos.map(h => h.instanceId || 'unknown'))];
    const presence = clients.map(c => c.messages.filter(m => m.type === 'presence').at(-1)?.count ?? 0);

    for (let i = 0; i < clients.length; i++) {
      const id = crypto.randomUUID();
      markerIds.push(id);
      clients[i].sendJson({ type: 'create', clientMsgId: id, text: `synthetic-routing-${id}`, isFile: false, expiresInMs: 60000 });
      await pause(120);
    }
    await pause(3000);

    const received = clients.map(c => markerIds.filter(id => c.messages.some(m => m.message?.clientMsgId === id)).length);
    const closed = clients.map(c => c.isClosed());

    // Reconnect client 0 and verify history recovery on the room.
    clients[0].close();
    await pause(200);
    const rQs = new URLSearchParams({ protocol: '3', bootstrap: '1', files: 'r2-v1', room, tabId: 'probe-reconnect' });
    reconnected = await connectWs(`/ws?${rQs}`, auth);
    const reconHello = await reconnected.waitFor(m => m.type === 'hello');
    reconnected.sendJson({ type: 'sync', known: [] });
    const sync = await reconnected.waitFor(m => m.type === 'syncComplete');
    const recoveredCount = Array.isArray(sync.ids) ? sync.ids.length : 0;

    const pass = received.every(n => n === CLIENT_COUNT) &&
      presence.every(n => n === CLIENT_COUNT) &&
      closed.every(v => !v) &&
      recoveredCount === CLIENT_COUNT;

    return {
      round,
      pass,
      instanceIds,
      reconnectInstanceId: reconHello.instanceId || 'unknown',
      multiNodeSynced: pass && instanceIds.length > 1,
      presence,
      received,
      recoveredCount
    };
  } finally {
    const cleaner = reconnected && !reconnected.isClosed() ? [reconnected, ...clients] : clients;
    for (const c of cleaner) {
      if (c.isClosed()) continue;
      for (const ack of c.messages.filter(m => m.type === 'messageAck' && markerIds.includes(m.message?.clientMsgId))) {
        c.sendJson({ type: 'delete', id: ack.message.id });
      }
    }
    await pause(300);
    reconnected?.close();
    clients.forEach(c => c.close());
  }
}

(async () => {
  const deadline = setTimeout(() => { console.error('FAIL: routing check timed out'); process.exit(1); }, 180000);
  try {
    let allPassed = true;
    const seenInstances = new Set();
    for (let r = 1; r <= ROUNDS; r++) {
      const result = await runRound(r);
      for (const id of result.instanceIds) seenInstances.add(id);
      if (result.reconnectInstanceId) seenInstances.add(result.reconnectInstanceId);
      if (!result.pass) allPassed = false;
      console.log(JSON.stringify(result));
    }
    if (!allPassed) {
      console.error('FAIL: Room delivery missed messages or presence counts across processes. Configure VALKEY_URL/REDIS_URL for shared sync or run a single instance.');
      process.exitCode = 1;
    } else {
      console.log(`PASS: All ${ROUNDS} rounds (${CLIENT_COUNT} concurrent clients + reconnect) synchronized cleanly across ${seenInstances.size} instance(s).`);
    }
  } finally {
    clearTimeout(deadline);
  }
})().catch(error => { console.error(`FAIL: ${error.message}`); process.exitCode = 1; });
