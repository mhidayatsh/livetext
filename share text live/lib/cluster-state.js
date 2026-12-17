// Shared Valkey/Redis state store and Pub/Sub coordinator for multi-node deployments.
const crypto = require('node:crypto');
const { createRespClient } = require('./resp-client');

const ROOM_TTL_SECONDS = 7 * 60 * 60;
const PRESENCE_TTL_MS = 45000;
const TYPING_STALE_MS = 4500;
const MAX_REPORTS = 200;

const COMMIT_BODY_LUA = `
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
  if KEYS[7 + #uploads + i] then redis.call('DEL', KEYS[7 + #uploads + i]) end
  redis.call('HSET', KEYS[5], record.key, cjson.encode({key=record.key,
    uploadUntil=record.uploadUntil, expiresAt=record.expiresAt, deleted=false}))
end
if ARGV[10] == '1' then
  redis.call('DEL', KEYS[1])
end
if typingCleared == 1 then return 2 end
return 1`;

// Lock ownership and all durable room changes are checked/applied atomically.
// A stale writer cannot commit after its lease has expired, even if it resumes.
const COMMIT_ROOM_LUA = `-- shareli:room-commit:v1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end` + COMMIT_BODY_LUA;

// Optimistic 1-RTT commit: succeeds only when no lock is held and revision matches.
// On conflict, returns {0, currentRoomRaw, currentRevision} so callers fall back cleanly.
const COMMIT_ROOM_CAS_LUA = `-- shareli:room-cas:v1
local inserting = ARGV[1] == ''
if redis.call('EXISTS', KEYS[1]) == 1 or
   (inserting and redis.call('EXISTS', KEYS[2], KEYS[4]) > 0) or
   (not inserting and redis.call('GET', KEYS[4]) ~= ARGV[1]) then
  return {0, redis.call('GET', KEYS[2]), redis.call('GET', KEYS[4])}
end` + COMMIT_BODY_LUA;

const ACQUIRE_AND_LOAD_LUA = `-- shareli:acquire-load:v1
if redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX') then
  return {1, redis.call('GET', KEYS[2])}
end
return {0}`;

const LOAD_ROOM_IF_STALE_LUA = `-- shareli:load-if-stale:v1
local rev = redis.call('GET', KEYS[1])
if rev and ARGV[1] ~= '' and rev == ARGV[1] then
  return {1, rev}
end
local raw = redis.call('GET', KEYS[2])
if not raw then return {0, rev} end
return {2, rev, raw}`;

const PREPARE_R2_TICKET_LUA = `-- shareli:r2-prepare:v1
if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
redis.call('HSET', KEYS[1], ARGV[4], ARGV[5])
return 1`;

const CLAIM_R2_VERIFY_LUA = `-- shareli:r2-verify:v1
local raw = redis.call('GET', KEYS[1])
if not raw then return {-1} end
local ticket = cjson.decode(raw)
local now = tonumber(ARGV[4])
if not now then
  local clock = redis.call('TIME')
  now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
end
if ticket.committed or ticket.expiresAt <= now or ticket.owner ~= ARGV[1] or ticket.room ~= ARGV[2] then
  return {-1}
end
if not redis.call('SET', KEYS[2], '1', 'PX', ARGV[3], 'NX') then return {0} end
return {1, raw}`;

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

const MAX_ROOM_CACHE = 128;
const MAX_ROOM_CACHE_BYTES = 96 * 1024 * 1024;
const ROOM_CACHE_TTL_MS = 120000;

