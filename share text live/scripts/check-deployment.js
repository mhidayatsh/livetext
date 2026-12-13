// Read-only connectivity check: no chat content is sent or retrieved.
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const base = new URL(process.argv[2] || 'http://localhost:3000');
if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Use an HTTP(S) origin without credentials');
const { performance } = require('node:perf_hooks');
const transport = base.protocol === 'https:' ? https : http;
function request(path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const req = transport.request(new URL(path, base), { method, timeout: 15000 }, res => {
      let body = '';
      res.on('data', chunk => { if (body.length < 8192) body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, ms: Math.round(performance.now() - started) }));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject); req.end();
  });
}
(async () => {
  const status = await request('/api/status');
  let info;
  try { info = JSON.parse(status.body); } catch {}
  if (status.status !== 200 || info?.service !== 'shareli') throw new Error('Backend status unavailable. Restart/redeploy the complete Node app; verify root directory and static routing.');
  console.log(`Backend build ${info.buildId}, protocol ${info.protocol}`);
  const session = await request('/api/session', 'POST');
  if (session.status !== 204) throw new Error(`Session HTTP ${session.status}; expected 204. Check backend version and API routing.`);
  const Cookie = (session.headers['set-cookie'] || []).map(v => v.split(';')[0]).join('; ');
  console.log(`Status HTTP: ${status.ms} ms; session HTTP: ${session.ms} ms`);
  async function upgrade(bootstrap) {
    const key = crypto.randomBytes(16).toString('base64');
    const started = performance.now();
    // A unique empty room avoids retrieving any existing chat content.
    const url = new URL('/ws', base);
    url.search = new URLSearchParams({ protocol: '3', tabId: 'deployment-check', room: `check-${crypto.randomUUID()}`, ...(bootstrap ? { bootstrap: '1' } : {}) });
    return new Promise((resolve, reject) => {
      const req = transport.request(url, { timeout: 15000, headers: { Origin: base.origin, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, ...(bootstrap ? {} : { Cookie }) } });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        const expected = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expected) return reject(new Error('Invalid WebSocket upgrade response'));
        if (bootstrap && !res.headers['set-cookie']?.length) return reject(new Error('Fast bootstrap did not issue a session cookie'));
        console.log(`PASS: ${bootstrap ? 'one-step session + WebSocket' : 'existing session WebSocket'} (101): ${Math.round(performance.now() - started)} ms`);
        resolve();
      });
      req.on('response', res => { res.resume(); reject(new Error(`WebSocket HTTP ${res.statusCode}; expected 101. Check backend version and proxy Upgrade routing.`)); });
      req.on('timeout', () => req.destroy(new Error('WebSocket handshake timed out')));
      req.on('error', reject); req.end();
    });
  }
  await upgrade(false);
  if (Number(info.buildId) >= 76) await upgrade(true);
  else console.log('Fast bootstrap requires build 76; compatibility handshake passed.');
  console.log('These are individual network samples, not a first-usable-chat benchmark.');
})().catch(error => { console.error(`FAIL: ${error.message}`); process.exitCode = 1; });
