const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const ROOT_DIR = path.resolve(__dirname, '../..');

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
async function startMockRespServer({ onCommand = null } = {}) {
  const kv = new Map();
  const hashes = new Map();
  const sets = new Map();
  const lists = new Map();
  const expiries = new Map();
  const channels = new Map();
  const sockets = new Set();

  const pruneIfExpired = key => {
    const exp = expiries.get(key);
    if (exp && Date.now() >= exp) {
      kv.delete(key);
      hashes.delete(key);
      sets.delete(key);
      lists.delete(key);
      expiries.delete(key);
    }
  };

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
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

        if (onCommand?.({ cmd, args, socket, kv, hashes, expiries, channels })) continue;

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
            const existed = kv.delete(key) || hashes.delete(key) || sets.delete(key) || lists.delete(key);
            expiries.delete(key);
            if (existed) removed++;
          }
          socket.write(encodeResp(removed));
        } else if (cmd === 'EXISTS') {
          let count = 0;
          for (const key of args) {
            pruneIfExpired(key);
            if (kv.has(key) || hashes.has(key) || sets.has(key) || lists.has(key)) count++;
          }
          socket.write(encodeResp(count));
        } else if (cmd === 'EXPIRE') {
          const [key, sec] = args;
          pruneIfExpired(key);
          if (kv.has(key) || hashes.has(key) || sets.has(key) || lists.has(key)) {
            expiries.set(key, Date.now() + Number(sec) * 1000);
            socket.write(encodeResp(1));
          } else {
            socket.write(encodeResp(0));
          }
        } else if (cmd === 'SADD') {
          const [key, ...members] = args;
          pruneIfExpired(key);
          if (!sets.has(key)) sets.set(key, new Set());
          const set = sets.get(key);
          let added = 0;
          for (const m of members) {
            if (!set.has(m)) { set.add(m); added++; }
          }
          socket.write(encodeResp(added));
        } else if (cmd === 'SCARD') {
          const key = args[0];
          pruneIfExpired(key);
          socket.write(encodeResp(sets.get(key)?.size || 0));
        } else if (cmd === 'LPUSH') {
          const [key, ...values] = args;
          pruneIfExpired(key);
          if (!lists.has(key)) lists.set(key, []);
          const list = lists.get(key);
          for (const v of values) list.unshift(v);
          socket.write(encodeResp(list.length));
        } else if (cmd === 'LTRIM') {
          const [key, startRaw, stopRaw] = args;
          pruneIfExpired(key);
          const list = lists.get(key);
          if (list) {
            const len = list.length;
            let start = Number(startRaw);
            let stop = Number(stopRaw);
            if (start < 0) start = Math.max(0, len + start);
            if (stop < 0) stop = len + stop;
            lists.set(key, start > stop ? [] : list.slice(start, stop + 1));
          }
          socket.write(Buffer.from('+OK\r\n'));
        } else if (cmd === 'LRANGE') {
          const [key, startRaw, stopRaw] = args;
          pruneIfExpired(key);
          const list = lists.get(key) || [];
          const len = list.length;
          let start = Number(startRaw);
          let stop = Number(stopRaw);
          if (start < 0) start = Math.max(0, len + start);
          if (stop < 0) stop = len + stop;
          socket.write(encodeResp(start > stop ? [] : list.slice(start, stop + 1)));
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
        } else if (cmd === 'HLEN') {
          const key = args[0];
          pruneIfExpired(key);
          socket.write(encodeResp(hashes.get(key)?.size || 0));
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
          const [script, count, ...rest] = args;
          const keys = rest.slice(0, Number(count));
          const argv = rest.slice(Number(count));
          const applyRoomMutation = () => {
            const uploads = JSON.parse(argv[8]);
            const valid = uploads.every((record, index) => {
              pruneIfExpired(keys[7 + index]);
              const raw = kv.get(keys[7 + index]);
              if (!raw) return false;
              const ticket = JSON.parse(raw);
              return !ticket.committed && ticket.expiresAt > Date.now() && ticket.key === record.key &&
                ticket.owner === record.owner && ticket.room === argv[4];
            });
            if (!valid) return -1;
            if (!hashes.has(keys[2])) hashes.set(keys[2], new Map());
            let typingCleared = 0;
            if (argv[6] === 'delete') {
              for (const key of [keys[1], keys[5], keys[6]]) { kv.delete(key); hashes.delete(key); expiries.delete(key); }
              hashes.get(keys[2]).delete(argv[4]);
            } else {
              kv.set(keys[1], argv[1]); expiries.set(keys[1], Date.now() + Number(argv[2]) * 1000);
              hashes.get(keys[2]).set(argv[4], argv[3]);
              if (argv[10] && hashes.get(keys[5])?.delete(argv[10])) typingCleared = 1;
            }
            kv.set(keys[3], argv[5]); expiries.set(keys[3], Date.now() + Number(argv[2]) * 1000);
            if (!hashes.has(keys[4])) hashes.set(keys[4], new Map());
            const objects = hashes.get(keys[4]);
            for (const objectKey of JSON.parse(argv[7])) {
              if (objects.has(objectKey)) objects.set(objectKey, JSON.stringify({ ...JSON.parse(objects.get(objectKey)), deleted: true }));
            }
            uploads.forEach((record, index) => {
              kv.delete(keys[7 + index]); expiries.delete(keys[7 + index]);
              const verifyKey = keys[7 + uploads.length + index];
              if (verifyKey) { kv.delete(verifyKey); expiries.delete(verifyKey); }
              objects.set(record.key, JSON.stringify({ key: record.key, uploadUntil: record.uploadUntil, expiresAt: record.expiresAt, deleted: false }));
            });
            if (argv[9] === '1') { kv.delete(keys[0]); expiries.delete(keys[0]); }
            return typingCleared ? 2 : 1;
          };

          if (script.startsWith('-- shareli:room-commit:v1')) {
            pruneIfExpired(keys[0]);
            if (kv.get(keys[0]) !== argv[0]) { socket.write(encodeResp(0)); continue; }
            socket.write(encodeResp(applyRoomMutation()));
          } else if (script.startsWith('-- shareli:room-cas:v1')) {
            pruneIfExpired(keys[0]);
            pruneIfExpired(keys[1]);
            pruneIfExpired(keys[3]);
            const conflict = argv[0] === '' ? kv.has(keys[1]) || kv.has(keys[3]) : kv.get(keys[3]) !== argv[0];
            if (kv.has(keys[0]) || hashes.has(keys[0]) || conflict) {
              socket.write(encodeResp([0, kv.has(keys[1]) ? kv.get(keys[1]) : null, kv.has(keys[3]) ? kv.get(keys[3]) : null]));
              continue;
            }
            socket.write(encodeResp([applyRoomMutation()]));
          } else if (script.startsWith('-- shareli:acquire-load:v1')) {
            pruneIfExpired(keys[0]);
            pruneIfExpired(keys[1]);
            if (kv.has(keys[0]) || hashes.has(keys[0])) { socket.write(encodeResp([0])); continue; }
            kv.set(keys[0], argv[0]);
            expiries.set(keys[0], Date.now() + Number(argv[1]));
            socket.write(encodeResp([1, kv.has(keys[1]) ? kv.get(keys[1]) : null]));
          } else if (script.startsWith('-- shareli:load-if-stale:v1')) {
            pruneIfExpired(keys[0]);
            pruneIfExpired(keys[1]);
            const rev = kv.has(keys[0]) ? kv.get(keys[0]) : null;
            if (rev && argv[0] && rev === argv[0]) { socket.write(encodeResp([1, rev])); continue; }
            const raw = kv.has(keys[1]) ? kv.get(keys[1]) : null;
            if (!raw) { socket.write(encodeResp([0, rev])); continue; }
            socket.write(encodeResp([2, rev, raw]));
          } else if (script.startsWith('-- shareli:r2-prepare:v1')) {
            pruneIfExpired(keys[0]);
            if ((hashes.get(keys[0])?.size || 0) >= Number(argv[0])) { socket.write(encodeResp(0)); continue; }
            kv.set(keys[1], argv[1]);
            expiries.set(keys[1], Date.now() + Number(argv[2]) * 1000);
            if (!hashes.has(keys[0])) hashes.set(keys[0], new Map());
            hashes.get(keys[0]).set(argv[3], argv[4]);
            socket.write(encodeResp(1));
          } else if (script.startsWith('-- shareli:r2-verify:v1')) {
            pruneIfExpired(keys[0]);
            pruneIfExpired(keys[1]);
            const raw = kv.get(keys[0]);
            if (!raw) { socket.write(encodeResp([-1])); continue; }
            const ticket = JSON.parse(raw);
            const nowMs = argv[3] ? Number(argv[3]) : Date.now();
            if (ticket.committed || ticket.expiresAt <= nowMs || ticket.owner !== argv[0] || ticket.room !== argv[1]) {
              socket.write(encodeResp([-1])); continue;
            }
            if (kv.has(keys[1]) || hashes.has(keys[1])) { socket.write(encodeResp([0])); continue; }
            kv.set(keys[1], '1');
            expiries.set(keys[1], Date.now() + Number(argv[2]));
            socket.write(encodeResp([1, raw]));
          } else if (Number(count) === 1 && script.includes("redis.call('del', KEYS[1])")) {
            pruneIfExpired(keys[0]);
            if (kv.get(keys[0]) !== argv[0]) { socket.write(encodeResp(0)); continue; }
            kv.delete(keys[0]); expiries.delete(keys[0]); socket.write(encodeResp(1));
          } else socket.write(encodeResp(new Error('unsupported mock script')));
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
    subscriberCount: channel => [...(channels.get(channel) || [])].filter(socket => !socket.destroyed).length,
    disconnectSubscribers: () => { for (const subs of channels.values()) for (const socket of subs) socket.destroy(); },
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
    env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', ...extraEnv },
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
    child,
    logs: () => logs,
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

module.exports = { startMockRespServer, startShareliNode, connectWs, httpRequest, encodeResp, tryParseCommand };
