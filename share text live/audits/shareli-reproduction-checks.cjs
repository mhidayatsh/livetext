// Audit reproductions: PASS confirms the defect exists. These are not release acceptance tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PORT = 3469;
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


const pause = ms => new Promise(r => setTimeout(r, ms));
test('AUDIT: mute resets on same-session reconnect', async () => {
 const url='/?room=audit-mute&sessionId=audit-session&tabId=one';
 const a=await connectWs(url); await a.waitForMessage(m=>m.type==='hello');
 for(let i=0;i<14;i++) a.sendJson({type:'create',text:'audit-'+i});
 await a.waitForMessage(m=>m.type==='muted'); a.close();
 const b=await connectWs(url); await b.waitForMessage(m=>m.type==='hello');
 b.sendJson({type:'create',text:'accepted-after-mute'});
 await b.waitForMessage(m=>m.type==='newMessage' && m.message.text==='accepted-after-mute'); b.close();
});
test('AUDIT: oversized typing and rapid edits are accepted', async () => {
 const a=await connectWs('/?room=audit-limits'); await a.waitForMessage(m=>m.type==='hello');
 a.sendJson({type:'typing',text:'x'.repeat(16384)});
 const typing=await a.waitForMessage(m=>m.type==='typing' && m.drafts.some(d=>d.text.length===16384));
 assert.equal(typing.drafts[0].text.length,16384);
 a.sendJson({type:'create',text:'original'});
 const created=await a.waitForMessage(m=>m.type==='newMessage');
 for(let i=0;i<30;i++) a.sendJson({type:'update',id:created.message.id,text:'edit-'+i});
 await a.waitForMessage(m=>m.type==='updateMessage' && m.message.text==='edit-29'); a.close();
});
test('AUDIT: same clientMsgId creates duplicates', async () => {
 const a=await connectWs('/?room=audit-duplicate'); await a.waitForMessage(m=>m.type==='hello');
 a.sendJson({type:'create',text:'same payload',clientMsgId:'same-id'});
 const one=await a.waitForMessage(m=>m.type==='newMessage');
 a.sendJson({type:'create',text:'same payload',clientMsgId:'same-id'});
 const two=await a.waitForMessage(m=>m.type==='newMessage' && m.message.id!==one.message.id);
 assert.notEqual(one.message.id,two.message.id); a.close();
});
test('AUDIT: expiring tiny text resends retained 1MiB file', async () => {
 const a=await connectWs('/?room=audit-expiry'); await a.waitForMessage(m=>m.type==='hello');
 a.sendJson({type:'create',text:'f'.repeat(1024*1024),isFile:true,expiresInMs:0});
 await a.waitForMessage(m=>m.type==='newMessage');
 a.sendJson({type:'create',text:'expires',expiresInMs:10000});
 const snapshot=await a.waitForMessage(m=>m.type==='messages',13000);
 assert.equal(snapshot.messages.length,1);
 assert.equal(snapshot.messages[0].text.length,1024*1024);
 console.log('expiry snapshot JSON bytes:',Buffer.byteLength(JSON.stringify(snapshot))); a.close();
});
test('AUDIT: edit can evict itself and broadcast a nonpersisted update', async () => {
 const a=await connectWs('/?room=audit-edit'); await a.waitForMessage(m=>m.type==='hello');
 a.sendJson({type:'create',text:'a'.repeat(2*1024*1024),isFile:true,expiresInMs:0});
 const created=await a.waitForMessage(m=>m.type==='newMessage');
 // media pool ~45MiB, add four 10MiB files: 42MiB retained before expanding oldest file.
 for(let i=0;i<4;i++) {
  a.sendJson({type:'create',text:String(i).repeat(10*1024*1024),isFile:true,expiresInMs:0,clientMsgId:'large-'+i});
  await a.waitForMessage(m=>m.type==='newMessage' && m.clientMsgId==='large-'+i);
 }
 a.sendJson({type:'update',id:created.message.id,text:'b'.repeat(10*1024*1024)});
 await a.waitForMessage(m=>m.type==='deleteMessage' && m.messageId===created.message.id);
 await a.waitForMessage(m=>m.type==='updateMessage' && m.message.id===created.message.id);
 console.log('confirmed: update broadcasts after evicting its own message'); a.close();
});

const fs = require('node:fs');
const vm = require('node:vm');
const appSource = fs.readFileSync(path.join(ROOT_DIR,'public/app.js'),'utf8');
function clientHarness(decryptText=async text=>text) {
 const marker='curSocket.addEventListener("message", async (event) => {';
 const body=appSource.slice(appSource.indexOf(marker)+marker.length,appSource.indexOf('  curSocket.addEventListener("close"'));
 const functionBody=body.slice(0,body.lastIndexOf('  });'));
 const currentSocket={};
 const ctx={socket:currentSocket,curSocket:currentSocket,lastPongTime:0,boardScrollArea:null,decryptText,
  messages:[],pendingMessages:new Map(),clientId:'ours',pinnedMessageIds:[],currentPinnedIndex:0,
  showBrowserNotification(){},renderMessages(){},renderPinnedMessage(){},stopAudioPlayer(){},
  syncPinnedPayload(){},clearTimeout,setTimeout,debouncedRenderMessages(){}};
 const fn=vm.runInNewContext('(async function(event){'+functionBody+'})',ctx);
 return {ctx,deliver:obj=>fn({data:JSON.stringify(obj)})};
}
test('AUDIT FRONTEND: another sender message consumes our pending message', async ()=>{
 const h=clientHarness(); const pending={id:'temp-ours',authorId:'ours',text:'unsent draft'};
 h.ctx.messages.push(pending); h.ctx.pendingMessages.set(pending.id,pending);
 await h.deliver({type:'newMessage',clientMsgId:'other-id',message:{id:'other-real',authorId:'someone-else',text:'other content'}});
 assert.equal(h.ctx.pendingMessages.size,0);
 assert.equal(h.ctx.messages.some(m=>m.id==='temp-ours'),false);
 console.log('confirmed: unrelated incoming message replaces optimistic local send');
});
test('AUDIT FRONTEND: delayed decryption can resurrect cleared content', async ()=>{
 let release; const h=clientHarness(text=>new Promise(r=>{release=()=>r(text);}));
 const processing=h.deliver({type:'newMessage',message:{id:'old',authorId:'other',text:'old content'}});
 await h.deliver({type:'clearMessages'}); release(); await processing;
 assert.equal(h.ctx.messages.length,1);
 console.log('confirmed: clear applied first, delayed older message then restored');
});
test('AUDIT FRONTEND: encryption error returns plaintext', async ()=>{
 const start=appSource.indexOf('async function encryptText(');
 const end=appSource.indexOf('// Helper to convert Uint8Array',start);
 const ctx={roomCryptoKey:{},TextEncoder,console:{error(){}},window:{crypto:{getRandomValues(){throw new Error('simulated crypto failure');}}}};
 const enc=vm.runInNewContext('('+appSource.slice(start,end).trim()+')',ctx);
 assert.equal(await enc('audit secret'),'audit secret');
});
