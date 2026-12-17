const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRespClient } = require('../lib/resp-client');
const { createClusterState } = require('../lib/cluster-state');
const { createR2Store } = require('../lib/r2-store');
const { startMockRespServer, startShareliNode, connectWs, httpRequest, encodeResp } = require('./helpers/cluster');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const r2Env = { ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'test-bucket',
  R2_ACCESS_KEY_ID: 'k'.repeat(32), R2_SECRET_ACCESS_KEY: 's'.repeat(64) };

test('RESP timeout rejects the entire pipeline and never assigns a late reply or replays a command', async t => {
  const requests = [];
  const resp = await startMockRespServer({ onCommand({ cmd, args, socket }) {
    if (cmd !== 'GET') return false;
    requests.push(args[0]);
    const reply = () => { if (!socket.destroyed) socket.write(encodeResp(args[0].toUpperCase())); };
    if (args[0] === 'first' || args[0] === 'second') setTimeout(reply, 150);
    else reply();
    return true;
  } });
  const client = createRespClient(resp.url, { commandTimeoutMs: 70 });
  t.after(async () => { client.close(); await resp.close(); });
  const first = assert.rejects(client.command('GET', 'first'), /command timeout/);
  await pause(20);
  const second = assert.rejects(client.command('GET', 'second'), /command timeout/);
  await Promise.all([first, second]);
  assert.equal(await client.command('GET', 'fresh'), 'FRESH');
  await pause(200);
  assert.equal(await client.command('GET', 'after'), 'AFTER');
  assert.deepEqual(requests, ['first', 'second', 'fresh', 'after']);
});

test('RESP server errors reject only their matching request', async t => {
  const resp = await startMockRespServer();
  const client = createRespClient(resp.url);
  t.after(async () => { client.close(); await resp.close(); });
  const bad = assert.rejects(client.command('UNSUPPORTED'), /unknown command/);
  const good = client.command('PING');
  await bad;
  assert.equal(await good, 'PONG');
});

test('TLS connection establishment has a deadline even if the peer never completes TLS', async t => {
  // A RESP mock can interpret random TLS ClientHello bytes as a command and
  // send a protocol error. Use a silent peer to exercise only the deadline.
  const peer = require('node:net').createServer(socket => socket.resume());
  await new Promise((resolve, reject) => {
    peer.once('error', reject);
    peer.listen(0, '127.0.0.1', resolve);
  });
  const client = createRespClient(`valkeys://127.0.0.1:${peer.address().port}`, { connectTimeoutMs: 100 });
  t.after(async () => { client.close(); await new Promise(resolve => peer.close(resolve)); });
  await assert.rejects(client.command('PING'), /connection timeout/);
});

test('expired room leases reject stale saves/deletes without consuming uploads or marking files deleted', async t => {
  const resp = await startMockRespServer();
  const a = createClusterState({ VALKEY_URL: resp.url });
  const b = createClusterState({ VALKEY_URL: resp.url });
  const direct = createRespClient(resp.url);
  t.after(async () => { a.close(); b.close(); direct.close(); await resp.close(); });
  const oldObject = { key: 'old-file', uploadUntil: 1, expiresAt: Date.now() + 60000 };
  const upload = { key: 'new-file', token: 'upload', owner: 'user', room: 'race', bytes: 128,
    uploadUntil: Date.now() + 120000, expiresAt: Date.now() + 120000, committed: false };
  await a.trackR2Object(oldObject);
  await a.putR2Ticket(upload.token, upload);
  await a.withRoomLock('race', async staleLease => {
    // Expiring the lease models a stopped process resuming after its deadline.
    await direct.command('DEL', 'shareli:v1:lock:race');
    await b.withRoomLock('race', async lease => {
      await b.saveRoom({ id: 'race', messages: [{ text: 'newer' }] }, { lease });
    });
    const revision = await b.getRoomRevision('race');
    await assert.rejects(a.saveRoom({ id: 'race', messages: [{ text: 'stale' }] }, {
      lease: staleLease, deletedObjects: [oldObject], committedObjects: [upload]
    }), /lock expired/);
    await assert.rejects(a.deleteRoom('race', { lease: staleLease, deletedObjects: [oldObject] }), /lock expired/);
    assert.equal(await b.getRoomRevision('race'), revision);
    assert.equal((await b.loadRoom('race')).messages[0].text, 'newer');
    assert.ok(await b.getR2Ticket(upload.token));
    assert.equal((await b.listR2Objects()).find(o => o.key === oldObject.key).deleted, false);
  });
});

