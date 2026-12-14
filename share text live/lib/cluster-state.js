// Shared Valkey/Redis state store and Pub/Sub coordinator for multi-node deployments.
const crypto = require('node:crypto');
const { createRespClient } = require('./resp-client');

const ROOM_TTL_SECONDS = 7 * 60 * 60;
const PRESENCE_TTL_MS = 45000;
const TYPING_STALE_MS = 4500;
const MAX_REPORTS = 200;

// Lock ownership and all durable room changes are checked/applied atomically.
// A stale writer cannot commit after its lease has expired, even if it resumes.
const COMMIT_ROOM_LUA = `-- shareli:room-commit:v1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local removed = cjson.decode(ARGV[8])
local uploads = cjson.decode(ARGV[9])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
for i, record in ipairs(uploads) do
  local raw = redis.call('GET', KEYS[7 + i])
  if not raw then return -1 end
  local ticket = cjson.decode(raw)
  if ticket.committed or ticket.expiresAt <= now or ticket.key ~= record.key or
     ticket.owner ~= record.owner or ticket.room ~= ARGV[5] then return -1 end
end
local typingCleared = 0
if ARGV[7] == 'delete' then
  redis.call('DEL', KEYS[2], KEYS[6], KEYS[7])
  redis.call('HDEL', KEYS[3], ARGV[5])
else
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  redis.call('HSET', KEYS[3], ARGV[5], ARGV[4])
  if ARGV[11] and ARGV[11] ~= '' then
    typingCleared = redis.call('HDEL', KEYS[6], ARGV[11])
  end
end
redis.call('SET', KEYS[4], ARGV[6], 'EX', ARGV[3])
for _, objectKey in ipairs(removed) do
  local raw = redis.call('HGET', KEYS[5], objectKey)
  if raw then
    local entry = cjson.decode(raw)
    entry.deleted = true
    redis.call('HSET', KEYS[5], objectKey, cjson.encode(entry))
  end
end
for i, record in ipairs(uploads) do
  redis.call('DEL', KEYS[7 + i])
  redis.call('HSET', KEYS[5], record.key, cjson.encode({key=record.key,
    uploadUntil=record.uploadUntil, expiresAt=record.expiresAt, deleted=false}))
end
if ARGV[10] == '1' then
  redis.call('DEL', KEYS[1])
end
if typingCleared == 1 then return 2 end
return 1`;