function flatToObject(flat) {
  const out = Object.create(null);
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

function createClusterState(env = process.env, options = {}) {
  const url = options.url || detectClusterUrl(env);
  if (!url) return null;

  const prefix = (options.prefix || env.SHARELI_CLUSTER_PREFIX || 'shareli:v1:').trim();
  const client = createRespClient(url);
  const localRoomQueues = new Map();
  const roomCache = new Map();
  const inflightRoomLoads = new Map();
  const inflightRoomMeta = new Map();
  let totalRoomCacheBytes = 0;
  const stats = {
    rejectedCommits: 0,
    casCommits: 0,
    casConflicts: 0,
    publishErrors: 0,
    unlockErrors: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalescedLoads: 0
  };

  const key = suffix => `${prefix}${suffix}`;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  function deleteCachedRoom(roomId) {
    const existing = roomCache.get(roomId);
    if (existing) {
      totalRoomCacheBytes = Math.max(0, totalRoomCacheBytes - existing.rawBytes);
      roomCache.delete(roomId);
    }
  }

  function cacheRoomRaw(roomId, raw, revision, readOnlyRoom = null) {
    if (!raw || !revision) return;
    deleteCachedRoom(roomId);
    inflightRoomLoads.delete(roomId);
    const rawBytes = Buffer.byteLength(raw);
    roomCache.set(roomId, { raw, rawBytes, revision, readOnlyRoom: readOnlyRoom || null, updatedAt: Date.now() });
    totalRoomCacheBytes += rawBytes;
    while (roomCache.size > MAX_ROOM_CACHE || (roomCache.size > 1 && totalRoomCacheBytes > MAX_ROOM_CACHE_BYTES)) {
      deleteCachedRoom(roomCache.keys().next().value);
    }
  }

  function invalidateRoom(roomId) {
    deleteCachedRoom(roomId);
    inflightRoomLoads.delete(roomId);
  }

  function getCachedRoom(roomId) {
    const entry = roomCache.get(roomId);
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > ROOM_CACHE_TTL_MS) {
      deleteCachedRoom(roomId);
      return null;
    }
    roomCache.delete(roomId);
    roomCache.set(roomId, entry);
    try {
      const room = hydrateRoom(entry.raw);
      room.revision = entry.revision;
      return room;
    } catch {
      deleteCachedRoom(roomId);
      return null;
    }
  }

  function getEntryReadOnlyRoom(entry) {
    if (!entry) return null;
    if (!entry.readOnlyRoom) entry.readOnlyRoom = hydrateRoom(entry.raw);
    return entry.readOnlyRoom;
  }

  function parsePresenceMap(all) {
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
    return { users: Array.from(merged.values()), staleFields };
  }

  function parseTypingMap(all) {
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
    return { drafts, stale };
  }

  async function releaseLock(lockKey, token) {
    // Never fall back to GET + DEL: another owner may acquire between them.
    try { await client.command('EVAL', UNLOCK_LUA, '1', lockKey, token); }
    catch { stats.unlockErrors++; } // The lease expires; never delete a new owner's lock.
  }

  async function acquireAndLoad(roomId, ttlMs = 4000, waitMs = 5000) {
    const token = crypto.randomUUID();
    const deadline = Date.now() + waitMs;
    const lockKey = key(`lock:${roomId}`);
    const roomKey = key(`room:${roomId}`);
    while (Date.now() < deadline) {
      const reply = await client.command('EVAL', ACQUIRE_AND_LOAD_LUA, '2', lockKey, roomKey, token, String(ttlMs));
      if (Array.isArray(reply) && reply[0] === 1) {
        return { token, initialRaw: typeof reply[1] === 'string' ? reply[1] : null };
      }
      await pause(10 + Math.floor(Math.random() * 20));
    }
    throw new Error('Room busy, please retry.');
  }

  async function acquireLock(lockKey, ttlMs = 4000, waitMs = 3500) {
    const token = crypto.randomUUID();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const ok = await client.command('SET', lockKey, token, 'PX', String(ttlMs), 'NX');
      if (ok === 'OK') return token;
      await pause(10 + Math.floor(Math.random() * 20));
    }
    throw new Error('Room busy, please retry.');
  }

  function enqueueRoom(roomId, task) {
    const prev = localRoomQueues.get(roomId) || Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    const settled = run.catch(() => {});
    localRoomQueues.set(roomId, settled);
    settled.then(() => { if (localRoomQueues.get(roomId) === settled) localRoomQueues.delete(roomId); });
    return run;
  }

  /** Serializes local operations first, then holds a distributed lock per room. */
  function withRoomLock(roomId, fn) {
    return enqueueRoom(roomId, async () => {
      const { token, initialRaw } = await acquireAndLoad(roomId);
      const lease = { roomId, token, released: false, typingCleared: false, initialRaw };
      try { return await fn(lease); }
      finally { if (!lease.released) await releaseLock(key(`lock:${roomId}`), token); }
    });
  }

  function buildCommitPayload(roomId, room, guardArg, { ttlSeconds = ROOM_TTL_SECONDS, deletedObjects = [], committedObjects = [], releaseLock: releaseInline = false, clearTypingClientId = '' } = {}) {
    const revision = crypto.randomUUID();
    const isFileMsg = m => typeof m.isFile === 'boolean' ? m.isFile : Boolean(m.object || (m.text && m.text.length > 40000));
    const meta = room ? {
      id: room.id,
      isPrivate: Boolean(room.adminToken),
      msgCount: room.messages.length,
      fileCount: room.messages.reduce((n, m) => n + (isFileMsg(m) ? 1 : 0), 0),
      totalBytes: room.messages.reduce((sum, m) => sum + (m.object?.bytes || (m.text ? Buffer.byteLength(String(m.text), 'utf8') : 0)), 0),
      sharingPausedUntil: room.sharingPausedUntil || 0,
      createdAt: room.createdAt || Date.now(),
      lastActiveAt: room.lastActiveAt || Date.now()
    } : {};
    const serialized = room ? serializeRoom({ ...room, revision }) : '';
    const keys = [
      key(`lock:${roomId}`), key(`room:${roomId}`), key('rooms'),
      key(`revision:${roomId}`), key('r2objects'), key(`typing:${roomId}`), key(`presence:${roomId}`),
      ...committedObjects.map(record => key(`r2ticket:${record.token}`)),
      ...committedObjects.map(record => key(`r2verify:${record.token}`))
    ];
    const argv = [
      guardArg, serialized, String(ttlSeconds), JSON.stringify(meta), roomId, revision,
      room ? 'save' : 'delete', JSON.stringify(deletedObjects.filter(Boolean).map(object => object.key)),
      JSON.stringify(committedObjects), releaseInline ? '1' : '0', clearTypingClientId || ''
    ];
    return { revision, serialized, keys, argv };
  }

  async function commitRoom(roomId, room, options = {}) {
    const { lease, releaseLock: releaseInline = false } = options;
    if (!lease || lease.roomId !== roomId) throw new Error('Room write requires its lock lease.');
    const { revision, serialized, keys, argv } = buildCommitPayload(roomId, room, lease.token, options);
    const result = await client.command('EVAL', COMMIT_ROOM_LUA, String(keys.length), ...keys, ...argv);
    if (result !== 1 && result !== 2) {
      stats.rejectedCommits++;
      invalidateRoom(roomId);
      throw new Error(result === -1 ? 'Upload expired or already used. Please retry.' : 'Room lock expired. Please retry.');
    }
    if (releaseInline) lease.released = true;
    lease.typingCleared = result === 2;
    if (room) {
      room.revision = revision;
      cacheRoomRaw(roomId, serialized, revision);
    } else {
      invalidateRoom(roomId);
    }
    return revision;
  }

  async function commitRoomCas(roomId, room, expectedRevision, options = {}) {
    const { revision, serialized, keys, argv } = buildCommitPayload(roomId, room, expectedRevision, options);
    const reply = await client.command('EVAL', COMMIT_ROOM_CAS_LUA, String(keys.length), ...keys, ...argv);
    const code = Array.isArray(reply) ? reply[0] : reply;
    if (code === -1) {
      stats.rejectedCommits++;
      throw new Error('Upload expired or already used. Please retry.');
    }
    if (code === 1 || code === 2) {
      stats.casCommits++;
      if (room) {
        room.revision = revision;
        cacheRoomRaw(roomId, serialized, revision);
      } else {
        invalidateRoom(roomId);
      }
      return { committed: true, revision, typingCleared: code === 2 };
    }
    stats.casConflicts++;
    const freshRaw = Array.isArray(reply) && typeof reply[1] === 'string' ? reply[1] : null;
    const freshRevision = Array.isArray(reply) && typeof reply[2] === 'string' ? reply[2] : null;
    if (freshRaw && freshRevision) cacheRoomRaw(roomId, freshRaw, freshRevision);
    else invalidateRoom(roomId);
    return { committed: false };
  }

  /** Executes a room mutation optimistically in 1 RTT via revision CAS, falling back to a 2-RTT lock+load. */
  function runRoomTransaction(roomId, fn, { optimistic = true, tryInsert = false, ttlSeconds = ROOM_TTL_SECONDS } = {}) {
    return enqueueRoom(roomId, async () => {
      // A missing room can be inserted in one round trip. Any concurrent
      // creation, tombstone or existing lease forces a fresh locked read.
      if (tryInsert) {
        const tx = await fn(null, { optimistic: true });
        if (tx?.dirty && tx.room && !tx.deleteRoom) {
          const cas = await commitRoomCas(roomId, tx.room, '', { ttlSeconds });
          if (cas.committed) {
            tx.onCommit?.(false);
            return tx.result;
          }
        }
      }
      if (optimistic) {
        const cached = getCachedRoom(roomId);
        if (cached && cached.revision) {
          const tx = await fn(cached, { optimistic: true });
          if (!tx?.dirty && !tx?.deleteRoom) {
            tx?.onCommit?.(false);
            return tx?.result;
          }
          const cas = await commitRoomCas(roomId, tx.deleteRoom ? null : (tx.room || cached), cached.revision, {
            ttlSeconds,
            deletedObjects: tx.deletedObjects,
            committedObjects: tx.committedObjects,
            clearTypingClientId: tx.clearTypingClientId
          });
          if (cas.committed) {
            tx.onCommit?.(cas.typingCleared);
            return tx.result;
          }
        }
      }

      const { token, initialRaw } = await acquireAndLoad(roomId);
      const lease = { roomId, token, released: false, typingCleared: false, initialRaw };
      try {
        let room = null;
        if (initialRaw) {
          room = hydrateRoom(initialRaw);
          if (room?.revision) cacheRoomRaw(roomId, initialRaw, room.revision);
        }
        const tx = await fn(room, { optimistic: false, lease });
        if (tx?.deleteRoom) {
          await commitRoom(roomId, null, { lease, deletedObjects: tx.deletedObjects, releaseLock: true, ttlSeconds });
          tx.onCommit?.(false);
        } else if (tx?.dirty) {
          await commitRoom(roomId, tx.room || room, {
            lease,
            deletedObjects: tx.deletedObjects,
            committedObjects: tx.committedObjects,
            releaseLock: true,
            clearTypingClientId: tx.clearTypingClientId,
            ttlSeconds
          });
          tx.onCommit?.(lease.typingCleared);
        } else {
          tx?.onCommit?.(false);
        }
        return tx?.result;
      } finally {
        if (!lease.released) await releaseLock(key(`lock:${roomId}`), token);
      }
    });
  }

  async function fetchFreshRoomPair(roomId) {
    const [rev, raw] = await client.pipeline([
      ['GET', key(`revision:${roomId}`)],
      ['GET', key(`room:${roomId}`)]
    ]);
    return { rev, raw };
  }

  /** Coalesces concurrent room reads and skips multi-MB transfers when revision matches cache. */
  function loadRoomEntry(roomId) {
    const inflight = inflightRoomLoads.get(roomId);
    if (inflight) {
      stats.coalescedLoads++;
      return inflight;
    }
    let promise;
    promise = (async () => {
      const cached = roomCache.get(roomId);
      const validCached = cached && (Date.now() - cached.updatedAt <= ROOM_CACHE_TTL_MS) ? cached : null;
      let status = 0;
      let rev = null;
      let raw = null;
      if (validCached?.revision) {
        try {
          const reply = await client.command('EVAL', LOAD_ROOM_IF_STALE_LUA, '2',
            key(`revision:${roomId}`), key(`room:${roomId}`), validCached.revision);
          status = Array.isArray(reply) ? reply[0] : 0;
          rev = Array.isArray(reply) ? reply[1] : null;
          raw = Array.isArray(reply) ? reply[2] : null;
        } catch (err) {
          if (!/unknown command|noscript/i.test(err?.message || '')) throw err;
          ({ rev, raw } = await fetchFreshRoomPair(roomId));
          status = raw ? 2 : 0;
        }
      } else {
        ({ rev, raw } = await fetchFreshRoomPair(roomId));
        status = raw ? 2 : 0;
      }

      if (status === 1 && validCached) {
        stats.cacheHits++;
        if (inflightRoomLoads.get(roomId) === promise) {
          cacheRoomRaw(roomId, validCached.raw, validCached.revision, validCached.readOnlyRoom);
          return roomCache.get(roomId);
        }
        return validCached;
      }
      if (status === 0 || typeof raw !== 'string') {
        stats.cacheMisses++;
        if (inflightRoomLoads.get(roomId) === promise) deleteCachedRoom(roomId);
        return null;
      }
      stats.cacheMisses++;
      const parsed = hydrateRoom(raw);
      const resolvedRev = (typeof rev === 'string' && rev) || parsed.revision || null;
      if (resolvedRev) parsed.revision = resolvedRev;
      const entry = {
        raw,
        rawBytes: Buffer.byteLength(raw),
        revision: resolvedRev,
        readOnlyRoom: parsed,
        updatedAt: Date.now()
      };
      if (inflightRoomLoads.get(roomId) === promise) {
        if (resolvedRev) {
          cacheRoomRaw(roomId, raw, resolvedRev, parsed);
          return roomCache.get(roomId) || entry;
        }
        deleteCachedRoom(roomId);
      }
      return entry;
    })().finally(() => {
      if (inflightRoomLoads.get(roomId) === promise) inflightRoomLoads.delete(roomId);
    });
    inflightRoomLoads.set(roomId, promise);
    return promise;
  }

  function loadSharedUpgradeMeta(roomId, includePresence) {
    const metaKey = `${roomId}:${includePresence ? 1 : 0}`;
    const inflight = inflightRoomMeta.get(metaKey);
    if (inflight) return inflight;
    const cmds = [['HGETALL', key(`typing:${roomId}`)]];
    if (includePresence) cmds.push(['HGETALL', key(`presence:${roomId}`)]);
    const promise = client.pipeline(cmds).then(([typingFlat, presenceFlat]) => {
      const typingParsed = parseTypingMap(flatToObject(typingFlat));
      if (typingParsed.stale.length) {
        void client.command('HDEL', key(`typing:${roomId}`), ...typingParsed.stale).catch(() => {});
      }
      let presence = [];
      if (includePresence && presenceFlat) {
        const parsed = parsePresenceMap(flatToObject(presenceFlat));
        if (parsed.staleFields.length) {
          void client.command('HDEL', key(`presence:${roomId}`), ...parsed.staleFields).catch(() => {});
        }
        presence = parsed.users;
      }
      return { drafts: typingParsed.drafts, presence };
    }).finally(() => {
      if (inflightRoomMeta.get(metaKey) === promise) inflightRoomMeta.delete(metaKey);
    });
    inflightRoomMeta.set(metaKey, promise);
    return promise;
  }

  return {
    stats,
    prefix,
    hydrateRoom,
    isReady: () => client.isReady(),
    close: () => client.close(),
    getCachedRoom,
    invalidateRoom,
    runRoomTransaction,
    async pingLatencyMs() {
      const t0 = Date.now();
      await client.command('PING');
      return Math.max(1, Date.now() - t0);
    },

    async loadRoom(roomId) {
      const entry = await loadRoomEntry(roomId);
      return entry ? hydrateRoom(entry.raw) : null;
    },

    async loadRoomSnapshot(roomId) {
      const entry = await loadRoomEntry(roomId);
      return entry ? getEntryReadOnlyRoom(entry) : null;
    },

    async loadUpgradeBundle(roomId, abuseKey, authKey, includePresence = false) {
      const userCmds = [['GET', key(`abuse:${abuseKey}`)]];
      if (roomId !== 'public') userCmds.push(['GET', key(`fail:room:${authKey}`)]);
      const [roomEntry, sharedMeta, userResults] = await Promise.all([
        loadRoomEntry(roomId),
        loadSharedUpgradeMeta(roomId, includePresence),
        client.pipeline(userCmds)
      ]);
      const room = roomEntry ? getEntryReadOnlyRoom(roomEntry) : null;
      const [abuseRaw, failRaw] = userResults || [];
      let abuse = null;
      if (abuseRaw) { try { abuse = JSON.parse(abuseRaw); } catch {} }
      let failedAttempt = null;
      if (failRaw) { try { failedAttempt = JSON.parse(failRaw); } catch {} }
      return { room, drafts: sharedMeta.drafts, abuse, failedAttempt, presence: sharedMeta.presence };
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
        catch { list.push({ id, isPrivate: false, msgCount: 0, fileCount: 0, totalBytes: 0, createdAt: Date.now() }); }
      }
      return list;
    },

    async listAdminRoomDetails() {
      const summaries = await this.listRoomSummaries();
      if (summaries.length === 0) return [];
      const cmds = [];
      for (const s of summaries) {
        cmds.push(['EXISTS', key(`room:${s.id}`)]);
        cmds.push(['HGETALL', key(`presence:${s.id}`)]);
      }
      const replies = await client.pipeline(cmds);
      const cleanupCmds = [];
      const out = [];
      for (let i = 0; i < summaries.length; i++) {
        const s = summaries[i];
        const exists = Number(replies[i * 2]) > 0;
        const { users, staleFields } = parsePresenceMap(flatToObject(replies[i * 2 + 1]));
        if (staleFields.length) {
          cleanupCmds.push(['HDEL', key(`presence:${s.id}`), ...staleFields]);
        }
        if (!exists && users.length === 0) {
          cleanupCmds.push(['HDEL', key('rooms'), s.id], ['DEL', key(`typing:${s.id}`)], ['DEL', key(`presence:${s.id}`)]);
          continue;
        }
        out.push({
          ...s,
          exists,
          userCount: users.length,
          fileCount: Number(s.fileCount) || 0,
          totalBytes: Number(s.totalBytes) || 0
        });
      }
      if (cleanupCmds.length) void client.pipeline(cleanupCmds).catch(() => {});
      return out;
    },

    async removeOrphanedRoom(roomId) {
      await client.pipeline([
        ['HDEL', key('rooms'), roomId],
        ['DEL', key(`presence:${roomId}`)],
        ['DEL', key(`typing:${roomId}`)],
        ['DEL', key(`revision:${roomId}`)]
      ]);
    },

    async trackDailyVisitor(dateKey, visitorHash) {
      const vKey = key(`visitors:${dateKey}`);
      await client.pipeline([
        ['SADD', vKey, visitorHash],
        ['EXPIRE', vKey, '172800']
      ]);
    },

    async getDailyVisitorCount(dateKey) {
      return Number(await client.command('SCARD', key(`visitors:${dateKey}`))) || 0;
    },

    async recordAuditEntry(entry) {
      const aKey = key('audit');
      await client.pipeline([
        ['LPUSH', aKey, JSON.stringify(entry)],
        ['LTRIM', aKey, '0', '99'],
        ['EXPIRE', aKey, '2592000']
      ]);
    },

    async listAuditEntries() {
      const raw = await client.command('LRANGE', key('audit'), '0', '99');
      if (!Array.isArray(raw)) return [];
      const out = [];
      for (const item of raw) {
        try {
          const e = JSON.parse(item);
          if (e && ['at', 'actor', 'action', 'room', 'outcome'].every(k => typeof e[k] === 'string')) out.push(e);
        } catch {}
      }
      return out;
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
      await client.pipeline([
        ['HSET', pKey, instanceId, entry],
        ['EXPIRE', pKey, '60']
      ]);
    },

    async getMergedPresence(roomId) {
      const pKey = key(`presence:${roomId}`);
      const { users, staleFields } = parsePresenceMap(await client.hgetall(pKey));
      if (staleFields.length) await client.command('HDEL', pKey, ...staleFields).catch(() => {});
      return users;
    },

    async setTypingDraft(roomId, clientId, draft) {
      const tKey = key(`typing:${roomId}`);
      if (!draft) {
        const [, allFlat] = await client.pipeline([
          ['HDEL', tKey, clientId],
          ['HGETALL', tKey]
        ]);
        const { drafts, stale } = parseTypingMap(flatToObject(allFlat));
        if (stale.length) void client.command('HDEL', tKey, ...stale).catch(() => {});
        return drafts;
      }
      const [, , allFlat] = await client.pipeline([
        ['HSET', tKey, clientId, JSON.stringify(draft)],
        ['EXPIRE', tKey, '15'],
        ['HGETALL', tKey]
      ]);
      const { drafts, stale } = parseTypingMap(flatToObject(allFlat));
      if (stale.length) void client.command('HDEL', tKey, ...stale).catch(() => {});
      return drafts;
    },

    async clearTypingDrafts(roomId) {
      await client.command('DEL', key(`typing:${roomId}`));
    },

    async getActiveTypingDrafts(roomId) {
      const tKey = key(`typing:${roomId}`);
      const { drafts, stale } = parseTypingMap(await client.hgetall(tKey));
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
    async prepareR2Ticket(record, ttlSec = 140, maxObjects = 1000) {
      const entry = { key: record.key, uploadUntil: record.uploadUntil, expiresAt: record.expiresAt, deleted: Boolean(record.deleted) };
      const ok = await client.command('EVAL', PREPARE_R2_TICKET_LUA, '2',
        key('r2objects'), key(`r2ticket:${record.token}`),
        String(maxObjects), JSON.stringify(record), String(ttlSec), record.key, JSON.stringify(entry));
      return ok === 1;
    },
    async claimR2Verify(token, owner, room, lockTtlMs = 15000, nowMs = Date.now()) {
      const reply = await client.command('EVAL', CLAIM_R2_VERIFY_LUA, '2',
        key(`r2ticket:${token}`), key(`r2verify:${token}`), owner, room, String(lockTtlMs), String(nowMs));
      if (!Array.isArray(reply) || reply[0] === -1) return { status: 'expired' };
      if (reply[0] === 0) return { status: 'busy' };
      try { return { status: 'ok', record: JSON.parse(reply[1]) }; }
      catch { return { status: 'expired' }; }
    },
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