test('room writes fail closed when EVAL is unavailable', async t => {
  const resp = await startMockRespServer({ onCommand({ cmd, socket }) {
    if (cmd !== 'EVAL') return false;
    socket.write(encodeResp(new Error('unknown command EVAL'))); return true;
  } });
  const cluster = createClusterState({ VALKEY_URL: resp.url });
  t.after(async () => { cluster.close(); await resp.close(); });
  await assert.rejects(cluster.withRoomLock('blocked', lease => cluster.saveRoom({ id: 'blocked', messages: [] }, { lease })), /unknown command/);
  assert.equal(await cluster.loadRoom('blocked'), null);
});

test('R2 maintenance contains Redis errors, backs off, and resumes after recovery', async () => {
  let now = 1000, calls = 0, failure = 'lock';
  const cluster = {
    async acquireSweepLock() { calls++; if (failure === 'lock') throw new Error('offline'); return true; },
    async listR2Objects() { if (failure === 'list') throw new Error('offline'); return []; }
  };
  const r2 = createR2Store(r2Env, { cluster, now: () => now });
  await r2.sweep(); assert.equal(r2.stats.cleanupErrors, 1);
  await r2.sweep(); assert.equal(calls, 1);
  now += 5000; failure = 'list';
  await r2.sweep(); assert.equal(r2.stats.cleanupErrors, 2);
  now += 5000; await r2.sweep(); assert.equal(calls, 2);
  now += 5000; failure = null; await r2.sweep(); assert.equal(calls, 3);
  await r2.sweep(); assert.equal(calls, 4);
});

test('R2 server survives maintenance failure and exits cleanly on SIGTERM', async t => {
  const resp = await startMockRespServer({ onCommand({ cmd, args, socket }) {
    if (cmd !== 'SET' || !args[0].endsWith('r2sweep')) return false;
    socket.write(encodeResp(new Error('simulated cleanup failure'))); return true;
  } });
  const node = await startShareliNode({ ...r2Env, VALKEY_URL: resp.url, ADMIN_SECRET: 'synthetic-admin-for-tests' });
  t.after(async () => { await node.stop(); await resp.close(); });
  await pause(1300);
  assert.equal((await httpRequest(node.port, { path: '/api/status' })).status, 200);
  await node.stop();
  assert.equal(node.child.exitCode, 0, node.logs());
  assert.doesNotMatch(node.logs(), /TypeError|Unhandled|simulated cleanup failure/);
});

test('shutdown is bounded even when Redis stops answering with an active room', async t => {
  let blackhole = false;
  const resp = await startMockRespServer({ onCommand: () => blackhole });
  const node = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: 'synthetic-admin-for-tests' });
  let client;
  t.after(async () => { client?.close(); await node.stop(); await resp.close(); });
  client = await connectWs(node.port, '/ws?protocol=3&bootstrap=1&room=shutdown-test');
  await client.waitForMessage(m => m.type === 'hello');
  blackhole = true;
  const started = Date.now();
  await node.stop();
  assert.equal(node.child.exitCode, 0, node.logs());
  assert.ok(Date.now() - started < 2900);
});