const UNLOCK_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function detectClusterUrl(env = process.env) {
  for (const key of ['VALKEY_URL', 'REDIS_URL', 'REDIS_PRIVATE_URL', 'UPSTASH_REDIS_URL']) {
    const val = typeof env[key] === 'string' ? env[key].trim() : '';
    if (val) return val;
  }
  const dbUrl = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (/^(rediss?|valkeys?):\/\//i.test(dbUrl)) return dbUrl;
  return '';
}

function serializeRoom(room) {
  return JSON.stringify({
    id: room.id,
    revision: room.revision || null,
    messages: (room.messages || []).map(m => ({ ...m, seenBy: m.seenBy instanceof Set ? [...m.seenBy] : (Array.isArray(m.seenBy) ? m.seenBy : []) })),
    processedCreates: room.processedCreates instanceof Map ? [...room.processedCreates.entries()] : [],
    pinnedMessageIds: Array.isArray(room.pinnedMessageIds) ? room.pinnedMessageIds : [],
    pinnedMessageId: room.pinnedMessageId || null,
    adminToken: room.adminToken || null,
    authHash: room.authHash || null,
    sharingPausedUntil: room.sharingPausedUntil || 0,
    createdAt: room.createdAt || Date.now(),
    lastActiveAt: room.lastActiveAt || Date.now()
  });
}

function hydrateRoom(raw) {
  const data = JSON.parse(raw);
  return {
    id: data.id,
    revision: data.revision || null,
    messages: (data.messages || []).map(m => ({
      ...m,
      seenBy: new Set(Array.isArray(m.seenBy) ? m.seenBy : (m.authorId ? [m.authorId] : []))
    })),
    processedCreates: new Map(Array.isArray(data.processedCreates) ? data.processedCreates : []),
    typingDrafts: new Map(),
    pinnedMessageIds: Array.isArray(data.pinnedMessageIds) ? data.pinnedMessageIds : [],
    pinnedMessageId: data.pinnedMessageId || null,
    adminToken: data.adminToken || null,
    authHash: data.authHash || null,
    sharingPausedUntil: data.sharingPausedUntil || 0,
    createdAt: data.createdAt || Date.now(),
    lastActiveAt: data.lastActiveAt || Date.now()
  };
}

function createClusterState(env = process.env, options = {}) {
  const url = options.url || detectClusterUrl(env);
  if (!url) return null;

  const prefix = (options.prefix || env.SHARELI_CLUSTER_PREFIX || 'shareli:v1:').trim();
  const client = createRespClient(url);
  const localRoomQueues = new Map();
  const stats = { rejectedCommits: 0, publishErrors: 0, unlockErrors: 0 };

  const key = suffix => `${prefix}${suffix}`;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function releaseLock(lockKey, token) {
    // Never fall back to GET + DEL: another owner may acquire between them.
    try { await client.command('EVAL', UNLOCK_LUA, '1', lockKey, token); }
    catch { stats.unlockErrors++; } // The lease expires; never delete a new owner's lock.
  }

  async function acquireLock(lockKey, ttlMs = 4000, waitMs = 3500) {
    const token = crypto.randomUUID();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const ok = await client.command('SET', lockKey, token, 'PX', String(ttlMs), 'NX');
      if (ok === 'OK') return token;
      await pause(15 + Math.floor(Math.random() * 25));
    }
    throw new Error('Room busy, please retry.');
  }

  /** Serializes local operations first, then holds a distributed lock per room. */
  function withRoomLock(roomId, fn) {
    const prev = localRoomQueues.get(roomId) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const lockKey = key(`lock:${roomId}`);
      const token = await acquireLock(lockKey);
      const lease = { roomId, token, released: false, typingCleared: false };
      try { return await fn(lease); }
      finally { if (!lease.released) await releaseLock(lockKey, token); }
    });
    const settled = run.catch(() => {});
    localRoomQueues.set(roomId, settled);
    settled.then(() => { if (localRoomQueues.get(roomId) === settled) localRoomQueues.delete(roomId); });
    return run;
  }

  async function commitRoom(roomId, room, { lease, ttlSeconds = ROOM_TTL_SECONDS, deletedObjects = [], committedObjects = [], releaseLock: releaseInline = false, clearTypingClientId = '' } = {}) {
    if (!lease || lease.roomId !== roomId) throw new Error('Room write requires its lock lease.');
    const revision = crypto.randomUUID();
    const meta = room ? {
      id: room.id, isPrivate: Boolean(room.adminToken), msgCount: room.messages.length,
      sharingPausedUntil: room.sharingPausedUntil || 0, createdAt: room.createdAt || Date.now(),
      lastActiveAt: room.lastActiveAt || Date.now()
    } : {};
    const keys = [key(`lock:${roomId}`), key(`room:${roomId}`), key('rooms'),
      key(`revision:${roomId}`), key('r2objects'), key(`typing:${roomId}`), key(`presence:${roomId}`),
      ...committedObjects.map(record => key(`r2ticket:${record.token}`))];
    const result = await client.command('EVAL', COMMIT_ROOM_LUA, String(keys.length), ...keys,
      lease.token, room ? serializeRoom({ ...room, revision }) : '', String(ttlSeconds),
      JSON.stringify(meta), roomId, revision, room ? 'save' : 'delete',
      JSON.stringify(deletedObjects.filter(Boolean).map(object => object.key)), JSON.stringify(committedObjects),
      releaseInline ? '1' : '0', clearTypingClientId || '');
    if (result !== 1 && result !== 2) {
      stats.rejectedCommits++;
      throw new Error(result === -1 ? 'Upload expired or already used. Please retry.' : 'Room lock expired. Please retry.');
    }
    if (releaseInline) lease.released = true;
    lease.typingCleared = result === 2;
    if (room) room.revision = revision;
    return revision;
  }

  return {
    stats,
    isReady: () => client.isReady(),
    close: () => client.close(),

    async loadRoom(roomId) {
      const raw = await client.command('GET', key(`room:${roomId}`));
      return raw ? hydrateRoom(raw) : null;
    },

    async saveRoom(room, options = {}) {
      return commitRoom(room.id, room, options);
    },

    async deleteRoom(roomId, options = {}) {
      return commitRoom(roomId, null, options);
    },

    async getRoomRevision(roomId) {
      return client.command('GET', key(`revision:${roomId}`));
    },

    async listRoomSummaries() {
      const all = await client.hgetall(key('rooms'));
      const list = [];
      for (const [id, raw] of Object.entries(all)) {
        try { list.push(JSON.parse(raw)); }
        catch { list.push({ id, isPrivate: false, msgCount: 0, createdAt: Date.now() }); }
      }
      return list;
    },

    withRoomLock,

    async getAbuseState(abuseKey) {
      const raw = await client.command('GET', key(`abuse:${abuseKey}`));
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },

    async saveAbuseState(abuseKey, state, ttlSeconds = 900) {
      const muteRemain = state.mutedUntil > Date.now() ? Math.ceil((state.mutedUntil - Date.now()) / 1000) + 60 : 0;
      const ttl = Math.max(ttlSeconds, muteRemain);
      await client.command('SET', key(`abuse:${abuseKey}`), JSON.stringify(state), 'EX', String(ttl));
    },

    async getFailedAttempt(scope, attemptKey) {
      const raw = await client.command('GET', key(`fail:${scope}:${attemptKey}`));
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },

    async recordFailedAttempt(scope, attemptKey, windowMs) {
      const fullKey = key(`fail:${scope}:${attemptKey}`);
      const prev = await this.getFailedAttempt(scope, attemptKey);
      const valid = prev && (Date.now() - prev.lastAttempt) < windowMs;
      const next = { count: (valid ? prev.count : 0) + 1, lastAttempt: Date.now() };
      await client.command('SET', fullKey, JSON.stringify(next), 'EX', String(Math.ceil(windowMs / 1000) + 60));
      return next;
    },

    async clearFailedAttempt(scope, attemptKey) {
      await client.command('DEL', key(`fail:${scope}:${attemptKey}`));
    },

    async updatePresence(roomId, instanceId, users) {
      const pKey = key(`presence:${roomId}`);
      if (!users.length) {
        await client.command('HDEL', pKey, instanceId);
        return;
      }
      const entry = JSON.stringify({ expiresAt: Date.now() + PRESENCE_TTL_MS, users });
      await client.command('HSET', pKey, instanceId, entry);
      await client.command('EXPIRE', pKey, '60');
    },

    async getMergedPresence(roomId) {
      const pKey = key(`presence:${roomId}`);
      const all = await client.hgetall(pKey);
      const now = Date.now();
      const merged = new Map();
      const staleFields = [];
      for (const [inst, raw] of Object.entries(all)) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || parsed.expiresAt <= now) { staleFields.push(inst); continue; }
          for (const u of parsed.users || []) {
            if (u && u.id && !merged.has(u.id)) merged.set(u.id, u);
          }
        } catch { staleFields.push(inst); }
      }
      if (staleFields.length) await client.command('HDEL', pKey, ...staleFields).catch(() => {});
      return Array.from(merged.values());
    },

    async setTypingDraft(roomId, clientId, draft) {
      const tKey = key(`typing:${roomId}`);
      if (!draft) {
        await client.command('HDEL', tKey, clientId);
      } else {
        await client.command('HSET', tKey, clientId, JSON.stringify(draft));
        await client.command('EXPIRE', tKey, '15');
      }
      return this.getActiveTypingDrafts(roomId);
    },

    async clearTypingDrafts(roomId) {
      await client.command('DEL', key(`typing:${roomId}`));
    },

    async getActiveTypingDrafts(roomId) {
      const tKey = key(`typing:${roomId}`);
      const all = await client.hgetall(tKey);
      const now = Date.now();
      const drafts = [];
      const stale = [];
      for (const [cid, raw] of Object.entries(all)) {
        try {
          const d = JSON.parse(raw);
          if (!d || now - d.updatedAt > TYPING_STALE_MS) stale.push(cid);
          else drafts.push(d);
        } catch { stale.push(cid); }
      }
      if (stale.length) await client.command('HDEL', tKey, ...stale).catch(() => {});
      return drafts;
    },

    async listReports() {
      const raw = await client.command('GET', key('reports'));
      if (!raw) return [];
      try { const arr = JSON.parse(raw); return Array.isArray(arr) ? arr : []; } catch { return []; }
    },

    async addReport(report) {
      const lock = await acquireLock(key('lock:reports'), 3000, 2000);
      try {
        const list = await this.listReports();
        if (!list.some(r => r.room === report.room && r.messageId === report.messageId && r.reporter === report.reporter)) {
          list.unshift(report);
          if (list.length > MAX_REPORTS) list.length = MAX_REPORTS;
          await client.command('SET', key('reports'), JSON.stringify(list), 'EX', String(ROOM_TTL_SECONDS));
        }
      } finally { await releaseLock(key('lock:reports'), lock); }
    },

    async updateReport(reportId, status) {
      const lock = await acquireLock(key('lock:reports'), 3000, 2000);
      try {
        const list = await this.listReports();
        const found = list.find(r => r.id === reportId);
        if (!found) return null;
        found.status = status;
        await client.command('SET', key('reports'), JSON.stringify(list), 'EX', String(ROOM_TTL_SECONDS));
        return found;
      } finally { await releaseLock(key('lock:reports'), lock); }
    },

    // R2 shared ticket & object tombstone primitives
    async putR2Ticket(token, record, ttlSec = 140) {
      await Promise.all([
        client.command('SET', key(`r2ticket:${token}`), JSON.stringify(record), 'EX', String(ttlSec)),
        this.trackR2Object(record)
      ]);
    },
    async getR2Ticket(token) {
      const raw = await client.command('GET', key(`r2ticket:${token}`));
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },
    async deleteR2Ticket(token) {
      await client.command('DEL', key(`r2ticket:${token}`));
    },
    async acquireR2VerifyLock(token) {
      return (await client.command('SET', key(`r2verify:${token}`), '1', 'PX', '15000', 'NX')) === 'OK';
    },
    async releaseR2VerifyLock(token) {
      await client.command('DEL', key(`r2verify:${token}`)).catch(() => {});
    },
    async trackR2Object(record) {
      const entry = { key: record.key, uploadUntil: record.uploadUntil, expiresAt: record.expiresAt, deleted: Boolean(record.deleted) };
      await client.command('HSET', key('r2objects'), record.key, JSON.stringify(entry));
    },
    async markR2ObjectDeleted(objectKey) {
      const raw = await client.command('HGET', key('r2objects'), objectKey);
      if (!raw) return;
      try {
        const entry = JSON.parse(raw);
        entry.deleted = true;
        await client.command('HSET', key('r2objects'), objectKey, JSON.stringify(entry));
      } catch {}
    },
    async listR2Objects() {
      const all = await client.hgetall(key('r2objects'));
      const out = [];
      for (const raw of Object.values(all)) {
        try { out.push(JSON.parse(raw)); } catch {}
      }
      return out;
    },
    async countR2Objects() {
      return Number(await client.command('HLEN', key('r2objects'))) || 0;
    },
    async deleteR2ObjectRecord(objectKey) {
      await client.command('HDEL', key('r2objects'), objectKey);
    },
    async acquireSweepLock() {
      return (await client.command('SET', key('r2sweep'), '1', 'PX', '10000', 'NX')) === 'OK';
    },
    async acquireCleanupLock() {
      return (await client.command('SET', key('roomcleanup'), '1', 'PX', '25000', 'NX')) === 'OK';
    },
    async ensureSharedSecret(fallback) {
      const sKey = key('session_secret');
      await client.command('SET', sKey, fallback, 'NX');
      return (await client.command('GET', sKey)) || fallback;
    },

    async publish(event) {
      try { await client.command('PUBLISH', key('events'), JSON.stringify(event)); }
      catch (error) { stats.publishErrors++; throw error; }
    },

    subscribe(handler) {
      return client.subscribe(key('events'), raw => {
        try { handler(JSON.parse(raw)); } catch {}
      });
    }
  };
}

module.exports = { createClusterState, detectClusterUrl, serializeRoom, hydrateRoom };
