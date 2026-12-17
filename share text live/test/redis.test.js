// Explicit integration suite: starts only an isolated local Redis process.
// REDIS_SERVER_BIN=/path/to/redis-server npm run test:redis
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createRespClient } = require('../lib/resp-client');
const { createClusterState } = require('../lib/cluster-state');
const { startShareliNode, connectWs } = require('./helpers/cluster');
const execFileAsync = promisify(execFile);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await pause(30); }
  assert.fail('Condition did not become true before timeout');
}

async function startRedis(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shareli-redis-test-'));
  const portProbe = net.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const password = 'synthetic-' + crypto.randomUUID();
  const child = spawn(process.env.REDIS_SERVER_BIN || 'redis-server', ['--bind', '127.0.0.1', '--port', String(port),
    '--save', '', '--appendonly', 'no', '--dir', dir, '--requirepass', password], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  t.after(async () => {
    if (child.exitCode === null && child.pid) {
      await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Redis startup timeout')); }, 10000);
    const read = chunk => { log += chunk; if (/Ready to accept connections/.test(log)) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.once('error', () => { clearTimeout(timer); reject(new Error('Set REDIS_SERVER_BIN to a local Redis/Valkey server executable.')); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Redis exited: ${code}`)); });
  });
  return { dir, port, url: `redis://default:${password}@127.0.0.1:${port}` };
}

test('real Redis atomic commits and transport', async t => {
  const redis = await startRedis(t);
  const a = createClusterState({ VALKEY_URL: redis.url });
  const b = createClusterState({ VALKEY_URL: redis.url });
  const direct = createRespClient(redis.url);
  t.after(() => { a.close(); b.close(); direct.close(); });

  await t.test('simultaneous insert attempts preserve the winning room and credentials', async () => {
    const outcomes = await Promise.all([a,b].map((store, i) => store.runRoomTransaction('firstjoin', async existing => {
      if (existing) return { result: existing.authHash };
      const authHash = 'proof-' + i;
      return { dirty: true, room: { id: 'firstjoin', authHash, messages: [] }, result: authHash };
    }, { optimistic: false, tryInsert: true })));
    assert.equal(outcomes[0], outcomes[1]);
    assert.equal((await a.loadRoom('firstjoin')).authHash, outcomes[0]);
  });

  await t.test('AUTH, concurrent writers, atomic metadata and revision', async () => {
    assert.equal(await direct.command('PING'), 'PONG');
    await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const store = i % 2 ? a : b;
      return store.withRoomLock('counter', async lease => {
        const room = await store.loadRoom('counter') || { id: 'counter', messages: [], value: 0 };
        const value = Number(room.messages[0]?.text || 0) + 1;
        room.messages = [{ text: String(value) }];
        await store.saveRoom(room, { lease });
      });
    }));
    const room = await a.loadRoom('counter');
    assert.equal(room.messages[0].text, '20');
    assert.equal(await a.getRoomRevision('counter'), room.revision);
    assert.equal((await a.listRoomSummaries()).find(r => r.id === 'counter').msgCount, 1);
  });

  await t.test('actual four-second lease expiry fences a resumed writer', async () => {
    await a.withRoomLock('expired', async staleLease => {
      await pause(4100);
      await b.withRoomLock('expired', lease => b.saveRoom({ id: 'expired', messages: [{ text: 'newer' }] }, { lease }));
      await assert.rejects(a.saveRoom({ id: 'expired', messages: [{ text: 'stale' }] }, { lease: staleLease }), /lock expired/);
      await assert.rejects(a.deleteRoom('expired', { lease: staleLease }), /lock expired/);
      assert.equal((await b.loadRoom('expired')).messages[0].text, 'newer');
    });
  });

  await t.test('R2 tickets commit once with room state, and deletion marks tombstones atomically', async () => {
    const record = { token: 'real-ticket', key: 'shareli/real-object', owner: 'user', room: 'files', bytes: 128,
      committed: false, uploadUntil: Date.now() + 120000, expiresAt: Date.now() + 120000 };
    await a.putR2Ticket(record.token, record);
    const committed = { ...record, committed: true, expiresAt: Date.now() + 60000 };
    await a.withRoomLock('files', lease => a.saveRoom({ id: 'files', messages: [{ text: 'remote', object: committed }] }, { lease, committedObjects: [committed] }));
    assert.equal(await b.getR2Ticket(record.token), null);
    const room = await b.loadRoom('files');
    assert.equal(room.messages[0].object.key, record.key);
    await b.withRoomLock('files', async lease => {
      await assert.rejects(b.saveRoom({ id: 'files', messages: [] }, { lease, committedObjects: [committed] }), /already used/);
    });
    assert.equal((await b.loadRoom('files')).revision, room.revision);
    await a.withRoomLock('files', lease => a.deleteRoom('files', { lease, deletedObjects: [record] }));
    assert.equal(await b.loadRoom('files'), null);
    assert.notEqual(await b.getRoomRevision('files'), room.revision);
    assert.equal((await b.listR2Objects()).find(o => o.key === record.key).deleted, true);
  });

  await t.test('Pub/Sub authenticates and resubscribes after Redis closes subscribers', async () => {
    const events = [];
    const unsubscribe = await b.subscribe(event => events.push(event));
    await a.publish({ type: 'probe', n: 1 });
    await until(() => events.some(event => event.n === 1));
    await direct.command('CLIENT', 'KILL', 'TYPE', 'pubsub');
    await until(async () => {
      const subscribers = await direct.command('PUBSUB', 'NUMSUB', 'shareli:v1:events');
      return subscribers[1] === 1;
    });
    await a.publish({ type: 'probe', n: 2 });
    await until(() => events.some(event => event.n === 2));
    unsubscribe();
  });

  await t.test('two actual server processes exchange messages and shut down cleanly', async subtest => {
    const first = await startShareliNode({ VALKEY_URL: redis.url, ADMIN_SECRET: 'synthetic-integration-admin' });
    const second = await startShareliNode({ VALKEY_URL: redis.url, ADMIN_SECRET: 'synthetic-integration-admin' });
    const clients = [];
    subtest.after(async () => { clients.forEach(c => c.close()); await first.stop(); await second.stop(); });
    const qs = '/ws?protocol=3&bootstrap=1&room=real-two-node&auth=synthetic-auth&tabId=';
    const c = await connectWs(first.port, qs + 'a'); clients.push(c);
    const d = await connectWs(second.port, qs + 'b'); clients.push(d);
    const helloA = await c.waitForMessage(m => m.type === 'hello');
    const helloB = await d.waitForMessage(m => m.type === 'hello');
    assert.notEqual(helloA.instanceId, helloB.instanceId);
    c.sendJson({ type: 'create', clientMsgId: 'real-create', text: 'real Redis message', isFile: false, expiresInMs: 30000 });
    await c.waitForMessage(m => m.type === 'messageAck');
    await d.waitForMessage(m => m.type === 'newMessage' && m.message.clientMsgId === 'real-create');
    clients.forEach(c => c.close());
    await first.stop(); await second.stop();
    assert.equal(first.child.exitCode, 0, first.logs()); assert.equal(second.child.exitCode, 0, second.logs());
  });

  await t.test('verified TLS transport carries AUTH, commands, and subscriptions', async subtest => {
    const cert = path.join(redis.dir, 'test-cert.pem'), key = path.join(redis.dir, 'test-key.pem');
    const config = path.join(redis.dir, 'openssl.cnf');
    fs.writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
    await execFileAsync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-config', config]);
    const sockets = new Set();
    const proxy = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, socket => {
      const upstream = net.createConnection({ host: '127.0.0.1', port: redis.port });
      sockets.add(socket); sockets.add(upstream);
      const close = () => { socket.destroy(); upstream.destroy(); sockets.delete(socket); sockets.delete(upstream); };
      socket.on('error', close); upstream.on('error', close); socket.on('close', close); upstream.on('close', close);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    proxy.on('tlsClientError', () => {});
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    subtest.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => proxy.close(resolve)); });
    const url = new URL(redis.url); url.protocol = 'rediss:'; url.port = String(proxy.address().port);
    const untrusted = createRespClient(url.href, { connectTimeoutMs: 1000 });
    await assert.rejects(untrusted.command('PING'), /connection lost/); untrusted.close();
    const source = `const {createRespClient}=require('./lib/resp-client');
      (async()=>{const c=createRespClient(process.env.TEST_REDIS_TLS_URL);try{
        if(await c.command('PING')!=='PONG')throw Error('PING failed');
        let received;await c.subscribe('tls-probe',m=>received=m);
        await c.command('PUBLISH','tls-probe','verified');
        for(let n=0;!received&&n<100;n++)await new Promise(r=>setTimeout(r,10));
        if(received!=='verified')throw Error('subscription failed');
        console.log('TLS PASS');}finally{c.close();}})().catch(e=>{console.error(e.message);process.exitCode=1;});`;
    const { stdout } = await execFileAsync(process.execPath, ['-e', source], {
      cwd: path.resolve(__dirname, '..'), timeout: 10000,
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, TEST_REDIS_TLS_URL: url.href }
    });
    assert.match(stdout, /TLS PASS/);
  });

  await t.test('inline lock release, typing draft clear, and HLEN count work atomically', async () => {
    await a.setTypingDraft('fast-room', 'user-1', { id: 'user-1', text: 'draft', updatedAt: Date.now() });
    await a.withRoomLock('fast-room', async lease => {
      await a.saveRoom({ id: 'fast-room', messages: [{ text: 'first' }] }, { lease, releaseLock: true, clearTypingClientId: 'user-1' });
      assert.equal(lease.released, true);
      assert.equal(lease.typingCleared, true);
      assert.equal(await direct.command('GET', 'shareli:v1:lock:fast-room'), null);
      assert.equal((await b.getActiveTypingDrafts('fast-room')).length, 0);
    });
    await b.withRoomLock('fast-room', async lease => {
      await b.saveRoom({ id: 'fast-room', messages: [{ text: 'second' }] }, { lease, releaseLock: true, clearTypingClientId: 'user-1' });
      assert.equal(lease.typingCleared, false);
    });
    const r2CountBefore = await a.countR2Objects();
    await a.trackR2Object({ key: 'shareli/count-probe', uploadUntil: Date.now() + 1000, expiresAt: Date.now() + 1000 });
    assert.equal(await a.countR2Objects(), r2CountBefore + 1);
    await a.deleteR2ObjectRecord('shareli/count-probe');
    assert.equal(await a.countR2Objects(), r2CountBefore);
  });

  await t.test('real Redis Lua 1-RTT CAS, upgrade bundle pipeline, and atomic R2 claim/prepare', async () => {
    await a.withRoomLock('real-cas', lease => a.saveRoom({ id: 'real-cas', createdAt: Date.now(), messages: [{ id: 'r0', text: 'base' }] }, { lease }));
    const bundle = await b.loadUpgradeBundle('real-cas', 'real-cas:u1', '127.0.0.1:real-cas', true);
    assert.equal(bundle.room.messages[0].text, 'base');

    // Node A writes via 1-RTT CAS
    await a.runRoomTransaction('real-cas', room => {
      room.messages.push({ id: 'r1', text: 'node-a' });
      return { room, dirty: true };
    });
    assert.ok(a.stats.casCommits >= 1);

    // Node B has stale cache from loadUpgradeBundle; CAS detects mismatch and recovers via lock+load
    await b.runRoomTransaction('real-cas', room => {
      room.messages.push({ id: 'r2', text: 'node-b' });
      return { room, dirty: true };
    });
    assert.ok(b.stats.casConflicts >= 1);
    assert.deepEqual((await a.loadRoom('real-cas')).messages.map(m => m.text), ['base', 'node-a', 'node-b']);

    // Atomic R2 prepare + verify claim + CAS commit consuming both ticket and verify lock
    const now = Date.now();
    const rec = { token: 'real-r2-cas', key: 'shareli/real-cas-obj', owner: 'u1', room: 'real-cas', bytes: 64,
      committed: false, uploadUntil: now + 60000, expiresAt: now + 60000 };
    assert.equal(await a.prepareR2Ticket(rec, 60, 1000), true);
    const claim = await a.claimR2Verify(rec.token, 'u1', 'real-cas', 15000);
    assert.equal(claim.status, 'ok');
    assert.equal((await b.claimR2Verify(rec.token, 'u1', 'real-cas', 15000)).status, 'busy');
    await a.runRoomTransaction('real-cas', room => {
      room.messages.push({ id: 'r3', text: 'remote', object: { ...rec, committed: true } });
      return { room, dirty: true, committedObjects: [{ ...rec, committed: true }] };
    });
    assert.equal(await direct.command('GET', 'shareli:v1:r2ticket:real-r2-cas'), null);
    assert.equal(await direct.command('GET', 'shareli:v1:r2verify:real-r2-cas'), null);
  });
});