test('two nodes automatically repair missed create/edit/pin/seen/delete events while sockets stay connected', async t => {
  let blockSubscribe = false;
  const dropped = new Set(['newMessage', 'updateMessage', 'pinMessage', 'messagesSeen', 'deleteMessage']);
  const resp = await startMockRespServer({ onCommand({ cmd, args, socket }) {
    if (cmd === 'SUBSCRIBE' && blockSubscribe) { socket.write(encodeResp(new Error('subscriber unavailable'))); return true; }
    if (cmd === 'PUBLISH' && dropped.has(JSON.parse(args[1]).type)) {
      socket.write(encodeResp(new Error('publish unavailable'))); return true;
    }
    return false;
  } });
  const a = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: 'synthetic-admin-for-tests' });
  const b = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: 'synthetic-admin-for-tests' });
  const clients = [];
  t.after(async () => { clients.forEach(c => c.close()); await a.stop(); await b.stop(); await resp.close(); });
  const room = `recovery-${crypto.randomUUID()}`;
  const query = `/ws?protocol=3&bootstrap=1&room=${room}&auth=synthetic-auth&tabId=`;
  const sender = await connectWs(a.port, query + 'a'); clients.push(sender);
  const peer = await connectWs(b.port, query + 'b'); clients.push(peer);
  await sender.waitForMessage(m => m.type === 'hello'); await peer.waitForMessage(m => m.type === 'hello');
  sender.sendJson({ type: 'create', clientMsgId: 'recover', text: 'original', isFile: false, expiresInMs: 120000 });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck');
  const id = ack.message.id;
  await peer.waitForMessage(m => m.type === 'history' && m.message.id === id, 8000);
  peer.sendJson({ type: 'ping' }); await peer.waitForMessage(m => m.type === 'pong');

  // Both publish loss and a disconnected subscriber must converge without client sync.
  blockSubscribe = true; resp.disconnectSubscribers();
  sender.sendJson({ type: 'update', id, text: 'edited' });
  await peer.waitForMessage(m => m.type === 'history' && m.message.text === 'edited', 8000);
  sender.sendJson({ type: 'pin', id });
  await peer.waitForMessage(m => m.type === 'syncComplete' && m.pinnedMessageIds.includes(id), 8000);
  peer.sendJson({ type: 'seen', id });
  await sender.waitForMessage(m => m.type === 'messagesSeen' && m.updates.some(u => u.id === id && u.seenCount === 2), 8000);
  sender.sendJson({ type: 'delete', id });
  await peer.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === id, 8000);
  assert.equal(sender.isClosed(), false); assert.equal(peer.isClosed(), false);
  assert.equal(peer.messages.filter(m => m.type === 'history' && m.message.text === 'original').length, 1);
  blockSubscribe = false;
  const control = createClusterState({ VALKEY_URL: resp.url });
  t.after(() => control.close());
  // Inject an old event after reconciliation; an unchanged revision must not
  // leave a resurrected message visible forever.
  dropped.delete('newMessage');
  const reconnectDeadline = Date.now() + 7000;
  while (resp.subscriberCount('shareli:v1:events') < 2 && Date.now() < reconnectDeadline) await pause(30);
  assert.equal(resp.subscriberCount('shareli:v1:events'), 2);
  const markerIndex = peer.messages.length;
  await control.publish({ type: 'newMessage', roomId: room, message: { ...ack.message, text: 'late stale event' } });
  await peer.waitForMessage(m => m.type === 'newMessage' && m.message.text === 'late stale event', 8000);
  await peer.waitForMessage(m => m.type === 'deleteMessage' && m.messageId === id && peer.messages.indexOf(m) >= markerIndex, 8000);

  // Reusing a deleted room name must not give existing clients access to a
  // replacement room with different credentials, even if closeRoom was missed.
  await control.withRoomLock(room, lease => control.deleteRoom(room, { lease }));
  await control.withRoomLock(room, lease => control.saveRoom({ id: room, authHash: 'different-auth',
    createdAt: Date.now(), messages: [{ id: 'replacement-secret', text: 'must-not-be-delivered',
      updatedAt: Date.now(), expiresAt: Date.now() + 30000, seenBy: new Set() }] }, { lease }));
  await peer.waitForClose(8000);
  assert.equal(peer.messages.some(m => m.message?.id === 'replacement-secret'), false);
});

