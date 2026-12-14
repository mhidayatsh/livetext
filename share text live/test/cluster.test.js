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

const { startMockRespServer, startShareliNode, connectWs, httpRequest } = require('./helpers/cluster');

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