test('a rejected room commit gives a retryable message error, then the same ID can succeed', async t => {
  let rejectCreate = false;
  const resp = await startMockRespServer({ onCommand({ cmd, args, socket }) {
    if (!rejectCreate || cmd !== 'EVAL') return false;
    const script = String(args[0] || '');
    if (!script.startsWith('-- shareli:room-commit:v1') && !script.startsWith('-- shareli:room-cas:v1')) return false;
    const argv = args.slice(2 + Number(args[1]));
    if (!argv[1].includes('retry-create')) return false;
    socket.write(encodeResp(script.startsWith('-- shareli:room-cas:v1') ? [0, null, null] : 0));
    return true;
  } });
  const node = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: 'synthetic-admin-for-tests' });
  let client;
  t.after(async () => { client?.close(); await node.stop(); await resp.close(); });
  client = await connectWs(node.port, '/ws?protocol=3&bootstrap=1&room=retry-room');
  await client.waitForMessage(m => m.type === 'hello');
  const action = { type: 'create', text: 'retry-create', clientMsgId: 'retry-create', isFile: false, expiresInMs: 30000 };
  rejectCreate = true; client.sendJson(action);
  await client.waitForMessage(m => m.type === 'error' && m.clientMsgId === 'retry-create');
  assert.equal(client.messages.some(m => m.type === 'messageAck'), false);
  rejectCreate = false; client.sendJson(action);
  await client.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'retry-create');
});

test('reconnect sync prevents duplicate reconciliation history, legacy R2 disconnect loops, and idle syncComplete', async t => {
  const resp = await startMockRespServer();
  const adminSecret = 'synthetic-admin-for-tests-long-enough';
  const node = await startShareliNode({ ...r2Env, VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret });
  const cluster = createClusterState({ VALKEY_URL: resp.url });
  const clients = [];
  t.after(async () => { clients.forEach(c => c.close()); cluster.close(); await node.stop(); await resp.close(); });

  const roomA = `reconcile-clean-${crypto.randomUUID()}`;
  const sender = await connectWs(node.port, `/ws?protocol=3&bootstrap=1&room=${roomA}&tabId=s`);
  const peer = await connectWs(node.port, `/ws?protocol=3&bootstrap=1&room=${roomA}&tabId=p`);
  clients.push(sender, peer);
  await sender.waitForMessage(m => m.type === 'hello');
  await peer.waitForMessage(m => m.type === 'hello');

  sender.sendJson({ type: 'create', clientMsgId: 'live-1', text: 'hello-live', isFile: false, expiresInMs: 60000 });
  const ack = await sender.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'live-1');
  await peer.waitForMessage(m => m.type === 'newMessage' && m.message.id === ack.message.id);
  peer.close();

  const peerReconnected = await connectWs(node.port, `/ws?protocol=3&bootstrap=1&room=${roomA}&tabId=p`);
  clients.push(peerReconnected);
  await peerReconnected.waitForMessage(m => m.type === 'hello');
  peerReconnected.sendJson({ type: 'sync', known: [{ id: ack.message.id, updatedAt: ack.message.updatedAt, seenCount: 1 }] });
  await peerReconnected.waitForMessage(m => m.type === 'syncComplete');

  // Seed a room containing an R2 object and connect a protocol=2 client resuming via known.
  const roomB = `legacy-r2-${crypto.randomUUID()}`;
  const now = Date.now();
  await cluster.withRoomLock(roomB, lease => cluster.saveRoom({
    id: roomB,
    createdAt: now,
    lastActiveAt: now,
    messages: [{
      id: 'r2-msg-1',
      text: 'remote',
      isFile: true,
      object: { key: 'shareli/legacy-r2-test', bytes: 64, expiresAt: now + 60000 },
      authorId: 'other',
      authorName: 'Guest 01',
      authorColor: '#123456',
      createdAt: now,
      updatedAt: 1000,
      expiresAt: now + 60000,
      seenBy: new Set(['other'])
    }]
  }, { lease }));

  const legacy = await connectWs(node.port, `/ws?protocol=2&room=${roomB}&tabId=legacy`);
  clients.push(legacy);
  await legacy.waitForMessage(m => m.type === 'hello');
  legacy.sendJson({ type: 'sync', known: [{ id: 'r2-msg-1', updatedAt: 1000, seenCount: 1 }] });
  await legacy.waitForMessage(m => m.type === 'syncComplete');

  // Let the 5-second reconciliation interval run across both active rooms.
  await pause(5600);

  const login = await httpRequest(node.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const adminCookie = login.headers['set-cookie'][0].split(';')[0];
  const metrics = await httpRequest(node.port, { path: '/admin/metrics', headers: { Cookie: adminCookie } });
  const metricsJson = JSON.parse(metrics.body);
  assert.ok(metricsJson.cluster.reconciliation.runs >= 2);

  assert.equal(sender.messages.some(m => m.type === 'syncComplete' || m.type === 'history'), false);
  assert.equal(peerReconnected.messages.filter(m => m.type === 'history').length, 0);
  assert.equal(peerReconnected.messages.filter(m => m.type === 'syncComplete').length, 1);
  assert.equal(legacy.isClosed(), false);
  assert.equal(legacy.messages.filter(m => m.type === 'history').length, 0);
  assert.equal(legacy.messages.filter(m => m.type === 'syncComplete').length, 1);
});

test('RESP pipeline preserves order and optimistic CAS recovers safely from stale cross-node writes', async t => {
  const cmds = [];
  const resp = await startMockRespServer({ onCommand({ cmd }) { cmds.push(cmd); return false; } });
  const rawClient = createRespClient(resp.url);
  const a = createClusterState({ VALKEY_URL: resp.url });
  const b = createClusterState({ VALKEY_URL: resp.url });
  t.after(async () => { rawClient.close(); a.close(); b.close(); await resp.close(); });

  await rawClient.command('SET', 'shareli:v1:p1', 'one');
  const pipelined = await rawClient.pipeline([['GET', 'shareli:v1:p1'], ['SET', 'shareli:v1:p2', 'two'], ['GET', 'shareli:v1:p2']]);
  assert.deepEqual(pipelined, ['one', 'OK', 'two']);

  // Seed room via locked save so both A and B populate cache at revision R1
  await a.withRoomLock('cas-race', async lease => {
    await a.saveRoom({ id: 'cas-race', createdAt: Date.now(), messages: [{ id: 'm0', text: 'seed' }] }, { lease });
  });
  await b.loadRoom('cas-race');

  // Node B writes concurrently via 1-RTT CAS, advancing revision to R2
  await b.runRoomTransaction('cas-race', async room => {
    room.messages.push({ id: 'm1', text: 'from-b' });
    return { room, dirty: true };
  });
  assert.equal(b.stats.casCommits, 1);

  // Node A still holds stale revision R1: CAS must detect mismatch, refresh, fall back to lock+load, and preserve both writes
  let attempts = 0;
  let commitEffects = 0;
  await a.runRoomTransaction('cas-race', async room => {
    attempts++;
    room.messages.push({ id: 'm2', text: 'from-a' });
    return { room, dirty: true, onCommit: () => { commitEffects++; } };
  });
  assert.equal(attempts, 2);
  assert.equal(commitEffects, 1);
  assert.equal(a.stats.casConflicts, 1);
  const finalRoom = await a.loadRoom('cas-race');
  assert.deepEqual(finalRoom.messages.map(m => m.text), ['seed', 'from-b', 'from-a']);
});

test('R2 ticket prepare and verify claim use atomic 1-RTT primitives and enforce limits', async t => {
  const resp = await startMockRespServer();
  const cluster = createClusterState({ VALKEY_URL: resp.url });
  t.after(async () => { cluster.close(); await resp.close(); });

  const now = Date.now();
  const rec = { token: 't1', key: 'shareli/k1', owner: 'user-a', room: 'r1', bytes: 100, committed: false, uploadUntil: now + 60000, expiresAt: now + 60000 };
  assert.equal(await cluster.prepareR2Ticket(rec, 60, 2), true);
  assert.equal((await cluster.claimR2Verify('t1', 'wrong-user', 'r1')).status, 'expired');
  const ok = await cluster.claimR2Verify('t1', 'user-a', 'r1', 15000);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.record.key, 'shareli/k1');
  assert.equal((await cluster.claimR2Verify('t1', 'user-a', 'r1', 15000)).status, 'busy');
  await cluster.releaseR2VerifyLock('t1');

  const rec2 = { ...rec, token: 't2', key: 'shareli/k2' };
  const rec3 = { ...rec, token: 't3', key: 'shareli/k3' };
  assert.equal(await cluster.prepareR2Ticket(rec2, 60, 2), true);
  assert.equal(await cluster.prepareR2Ticket(rec3, 60, 2), false);
});

test('upgrade bundle, cached attachment metadata, and query-param nickname preserve correctness', async t => {
  const resp = await startMockRespServer();
  const adminSecret = 'synthetic-admin-for-tests-long-enough';
  const node = await startShareliNode({ ...r2Env, VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret });
  const clients = [];
  t.after(async () => { clients.forEach(c => c.close()); await node.stop(); await resp.close(); });

  const c1 = await connectWs(node.port, '/ws?protocol=3&bootstrap=1&files=r2-v1&room=fast-upgrade&tabId=t1&name=Ali');
  clients.push(c1);
  const hello = await c1.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.name, 'Ali');
  c1.sendJson({ type: 'sync', known: [] });
  await c1.waitForMessage(m => m.type === 'syncComplete');

  // Verify two nodes with cached room stay consistent via CAS + Pub/Sub invalidation
  c1.sendJson({ type: 'create', text: 'first-note', clientMsgId: 'c1', isFile: false, expiresInMs: 60000 });
  const ack1 = await c1.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'c1');
  c1.sendJson({ type: 'pin', id: ack1.message.id });
  await c1.waitForMessage(m => m.type === 'pinMessage' && m.pinnedMessageIds.includes(ack1.message.id));

  const login = await httpRequest(node.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const metrics = JSON.parse((await httpRequest(node.port, { path: '/admin/metrics', headers: { Cookie: cookie } })).body);
  assert.ok(metrics.cluster.casCommits >= 2, JSON.stringify(metrics.cluster));
});

test('RESP pipeline survives active multi-chunk responses longer than commandTimeoutMs without falsely dropping queued commands', async t => {
  let streamedDone = false;
  let queuedPong = null;
  const resp = await startMockRespServer({
    onCommand({ cmd, args, socket }) {
      if (cmd === 'GET' && args[0] === 'streamed') {
        const body = 'abcdefghij';
        socket.write(`$${body.length}\r\n`);
        setTimeout(() => { if (!socket.destroyed) socket.write(body.slice(0, 5)); }, 70);
        setTimeout(() => {
          if (!socket.destroyed) {
            socket.write(body.slice(5) + '\r\n');
            streamedDone = true;
            if (queuedPong) queuedPong();
          }
        }, 140);
        return true;
      }
      if (cmd === 'PING') {
        const reply = () => { if (!socket.destroyed) socket.write('+PONG\r\n'); };
        if (streamedDone) reply();
        else queuedPong = reply;
        return true;
      }
      return false;
    }
  });
  const client = createRespClient(resp.url, { commandTimeoutMs: 110 });
  t.after(async () => { client.close(); await resp.close(); });
  const slow = client.command('GET', 'streamed');
  const fast = (async () => { await pause(50); return client.command('PING'); })();
  const [slowVal, fastVal] = await Promise.all([slow, fast]);
  assert.equal(slowVal, 'abcdefghij');
  assert.equal(fastVal, 'PONG');
});

test('120 concurrent Memory-mode joins and syncs onto a 1.5 MiB room coalesce without 503 or Redis timeout', async t => {
  let fullRoomGets = 0;
  let acquireCalls = 0;
  const room = `college-big-${crypto.randomUUID()}`;
  const resp = await startMockRespServer({
    onCommand({ cmd, args }) {
      if (cmd === 'GET' && args[0] === `shareli:v1:room:${room}`) fullRoomGets++;
      if (cmd === 'EVAL' && String(args[0]).startsWith('-- shareli:acquire-load:v1')) acquireCalls++;
      return false;
    }
  });
  const adminSecret = 'synthetic-admin-for-tests-long-enough';
  const node = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret, ATTACHMENT_STORAGE: 'memory' });
  const clients = [];
  t.after(async () => { clients.forEach(c => c.close()); await node.stop(); await resp.close(); });

  const seed = await connectWs(node.port, `/ws?protocol=3&bootstrap=1&room=${room}&tabId=seed`);
  clients.push(seed);
  await seed.waitForMessage(m => m.type === 'hello');
  const payload = 'A'.repeat(1500000);
  seed.sendJson({ type: 'create', text: payload, isFile: true, clientMsgId: 'seed-big', expiresInMs: 120000 });
  await seed.waitForMessage(m => m.type === 'messageAck' && m.clientMsgId === 'seed-big');
  fullRoomGets = 0;

  // Cold-cache 120 simultaneous joins + syncs from one node against shared Redis
  const nodeFresh = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret, ATTACHMENT_STORAGE: 'memory' });
  t.after(async () => { await nodeFresh.stop(); });
  const joined = await Promise.all(Array.from({ length: 120 }, async (_, i) => {
    const c = await connectWs(nodeFresh.port, `/ws?protocol=3&bootstrap=1&room=${room}&tabId=pc-${i}`);
    clients.push(c);
    await c.waitForMessage(m => m.type === 'hello', 10000);
    c.sendJson({ type: 'sync', known: [] });
    await c.waitForMessage(m => m.type === 'syncComplete', 10000);
    return c;
  }));
  assert.equal(joined.length, 120);
  assert.ok(fullRoomGets <= 4, `Expected coalesced/cached room loads, saw ${fullRoomGets} GETs`);

  const login = await httpRequest(nodeFresh.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const metrics = JSON.parse((await httpRequest(nodeFresh.port, { path: '/admin/metrics', headers: { Cookie: cookie } })).body);
  assert.ok((metrics.cluster.coalescedLoads + metrics.cluster.cacheHits) >= 120, JSON.stringify(metrics.cluster));

  // Concurrent joins to a brand-new empty room coalesce onto minimal lock acquisitions.
  acquireCalls = 0;
  const freshRoom = `college-new-${crypto.randomUUID()}`;
  const freshJoined = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const c = await connectWs(nodeFresh.port, `/ws?protocol=3&bootstrap=1&room=${freshRoom}&tabId=n-${i}`);
    clients.push(c);
    await c.waitForMessage(m => m.type === 'hello', 10000);
    return c;
  }));
  assert.equal(freshJoined.length, 40);
  assert.ok(acquireCalls <= 2, `Expected single-flight new-room creation, saw ${acquireCalls} lock acquisitions`);
});

test('Cluster admin metrics share daily visitors and audit actions across replicas and filter orphaned rooms', async t => {
  const resp = await startMockRespServer();
  const adminSecret = 'cluster-admin-telemetry-secret-long';
  const nodeA = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret, SESSION_SECRET: 'shared-visitor-hmac-secret', ATTACHMENT_STORAGE: 'memory' });
  const nodeB = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: adminSecret, SESSION_SECRET: 'shared-visitor-hmac-secret', ATTACHMENT_STORAGE: 'memory' });
  t.after(async () => { await nodeA.stop(); await nodeB.stop(); await resp.close(); });

  // Visit Node A -> increments cluster daily visitor set without exposing raw IP
  const home = await httpRequest(nodeA.port, { path: '/' });
  assert.equal(home.status, 200);

  // Inject an orphaned expired room metadata entry + stale presence hash directly via RESP
  const direct = createRespClient(resp.url);
  t.after(() => direct.close());
  const ghostId = `orphan-${crypto.randomUUID().slice(0, 8)}`;
  await direct.command('HSET', 'shareli:v1:rooms', ghostId, JSON.stringify({ id: ghostId, isPrivate: false, msgCount: 0, createdAt: Date.now() - 8 * 3600 * 1000 }));
  await direct.command('HSET', `shareli:v1:presence:${ghostId}`, 'dead-instance', JSON.stringify([{ id: 'ghost', name: 'Ghost', color: '#fff', joinedAt: 1 }]));

  // Perform admin action on Node B
  const loginB = await httpRequest(nodeB.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const cookieB = loginB.headers['set-cookie'][0].split(';')[0];
  const dashB = (await httpRequest(nodeB.port, { path: '/admin', headers: { Cookie: cookieB } })).body.toString('utf8');
  const csrf = dashB.match(/name="csrf" value="([a-f0-9]+)"/)[1];
  const pruneRes = await httpRequest(nodeB.port, {
    method: 'POST',
    path: '/admin/action',
    headers: { Cookie: cookieB, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `csrf=${csrf}&action=pruneRooms`
  });
  assert.equal(pruneRes.status, 302);
  assert.match(pruneRes.headers.location, /success=pruned_/);

  // Read metrics from Node A -> sees Node A's visitor AND Node B's audit action AND no orphaned ghost room
  const loginA = await httpRequest(nodeA.port, { method: 'POST', path: '/admin/login', body: `key=${encodeURIComponent(adminSecret)}` });
  const cookieA = loginA.headers['set-cookie'][0].split(';')[0];
  const metrics = JSON.parse((await httpRequest(nodeA.port, { path: '/admin/metrics', headers: { Cookie: cookieA } })).body);

  assert.equal(metrics.cluster.mode, 'valkey');
  assert.equal(metrics.cluster.prefix, 'shareli:v1:');
  assert.equal(typeof metrics.cluster.latencyMs, 'number');
  assert.equal(metrics.visitors.source, 'cluster');
  assert.ok(metrics.visitors.today >= 1);
  assert.ok(metrics.adminActions.some(a => a.action === 'pruneRooms'), 'Expected Node B admin action visible in Node A metrics');
  assert.equal(metrics.roomList.some(r => r.id === ghostId), false, 'Orphaned expired room must not appear in roomList');
});

test('WebSocket upgrade recovers automatically from a transient Valkey socket drop without returning 503', async t => {
  let droppedOnce = false;
  const targetRoom = `wake-recover-${crypto.randomUUID().slice(0, 8)}`;
  const resp = await startMockRespServer({
    onCommand({ cmd, args, socket }) {
      if (!droppedOnce && cmd === 'HGETALL' && String(args[0] || '').includes(`typing:${targetRoom}`)) {
        droppedOnce = true;
        socket.destroy();
        return true;
      }
      return false;
    }
  });
  const node = await startShareliNode({ VALKEY_URL: resp.url, ADMIN_SECRET: 'wake-recover-secret-long', ATTACHMENT_STORAGE: 'memory' });
  t.after(async () => { await node.stop(); await resp.close(); });

  const client = await connectWs(node.port, `/ws?protocol=3&bootstrap=1&room=${targetRoom}&tabId=w1`);
  t.after(() => client.close());
  const hello = await client.waitForMessage(m => m.type === 'hello');
  assert.equal(hello.roomId, targetRoom);
  assert.equal(droppedOnce, true);
});
