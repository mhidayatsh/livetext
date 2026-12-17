const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { packAttachment, unpackAttachment } = require("./lib/attachment-wire");
const { createAdminAuth } = require("./lib/admin-auth");
const { createR2Store } = require("./lib/r2-store");
const { createClusterState } = require("./lib/cluster-state");
const clusterStore = createClusterState();
const r2Store = createR2Store(process.env, { cluster: clusterStore });
const REMOTE_ATTACHMENT = Symbol("verifiedR2Attachment");
const { createAdminAudit } = require("./lib/admin-audit");

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  'X-XSS-Protection': '1; mode=block',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self' wss: ws: data: blob:; media-src 'self' data: blob:; form-action 'self';"
};

if (r2Store) SECURITY_HEADERS['Content-Security-Policy'] = SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", `connect-src 'self' ${r2Store.origin}`);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const BUILD_ID = "82";
const INSTANCE_ID = crypto.randomBytes(6).toString('hex'); // Non-sensitive per-process ID for single-instance routing checks.
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_TEXT_LENGTH = 12000000; // ~12MB to support encrypted file uploads (5MB raw → ~9MB after double base64)
const DEFAULT_EXPIRES_IN_MS = 2 * 60 * 1000;
const MAX_EXPIRES_IN_MS = 6 * 60 * 60 * 1000;
const TYPING_STALE_MS = 4500;

// Anti-Spam Configuration
const SPAM_TEXT_WINDOW_MS = 10000;          // 10-second sliding window for text messages
const SPAM_TEXT_MAX = 12;                   // Max text messages per 10s window
const SPAM_FILE_WINDOW_MS = 30000;          // 30-second sliding window for file messages
const SPAM_FILE_MAX = 15;                   // Max file messages per 30s window
const SPAM_MUTE_DURATIONS = [60000, 120000]; // Escalating: 1st mute = 60s, 2nd+ mute = 120s
const MAX_TOTAL_CONNECTIONS = 10000; // Process-wide ceiling, independent of shared classroom IPs.
const PRIVATE_ROOM_GRACE_MS = 10 * 60 * 1000; // 10 min grace period before deleting empty private rooms

// Memory Safety & Dual-Pool Retention Architecture
const MAX_ROOM_MEMORY_BYTES = 50 * 1024 * 1024;  // 50MB absolute ceiling per room
const MAX_MEDIA_POOL_BYTES  = 45 * 1024 * 1024;  // 45MB dedicated file/media pool
const MAX_TEXT_POOL_BYTES   = 5 * 1024 * 1024;   // 5MB dedicated chat/text reserve pool
const MAX_ROOM_MESSAGES     = 200;               // Max 200 active text messages per room (rolling chat)
const SERVER_CRITICAL_HEAP_BYTES = 450 * 1024 * 1024; // 450MB emergency circuit breaker
const WS_PING_IDLE_MS = Math.max(20, Number(process.env.WS_PING_IDLE_MS || 45000));
const WS_EVICT_IDLE_MS = Math.max(WS_PING_IDLE_MS + 20, Number(process.env.WS_EVICT_IDLE_MS || 75000));
const CLEANUP_TICK_MS = Math.min(1000, Math.max(25, Math.floor(WS_PING_IDLE_MS / 2)));

const MAX_WS_BUFFER_BYTES = 15 * 1024 * 1024; // 15MB max WebSocket frame/message buffer

function isTrustedProxyAddress(addr) {
  if (!addr || typeof addr !== 'string') return false;
  const clean = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (clean === '127.0.0.1' || clean === '::1') return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  if (clean.startsWith('172.')) {
    const secondOctet = parseInt(clean.split('.')[1], 10);
    return secondOctet >= 16 && secondOctet <= 31;
  }
  if (clean.startsWith('100.')) {
    const secondOctet = parseInt(clean.split('.')[1], 10);
    return secondOctet >= 64 && secondOctet <= 127;
  }
  return clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80');
}

// Helper to get real client IP, respecting Cloudflare & reverse proxies (Render, NGINX)
// Only trusts proxy headers when the immediate TCP peer is a trusted loopback/private proxy.
function getRequestIp(req) {
  const remoteAddr = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  if (req && req.headers && isTrustedProxyAddress(remoteAddr)) {
    if (req.headers['cf-connecting-ip']) {
      return String(req.headers['cf-connecting-ip']).trim().slice(0, 64);
    }
    const forwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'];
    if (forwarded) {
      return String(forwarded).split(',')[0].trim().slice(0, 64);
    }
  }
  return String(remoteAddr).slice(0, 64);
}

// Developer admin secret — set via environment variable ADMIN_SECRET
// e.g. ADMIN_SECRET=mysecret node server.js
// Access dashboard: /admin (login form — cookie-based session)
// Enter rooms as admin: click "Enter" from dashboard (cookie-based — no secret in URL)
const DEVELOPER_ADMIN_SECRET = process.env.ADMIN_SECRET || null;
const adminAuth = createAdminAuth(DEVELOPER_ADMIN_SECRET, process.env.ADMIN_USERS);
const adminAudit = createAdminAudit(process.env.ADMIN_AUDIT_PATH);

// Timing-safe secret comparison (prevents timing attacks that can guess the key character by character)
function safeCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Brute-force protection for /admin endpoint & password-protected rooms
const adminFailedAttempts = new Map(); // IP -> { count, lastAttempt }
const ADMIN_MAX_FAILED = 5;           // max failed attempts
const ADMIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minute lockout

const roomAuthFailedAttempts = new Map(); // IP:roomId -> { count, lastAttempt }
const ROOM_AUTH_MAX_FAILED = 15;
const ROOM_AUTH_LOCKOUT_MS = 5 * 60 * 1000;

const clients = new Map();
const rooms = new Map();
const roomConnections = new Map();
const abuseStates = new Map();
const ingressBudgets = new Map();
const MAX_ABUSE_RECORDS = 10000;
const ABUSE_TTL_MS = 15 * 60 * 1000;
const MAX_TYPING_BYTES = 2048;
const MAX_OUTGOING_BYTES = 64 * 1024 * 1024;
const traffic = { inboundBytes: 0, outboundBytes: 0, byType: Object.create(null), throttled: 0, slowClients: 0, staleClients: 0, resumedMessages: 0 };
// Bounded operational history: no message bodies, credentials or IP addresses.
const adminActions = adminAudit.entries;
const moderationReports = [];
const SESSION_SECRET = process.env.SESSION_SECRET || DEVELOPER_ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
let activeSessionSecret = SESSION_SECRET;
let clusterReadyPromise = null;
function signedSessionId(req) {
  const value = parseCookies(req).shareli_session || '';
  const [id, expires, signature] = value.split('.');
  if (!/^[a-f0-9]{32}$/.test(id || '') || !/^\d{13}$/.test(expires || '') || Number(expires) <= Date.now()) return null;
  const expected = crypto.createHmac('sha256', activeSessionSecret).update(`${id}.${expires}`).digest('hex');
  return safeCompare(signature, expected) ? `signed-${id}` : null;
}
// Anonymous identity only: private-room authorization is checked separately.
// Stateless HMAC issuance never throttles shared-NAT classrooms or concurrent room joins.
function issueSession(req) {
  const id = crypto.randomBytes(16).toString('hex');
  const value = `${id}.${Date.now() + 30 * 86400000}`;
  const signature = crypto.createHmac('sha256', activeSessionSecret).update(value).digest('hex');
  return {
    id: `signed-${id}`,
    cookie: `shareli_session=${value}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`
  };
}
function recordAdminAction(action, room, outcome, actor = 'owner') {
  const entry = { at: new Date().toISOString(), actor, action, room: String(room || '').slice(0, 128), outcome };
  adminAudit.record(entry);
  if (clusterStore) {
    return clusterStore.recordAuditEntry(entry).catch(() => {});
  }
  return Promise.resolve();
}

function createDefaultAbuseState() {
  return { spamTextTimestamps: [], spamFileTimestamps: [], spamWarnings: 0, muteCount: 0, mutedUntil: 0, lastActiveAt: Date.now() };
}

function trimAbuseStatesIfNeeded(now = Date.now()) {
  if (abuseStates.size < MAX_ABUSE_RECORDS) return;
  for (const [k, s] of abuseStates) {
    if (now - s.lastActiveAt > ABUSE_TTL_MS && s.mutedUntil <= now) {
      abuseStates.delete(k);
      if (abuseStates.size < MAX_ABUSE_RECORDS) return;
    }
  }
  for (const [k, s] of abuseStates) {
    if (s.mutedUntil <= now) {
      abuseStates.delete(k);
      if (abuseStates.size < MAX_ABUSE_RECORDS) return;
    }
  }
}

function getAbuseState(key) {
  let state = abuseStates.get(key);
  if (!state) {
    trimAbuseStatesIfNeeded();
    state = createDefaultAbuseState();
    abuseStates.set(key, state);
  }
  state.lastActiveAt = Date.now();
  return state;
}

const ABUSE_CACHE_MS = 4000;
async function loadClientAbuse(client) {
  if (!clusterStore || !client?.roomId || !client?.id) return client?.abuse;
  const key = `${client.roomId}:${client.id}`;
  const stored = await clusterStore.getAbuseState(key);
  const state = stored ? { ...createDefaultAbuseState(), ...stored } : createDefaultAbuseState();
  if (!abuseStates.has(key)) trimAbuseStatesIfNeeded();
  abuseStates.set(key, state);
  client.abuse = state;
  client.abuseLoadedAt = Date.now();
  return state;
}

function ensureClientAbuseFresh(client, maxAgeMs = ABUSE_CACHE_MS) {
  if (!clusterStore || !client?.roomId || !client?.id) return Promise.resolve(client?.abuse);
  if (client.abuse && client.abuseLoadedAt && (Date.now() - client.abuseLoadedAt) < maxAgeMs) {
    return Promise.resolve(client.abuse);
  }
  return loadClientAbuse(client).catch(() => client.abuse);
}

async function saveClientAbuse(client) {
  if (!clusterStore || !client?.roomId || !client?.id || !client?.abuse) return;
  client.abuse.lastActiveAt = Date.now();
  await clusterStore.saveAbuseState(`${client.roomId}:${client.id}`, client.abuse).catch(() => {});
}

async function getFailedAttemptRecord(scope, key, windowMs, localMap) {
  if (clusterStore) {
    const rec = await clusterStore.getFailedAttempt(scope, key);
    return rec && (Date.now() - rec.lastAttempt) < windowMs ? rec : null;
  }
  const rec = localMap.get(key);
  return rec && (Date.now() - rec.lastAttempt) < windowMs ? rec : null;
}

async function recordFailedAttemptRecord(scope, key, windowMs, localMap) {
  if (clusterStore) return clusterStore.recordFailedAttempt(scope, key, windowMs);
  const prev = localMap.get(key);
  const next = { count: (prev && (Date.now() - prev.lastAttempt) < windowMs ? prev.count : 0) + 1, lastAttempt: Date.now() };
  localMap.set(key, next);
  return next;
}

async function clearFailedAttemptRecord(scope, key, localMap) {
  if (clusterStore) return clusterStore.clearFailedAttempt(scope, key);
  localMap.delete(key);
}

function consumeIngress(key, bytes, limit) {
  const now = Date.now();
  let budget = ingressBudgets.get(key);
  if (!budget) {
    if (ingressBudgets.size >= MAX_ABUSE_RECORDS) {
      for (const [k, b] of ingressBudgets) {
        if (now - b.updatedAt > ABUSE_TTL_MS) {
          ingressBudgets.delete(k);
          if (ingressBudgets.size < MAX_ABUSE_RECORDS) break;
        }
      }
      if (ingressBudgets.size >= MAX_ABUSE_RECORDS) {
        const oldest = ingressBudgets.keys().next().value;
        if (oldest !== undefined) ingressBudgets.delete(oldest);
      }
    }
    budget = { tokens: limit, updatedAt: now };
    ingressBudgets.set(key, budget);
  } else {
    ingressBudgets.delete(key);
    ingressBudgets.set(key, budget);
  }
  budget.tokens = Math.min(limit, budget.tokens + (now - budget.updatedAt) * limit / 60000);
  budget.updatedAt = now;
  if (budget.tokens < bytes) { traffic.throttled++; return false; }
  budget.tokens -= bytes;
  return true;
}

function allowAction(client, name, limit, windowMs) {
  const state = client.abuse;
  const now = Date.now();
  state.lastActiveAt = now;
  state[name] = (state[name] || []).filter(t => now - t < windowMs);
  if (state[name].length >= limit) { traffic.throttled++; return false; }
  state[name].push(now);
  return true;
}


// Daily unique visitor tracking (UTC reset; salted HMAC hash, zero raw IPs stored)
let dailyVisitors = new Set();
let dailyVisitorDate = new Date().toISOString().slice(0, 10);

function hashVisitorIp(ip, dateKey) {
  const secret = `${activeSessionSecret}:${dateKey}`;
  return crypto.createHmac('sha256', secret).update(String(ip || 'unknown')).digest('hex').slice(0, 32);
}

function trackVisitor(ip) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dailyVisitorDate) {
    dailyVisitors = new Set();
    dailyVisitorDate = today;
  }
  const visitorHash = hashVisitorIp(ip, today);
  const isNewLocal = !dailyVisitors.has(visitorHash);
  dailyVisitors.add(visitorHash);
  if (clusterStore && isNewLocal) {
    void clusterStore.trackDailyVisitor(today, visitorHash).catch(() => {});
  }
}

const mimeTypes = {
  ".woff2": "font/woff2",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

// Resolve only explicitly approved dependency distributions. No node_modules directory is served.
const browserAssets = new Map(Object.entries({
  '/vendor/inter.woff2': '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  '/vendor/marked.js': 'marked/lib/marked.umd.js',
  '/vendor/purify.js': 'dompurify/dist/purify.min.js',
  '/vendor/highlight.js': '@highlightjs/cdn-assets/highlight.min.js',
  '/vendor/dart.js': '@highlightjs/cdn-assets/languages/dart.min.js',
  '/vendor/highlight.css': '@highlightjs/cdn-assets/styles/atom-one-dark.min.css',
  '/vendor/qrcode.js': 'qrcodejs/qrcode.min.js',
  '/vendor/jsqr.js': 'jsqr/dist/jsQR.js'
}).map(([url, file]) => [url, path.join(__dirname, 'node_modules', file)]));

// Index the packaged public files once. Keep aliases for previously shared clean URLs.
const staticFiles = new Map(browserAssets);
for (const file of fs.readdirSync(PUBLIC_DIR, { recursive: true, withFileTypes: true })) {
  if (!file.isFile() || file.name.startsWith('.')) continue;
  const absolute = path.join(file.parentPath, file.name);
  const url = '/' + path.relative(PUBLIC_DIR, absolute).split(path.sep).join('/');
  staticFiles.set(url, absolute);
  if (url.endsWith('.html')) {
    staticFiles.set(url.slice(0, -5), absolute);
    staticFiles.set(url.slice(0, -5) + '/', absolute);
  }
}

// Coalesce concurrent reads and compression. Production assets change with the build.
const staticResponses = new Map();
// One immutable startup request. Keep individual routes for older pages and offline clients.
const startupScripts = ['/vendor/qrcode.js', '/vendor/marked.js', '/vendor/purify.js',
  '/vendor/highlight.js', '/vendor/dart.js', '/attachment-tools.js', '/app.js'];
const startupKey = Symbol('startup');
async function readStatic(filePath) {
  let content;
  if (filePath === startupKey) {
    const sources = await Promise.all(startupScripts.map(url => fs.promises.readFile(staticFiles.get(url), 'utf8')));
    content = Buffer.from(sources.join('\n;\n'));
  } else {
    content = await fs.promises.readFile(filePath);
    if (filePath === staticFiles.get('/index.html')) {
      content = Buffer.from(content.toString().replace(/<!-- startup:start -->[\s\S]*?<!-- startup:end -->/,
        `<script src="/app.js?v=${BUILD_ID}&amp;bundle=5" defer fetchpriority="high"></script>`));
    }
  }
  const etag = '"' + crypto.createHash('sha256').update(content).digest('hex').slice(0, 24) + '"';
  return { content, etag };
}
function loadStatic(filePath) {
  if (process.env.NODE_ENV !== 'production') return readStatic(filePath);
  if (!staticResponses.has(filePath)) {
    staticResponses.set(filePath, readStatic(filePath).catch(error => {
      staticResponses.delete(filePath);
      throw error;
    }));
  }
  return staticResponses.get(filePath);
}

// File types that benefit from Gzip compression (text-based formats)
// Images (.png, .jpg, .webp, .gif, .ico) are already compressed and should NOT be gzipped
const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.css', '.js', '.json', '.txt', '.xml', '.svg']);

// Files that should NEVER be browser-cached (always serve fresh)
const NO_CACHE_EXTENSIONS = new Set(['.html']);
const NO_CACHE_FILES = new Set(['sw.js', 'robots.txt', 'sitemap.xml']);

// Returns appropriate Cache-Control header based on file type
function getCacheHeaders(filePath, version = null) {
  const ext = path.extname(filePath);
  const basename = path.basename(filePath);

  // HTML, service worker, sitemap, robots — never cache (user always gets latest)
  if (NO_CACHE_EXTENSIONS.has(ext) || NO_CACHE_FILES.has(basename)) {
    return { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' };
  }

  // Core app bundles — always revalidate so UI updates are immediately visible
  if (['styles.css', 'app.js', 'admin.js', 'admin.css', 'attachment-tools.js'].includes(basename)) {
    return { 'Cache-Control': version === BUILD_ID ? 'public, max-age=31536000, immutable' : 'no-cache' };
  }

  // Other CSS & JS — 7-day cache with background revalidation
  if (ext === '.css' || ext === '.js' || ext === '.json') {
    return { 'Cache-Control': 'public, max-age=604800, stale-while-revalidate=86400' };
  }

  // Images & fonts — 30-day cache (these rarely change)
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg'].includes(ext)) {
    return { 'Cache-Control': 'public, max-age=2592000, immutable' };
  }

  // Everything else — no special caching
  return {};
}

function encodeJsonFrame(payload) {
  return encodeDataFrame(Buffer.from(JSON.stringify(payload)), 1);
}
function encodeDataFrame(message, opcode) {
  let header;
  if (message.length < 126) header = Buffer.from([0x80 | opcode, message.length]);
  else if (message.length < 65536) {
    header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(message.length, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127;
    header.writeBigUInt64BE(BigInt(message.length), 2);
  }
  return Buffer.concat([header, message]);
}

// Track only delivered message versions, never another copy of attachment bodies.
const socketClients = new WeakMap();
const roomDeliveryEpochs = new Map();
const reconciledRoomRevisions = new Map();
const reconciliationStats = { runs: 0, recoveredMessages: 0, errors: 0 };
function rememberDelivery(socket, payload) {
  const client = socketClients.get(socket);
  if (!client || !payload) return;
  const { type, message } = payload;
  let changed = true;
  if (['newMessage', 'updateMessage', 'history', 'messageAck'].includes(type) && message) {
    client.deliveredMessages.set(message.id, { updatedAt: message.updatedAt, seenCount: message.seenCount });
  } else if (type === 'deleteMessage') {
    client.deliveredMessages.delete(payload.messageId);
    if (Array.isArray(payload.pinnedMessageIds)) client.deliveredPinnedKey = JSON.stringify(payload.pinnedMessageIds);
  } else if (type === 'clearMessages') {
    client.deliveredMessages.clear();
    client.deliveredPinnedKey = '[]';
  } else if (type === 'messagesSeen') {
    for (const update of payload.updates || []) {
      const known = client.deliveredMessages.get(update.id);
      if (known) known.seenCount = update.seenCount;
    }
  } else if (['pinMessage', 'syncComplete', 'hello'].includes(type)) {
    if (Array.isArray(payload.pinnedMessageIds)) client.deliveredPinnedKey = JSON.stringify(payload.pinnedMessageIds);
  } else changed = false;
  if (changed && type !== 'hello') {
    roomDeliveryEpochs.set(client.roomId, (roomDeliveryEpochs.get(client.roomId) || 0) + 1);
    reconciledRoomRevisions.delete(client.roomId);
  }
}

let reconciliationBusy = false;
async function reconcileClusterRooms() {
  if (!clusterStore || reconciliationBusy || shuttingDown) return;
  reconciliationBusy = true;
  try {
    // Pipeline cheap revision reads in bounded groups. Keep large snapshots
    // sequential so recovery cannot load every room body into memory at once.
    const activeRooms = [...roomConnections.keys()];
    let revisions;
    for (const [index, roomId] of activeRooms.entries()) {
      if (shuttingDown) break;
      try {
        if (index % 32 === 0) {
          revisions = await Promise.allSettled(activeRooms.slice(index, index + 32).map(id => clusterStore.getRoomRevision(id)));
        }
        if (!roomConnections.has(roomId)) continue;
        const result = revisions[index % 32];
        if (result.status === 'rejected') throw result.reason;
        const revision = result.value;
        if (revision && reconciledRoomRevisions.get(roomId) === revision) continue;
        const epoch = roomDeliveryEpochs.get(roomId) || 0;
        const room = await (clusterStore.loadRoomSnapshot ? clusterStore.loadRoomSnapshot(roomId) : clusterStore.loadRoom(roomId));
        // A live event arrived while the snapshot was in flight. Retry next tick.
        if (epoch !== (roomDeliveryEpochs.get(roomId) || 0)) continue;
        if (!room) {
          applyRoomEventLocally({ type: 'closeRoom', roomId });
          continue;
        }
        const now = Date.now();
        const active = room.messages.filter(message => !message.expiresAt || message.expiresAt > now);
        const ids = new Set(active.map(message => message.id));
        const pinnedMessageIds = (Array.isArray(room.pinnedMessageIds) ? room.pinnedMessageIds : []).filter(id => ids.has(id));
        const pinnedMessageId = pinnedMessageIds[0] || null;
        const pinnedKey = JSON.stringify(pinnedMessageIds);
        for (const client of clientsInRoom(roomId)) {
          if (client.isAuthenticated === false || client.socket.destroyed) continue;
          // A room deleted and recreated with the same name needs fresh authorization.
          if (client.roomCreatedAt !== room.createdAt || client.roomAuthHash !== room.authHash) {
            client.socket.destroy();
            continue;
          }
          const missing = active.filter(message => client.deliveredMessages.get(message.id)?.updatedAt !== message.updatedAt);
          if (client.protocolVersion < 3 && missing.some(message => message.object)) {
            // Legacy R2 reads are asynchronous. Reconnect instead of interleaving
            // an old downloaded snapshot with live room events.
            client.socket.destroy();
            continue;
          }
          const deletedIds = [...client.deliveredMessages.keys()].filter(id => !ids.has(id));
          const updates = active.map(message => ({ id: message.id, seenCount: message.seenBy.size }))
            .filter(update => client.deliveredMessages.get(update.id)?.seenCount !== update.seenCount);
          const pinsChanged = client.deliveredPinnedKey !== pinnedKey;
          if (!missing.length && !deletedIds.length && !updates.length && !pinsChanged) continue;
          // Synchronous writes keep this snapshot contiguous with live events.
          for (const message of missing) {
            sendJson(client.socket, { type: 'history', message: messageForRecipient(message, client) });
            reconciliationStats.recoveredMessages++;
          }
          for (const id of deletedIds) {
            sendJson(client.socket, { type: 'deleteMessage', messageId: id, pinnedMessageIds, pinnedMessageId });
          }
          if (updates.length) sendJson(client.socket, { type: 'messagesSeen', roomId, updates });
          sendJson(client.socket, { type: 'syncComplete', ids: [...ids], pinnedMessageIds, serverTime: Date.now() });
        }
        reconciliationStats.runs++;
        reconciledRoomRevisions.set(roomId, room.revision);
      } catch { reconciliationStats.errors++; }
    }
  } finally { reconciliationBusy = false; }
}

function writeJsonFrame(socket, frame, type, payload = null) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  if (socket.writableLength + frame.length > MAX_OUTGOING_BYTES) {
    traffic.slowClients++;
    socket.destroy();
    return false;
  }
  try {
    socket.write(frame);
    if (payload) rememberDelivery(socket, payload);
    traffic.outboundBytes += frame.length;
    traffic.byType[type] = (traffic.byType[type] || 0) + frame.length;
    return true;
  } catch { socket.destroy(); return false; }
}

function sendJson(socket, payload) {
  return writeJsonFrame(socket, encodeJsonFrame(payload), payload.type, payload);
}

function normalizeRoomId(value) {
  const roomId = String(value || "public").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 48);
  return roomId || "public";
}

const presenceSyncStates = new Map();
const lastPresencePayloads = new Map();
const inflightUpgradeRooms = new Map();
const inflightExpiryPrunes = new Map();
const nextExpiryAtByRoom = new Map();
const roomPausedUntil = new Map();
const activeTypingRooms = new Set();

function noteMessageExpiry(roomId, expiresAt) {
  if (!expiresAt) return;
  const prev = nextExpiryAtByRoom.get(roomId);
  if (!prev || expiresAt < prev) nextExpiryAtByRoom.set(roomId, expiresAt);
}

function updateRoomNextExpiry(room) {
  if (!room || !Array.isArray(room.messages) || room.messages.length === 0) {
    if (room?.id) nextExpiryAtByRoom.delete(room.id);
    return;
  }
  let min = Infinity;
  for (const m of room.messages) {
    if (m.expiresAt && m.expiresAt < min) min = m.expiresAt;
  }
  if (Number.isFinite(min)) nextExpiryAtByRoom.set(room.id, min);
  else nextExpiryAtByRoom.delete(room.id);
}

function createRoomRecord(id, safeAdminToken = null, safeAuthHash = null) {
  const now = Date.now();
  return {
    id,
    messages: [],
    processedCreates: new Map(),
    typingDrafts: new Map(),
    pinnedMessageIds: [],
    pinnedMessageId: null,
    adminToken: safeAdminToken,
    authHash: safeAuthHash,
    sharingPausedUntil: 0,
    createdAt: now,
    lastActiveAt: now
  };
}

// Safe upgrade: only set credentials on an empty, unoccupied private room.
function applySafeRoomCredentialUpgrade(room, safeAdminToken, safeAuthHash, totalRoomUsers) {
  let changed = false;
  if (room.authHash && !safeCompare(room.authHash, safeAuthHash)) return false;
  if (room.id !== "public" && !room.adminToken && safeAdminToken && room.messages.length === 0 && totalRoomUsers === 0) {
    room.adminToken = safeAdminToken;
    changed = true;
  }
  if (room.id !== "public" && !room.authHash && safeAuthHash && room.messages.length === 0 && totalRoomUsers === 0) {
    room.authHash = safeAuthHash;
    changed = true;
  }
  return changed;
}

function getRoom(roomId, adminToken = null, authHash = null) {
  const id = normalizeRoomId(roomId);
  const safeAdminToken = id === "public" ? null : (adminToken ? String(adminToken).slice(0, 128) : null);
  const safeAuthHash = id === "public" ? null : (authHash ? String(authHash).slice(0, 128) : null);

  if (!rooms.has(id)) {
    rooms.set(id, createRoomRecord(id, safeAdminToken, safeAuthHash));
  }

  const room = rooms.get(id);
  applySafeRoomCredentialUpgrade(room, safeAdminToken, safeAuthHash, clientsInRoom(id).length);
  return room;
}

async function loadRoomReadOnly(roomId) {
  const id = normalizeRoomId(roomId);
  if (!clusterStore) return rooms.get(id) || null;
  const room = await (clusterStore.loadRoomSnapshot ? clusterStore.loadRoomSnapshot(id) : clusterStore.loadRoom(id));
  if (room) {
    updateRoomNextExpiry(room);
    roomPausedUntil.set(id, room.sharingPausedUntil || 0);
  }
  return room;
}

function serializeMessageSnapshot(message) {
  if (!message) return null;
  const { seenBy, ...rest } = message;
  return {
    ...rest,
    seenCount: seenBy instanceof Set ? seenBy.size : (typeof message.seenCount === 'number' ? message.seenCount : 1)
  };
}

function buildDeleteMessageEvent(room, messageId) {
  if (Array.isArray(room.pinnedMessageIds)) {
    room.pinnedMessageIds = room.pinnedMessageIds.filter(id => id !== messageId);
    room.pinnedMessageId = room.pinnedMessageIds[0] || null;
  } else if (room.pinnedMessageId === messageId) {
    room.pinnedMessageId = null;
  }
  return {
    type: "deleteMessage",
    roomId: room.id,
    messageId,
    pinnedMessageIds: room.pinnedMessageIds || [],
    pinnedMessageId: room.pinnedMessageId
  };
}

function buildPinEvent(room) {
  if (!Array.isArray(room.pinnedMessageIds)) {
    room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
  }
  room.pinnedMessageIds = room.pinnedMessageIds.filter(id => room.messages.some(m => m.id === id));
  room.pinnedMessageId = room.pinnedMessageIds[0] || null;
  return {
    type: "pinMessage",
    roomId: room.id,
    pinnedMessageIds: room.pinnedMessageIds,
    pinnedMessageId: room.pinnedMessageId
  };
}

function enqueueClientAction(client, fn) {
  const next = (client.actionQueue || Promise.resolve()).then(fn).catch(() => {});
  client.actionQueue = next;
  return next;
}

function clientsInRoom(roomId) {
  return Array.from(roomConnections.get(roomId) || []);
}

async function cleanupEmptyRoomOnLeave(roomId) {
  if (!clusterStore || roomId === "public") return;
  await withRoomState(roomId, async (room, ctx) => {
    if (!room || room.messages.length > 0) return;
    const merged = await clusterStore.getMergedPresence(roomId).catch(() => []);
    if (merged.length > 0) return;
    if (!room.adminToken) {
      ctx.deleteRoom = true;
    } else {
      room.lastActiveAt = Date.now();
      ctx.dirty = true;
    }
  }, { optimistic: false }).catch(() => {});
}

function cleanupClient(connectionId, client, room) {
  if (!clients.has(connectionId)) return;
  clients.delete(connectionId);
  const connections = roomConnections.get(client.roomId);
  if (connections) {
    connections.delete(client);
    if (!connections.size) {
      roomConnections.delete(client.roomId);
      roomDeliveryEpochs.delete(client.roomId);
      reconciledRoomRevisions.delete(client.roomId);
      roomPausedUntil.delete(client.roomId);
    }
  }

  const stillConnectedInRoom = clientsInRoom(client.roomId).some((c) => c.id === client.id);
  if (clusterStore) {
    void syncRoomPresence(client.roomId);
    if (!stillConnectedInRoom) {
      void clusterStore.setTypingDraft(client.roomId, client.id, null)
        .then(drafts => emitClusterEvents([{ type: "typing", roomId: client.roomId, drafts }]))
        .catch(() => {});
    }
    if (clientsInRoom(client.roomId).length === 0) {
      lastPresencePayloads.delete(client.roomId);
      void cleanupEmptyRoomOnLeave(client.roomId);
    }
    return;
  }

  if (room) {
    if (!stillConnectedInRoom) {
      room.typingDrafts.delete(client.id);
    }
    broadcastPresence(room.id);
    broadcastTyping(room);

    // Room cleanup when last user leaves and no messages remain
    if (room.id !== 'public' && room.messages.length === 0 && clientsInRoom(room.id).length === 0) {
      if (!room.adminToken) {
        // Public custom rooms (no owner) → delete immediately
        rooms.delete(room.id);
        nextExpiryAtByRoom.delete(room.id);
      } else {
        // Private rooms → mark empty timestamp, let grace period handle deletion
        room.lastActiveAt = Date.now();
      }
    }
  }
}

function broadcastToRoom(roomId, payload) {
  const frame = encodeJsonFrame(payload);
  for (const { socket } of clientsInRoom(roomId)) writeJsonFrame(socket, frame, payload.type, payload);
}

function broadcastToAll(payload) {
  for (const client of clients.values()) {
    if (client.socket && client.socket.writable) {
      sendJson(client.socket, payload);
    }
  }
}

function localUniquePresenceUsers(roomId) {
  const uniqueUsers = new Map();
  for (const client of clientsInRoom(roomId)) {
    if (!uniqueUsers.has(client.id)) {
      uniqueUsers.set(client.id, {
        id: client.id,
        name: client.name,
        color: client.color,
        isDevAdmin: client.isDevAdmin || false
      });
    }
  }
  return Array.from(uniqueUsers.values());
}

function broadcastPresence(roomId, explicitUsers = null) {
  const users = explicitUsers || localUniquePresenceUsers(roomId);
  const payload = {
    type: "presence",
    roomId,
    count: users.length,
    users
  };
  lastPresencePayloads.set(roomId, JSON.stringify(users));
  broadcastToRoom(roomId, payload);
}

/** Synchronizes this instance's room presence to Valkey and coalesces join/leave bursts. */
function syncRoomPresence(roomId, options = {}) {
  const { publish = true, refreshOnly = false } = options;
  if (!clusterStore) {
    if (!refreshOnly) broadcastPresence(roomId);
    return Promise.resolve();
  }
  let state = presenceSyncStates.get(roomId);
  if (!state) {
    state = { running: false, dirty: false, publish: false, force: false, timer: null, promise: null };
    presenceSyncStates.set(roomId, state);
  }
  if (publish) state.publish = true;
  if (!refreshOnly) state.force = true;
  if (state.running) {
    state.dirty = true;
    return state.promise;
  }

  state.running = true;
  state.promise = (async () => {
    try {
      do {
        state.dirty = false;
        const doPublish = state.publish;
        const doRefreshOnly = !state.force;
        state.publish = false;
        state.force = false;
        try {
          const localUsers = localUniquePresenceUsers(roomId);
          await clusterStore.updatePresence(roomId, INSTANCE_ID, localUsers);
          if (clientsInRoom(roomId).length > 0) {
            const merged = await clusterStore.getMergedPresence(roomId);
            const serialized = JSON.stringify(merged);
            if (!doRefreshOnly || serialized !== lastPresencePayloads.get(roomId)) {
              broadcastPresence(roomId, merged);
            }
          }
          if (doPublish) {
            await clusterStore.publish({ type: 'presence', roomId, originInstanceId: INSTANCE_ID });
          }
        } catch {}
        if (state.dirty && !shuttingDown) {
          await new Promise(resolve => {
            state.timer = setTimeout(() => { state.timer = null; resolve(); }, 50);
            state.timer.unref?.();
          });
        }
      } while (state.dirty && !shuttingDown);
    } finally {
      state.running = false;
      state.promise = null;
      if (!state.dirty && !state.timer) presenceSyncStates.delete(roomId);
    }
  })();
  return state.promise;
}

function applyRoomEventLocally(event) {
  if (!event || !event.type) return;
  const { type, roomId } = event;
  if (type === 'presence') {
    if (clientsInRoom(roomId).length > 0 && clusterStore) {
      void syncRoomPresence(roomId, { publish: false, refreshOnly: false });
    }
    return;
  }
  if (type === 'evictClient') {
    for (const [existingConnId, existingClient] of clients.entries()) {
      if (existingClient.id === event.clientId && existingClient.connectionId !== event.originConnectionId) {
        if ((!event.tabId && !existingClient.tabId) || (event.tabId && existingClient.tabId === event.tabId)) {
          cleanupClient(existingConnId, existingClient, rooms.get(existingClient.roomId));
          try { existingClient.socket.destroy(); } catch {}
        }
      }
    }
    return;
  }
  if (type === 'globalBroadcast') {
    broadcastToAll({ type: 'broadcast', message: event.message, timestamp: event.timestamp });
    return;
  }
  if (type === 'notifyMuted') {
    for (const c of clientsInRoom(roomId)) {
      if (c.id === event.targetId) {
        if (c.abuse) {
          c.abuse.mutedUntil = Math.max(c.abuse.mutedUntil || 0, event.mutedUntil || 0);
          c.abuse.lastActiveAt = Date.now();
        }
        sendJson(c.socket, { type: 'muted', mutedUntil: event.mutedUntil, message: event.message });
      }
    }
    return;
  }
  if (type === 'closeRoom') {
    nextExpiryAtByRoom.delete(roomId);
    roomPausedUntil.delete(roomId);
    activeTypingRooms.delete(roomId);
    broadcastToRoom(roomId, { type: 'clearMessages' });
    broadcastToRoom(roomId, { type: 'error', message: 'This room has been closed by the administrator.' });
    for (const c of clientsInRoom(roomId)) c.socket.destroy();
    return;
  }
  if (type === 'newMessage') {
    const msg = event.message;
    if (msg?.expiresAt) noteMessageExpiry(roomId, msg.expiresAt);
    const frames = new Map();
    for (const recipient of clientsInRoom(roomId)) {
      if (event.senderConnectionId && recipient.connectionId === event.senderConnectionId && recipient.protocolVersion >= 2 && event.clientMsgId) {
        acknowledgeMessage(recipient, msg, event.clientMsgId);
      } else if (msg.object && recipient.protocolVersion < 3) {
        void sendStoredMessage(recipient, 'newMessage', msg, { clientMsgId: event.clientMsgId || null }, roomId);
      } else {
        const mode = recipient.protocolVersion >= 3 ? 3 : 1;
        if (!frames.has(mode)) frames.set(mode, encodeJsonFrame({ type: 'newMessage', message: messageForRecipient(msg, recipient), clientMsgId: event.clientMsgId || null }));
        writeJsonFrame(recipient.socket, frames.get(mode), 'newMessage', { type: 'newMessage', message: formatMessageForClient(msg) });
      }
    }
    return;
  }
  if (type === 'updateMessage') {
    const msg = event.message;
    if (msg?.expiresAt) noteMessageExpiry(roomId, msg.expiresAt);
    const frames = new Map();
    for (const client of clientsInRoom(roomId)) {
      if (msg.object && client.protocolVersion < 3) {
        void sendStoredMessage(client, 'updateMessage', msg, {}, roomId);
        continue;
      }
      const mode = client.protocolVersion >= 3 ? 3 : 1;
      if (!frames.has(mode)) frames.set(mode, encodeJsonFrame({ type: 'updateMessage', message: messageForRecipient(msg, client) }));
      writeJsonFrame(client.socket, frames.get(mode), 'updateMessage', { type: 'updateMessage', message: formatMessageForClient(msg) });
    }
    return;
  }
  if (type === 'deleteMessage') {
    broadcastToRoom(roomId, {
      type: 'deleteMessage',
      messageId: event.messageId,
      pinnedMessageIds: event.pinnedMessageIds || [],
      pinnedMessageId: event.pinnedMessageId || null
    });
    return;
  }
  if (type === 'pinMessage') {
    broadcastToRoom(roomId, {
      type: 'pinMessage',
      pinnedMessageIds: event.pinnedMessageIds || [],
      pinnedMessageId: event.pinnedMessageId || null
    });
    return;
  }
  if (type === 'clearMessages') {
    nextExpiryAtByRoom.delete(roomId);
    broadcastToRoom(roomId, { type: 'clearMessages' });
    return;
  }
  if (type === 'typing') {
    if (Array.isArray(event.drafts) && event.drafts.length > 0) activeTypingRooms.add(roomId);
    else activeTypingRooms.delete(roomId);
    broadcastToRoom(roomId, { type: 'typing', roomId, drafts: event.drafts || [] });
    return;
  }
  if (type === 'systemNotice') {
    broadcastToRoom(roomId, { type: 'systemNotice', message: event.message });
    return;
  }
  if (type === 'roomBroadcast') {
    if (typeof event.sharingPausedUntil === 'number') roomPausedUntil.set(roomId, event.sharingPausedUntil);
    broadcastToRoom(roomId, { type: 'broadcast', message: event.message, timestamp: event.timestamp });
    return;
  }
  if (type === 'messagesSeen') {
    broadcastToRoom(roomId, { type: 'messagesSeen', roomId, updates: event.updates || [] });
  }
}

async function emitClusterEvents(events) {
  for (const event of events) {
    applyRoomEventLocally(event);
  }
  if (!clusterStore) return;
  const pubPromises = [];
  for (const event of events) {
    if (event.localOnly) continue;
    const { senderConnectionId, localOnly, ...pubEvent } = event;
    pubPromises.push(clusterStore.publish({ ...pubEvent, originInstanceId: INSTANCE_ID }).catch(() => {}));
  }
  if (pubPromises.length) await Promise.all(pubPromises);
}

function handleClusterEvent(event) {
  if (!event || event.originInstanceId === INSTANCE_ID) return;
  if (event.roomId && ['newMessage', 'updateMessage', 'deleteMessage', 'pinMessage', 'clearMessages', 'messagesSeen', 'closeRoom', 'roomBroadcast'].includes(event.type)) {
    clusterStore?.invalidateRoom?.(event.roomId);
  }
  applyRoomEventLocally(event);
}

/** Runs a read-modify-save room mutation optimistically (1 RTT) or locked (2 RTTs) and emits events after commit. */
async function withRoomState(roomId, fn, options = {}) {
  const id = normalizeRoomId(roomId);
  const { createIfMissing = false, adminToken = null, authHash = null, optimistic = !createIfMissing } = options;
  const safeAdminToken = id === "public" ? null : (adminToken ? String(adminToken).slice(0, 128) : null);
  const safeAuthHash = id === "public" ? null : (authHash ? String(authHash).slice(0, 128) : null);

  const runAttempt = async initialRoom => {
    const ctx = {
      dirty: false, deleteRoom: false, events: [],
      deletedObjects: [], committedObjects: [], clearTypingClientId: '',
      afterCommit: []
    };
    let room = initialRoom;
    if (!room) {
      if (!createIfMissing) return { room: null, result: undefined, dirty: false, deleteRoom: false, events: [], deletedObjects: [], committedObjects: [], clearTypingClientId: '', applySideEffects: () => {} };
      room = createRoomRecord(id, safeAdminToken, safeAuthHash);
      ctx.dirty = true;
    } else {
      if (clusterStore && createIfMissing && id !== "public" && ((!room.adminToken && safeAdminToken) || (!room.authHash && safeAuthHash)) && room.messages.length === 0) {
        const mergedUsers = await clusterStore.getMergedPresence(id);
        if (applySafeRoomCredentialUpgrade(room, safeAdminToken, safeAuthHash, mergedUsers.length)) {
          ctx.dirty = true;
        }
      }
      if (clusterStore) roomPausedUntil.set(id, room.sharingPausedUntil || 0);
    }

    const result = await fn(room, ctx);
    const applySideEffects = () => {
      if (ctx.deleteRoom) {
        if (!clusterStore) rooms.delete(id);
        nextExpiryAtByRoom.delete(id);
        roomPausedUntil.delete(id);
      } else if (ctx.dirty) {
        if (clusterStore && r2Store) {
          for (const object of ctx.committedObjects) r2Store.stats.uploadedBytes += object.bytes;
        }
        updateRoomNextExpiry(room);
        roomPausedUntil.set(id, room.sharingPausedUntil || 0);
      }
      for (const cb of ctx.afterCommit) { try { cb(); } catch {} }
    };

    return {
      room, result, dirty: ctx.dirty, deleteRoom: ctx.deleteRoom,
      deletedObjects: ctx.deletedObjects, committedObjects: ctx.committedObjects,
      clearTypingClientId: ctx.clearTypingClientId, events: ctx.events, applySideEffects
    };
  };

  if (!clusterStore) {
    const initial = createIfMissing ? getRoom(id, safeAdminToken, safeAuthHash) : rooms.get(id);
    const tx = await runAttempt(initial);
    tx.applySideEffects();
    if (tx.events.length > 0) await emitClusterEvents(tx.events);
    return tx.result;
  }

  let committedOutcome = null;
  const result = await clusterStore.runRoomTransaction(id, async room => {
    const tx = await runAttempt(room);
    return {
      room: tx.room,
      dirty: tx.dirty,
      deleteRoom: tx.deleteRoom,
      deletedObjects: tx.deletedObjects,
      committedObjects: tx.committedObjects,
      clearTypingClientId: tx.clearTypingClientId,
      result: tx.result,
      onCommit: typingCleared => {
        tx.applySideEffects();
        committedOutcome = { events: tx.events, typingCleared };
      }
    };
  }, { optimistic, tryInsert: createIfMissing && options.tryInsert === true });

  if (committedOutcome) {
    // Deliver committed messages immediately, without waiting for the typing list.
    const delivery = emitClusterEvents(committedOutcome.events);
    if (committedOutcome.typingCleared) {
      const drafts = await clusterStore.getActiveTypingDrafts(id).catch(() => []);
      await emitClusterEvents([{ type: 'typing', roomId: id, drafts }]);
    }
    await delivery;
  }
  return result;
}

function formatMessageForClient(message) {
  const seenCount = message.seenBy instanceof Set ? message.seenBy.size : (typeof message.seenCount === 'number' ? message.seenCount : 1);
  return {
    id: message.id,
    text: message.text,
    clientMsgId: message.clientMsgId || null,
    attachmentMeta: message.attachmentMeta || null,
    // An explicit text flag survives encryption overhead and long code snippets.
    isFile: typeof message.isFile === 'boolean' ? message.isFile : Boolean(message.text && message.text.length > 40000),
    authorId: message.authorId,
    authorName: message.authorName,
    authorColor: message.authorColor,
    isDevAdmin: message.isDevAdmin || false,
    replyTo: message.replyTo || null,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt || message.createdAt,
    expiresAt: message.expiresAt,
    editorId: message.editorId,
    editorName: message.editorName,
    seenCount: seenCount
  };
}

function messageForRecipient(message, client) {
  const result = formatMessageForClient(message);
  if (client.protocolVersion >= 3 && result.isFile) {
    result.deferred = true;
    const encrypted = /^[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+={0,2}$/.test(result.text || '');
    result.transferBytes = message.object ? message.object.bytes : encrypted ? 12 + Buffer.byteLength(result.text.split(':')[1], 'base64') : Buffer.byteLength(result.text || '');
    delete result.text;
  }
  return result;
}

// Legacy browsers still receive complete encrypted payloads through the old wire format.
function sendStoredMessage(client, type, message, extra = {}, roomId = client.roomId) {
  if (!message.object || client.protocolVersion >= 3) {
    sendJson(client.socket, { type, message: messageForRecipient(message, client), ...extra });
    return Promise.resolve();
  }
  if (!allowAction(client, 'legacyFileReads', 20, 60000) || !consumeIngress(`download:${client.id}`, message.object.bytes, 64 * 1024 * 1024)) {
    sendJson(client.socket, { type: 'error', message: 'File receiving paused briefly to protect your download allowance. Reconnect to retry.' });
    return Promise.resolve();
  }
  client.fileDelivery = (client.fileDelivery || Promise.resolve()).then(async () => {
    const stillActive = () => !client.socket.destroyed &&
      clients.get(client.connectionId) === client &&
      client.roomId === roomId &&
      (!message.expiresAt || message.expiresAt > Date.now()) &&
      (clusterStore ? true : rooms.get(client.roomId)?.messages.includes(message));
    if (!stillActive()) return;
    try {
      const text = await r2Store.read(message.object, message.expiresAt);
      if (stillActive()) sendJson(client.socket, { type, message: { ...formatMessageForClient(message), text }, ...extra });
    } catch { if (stillActive()) sendJson(client.socket, { type: 'error', message: 'File could not be received. Reconnect to retry.' }); }
  });
  return client.fileDelivery;
}

// Remote uploads are authenticated through the existing room socket. Tokens are
// owned by one signed identity + room, and only this function can attach a record.
async function handleRemoteUpload(client, action) {
  const reply = body => sendJson(client.socket, { type: 'uploadTicket', requestId: action.requestId, ...body });
  const isPrepare = action.type === 'prepareUpload';
  await ensureClientAbuseFresh(client);
  const valid = () => !client.socket.destroyed &&
    clients.get(client.connectionId) === client &&
    client.isAuthenticated !== false &&
    (clusterStore ? true : Boolean(rooms.get(client.roomId)));
  if (!r2Store || !valid() || client.protocolVersion < 3) { reply({ error: 'File storage unavailable. Reconnect to retry.' }); return; }
  if (client.mutedUntil > Date.now()) { reply({ error: 'You are muted. Wait before sending files.' }); return; }
  let verifiedRecord = null;
  try {
    if (isPrepare) {
      if (typeof action.requestId !== 'string' || action.requestId.length > 64) return;
      const allowed = allowAction(client, 'uploadTickets', 15, 30000);
      if (!allowed || !consumeIngress(`uploads:${client.id}`, Number.isSafeInteger(action.bytes) && action.bytes > 0 ? action.bytes : 0, 64 * 1024 * 1024)) {
        await saveClientAbuse(client);
        throw new Error('Upload limit reached. Please wait a moment.');
      }
      void saveClientAbuse(client);
      const ticket = await r2Store.prepare(client.id, client.roomId, action.bytes);
      if (valid()) reply(ticket);
      return;
    }
    const commitAllowed = allowAction(client, 'uploadCommits', 20, 30000);
    if (!commitAllowed) {
      await saveClientAbuse(client);
      throw new Error('Upload limit reached. Please wait a moment.');
    }
    void saveClientAbuse(client);
    const id = typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null;
    if (!id) throw new Error('Upload message ID required.');
    const cachedRoom = clusterStore?.getCachedRoom ? clusterStore.getCachedRoom(client.roomId) : rooms.get(client.roomId);
    if (cachedRoom?.processedCreates.has(`${client.id}:${id}`)) {
      await enqueueClientAction(client, () => handleClientAction(client, { ...action, type: 'create', text: 'remote', isFile: true }));
      return;
    }
    verifiedRecord = await r2Store.verify(action.uploadToken, client.id, client.roomId, { keepVerifyLock: true });
    if (!valid()) return;
    await enqueueClientAction(client, () => handleClientAction(client, { ...action, type: 'create', isFile: true, text: 'remote', [REMOTE_ATTACHMENT]: verifiedRecord }));
  } catch (error) {
    const id = typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null;
    if (!isPrepare && id) {
      const freshRoom = await loadRoomReadOnly(client.roomId).catch(() => null);
      if (freshRoom?.processedCreates.has(`${client.id}:${id}`)) {
        await enqueueClientAction(client, () => handleClientAction(client, { ...action, type: 'create', text: 'remote', isFile: true }));
        return;
      }
    }
    if (isPrepare) reply({ error: error.message });
    else sendJson(client.socket, { type: 'error', clientMsgId: action.clientMsgId, message: error.message });
  } finally {
    if (verifiedRecord && !verifiedRecord._consumed) {
      void r2Store.releaseVerify?.(action.uploadToken);
    }
  }
}

function acknowledgeMessage(client, message, clientMsgId) {
  const metadata = formatMessageForClient(message);
  delete metadata.text;
  sendJson(client.socket, { type: "messageAck", clientMsgId, message: metadata });
}

function broadcastNewMessage(room, message, clientMsgId = null, sender = null) {
  applyRoomEventLocally({
    type: 'newMessage',
    roomId: room.id,
    message: serializeMessageSnapshot(message),
    clientMsgId,
    senderConnectionId: sender ? sender.connectionId : null
  });
}

// A stale connection must reauthenticate if a deleted room ID is reused.
function isCurrentRoom(client, room) {
  if (room && room.createdAt === client.roomCreatedAt && room.authHash === client.roomAuthHash) return true;
  client.socket.destroy();
  return false;
}

function withClientRoom(client, mutate) {
  return withRoomState(client.roomId, (room, ctx) => {
    if (isCurrentRoom(client, room)) return mutate(room, ctx);
  });
}

async function syncRoom(client, known = []) {
  let room;
  if (!clusterStore) {
    room = rooms.get(client.roomId);
    if (!room) return;
    removeExpiredMessages(room);
  } else {
    room = await loadRoomReadOnly(client.roomId);
    if (!isCurrentRoom(client, room)) return;
    const nowCheck = Date.now();
    if (room.messages.some(m => m.expiresAt && m.expiresAt <= nowCheck)) {
      let prune = inflightExpiryPrunes.get(client.roomId);
      if (!prune) {
        prune = withRoomState(client.roomId, (lockedRoom, ctx) => {
          if (!lockedRoom) return null;
          removeExpiredMessages(lockedRoom, ctx);
          return lockedRoom;
        }).finally(() => {
          if (inflightExpiryPrunes.get(client.roomId) === prune) inflightExpiryPrunes.delete(client.roomId);
        });
        inflightExpiryPrunes.set(client.roomId, prune);
      }
      room = (await prune.catch(() => null)) || room;
    }
  }
  const now = Date.now();
  if (!isCurrentRoom(client, room)) return;
  const knownMap = new Map(
    known.slice(0, 5000)
      .filter(m => m && typeof m.id === 'string')
      .map(m => [m.id, { updatedAt: m.updatedAt, seenCount: typeof m.seenCount === 'number' ? m.seenCount : null }])
  );
  const active = room.messages.filter(m => !m.expiresAt || m.expiresAt > now);
  const activeIds = new Set(active.map(m => m.id));
  const seenUpdates = [];
  for (const message of active) {
    const entry = knownMap.get(message.id);
    if (entry && entry.updatedAt === message.updatedAt) {
      traffic.resumedMessages++;
      const seenCount = message.seenBy instanceof Set ? message.seenBy.size : (typeof message.seenCount === 'number' ? message.seenCount : 1);
      if (entry.seenCount !== seenCount) seenUpdates.push({ id: message.id, seenCount });
      client.deliveredMessages.set(message.id, { updatedAt: message.updatedAt, seenCount });
      continue;
    }
    await sendStoredMessage(client, 'history', message, {}, room.id);
  }
  for (const knownId of knownMap.keys()) {
    if (!activeIds.has(knownId)) client.deliveredMessages.delete(knownId);
  }
  if (seenUpdates.length > 0) {
    sendJson(client.socket, { type: 'messagesSeen', roomId: room.id, updates: seenUpdates });
  }
  const pinnedMessageIds = (Array.isArray(room.pinnedMessageIds) ? room.pinnedMessageIds : []).filter(id => activeIds.has(id));
  sendJson(client.socket, { type: 'syncComplete', ids: [...activeIds], pinnedMessageIds, serverTime: Date.now() });
}

function broadcastUpdateMessage(room, message) {
  applyRoomEventLocally({
    type: 'updateMessage',
    roomId: room.id,
    message: serializeMessageSnapshot(message)
  });
}

function broadcastDeleteMessage(room, messageId) {
  applyRoomEventLocally(buildDeleteMessageEvent(room, messageId));
}

function broadcastPin(room) {
  applyRoomEventLocally(buildPinEvent(room));
}

function broadcastClearMessages(room) {
  broadcastToRoom(room.id, { type: "clearMessages" });
}

function activeMessages(room) {
  const now = Date.now();
  return room.messages
    .filter((message) => !message.expiresAt || message.expiresAt > now)
    .map(formatMessageForClient);
}

function broadcastMessages(room) {
  removeExpiredMessages(room);
  if (!Array.isArray(room.pinnedMessageIds)) {
    room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
  }
  room.pinnedMessageIds = room.pinnedMessageIds.filter(id => room.messages.some(m => m.id === id));
  room.pinnedMessageId = room.pinnedMessageIds[0] || null;
  
  broadcastToRoom(room.id, {
    type: "messages",
    roomId: room.id,
    messages: activeMessages(room),
    pinnedMessageIds: room.pinnedMessageIds,
    pinnedMessageId: room.pinnedMessageId,
    serverTime: Date.now()
  });
}

function activeTypingDrafts(room) {
  const now = Date.now();

  for (const [id, draft] of room.typingDrafts.entries()) {
    if (now - draft.updatedAt > TYPING_STALE_MS) {
      room.typingDrafts.delete(id);
    }
  }

  return Array.from(room.typingDrafts.values());
}

function broadcastTyping(room) {
  broadcastToRoom(room.id, { type: "typing", roomId: room.id, drafts: activeTypingDrafts(room) });
}

function sendWsControlFrame(socket, opcode, payload = Buffer.alloc(0)) {
  if (!socket || socket.destroyed || !socket.writable) return;
  const data = payload.length > 125 ? payload.subarray(0, 125) : payload;
  const header = Buffer.from([0x80 | (opcode & 0x0f), data.length]);
  try {
    socket.write(data.length > 0 ? Buffer.concat([header, data]) : header, () => {});
  } catch {}
}

function peekHeaderBytes(chunks, count) {
  if (chunks.length === 1) {
    return chunks[0].subarray(0, count);
  }
  const out = Buffer.allocUnsafe(count);
  let offset = 0;
  for (let i = 0; i < chunks.length && offset < count; i++) {
    const chunk = chunks[i];
    const toCopy = Math.min(chunk.length, count - offset);
    chunk.copy(out, offset, 0, toCopy);
    offset += toCopy;
  }
  return out;
}

function inspectFrameLength(buffer) {
  if (buffer.length < 2) return null;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const high = buffer.readUInt32BE(offset);
    const low = buffer.readUInt32BE(offset + 4);
    length = high * 2 ** 32 + low;
    offset += 8;
  }

  if (!Number.isSafeInteger(length) || length > MAX_WS_BUFFER_BYTES) {
    return { error: "frame_too_large" };
  }

  const masked = (buffer[1] & 0x80) === 0x80;
  if (masked) {
    offset += 4;
    if (buffer.length < offset) return null;
  }

  return offset + length;
}

function tryParseFrame(buffer) {
  if (buffer.length < 2) return null;

  const fin = (buffer[0] & 0x80) === 0x80;
  const opcode = buffer[0] & 0x0f;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const high = buffer.readUInt32BE(offset);
    const low = buffer.readUInt32BE(offset + 4);
    length = high * 2 ** 32 + low;
    offset += 8;
  }

  if (!Number.isSafeInteger(length) || length > MAX_WS_BUFFER_BYTES) {
    return { error: "frame_too_large" };
  }

  const masked = (buffer[1] & 0x80) === 0x80;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    offset += 4;
  }

  const totalFrameLength = offset + length;
  if (buffer.length < totalFrameLength) return null;

  let mask;
  if (masked) {
    mask = buffer.subarray(offset - 4, offset);
  }

  const payload = Buffer.allocUnsafe(length);
  if (masked) {
    const m0 = mask[0], m1 = mask[1], m2 = mask[2], m3 = mask[3];
    let index = 0;
    const alignedEnd = length - (length & 3);
    for (; index < alignedEnd; index += 4) {
      payload[index] = buffer[offset + index] ^ m0;
      payload[index + 1] = buffer[offset + index + 1] ^ m1;
      payload[index + 2] = buffer[offset + index + 2] ^ m2;
      payload[index + 3] = buffer[offset + index + 3] ^ m3;
    }
    for (; index < length; index += 1) {
      payload[index] = buffer[offset + index] ^ mask[index & 3];
    }
  } else {
    buffer.copy(payload, 0, offset, offset + length);
  }

  let frame = null;
  if (opcode === 8) {
    frame = { type: "close" };
  } else if (opcode === 9) {
    frame = { type: "ping", payload };
  } else if (opcode === 10) {
    frame = { type: "pong" };
  } else if (opcode === 1 || opcode === 2 || opcode === 0) {
    frame = { type: "data", opcode, payload, fin };
  } else {
    frame = { type: "ignore" };
  }

  return { frame, bytesConsumed: totalFrameLength };
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function parseExpiresInMs(value) {
  if (value === 0 || value === "0") return MAX_EXPIRES_IN_MS;
  const ms = typeof value === "string" ? Number(value) : value;
  return Number.isInteger(ms) && ms >= 10000 && ms <= MAX_EXPIRES_IN_MS && ms % 1000 === 0
    ? ms : DEFAULT_EXPIRES_IN_MS;
}

function removeExpiredMessages(room, ctx = null) {
  const now = Date.now();
  let index = room.messages.length - 1;
  let removed = false;

  while (index >= 0) {
    const msg = room.messages[index];
    if (msg.expiresAt && msg.expiresAt <= now) {
      const expiredId = msg.id;
      if (msg.object && ctx) ctx.deletedObjects.push(msg.object);
      room.messages.splice(index, 1);
      const event = buildDeleteMessageEvent(room, expiredId);
      if (ctx) {
        ctx.dirty = true;
        ctx.events.push(event);
      } else {
        applyRoomEventLocally(event);
      }
      removed = true;
    }

    index -= 1;
  }

  return removed;
}

// Helper to determine if a message is a file/media attachment
function isMediaMessage(msg) {
  if (!msg) return false;
  if (typeof msg.isFile === 'boolean') return msg.isFile;
  // Fallback for legacy payloads: Encrypted file payloads are > 40KB (standard chat texts are typically < 5KB)
  const textLen = (msg.text && typeof msg.text === 'string') ? msg.text.length : 0;
  return textLen > 40000;
}

// Helper to determine if a message is pinned in the room (pinned messages have immunity)
function isMessagePinned(room, messageId) {
  if (!room || !messageId) return false;
  if (Array.isArray(room.pinnedMessageIds) && room.pinnedMessageIds.includes(messageId)) return true;
  return room.pinnedMessageId === messageId;
}

// Memory Safety Helpers: Calculate accurate RAM footprint of message payload
function calculateMessageBytes(msg) {
  if (!msg) return 0;
  const textBytes = msg.object ? msg.object.bytes : msg.text ? Buffer.byteLength(String(msg.text), 'utf8') : 0;
  // Account for metadata overhead (UUID, author details, timestamps, seenBy Set)
  return textBytes + Buffer.byteLength(msg.attachmentMeta || '') + 400;
}

// Calculate total active memory consumed by a room's messages
function getRoomTotalBytes(room) {
  if (!room || !Array.isArray(room.messages)) return 0;
  return room.messages.reduce((total, msg) => total + calculateMessageBytes(msg), 0);
}

// Calculate memory consumed specifically by media files or text messages
function getRoomPoolBytes(room, isMedia) {
  if (!room || !Array.isArray(room.messages)) return 0;
  return room.messages.reduce((total, msg) => {
    if (isMediaMessage(msg) === isMedia) {
      return total + calculateMessageBytes(msg);
    }
    return total;
  }, 0);
}

// Dual-Pool Eviction Engine: Independent quotas for Media vs Text + Pinned Protection
function evictRoomMemoryIfNeeded(room, incomingBytes = 0, isIncomingMedia = false, isUpdate = false, excludedId = null, ctx = null) {
  if (!room || !Array.isArray(room.messages)) return true;
  removeExpiredMessages(room, ctx);
  const poolLimit = isIncomingMedia ? MAX_MEDIA_POOL_BYTES : MAX_TEXT_POOL_BYTES;
  let total = getRoomTotalBytes(room);
  let pool = getRoomPoolBytes(room, isIncomingMedia);
  let count = room.messages.filter(m => !isMediaMessage(m)).length;
  const fits = () => total + incomingBytes <= MAX_ROOM_MEMORY_BYTES &&
    pool + incomingBytes <= poolLimit && (isIncomingMedia || isUpdate || count < MAX_ROOM_MESSAGES);
  const evictions = [];
  for (const message of room.messages) {
    if (fits()) break;
    if (message.id === excludedId || isMediaMessage(message) !== isIncomingMedia || isMessagePinned(room, message.id)) continue;
    const bytes = calculateMessageBytes(message);
    total -= bytes; pool -= bytes;
    if (!isIncomingMedia) count--;
    evictions.push(message.id);
    if (message.object && ctx) ctx.deletedObjects.push(message.object);
  }
  // Plan first: a rejected change must not delete unrelated retained messages.
  if (!fits()) return false;
  if (evictions.length > 0) {
    const ids = new Set(evictions);
    room.messages = room.messages.filter(m => !ids.has(m.id));
    for (const id of evictions) {
      if (ctx) {
        ctx.dirty = true;
        ctx.events.push(buildDeleteMessageEvent(room, id));
      } else {
        broadcastDeleteMessage(room, id);
      }
    }
  }
  return true;
}

function handleClientAction(client, action) {
  return processClientAction(client, action).catch(() => {
    sendJson(client.socket, { type: 'error', message: 'Could not confirm this update. Please retry.',
      ...(typeof action?.clientMsgId === 'string' ? { clientMsgId: action.clientMsgId.slice(0, 64) } : {}) });
  });
}

async function processClientAction(client, action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) return;
  if (client.isDevAdmin && adminAuth.verify(client.devToken, 'dev2')?.role !== 'owner') {
    client.isDevAdmin = false;
    client.isAdmin = Boolean(client.isRoomAdmin);
  }

  // Heartbeat ping: keep fast zero-DB path after lightweight in-memory flood guard
  if (action.type === "ping") {
    if (!allowAction(client, 'allActions', 180, 10000)) return;
    sendJson(client.socket, { type: "pong", serverTime: Date.now() });
    return;
  }

  if (['create', 'update', 'typing'].includes(action.type) && typeof action.text !== 'string') return;
  if (action.type === 'typing' && Buffer.byteLength(action.text) > MAX_TYPING_BYTES) {
    sendJson(client.socket, { type: 'error', message: 'Typing preview is too large.' });
    return;
  }

  // Security Gate: Unauthenticated clients in private rooms CANNOT perform any action
  if (client.roomId !== "public" && client.isAuthenticated === false) {
    sendJson(client.socket, { type: "error", message: "Access denied. Valid room authentication required." });
    return;
  }

  // Refreshes share the anonymous identity's sync budget. Never silently drop
  // history requests: a new page has no retained messages to fall back to.
  if (action.type === 'sync') {
    await ensureClientAbuseFresh(client);
    const allowed = allowAction(client, 'syncs', 6, 10000);
    void saveClientAbuse(client);
    if (allowed) {
      await syncRoom(client, Array.isArray(action.known) ? action.known : []);
    } else {
      const oldest = client.abuse.syncs[0] || Date.now();
      sendJson(client.socket, { type: 'syncDeferred', retryAfterMs: Math.max(250, oldest + 10000 - Date.now() + 100) });
    }
    return;
  }

  if (!allowAction(client, 'allActions', 180, 10000)) return;
  if (action.type === 'update') {
    const allowed = allowAction(client, 'updates', 12, 10000);
    void saveClientAbuse(client);
    if (!allowed) {
      sendJson(client.socket, { type: 'error', message: 'Too many edits. Please wait a moment.' });
      return;
    }
  }

  if (action.type === 'fetchAttachment') {
    if (typeof action.id !== 'string' || action.id.length > 36 || !Number.isFinite(action.updatedAt)) return;
    const findAttachment = roomObj => {
      const now = Date.now();
      return roomObj.messages.find(m => (!m.expiresAt || m.expiresAt > now) && m.id === action.id && m.updatedAt === action.updatedAt && (m.isFile || m.text.length > 40000)) || null;
    };
    // A missed delete notification must not renew access from stale local metadata.
    const currentRoom = await loadRoomReadOnly(client.roomId);
    if (!isCurrentRoom(client, currentRoom)) return;
    const message = findAttachment(currentRoom);
    const reject = (message, retryAfterMs) => sendJson(client.socket, { type: 'attachmentError', id: action.id, updatedAt: action.updatedAt, message, ...(retryAfterMs ? { retryAfterMs } : {}) });
    if (!message) { reject('This attachment expired, changed or was removed.'); return; }
    const allowed = allowAction(client, 'attachmentReads', 20, 60000);
    void saveClientAbuse(client);
    if (!allowed || !consumeIngress(`download:${client.id}`, message.object?.bytes || Buffer.byteLength(message.text), 64 * 1024 * 1024)) {
      reject('Receiving will resume after the download cooldown.', 61000); return;
    }
    if (message.object) {
      void (async () => {
        try {
          const active = () => !client.socket.destroyed &&
            clients.get(client.connectionId) === client &&
            client.roomId === currentRoom.id &&
            message.expiresAt > Date.now() &&
            (clusterStore ? true : currentRoom.messages.includes(message));
          if (client.directFiles) {
            const location = await r2Store.download(message.object, message.expiresAt);
            if (active()) sendJson(client.socket, { type: 'attachmentLocation', id: message.id, updatedAt: message.updatedAt, ...location });
          } else {
            const text = await r2Store.read(message.object, message.expiresAt);
            if (active()) {
              const payload = { type: 'attachmentBody', message: { ...formatMessageForClient(message), text } };
              const binary = packAttachment(payload);
              if (binary) writeJsonFrame(client.socket, encodeDataFrame(binary, 2), 'attachmentBody');
              else sendJson(client.socket, payload);
            }
          }
        } catch { reject('File could not be received. Please retry.'); }
      })();
      return;
    }
    const payload = { type: 'attachmentBody', message: formatMessageForClient(message) };
    const binary = client.protocolVersion >= 3 ? packAttachment(payload) : null;
    if (binary) writeJsonFrame(client.socket, encodeDataFrame(binary, 2), 'attachmentBody');
    else sendJson(client.socket, payload);
    return;
  }

  if (action.type === 'report') {
    const [, currentRoom] = await Promise.all([
      loadClientAbuse(client).catch(() => {}),
      loadRoomReadOnly(client.roomId)
    ]);
    if (!isCurrentRoom(client, currentRoom)) return;
    const now = Date.now();
    const target = currentRoom.messages.find(m => (!m.expiresAt || m.expiresAt > now) && m.id === action.id);
    const reasons = ['spam', 'harassment', 'unsafe', 'other'];
    if (!target || !reasons.includes(action.reason)) {
      sendJson(client.socket, { type: 'reportResult', ok: false, message: 'Message unavailable or invalid report reason.' }); return;
    }
    const allowed = allowAction(client, 'reports', 5, 600000);
    await saveClientAbuse(client);
    if (!allowed) {
      sendJson(client.socket, { type: 'reportResult', ok: false, message: 'Report limit reached. Please try later.' }); return;
    }
    const report = { id: crypto.randomUUID(), at: new Date().toISOString(), room: currentRoom.id, messageId: target.id, author: target.authorId, reporter: client.id, reason: action.reason, status: 'open' };
    if (clusterStore) {
      await clusterStore.addReport(report);
    } else if (!moderationReports.some(r => r.room === currentRoom.id && r.messageId === target.id && r.reporter === client.id)) {
      moderationReports.unshift(report);
      if (moderationReports.length > 200) moderationReports.length = 200;
    }
    sendJson(client.socket, { type: 'reportResult', ok: true, message: 'Report received. Only message identifiers and your selected reason were shared, not message content.' });
    return;
  }

  const now = Date.now();
  if (action.type === 'typing') {
    const pausedUntil = clusterStore ? (roomPausedUntil.get(client.roomId) || 0) : (rooms.get(client.roomId)?.sharingPausedUntil || 0);
    if (pausedUntil > now) return;
  }
  if (action.type === "typing") {
    client.typingTimestamps = (client.typingTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.typingTimestamps.length >= 60) {
      return; // Silently drop excessive typing updates
    }
    client.typingTimestamps.push(now);
  }

  // Anti-Spam: Check if user is currently muted (applies to create/update/delete/clear actions)
  if (["create", "update", "delete", "clear", "typing", "pin", "unpin"].includes(action.type)) {
    if (client.mutedUntil > now) {
      const remainingSec = Math.ceil((client.mutedUntil - now) / 1000);
      sendJson(client.socket, {
        type: 'muted',
        message: `You are muted. ${remainingSec} seconds remaining.`,
        mutedUntil: client.mutedUntil,
        clientMsgId: typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null
      });
      return;
    }
  }

  if (action.type === "setName") {
    client.metaTimestamps = (client.metaTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.metaTimestamps.length >= 10) return;
    client.metaTimestamps.push(now);

    const nextName = cleanText(action.name).slice(0, 28);
    client.name = nextName || client.name;
    if (clusterStore) {
      await syncRoomPresence(client.roomId);
      const currentDrafts = await clusterStore.getActiveTypingDrafts(client.roomId).catch(() => []);
      const existing = currentDrafts.find(d => d.id === client.id);
      if (existing) {
        const drafts = await clusterStore.setTypingDraft(client.roomId, client.id, { ...existing, authorName: client.name });
        await emitClusterEvents([{ type: 'typing', roomId: client.roomId, drafts }]);
      }
    } else {
      const currentRoom = rooms.get(client.roomId);
      if (!currentRoom) return;
      const draft = currentRoom.typingDrafts.get(client.id);
      if (draft) draft.authorName = client.name;
      broadcastPresence(currentRoom.id);
      broadcastTyping(currentRoom);
    }
    return;
  }

  if (action.type === "typing") {
    const text = action.text;
    if (clusterStore) {
      const draft = text ? { id: client.id, authorName: client.name, authorColor: client.color, text, updatedAt: Date.now() } : null;
      const drafts = await clusterStore.setTypingDraft(client.roomId, client.id, draft);
      await emitClusterEvents([{ type: 'typing', roomId: client.roomId, drafts }]);
      return;
    }
    const currentRoom = rooms.get(client.roomId);
    if (!currentRoom) return;
    if (!text) {
      currentRoom.typingDrafts.delete(client.id);
    } else {
      currentRoom.typingDrafts.set(client.id, {
        id: client.id,
        authorName: client.name,
        authorColor: client.color,
        text,
        updatedAt: Date.now()
      });
    }
    broadcastTyping(currentRoom);
    return;
  }

  const reqClientMsgId = typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null;

  if (action.type === "create") {
    let directReply = null;
    let needsAbuseSave = false;
    const abuseReady = action[REMOTE_ATTACHMENT]
      ? Promise.resolve()
      : ensureClientAbuseFresh(client);

    await withClientRoom(client, async (room, ctx) => {
      await abuseReady;
      removeExpiredMessages(room, ctx);

      // Idempotency is scoped to the authenticated room and sender, never to a socket.
      if (reqClientMsgId) {
        const previous = room.processedCreates.get(`${client.id}:${reqClientMsgId}`);
        if (previous) {
          const message = room.messages.find(m => m.id === previous.id);
          directReply = () => {
            if (message) void sendStoredMessage(client, 'newMessage', message, { clientMsgId: reqClientMsgId }, room.id);
            else sendJson(client.socket, { type: 'error', clientMsgId: reqClientMsgId, message: 'This message was already accepted and has since been removed.' });
          };
          return;
        }
      }

      const actionNow = Date.now();
      if (!action[REMOTE_ATTACHMENT] && client.mutedUntil > actionNow) {
        const remainingSec = Math.ceil((client.mutedUntil - actionNow) / 1000);
        directReply = () => sendJson(client.socket, {
          type: 'muted',
          message: `You are muted. ${remainingSec} seconds remaining.`,
          mutedUntil: client.mutedUntil,
          clientMsgId: reqClientMsgId
        });
        return;
      }
      if (room.sharingPausedUntil > actionNow) {
        directReply = () => sendJson(client.socket, {
          type: 'error',
          clientMsgId: reqClientMsgId,
          message: `Sharing is temporarily paused by the administrator. Please retry in ${Math.ceil((room.sharingPausedUntil - actionNow) / 1000)} seconds. Existing messages remain available.`
        });
        return;
      }

      // Anti-Spam: Rate check on 'create' messages (only DevAdmin is exempt — room admins are not)
      if (!client.isDevAdmin) {
        const safeText = String(action.text || "");
        const isFileMessage = action.isFile === true || safeText.length > 50000;

        if (isFileMessage) {
          const recentFiles = client.spamFileTimestamps.filter(t => actionNow - t < SPAM_FILE_WINDOW_MS);
          if (recentFiles.length >= SPAM_FILE_MAX) {
            ctx.afterCommit.push(() => { client.spamFileTimestamps = recentFiles; });
            needsAbuseSave = true;
            directReply = () => sendJson(client.socket, {
              type: 'error',
              message: 'Too many files (limit: 15 files per 30s). Please wait a moment.',
              ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
            });
            return;
          }
          ctx.afterCommit.push(() => { client.spamFileTimestamps = [...recentFiles, actionNow]; });
          needsAbuseSave = true;
        } else {
          const recentTexts = client.spamTextTimestamps.filter(t => actionNow - t < SPAM_TEXT_WINDOW_MS);
          if (recentTexts.length >= SPAM_TEXT_MAX) {
            const nextWarnings = client.spamWarnings + 1;
            needsAbuseSave = true;

            if (nextWarnings >= 2) {
              const muteDuration = SPAM_MUTE_DURATIONS[Math.min(client.muteCount, SPAM_MUTE_DURATIONS.length - 1)];
              const nextMutedUntil = actionNow + muteDuration;
              ctx.afterCommit.push(() => {
                client.mutedUntil = nextMutedUntil;
                client.muteCount++;
                client.spamWarnings = 0;
                client.spamTextTimestamps = [];
              });

              const spammerMsgs = room.messages.filter(m => m.authorId === client.id);
              room.messages = room.messages.filter(m => m.authorId !== client.id);
              if (spammerMsgs.length > 0) ctx.dirty = true;
              for (const msg of spammerMsgs) {
                if (msg.object) ctx.deletedObjects.push(msg.object);
                ctx.events.push(buildDeleteMessageEvent(room, msg.id));
              }
              ctx.events.push({ type: 'systemNotice', roomId: room.id, message: `${client.name} was muted for spamming.` });
              if (clusterStore) {
                if (ctx.dirty) ctx.clearTypingClientId = client.id;
                else {
                  const drafts = await clusterStore.setTypingDraft(room.id, client.id, null).catch(() => []);
                  ctx.events.push({ type: 'typing', roomId: room.id, drafts });
                }
              }

              const muteSec = Math.ceil(muteDuration / 1000);
              directReply = () => sendJson(client.socket, {
                type: 'muted',
                message: `You have been muted for ${muteSec} seconds. All your messages have been removed.`,
                mutedUntil: nextMutedUntil,
                ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
              });
              return;
            }

            ctx.afterCommit.push(() => {
              client.spamTextTimestamps = recentTexts;
              client.spamWarnings = nextWarnings;
            });
            directReply = () => sendJson(client.socket, {
              type: 'error',
              message: '⚠️ Slow down! You are sending too fast.',
              ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
            });
            return;
          }
          ctx.afterCommit.push(() => { client.spamTextTimestamps = [...recentTexts, actionNow]; });
          needsAbuseSave = true;
        }
      }

      // Anti-OOM Global Circuit Breaker: Safeguard process against heap exhaustion
      if (process.memoryUsage().heapUsed > SERVER_CRITICAL_HEAP_BYTES) {
        if (!clusterStore) {
          for (const r of rooms.values()) {
            removeExpiredMessages(r);
          }
        }
        if (process.memoryUsage().heapUsed > SERVER_CRITICAL_HEAP_BYTES) {
          directReply = () => sendJson(client.socket, {
            type: 'error',
            message: '⚠️ Server memory is temporarily at capacity. Please wait a moment.',
            ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
          });
          return;
        }
      }

      const safeText = String(action.text || "");
      if (safeText.length > MAX_TEXT_LENGTH) {
        directReply = () => sendJson(client.socket, {
          type: 'error',
          message: 'Message too large. Maximum file size is 5MB.',
          ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
        });
        return;
      }
      const text = safeText;
      if (!text) return;

      const expiresInMs = parseExpiresInMs(action.expiresInMs);
      const createdAt = Date.now();
      // The composer allows 50,000 UTF-16 characters. This accommodates its encrypted
      // UTF-8/base64 envelope without allowing arbitrary files into inline text fan-out.
      if (action.isFile === false && safeText.length > 350000) {
        directReply = () => sendJson(client.socket, { type: 'error', message: 'Text is too large. Send it as a file instead.', ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {}) });
        return;
      }
      const isFile = safeText.length > 350000
        ? true
        : (typeof action.isFile === 'boolean' ? action.isFile : safeText.length > 40000);
      const clientMsgId = reqClientMsgId;
      const message = {
        id: crypto.randomUUID(),
        clientMsgId,
        object: action[REMOTE_ATTACHMENT] || null,
        attachmentMeta: typeof action.attachmentMeta === 'string' && action.attachmentMeta.length <= 6144 ? action.attachmentMeta : null,
        text,
        isFile,
        authorId: client.id,
        authorName: client.name,
        authorColor: client.color,
        isDevAdmin: client.isDevAdmin || false,
        replyTo: action.replyTo ? String(action.replyTo).slice(0, 36) : null,
        createdAt,
        updatedAt: createdAt,
        expiresAt: createdAt + expiresInMs,
        seenBy: new Set([client.id])
      };

      const incomingBytes = calculateMessageBytes(message);
      const hasSpace = evictRoomMemoryIfNeeded(room, incomingBytes, isFile, false, null, ctx);
      if (!hasSpace) {
        directReply = () => sendJson(client.socket, {
          type: 'error',
          message: isFile
            ? '⚠️ Room file storage is full (50MB). Please unpin or remove older files before uploading.'
            : '⚠️ Room text storage is full. Please unpin or remove older messages.',
          ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
        });
        return;
      }

      if (message.object) {
        if (clusterStore) {
          message.object.committed = true;
          message.object.expiresAt = message.expiresAt;
          ctx.committedObjects.push(message.object);
          ctx.afterCommit.push(() => { message.object._consumed = true; });
        } else await r2Store.commit(message.object, message.expiresAt);
      }
      room.messages.push(message);
      if (clientMsgId) {
        room.processedCreates.set(`${client.id}:${clientMsgId}`, { id: message.id, at: Date.now() });
        if (room.processedCreates.size > 5000) room.processedCreates.delete(room.processedCreates.keys().next().value);
      }
      room.lastActiveAt = Date.now();
      room.typingDrafts.delete(client.id);
      ctx.dirty = true;
      ctx.events.push({
        type: 'newMessage',
        roomId: room.id,
        message: serializeMessageSnapshot(message),
        clientMsgId,
        senderConnectionId: client.connectionId
      });
      if (clusterStore) {
        ctx.clearTypingClientId = client.id;
      } else {
        ctx.events.push({ type: 'typing', roomId: room.id, drafts: activeTypingDrafts(room) });
      }
    });

    if (needsAbuseSave) {
      if (client.mutedUntil > Date.now()) await saveClientAbuse(client);
      else void saveClientAbuse(client);
    }
    if (directReply) directReply();
    return;
  }

  if (action.type === "update") {
    let directError = null;
    await withClientRoom(client, (room, ctx) => {
      if (!room) return;
      removeExpiredMessages(room, ctx);
      if (room.sharingPausedUntil > Date.now()) {
        directError = `Sharing is temporarily paused by the administrator. Please retry in ${Math.ceil((room.sharingPausedUntil - Date.now()) / 1000)} seconds. Existing messages remain available.`;
        return;
      }
      const safeUpdateText = String(action.text || "");
      if (safeUpdateText.length > MAX_TEXT_LENGTH) {
        directError = 'Message too large. Maximum file size is 5MB.';
        return;
      }
      const text = safeUpdateText;
      const message = room.messages.find((item) => item.id === action.id);
      if (!message || !text) return;
      if (message.authorId !== client.id) return;
      if (message.isFile === false && text.length > 350000) {
        directError = 'Text is too large. Send it as a file instead.';
        return;
      }
      const EDIT_WINDOW_MS = 15 * 60 * 1000;
      if (Date.now() - message.createdAt > EDIT_WINDOW_MS) return;

      const isFile = isMediaMessage(message);
      const oldBytes = calculateMessageBytes(message);
      const newBytes = calculateMessageBytes({ text });
      const deltaBytes = newBytes - oldBytes;

      if (deltaBytes > 0) {
        const hasSpace = evictRoomMemoryIfNeeded(room, deltaBytes, isFile, true, message.id, ctx);
        if (!hasSpace) {
          directError = '⚠️ Room storage is full. Cannot expand message size.';
          return;
        }
      }

      if (message.object) ctx.deletedObjects.push(message.object);
      message.object = null;
      message.text = text;
      message.updatedAt = Math.max(Date.now(), (message.updatedAt || message.createdAt) + 1);
      message.editorId = client.id;
      message.editorName = client.name;
      ctx.dirty = true;
      ctx.events.push({ type: 'updateMessage', roomId: room.id, message: serializeMessageSnapshot(message) });
    });
    if (directError) sendJson(client.socket, { type: 'error', message: directError, ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {}) });
    return;
  }

  if (action.type === "delete") {
    await withClientRoom(client, (room, ctx) => {
      if (!room) return;
      removeExpiredMessages(room, ctx);
      const index = room.messages.findIndex((item) => item.id === action.id);
      if (index === -1) return;
      const target = room.messages[index];
      if (target.authorId !== client.id && !client.isAdmin) return;
      if (target.object) ctx.deletedObjects.push(target.object);
      room.messages.splice(index, 1);
      ctx.dirty = true;
      ctx.events.push(buildDeleteMessageEvent(room, action.id));
    });
    return;
  }

  if (action.type === "pin" || action.type === "unpin") {
    client.pinTimestamps = (client.pinTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.pinTimestamps.length >= 15) return;
    client.pinTimestamps.push(now);
    void saveClientAbuse(client);

    await withClientRoom(client, (room, ctx) => {
      if (!room) return;
      if (!Array.isArray(room.pinnedMessageIds)) {
        room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
      }
      if (action.type === "pin") {
        if (!room.messages.some(m => m.id === action.id)) return;
        room.pinnedMessageIds = [action.id, ...room.pinnedMessageIds.filter(id => id !== action.id)].slice(0, 20);
      } else {
        if (action.id) room.pinnedMessageIds = room.pinnedMessageIds.filter(id => id !== action.id);
        else room.pinnedMessageIds.shift();
      }
      ctx.dirty = true;
      ctx.events.push(buildPinEvent(room));
    });
    return;
  }

  if (action.type === "clear") {
    if (client.roomId === "public" || !client.isAdmin) return;
    await withClientRoom(client, (room, ctx) => {
      if (!room || room.id === "public" || room.messages.length === 0) return;
      for (const msg of room.messages) {
        if (msg.object) ctx.deletedObjects.push(msg.object);
      }
      room.messages.length = 0;
      room.pinnedMessageIds = [];
      room.pinnedMessageId = null;
      ctx.dirty = true;
      ctx.events.push({ type: "clearMessages", roomId: room.id });
    });
    return;
  }

  if (action.type === "seen") {
    // Anti-Spam: Lightweight rate limiter for seen actions (max 10 per 5s per client)
    const SEEN_RATE_WINDOW_MS = 5000;
    const SEEN_RATE_MAX = 10;
    client.seenTimestamps = (client.seenTimestamps || []).filter(t => now - t < SEEN_RATE_WINDOW_MS);
    if (client.seenTimestamps.length >= SEEN_RATE_MAX) {
      return; // Silently drop excessive seen reports
    }
    client.seenTimestamps.push(now);
    void saveClientAbuse(client);

    const rawIds = Array.isArray(action.ids) ? action.ids : (action.id ? [action.id] : []);
    const cappedIds = rawIds.slice(0, 50).filter(id => typeof id === "string").map(id => id.slice(0, 36));
    if (cappedIds.length === 0) return;

    await withClientRoom(client, (room, ctx) => {
      if (!room) return;
      const updates = [];
      for (const targetId of cappedIds) {
        const msg = room.messages.find(m => m.id === targetId);
        if (msg) {
          if (!(msg.seenBy instanceof Set)) {
            msg.seenBy = new Set([msg.authorId]);
          }
          if (!msg.seenBy.has(client.id)) {
            msg.seenBy.add(client.id);
            updates.push({ id: msg.id, seenCount: msg.seenBy.size });
          }
        }
      }
      if (updates.length > 0) {
        ctx.dirty = true;
        ctx.events.push({
          type: "messagesSeen",
          roomId: room.id,
          updates
        });
      }
    });
  }
}

// ═══════════════════════════════════════════════════════════════
//  ADMIN AUTHENTICATION & SESSION HELPERS
// ═══════════════════════════════════════════════════════════════

function parseCookies(req) {
  const cookieHeader = (req && req.headers && req.headers.cookie) || '';
  const cookies = {};
  cookieHeader.split(';').forEach(c => {
    const trimmed = c.trim();
    if (!trimmed) return;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return;
    const key = trimmed.slice(0, eqIdx).trim();
    const rawVal = trimmed.slice(eqIdx + 1);
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  });
  return cookies;
}

function parseRequestUrl(req) {
  try {
    return new URL(req && req.url ? req.url : "/", "http://localhost");
  } catch {
    return null;
  }
}

function readFormBody(req, res, maxBytes, onDone) {
  let body = '';
  let aborted = false;
  req.on('data', chunk => {
    if (aborted) return;
    body += chunk.toString();
    if (body.length > maxBytes) {
      aborted = true;
      res.writeHead(413, SECURITY_HEADERS);
      res.end("Payload Too Large");
      req.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    onDone(new URLSearchParams(body));
  });
}

function generateAdminCsrfToken(adminToken) {
  if (!adminToken || !DEVELOPER_ADMIN_SECRET) return '';
  return crypto.createHmac('sha256', DEVELOPER_ADMIN_SECRET).update(`csrf:${adminToken}`).digest('hex');
}

function verifyAdminCsrfToken(adminToken, providedCsrf) {
  if (!adminToken || !providedCsrf || !DEVELOPER_ADMIN_SECRET) return false;
  const expected = generateAdminCsrfToken(adminToken);
  return safeCompare(providedCsrf, expected);
}

function generateAdminToken(identity = { name: 'owner', role: 'owner' }) {
  return adminAuth.issue(identity);
}
function verifyAdminToken(token) {
  return adminAuth.verify(token);
}

function computeRoomContentStats(messages) {
  let fileCount = 0;
  let totalBytes = 0;
  for (const m of messages || []) {
    const isFile = typeof m.isFile === 'boolean' ? m.isFile : Boolean(m.object || (m.text && m.text.length > 40000));
    if (isFile) fileCount++;
    totalBytes += m.object?.bytes || (m.text ? Buffer.byteLength(String(m.text), 'utf8') : 0);
  }
  return { fileCount, totalBytes };
}

async function getMergedAuditEntries() {
  if (!clusterStore) return adminAudit.entries;
  const clusterEntries = await clusterStore.listAuditEntries().catch(() => []);
  const seen = new Set();
  const merged = [];
  for (const entry of [...adminAudit.entries, ...clusterEntries]) {
    if (!entry || typeof entry !== 'object') continue;
    const sig = `${entry.at || ''}|${entry.actor || ''}|${entry.action || ''}|${entry.room || ''}|${entry.outcome || ''}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    merged.push(entry);
  }
  merged.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return merged.slice(0, 100);
}

async function buildAdminSnapshot(actor = null) {
  const now = Date.now();
  const todayKey = new Date(now).toISOString().slice(0, 10);
  const [reportsList, clusterRooms, clusterVisitorCount, auditEntries, clusterLatencyMs, r2ObjectsCount] = await Promise.all([
    clusterStore ? clusterStore.listReports().catch(() => []) : Promise.resolve(moderationReports),
    clusterStore ? clusterStore.listAdminRoomDetails().catch(() => []) : Promise.resolve(null),
    clusterStore ? clusterStore.getDailyVisitorCount(todayKey).catch(() => dailyVisitors.size) : Promise.resolve(dailyVisitors.size),
    getMergedAuditEntries(),
    clusterStore ? clusterStore.pingLatencyMs().catch(() => null) : Promise.resolve(null),
    clusterStore ? clusterStore.countR2Objects().catch(() => null) : Promise.resolve(null)
  ]);

  const rowsData = [];
  let totalUsers = 0;
  let publicUsers = 0;
  let privateUsers = 0;
  let publicRoomsCount = 0;
  let privateRoomsCount = 0;
  let idleRoomsCount = 0;
  let totalMessages = 0;
  let totalFiles = 0;
  let totalContentBytes = 0;

  if (clusterStore && Array.isArray(clusterRooms)) {
    for (const s of clusterRooms) {
      if (!s.exists && s.userCount === 0) continue;
      const userCount = Number(s.userCount) || 0;
      const msgCount = Number(s.msgCount) || 0;
      const fileCount = Number(s.fileCount) || 0;
      const totalBytes = Number(s.totalBytes) || 0;
      const isPrivate = Boolean(s.isPrivate);
      totalUsers += userCount;
      if (isPrivate) {
        privateRoomsCount++;
        privateUsers += userCount;
      } else {
        publicRoomsCount++;
        publicUsers += userCount;
      }
      if (userCount === 0) idleRoomsCount++;
      totalMessages += msgCount;
      totalFiles += fileCount;
      totalContentBytes += totalBytes;
      rowsData.push({
        id: s.id,
        isPrivate,
        userCount,
        msgCount,
        fileCount,
        totalBytes,
        createdAt: s.createdAt || now,
        lastActiveAt: s.lastActiveAt || s.createdAt || now,
        sharingPausedUntil: s.sharingPausedUntil || 0
      });
    }
  } else {
    for (const [id, room] of rooms.entries()) {
      const isPrivate = Boolean(room.adminToken);
      const userCount = clientsInRoom(id).length;
      const msgCount = room.messages ? room.messages.length : 0;
      const { fileCount, totalBytes } = computeRoomContentStats(room.messages);
      totalUsers += userCount;
      if (isPrivate) {
        privateRoomsCount++;
        privateUsers += userCount;
      } else {
        publicRoomsCount++;
        publicUsers += userCount;
      }
      if (userCount === 0) idleRoomsCount++;
      totalMessages += msgCount;
      totalFiles += fileCount;
      totalContentBytes += totalBytes;
      rowsData.push({
        id,
        isPrivate,
        userCount,
        msgCount,
        fileCount,
        totalBytes,
        createdAt: room.createdAt || now,
        lastActiveAt: room.lastActiveAt || room.createdAt || now,
        sharingPausedUntil: room.sharingPausedUntil || 0
      });
    }
  }

  rowsData.sort((a, b) => (b.userCount - a.userCount) || ((b.lastActiveAt || 0) - (a.lastActiveAt || 0)) || a.id.localeCompare(b.id));

  const memUsage = process.memoryUsage();
  const heapLimitMB = Math.round(SERVER_CRITICAL_HEAP_BYTES / 1048576);
  const heapLimitPercent = Math.min(100, Math.max(0, Math.round((memUsage.heapUsed / SERVER_CRITICAL_HEAP_BYTES) * 100)));
  const rssMB = Number((memUsage.rss / 1048576).toFixed(1));
  const heapUsedMB = Number((memUsage.heapUsed / 1048576).toFixed(1));
  const heapTotalMB = Number((memUsage.heapTotal / 1048576).toFixed(1));

  let failedLogins = 0;
  for (const attempt of adminFailedAttempts.values()) {
    failedLogins += (attempt.count || 0);
  }
  let activeMutes = 0;
  for (const state of abuseStates.values()) {
    if (state.mutedUntil > now) activeMutes++;
  }
  const openReports = reportsList.filter(r => r.status === 'open').length;
  const todayVisitors = clusterStore ? Math.max(dailyVisitors.size, Number(clusterVisitorCount) || 0) : dailyVisitors.size;

  const clusterStatsSnapshot = clusterStore
    ? {
        mode: 'valkey',
        ready: clusterStore.isReady(),
        prefix: clusterStore.prefix,
        latencyMs: clusterLatencyMs,
        ...clusterStore.stats,
        reconciliation: reconciliationStats
      }
    : { mode: 'single', ready: true, prefix: null, latencyMs: null };

  return {
    buildId: BUILD_ID,
    instanceId: INSTANCE_ID,
    timestamp: now,
    uptimeSeconds: process.uptime(),
    connections: clients.size,
    rooms: rowsData.length,
    summary: {
      totalUsers,
      publicUsers,
      privateUsers,
      totalRooms: rowsData.length,
      publicRooms: publicRoomsCount,
      privateRooms: privateRoomsCount,
      idleRooms: idleRoomsCount,
      totalMessages,
      totalFiles,
      totalContentBytes,
      openReports,
      activeMutes,
      failedLogins
    },
    visitors: {
      today: todayVisitors,
      date: todayKey,
      source: clusterStore ? 'cluster' : 'memory'
    },
    roomList: rowsData,
    reports: reportsList,
    cluster: clusterStatsSnapshot,
    memory: {
      ...memUsage,
      rssMB,
      heapUsedMB,
      heapTotalMB,
      heapLimitBytes: SERVER_CRITICAL_HEAP_BYTES,
      heapLimitMB,
      heapLimitPercent
    },
    traffic: {
      ...traffic,
      byType: { ...traffic.byType }
    },
    security: {
      antiSpamThreshold: '12 msg / 10s',
      fileRateLimit: '15 file / 30s',
      bufferFloodCap: '15MB',
      wsPingIdleSec: Math.round(WS_PING_IDLE_MS / 1000),
      wsEvictIdleSec: Math.round(WS_EVICT_IDLE_MS / 1000),
      activeMutes,
      failedLogins
    },
    adminActions: auditEntries,
    auditPersistence: {
      ...adminAudit.status(),
      clusterShared: Boolean(clusterStore)
    },
    fileStorage: {
      mode: r2Store ? 'r2' : 'memory',
      objectsCount: r2ObjectsCount !== null ? r2ObjectsCount : totalFiles,
      ...(r2Store ? r2Store.stats : {})
    },
    permissions: actor ? {
      name: actor.name,
      role: actor.role,
      canBroadcast: adminAuth.can(actor, 'broadcast'),
      canPause: adminAuth.can(actor, 'pauseSharing'),
      canClear: adminAuth.can(actor, 'clearChat'),
      canDelete: adminAuth.can(actor, 'deleteRoom'),
      canEnter: adminAuth.can(actor, 'enterRoom'),
      canResolve: adminAuth.can(actor, 'resolveReport'),
      canPrune: adminAuth.can(actor, 'pruneRooms')
    } : null
  };
}

async function serveFile(req, res) {
  const pathname = (req.url || "/").split("?")[0] || "/";
  const requestedPath = pathname === "/" ? "/index.html" : pathname;

  const params = parseRequestUrl(req)?.searchParams;
  if (/^\/(?:admin|api|ws|health|ping|share-target)(?:\/|$)/.test(pathname) ||
      ['room', 'shared_target', 'shared', 'text', 'url', 'title', 'shared_text', 'shared_url', 'shared_title'].some(key => params?.has(key))) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, nosnippet');
    res.setHeader('Cache-Control', 'no-store');
  }

  // Track unique daily visitors on main page load
  if (requestedPath === "/index.html") {
    trackVisitor(getRequestIp(req));
  }

  if (requestedPath === "/health" || requestedPath === "/ping") {
    res.writeHead(200, { 'Content-Type': mimeTypes['.txt'], ...SECURITY_HEADERS });
    res.end("OK");
    return;
  }

  if (requestedPath === '/api/status') {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ service: 'shareli', buildId: BUILD_ID, protocol: 3, websocketPath: '/ws' }));
    return;
  }
  // A stripped Upgrade header must never receive the cached app shell.
  if (requestedPath === '/ws') {
    res.writeHead(426, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', Upgrade: 'websocket', 'Content-Type': 'text/plain' });
    res.end('WebSocket upgrade required. Check the hosting server mode and reverse proxy.');
    return;
  }

  if (requestedPath === '/api/session') {
    if (req.method !== 'POST') { res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'POST', 'Cache-Control': 'no-store' }); res.end(); return; }
    const origin = req.headers.origin;
    const expectedHost = String(req.headers.host || '').toLowerCase();
    let sameOrigin = false;
    try { sameOrigin = !origin || new URL(origin).host.toLowerCase() === expectedHost; } catch {}
    if (!sameOrigin || req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403, SECURITY_HEADERS); res.end(); return; }
    await ensureClusterReady();
    const headers = { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' };
    if (!signedSessionId(req)) {
      const issued = issueSession(req);
      if (!issued) { res.writeHead(429, headers); res.end(); return; }
      headers['Set-Cookie'] = issued.cookie;
    }
    res.writeHead(204, headers); res.end(); return;
  }

  if (requestedPath === '/admin/metrics') {
    const cookies = parseCookies(req);
    const actor = verifyAdminToken(cookies.shareli_admin);
    if (!actor) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); res.end('Forbidden'); return;
    }
    const snapshot = await buildAdminSnapshot(actor);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(snapshot));
    return;
  }

  // Web Share Target API: Redirect fallback for browser native shares
  if (requestedPath === "/share-target") {
    res.writeHead(303, { 'Location': '/?shared_target=1', ...SECURITY_HEADERS });
    res.end();
    return;
  }

  // Admin Actions: Force delete room, clear chat, prune empty rooms, broadcast announcement (POST + CSRF only)
  if (requestedPath === "/admin/action") {
    const cookies = parseCookies(req);
    if (!verifyAdminToken(cookies.shareli_admin)) {
      res.writeHead(403, SECURITY_HEADERS);
      res.end("Forbidden");
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { 'Allow': 'POST', ...SECURITY_HEADERS });
      res.end("Method Not Allowed");
      return;
    }

    readFormBody(req, res, 4096, async (formData) => {
      try {
        if (!verifyAdminCsrfToken(cookies.shareli_admin, formData.get("csrf") || "")) {
          res.writeHead(403, SECURITY_HEADERS);
          res.end("Invalid CSRF token");
          return;
        }

        const action = formData.get("action");
        const actor = verifyAdminToken(cookies.shareli_admin);
        if (!adminAuth.can(actor, action)) { res.writeHead(403, SECURITY_HEADERS); res.end('Your admin role cannot perform this action'); return; }
        if (!['deleteRoom', 'clearChat', 'pruneRooms', 'broadcast', 'pauseSharing', 'resumeSharing', 'resolveReport', 'muteReportedUser'].includes(action)) {
          res.writeHead(400, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
          res.end('Unknown admin action'); return;
        }
        let successMsg = "done";
        if (action === 'resolveReport' || action === 'muteReportedUser') {
          const reportList = clusterStore ? await clusterStore.listReports() : moderationReports;
          const report = reportList.find(r => r.id === formData.get('report'));
          if (!report) { res.writeHead(404, SECURITY_HEADERS); res.end('Report not found'); return; }
          if (action === 'muteReportedUser') {
            const muteUntil = Date.now() + 10 * 60000;
            const abuseKey = `${report.room}:${report.author}`;
            if (clusterStore) {
              const stored = await clusterStore.getAbuseState(abuseKey);
              const state = stored ? { ...createDefaultAbuseState(), ...stored } : createDefaultAbuseState();
              state.mutedUntil = muteUntil;
              state.lastActiveAt = Date.now();
              abuseStates.set(abuseKey, state);
              await clusterStore.saveAbuseState(abuseKey, state);
              const drafts = await clusterStore.setTypingDraft(report.room, report.author, null).catch(() => []);
              await emitClusterEvents([
                { type: 'typing', roomId: report.room, drafts },
                { type: 'notifyMuted', roomId: report.room, targetId: report.author, mutedUntil: muteUntil, message: 'Sharing has been restricted for 10 minutes by the administrator.' }
              ]);
            } else {
              const state = getAbuseState(abuseKey);
              if (!state) { res.writeHead(503, SECURITY_HEADERS); res.end('Moderation capacity reached'); return; }
              state.mutedUntil = muteUntil;
              for (const client of clientsInRoom(report.room)) {
                if (client.id === report.author) sendJson(client.socket, { type: 'muted', mutedUntil: state.mutedUntil, message: 'Sharing has been restricted for 10 minutes by the administrator.' });
              }
              const room = rooms.get(report.room);
              if (room) {
                room.typingDrafts.delete(report.author);
                broadcastTyping(room);
              }
            }
            if (clusterStore) await clusterStore.updateReport(report.id, 'muted');
            else report.status = 'muted';
          } else {
            if (clusterStore) await clusterStore.updateReport(report.id, 'resolved');
            else report.status = 'resolved';
          }
          formData.set('room', report.room);
          successMsg = action === 'muteReportedUser' ? 'muted' : 'resolved';
        } else if (action === 'pauseSharing' || action === 'resumeSharing') {
          let found = false;
          await withRoomState(formData.get('room'), async (room, ctx) => {
            if (!room) return;
            found = true;
            room.sharingPausedUntil = action === 'pauseSharing' ? Date.now() + 10 * 60 * 1000 : 0;
            ctx.dirty = true;
            if (action === 'pauseSharing') {
              if (clusterStore) {
                await clusterStore.clearTypingDrafts(room.id).catch(() => {});
              } else {
                room.typingDrafts.clear();
              }
              ctx.events.push({ type: 'typing', roomId: room.id, drafts: [] });
            }
            ctx.events.push({
              type: 'roomBroadcast',
              roomId: room.id,
              sharingPausedUntil: room.sharingPausedUntil,
              message: action === 'pauseSharing'
                ? 'Sharing is paused for up to 10 minutes while the administrator handles an issue. Existing messages remain available.'
                : 'Sharing has resumed. You can send messages and files again.',
              timestamp: Date.now()
            });
          });
          if (!found) {
            res.writeHead(404, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
            res.end('Room not found'); return;
          }
          successMsg = action === 'pauseSharing' ? 'paused' : 'resumed';
        } else if (action === "deleteRoom") {
          const targetRoom = formData.get("room");
          if (targetRoom && targetRoom !== "public") {
            await withRoomState(targetRoom, (room, ctx) => {
              if (!room) return;
              for (const m of room.messages) {
                if (m.object) ctx.deletedObjects.push(m.object);
              }
              room.messages.length = 0;
              ctx.deleteRoom = true;
              ctx.events.push({ type: "closeRoom", roomId: targetRoom });
              successMsg = "deleted";
            });
          }
        } else if (action === "clearChat") {
          const targetRoom = formData.get("room");
          if (targetRoom) {
            await withRoomState(targetRoom, (room, ctx) => {
              if (!room || room.messages.length === 0) return;
              for (const m of room.messages) {
                if (m.object) ctx.deletedObjects.push(m.object);
              }
              room.messages.length = 0;
              room.pinnedMessageIds = [];
              room.pinnedMessageId = null;
              ctx.dirty = true;
              ctx.events.push({ type: "clearMessages", roomId: targetRoom });
              successMsg = "cleared";
            });
          }
        } else if (action === "pruneRooms") {
          let pruned = 0;
          if (clusterStore) {
            const details = await clusterStore.listAdminRoomDetails();
            for (const s of details) {
              if (!s.exists) {
                if (!roomConnections.has(s.id) && s.userCount === 0) {
                  await clusterStore.removeOrphanedRoom(s.id).catch(() => {});
                  pruned++;
                }
                continue;
              }
              if (s.id === "public") continue;
              if (s.userCount === 0) {
                const ok = await withRoomState(s.id, async (room, ctx) => {
                  if (!room) return false;
                  const freshUsers = await clusterStore.getMergedPresence(s.id).catch(() => []);
                  if (freshUsers.length > 0) return false;
                  for (const m of room.messages) {
                    if (m.object) ctx.deletedObjects.push(m.object);
                  }
                  ctx.deleteRoom = true;
                  return true;
                }, { optimistic: false });
                if (ok) pruned++;
              }
            }
          } else {
            for (const [id] of rooms.entries()) {
              if (id !== "public" && clientsInRoom(id).length === 0) {
                rooms.delete(id);
                pruned++;
              }
            }
          }
          successMsg = `pruned_${pruned}`;
        } else if (action === "broadcast") {
          const msg = String(formData.get("message") || "").trim().slice(0, 300);
          if (msg) {
            await emitClusterEvents([{ type: "globalBroadcast", message: msg, timestamp: Date.now() }]);
            successMsg = "broadcasted";
          }
        }

        await recordAdminAction(action, formData.get('room'), successMsg, actor.name);
        res.writeHead(302, { 'Location': `/admin?success=${encodeURIComponent(successMsg)}`, ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
        res.end();
      } catch {
        if (!res.headersSent) { res.writeHead(500, SECURITY_HEADERS); res.end('Internal Server Error'); }
      }
    });
    return;
  }

  // Admin Enter Room: Sets a dev-mode cookie and redirects to room (no secret in URL ever)
  if (requestedPath === "/admin/enter") {
    const cookies = parseCookies(req);
    if (!verifyAdminToken(cookies.shareli_admin)) {
      res.writeHead(302, { 'Location': '/admin', ...SECURITY_HEADERS });
      res.end();
      return;
    }

    if (!adminAuth.can(verifyAdminToken(cookies.shareli_admin), 'enterRoom')) { res.writeHead(403, SECURITY_HEADERS); res.end('Owner access required'); return; }
    const urlParams = parseRequestUrl(req);
    const targetRoom = urlParams ? (urlParams.searchParams.get("room") || "public") : "public";

    // Purpose-bound token retains account-level revocation and role checks.
    const devToken = adminAuth.issue(verifyAdminToken(cookies.shareli_admin), 'dev2');
    const isSecure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';

    // Build redirect URL
    const redirectUrl = targetRoom === "public" ? "/" : `/?room=${encodeURIComponent(targetRoom)}`;

    res.writeHead(302, {
      'Location': redirectUrl,
      'Set-Cookie': `shareli_dev_mode=${encodeURIComponent(devToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=7200${isSecure ? '; Secure' : ''}`,
      ...SECURITY_HEADERS
    });
    res.end();
    return;
  }

  // Admin Login: POST form submission (key never in URL)
  if ((requestedPath === "/admin/login" || requestedPath === "/admin") && req.method === "POST") {
    const reqIp = getRequestIp(req);

    // Brute-force check
    const attempt = await getFailedAttemptRecord('admin', reqIp, ADMIN_LOCKOUT_MS, adminFailedAttempts);
    if (attempt && attempt.count >= ADMIN_MAX_FAILED && (Date.now() - attempt.lastAttempt) < ADMIN_LOCKOUT_MS) {
      res.writeHead(429, { 'Content-Type': mimeTypes['.html'], ...SECURITY_HEADERS });
      res.end("<!DOCTYPE html><html><body style='font-family:monospace;padding:40px;background:#0d0d12;color:#ef4444'><h2>429 Too Many Requests</h2><p>Too many failed attempts. Try again in 15 minutes.</p></body></html>");
      return;
    }

    readFormBody(req, res, 1024, async (formData) => {
      try {
        const providedKey = formData.get('key') || '';
        const identity = adminAuth.authenticate(formData.get('username'), providedKey);

        if (!identity) {
          await recordFailedAttemptRecord('admin', reqIp, ADMIN_LOCKOUT_MS, adminFailedAttempts);
          res.writeHead(302, { 'Location': '/admin?error=1', ...SECURITY_HEADERS });
          res.end();
          return;
        }

        // Success — set session cookie and redirect
        await clearFailedAttemptRecord('admin', reqIp, adminFailedAttempts);
        const token = generateAdminToken(identity);
        res.writeHead(302, {
          'Location': '/admin',
          'Set-Cookie': `shareli_admin=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=7200${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`,
          ...SECURITY_HEADERS
        });
        res.end();
      } catch {
        if (!res.headersSent) { res.writeHead(500, SECURITY_HEADERS); res.end('Internal Server Error'); }
      }
    });
    return;
  }

  // Admin Logout — clear BOTH admin cookies
  if (requestedPath === "/admin/logout") {
    res.writeHead(302, {
      'Location': '/admin',
      'Set-Cookie': [
        'shareli_admin=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0',
        'shareli_dev_mode=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
      ],
      ...SECURITY_HEADERS
    });
    res.end();
    return;
  }

  // Developer Admin Dashboard
  if (requestedPath === "/admin") {
    const cookies = parseCookies(req);
    const isAuthenticated = verifyAdminToken(cookies.shareli_admin);
    const urlParams = parseRequestUrl(req);
    if (!urlParams) {
      res.writeHead(400, SECURITY_HEADERS);
      res.end("Bad Request");
      return;
    }
    const hasError = urlParams.searchParams.get("error") === "1";

    // Not authenticated — show login form
    if (!isAuthenticated) {
      const loginWarning = !DEVELOPER_ADMIN_SECRET
        ? '<div class="error-msg">⚠️ ADMIN_SECRET environment variable is not configured on this server.</div>'
        : (hasError ? '<div class="error-msg">⚠️ Invalid admin secret key. Please try again.</div>' : '');
      const loginHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Shareli — Admin Login</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Inter',system-ui,-apple-system,sans-serif;background:#0c0d14;color:#f0f0f5;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:20px;-webkit-font-smoothing:antialiased}
    .login-box{background:#151622;border:1px solid rgba(255,255,255,0.08);border-radius:18px;padding:36px;max-width:380px;width:100%;box-shadow:0 24px 48px rgba(0,0,0,0.5)}
    .logo-badge{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:1.3rem;margin:0 auto 16px;box-shadow:0 4px 16px rgba(99,102,241,0.35)}
    h1{font-size:1.3rem;font-weight:800;letter-spacing:-0.02em;margin-bottom:4px;text-align:center;display:flex;align-items:center;justify-content:center;gap:8px}
    .dev-badge{background:rgba(99,102,241,0.18);border:1px solid rgba(99,102,241,0.35);color:#a5b4fc;font-size:0.68rem;font-weight:800;padding:2px 8px;border-radius:6px;letter-spacing:0.04em}
    .subtitle{color:#9ba1a6;font-size:0.82rem;margin-bottom:24px;text-align:center;line-height:1.4}
    label{font-size:0.75rem;font-weight:700;color:#9ba1a6;text-transform:uppercase;letter-spacing:0.04em;display:block;margin-bottom:8px}
    input[type="password"]{width:100%;padding:12px 14px;background:#0e0f18;border:1px solid rgba(255,255,255,0.1);border-radius:10px;color:#f0f0f5;font-size:0.92rem;outline:none;transition:border-color 0.15s,box-shadow 0.15s}
    input[type="password"]:focus{border-color:#6366f1;box-shadow:0 0 0 3px rgba(99,102,241,0.18)}
    button{width:100%;padding:12px;margin-top:18px;background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-size:0.88rem;font-weight:700;border:none;border-radius:10px;cursor:pointer;transition:opacity 0.15s,transform 0.1s}
    button:hover{opacity:0.92}
    button:active{transform:scale(0.99)}
    .error-msg{background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.25);color:#fca5a5;font-size:0.78rem;font-weight:600;padding:10px 12px;border-radius:8px;margin-top:14px;display:flex;align-items:center;gap:6px}
    .back-link{display:block;text-align:center;margin-top:20px;font-size:0.78rem;color:#9ba1a6;text-decoration:none;transition:color 0.15s}
    .back-link:hover{color:#e2e8f0}
  </style>
</head>
<body>
  <div class="login-box">
    <div class="logo-badge">S</div>
    <h1>SHARELI <span class="dev-badge">ADMIN</span></h1>
    <p class="subtitle">Enter your secret key to access the control center.</p>
    <form method="POST" action="/admin/login" autocomplete="off">
      ${adminAuth.named ? '<label for="username">Username</label><input id="username" name="username" autocomplete="username" required maxlength="32" style="width:100%;padding:12px;margin-bottom:16px">' : ''}
      <label for="key">Admin Secret Key</label>
      <input type="password" id="key" name="key" placeholder="Enter developer secret key" required autofocus>
      <button type="submit">Sign In to Dashboard</button>
      ${loginWarning}
    </form>
    <a href="/" class="back-link">← Return to Shareli Chat</a>
  </div>
</body>
</html>`;
      res.writeHead(200, { 'Content-Type': mimeTypes['.html'], ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
      res.end(loginHtml);
      return;
    }
    // Authenticated — show dashboard
    const snapshot = await buildAdminSnapshot(isAuthenticated);
    const {
      reports: reportsList,
      roomList: rowsData,
      summary,
      visitors,
      cluster: clusterInfo,
      memory: memInfo,
      traffic: trafficInfo,
      security: secInfo,
      adminActions: auditEntries,
      auditPersistence,
      fileStorage,
      permissions: perms
    } = snapshot;

    const { totalUsers, publicUsers, privateUsers, totalRooms, publicRooms: publicRoomsCount, privateRooms: privateRoomsCount, idleRooms: idleRoomsCount, totalMessages, totalFiles, totalContentBytes, openReports, activeMutes, failedLogins } = summary;
    const { rssMB, heapUsedMB, heapLimitMB, heapLimitPercent } = memInfo;
    const todayVisitors = visitors.today;

    const uptime = snapshot.uptimeSeconds;
    const days = Math.floor(uptime / 86400);
    const hours = Math.floor((uptime % 86400) / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const uptimeStr = days > 0 ? `${days}d ${hours}h ${minutes}m` : `${hours}h ${minutes}m`;

    const escHtml = (str) => String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const csrfToken = escHtml(generateAdminCsrfToken(cookies.shareli_admin));

    const formatBytes = (bytes) => {
      const n = Number(bytes) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
      if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
      return `${(n / 1073741824).toFixed(2)} GB`;
    };
    const timeAgo = (ts) => {
      if (!ts) return '—';
      const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
      if (sec < 60) return `${sec}s ago`;
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hr = Math.floor(min / 60);
      if (hr < 24) return `${hr}h ago`;
      return `${Math.floor(hr / 24)}d ago`;
    };
    const displayRoomId = (id) => {
      const s = String(id || '');
      return s.length > 22 ? `${s.slice(0, 12)}…${s.slice(-6)}` : s;
    };

    const SVG = {
      external: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
      refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
      logout: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
      users: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
      rooms: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
      storage: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
      globe: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
      activity: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
      cpu: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/></svg>',
      copy: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
      search: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
      shield: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
      megaphone: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11l18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg>',
      wrench: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
      check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
    };

    const successParam = urlParams.searchParams.get("success");
    let successBanner = "";
    if (successParam) {
      let bannerText = "Action executed successfully.";
      if (successParam === 'paused') bannerText = 'Sharing paused for 10 minutes. Existing messages remain intact.';
      else if (successParam === 'resumed') bannerText = 'Room sharing resumed.';
      else if (successParam === 'broadcasted') bannerText = 'Global announcement delivered to all connected sessions.';
      else if (successParam === 'deleted') bannerText = 'Room terminated and removed from active storage.';
      else if (successParam === 'cleared') bannerText = 'Room history cleared.';
      else if (successParam === 'resolved') bannerText = 'Report marked resolved.';
      else if (successParam === 'muted') bannerText = 'Reported sender restricted for 10 minutes.';
      else if (successParam === 'already_reviewed') bannerText = 'Report was already reviewed.';
      else if (successParam.startsWith('pruned_')) {
        const count = Number.parseInt(successParam.split('_')[1], 10) || 0;
        bannerText = `Pruned ${count} inactive empty or orphaned room${count === 1 ? '' : 's'}.`;
      }
      successBanner = `<div class="alert-success" role="status">${SVG.check}<span>${escHtml(bannerText)}</span></div>`;
    }

    const heapBarClass = heapLimitPercent >= 85 ? 'bar-crit' : heapLimitPercent >= 65 ? 'bar-warn' : 'bar-ok';
    const clusterCacheTotal = clusterStore ? ((clusterInfo.cacheHits || 0) + (clusterInfo.cacheMisses || 0)) : 0;
    const cacheHitPct = clusterCacheTotal > 0 ? Math.round(((clusterInfo.cacheHits || 0) / clusterCacheTotal) * 100) : 100;

    const roomRows = rowsData.map(({ id, isPrivate, userCount, msgCount, fileCount, totalBytes, createdAt, lastActiveAt, sharingPausedUntil }) => {
      const created = timeAgo(createdAt);
      const lastActive = timeAgo(lastActiveAt);
      const typeLabel = isPrivate ? 'private' : 'public';
      const paused = sharingPausedUntil > Date.now();
      const typeBadge = isPrivate
        ? '<span class="badge-pill pill-private">Private E2EE</span>'
        : '<span class="badge-pill pill-public">Public</span>';
      const pausedBadge = paused ? '<span class="badge-pill pill-warn">Paused</span>' : '';
      const userBadge = userCount > 0
        ? `<span class="badge-pill pill-online"><span class="dot-online"></span>${userCount} online</span>`
        : '<span class="badge-pill pill-muted">0 idle</span>';

      const enterBtn = !isPrivate
        ? `<a href="/admin/enter?room=${encodeURIComponent(id)}" class="btn-table-action btn-enter" title="Enter room as Dev Admin">Enter</a>`
        : '';
      const pauseBtn = `<form method="POST" action="/admin/action" class="inline-form"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="${paused ? 'resumeSharing' : 'pauseSharing'}"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" class="btn-table-action btn-clear" data-confirm="${paused ? 'Resume sharing in this room?' : 'Pause new messages, files and edits for 10 minutes? Existing messages remain readable.'}">${paused ? 'Resume' : 'Pause 10m'}</button></form>`;
      const clearBtn = msgCount > 0
        ? `<form method="POST" action="/admin/action" class="inline-form"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="clearChat"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" data-confirm="Clear all ${msgCount} messages in room '${escHtml(id)}'?" class="btn-table-action btn-clear">Clear</button></form>`
        : '';
      const deleteBtn = id !== 'public'
        ? `<form method="POST" action="/admin/action" class="inline-form"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="deleteRoom"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" data-confirm="Terminate room '${escHtml(id)}'? All connected users will be disconnected." class="btn-table-action btn-delete">Delete</button></form>`
        : '';
      const actions = [perms.canEnter && enterBtn, perms.canPause && pauseBtn, perms.canClear && clearBtn, perms.canDelete && deleteBtn].filter(Boolean).join('');

      return `<tr data-room-id="${escHtml(id)}" data-room-type="${typeLabel}" data-users="${userCount}" data-messages="${msgCount}" data-files="${fileCount}" data-bytes="${totalBytes}" data-created="${createdAt}" data-active="${lastActiveAt}" data-paused="${paused ? '1' : '0'}">
        <td>
          <div class="room-id-cell">
            <code class="room-id-text" title="${escHtml(id)}">${escHtml(displayRoomId(id))}</code>
            <button type="button" class="copy-room-id" data-room="${escHtml(id)}" title="Copy full Room ID (${escHtml(id)})" aria-label="Copy room ID ${escHtml(id)}">${SVG.copy}</button>
          </div>
        </td>
        <td><div class="type-cell">${typeBadge}${pausedBadge}</div></td>
        <td class="num-cell">${userBadge}</td>
        <td class="content-cell"><strong>${msgCount}</strong> <span class="muted-sub">msgs · ${fileCount} files · ${formatBytes(totalBytes)}</span></td>
        <td class="activity-cell"><div>${lastActive}</div><div class="muted-sub">Created ${created}</div></td>
        <td class="actions-cell"><div class="row-actions">${actions || '<span class="muted-sub">Read-only</span>'}</div></td>
      </tr>`;
    }).join('');

    const trafficRowsHtml = Object.entries(trafficInfo.byType)
      .sort((a, b) => b[1] - a[1])
      .map(([type, bytes]) => {
        const pct = trafficInfo.outboundBytes ? Math.min(100, (100 * bytes / trafficInfo.outboundBytes)) : 0;
        return `<tr>
          <td><code>${escHtml(type)}</code></td>
          <td class="num-cell">${(bytes / 1048576).toFixed(2)} MiB</td>
          <td><div class="share-cell"><div class="share-bar-bg"><div class="share-bar-fill" style="width:${pct.toFixed(1)}%"></div></div><span>${pct.toFixed(1)}%</span></div></td>
        </tr>`;
      }).join('') || '<tr><td colspan="3" class="empty-cell">No WebSocket outbound traffic recorded since boot.</td></tr>';

    const reportsRowsHtml = reportsList.map(r => {
      const actionForms = r.status === 'open' && perms.canResolve
        ? ['resolveReport', 'muteReportedUser'].map(action => `<form method="POST" action="/admin/action" class="inline-form"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="report" value="${escHtml(r.id)}"><button class="btn-table-action btn-clear" data-confirm="${action === 'muteReportedUser' ? 'Restrict this sender in this room for 10 minutes? Reports are unverified.' : 'Mark this report resolved?'}">${action === 'muteReportedUser' ? 'Mute 10m' : 'Resolve'}</button></form>`).join('')
        : `<span class="muted-sub">${escHtml(r.status === 'open' ? 'Read-only access' : 'Reviewed')}</span>`;
      return `<tr>
        <td>${escHtml(r.at)}</td>
        <td><code>${escHtml(r.room)}</code><div class="muted-sub">${escHtml(r.messageId)}</div></td>
        <td>${escHtml(r.reason)}</td>
        <td><span class="badge-pill ${r.status === 'open' ? 'pill-warn' : 'pill-muted'}">${escHtml(r.status)}</span></td>
        <td><div class="row-actions">${actionForms}</div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-cell">No reports received.</td></tr>';

    const auditRowsHtml = auditEntries.map(entry => `<tr>
      <td>${escHtml(entry.at)}</td>
      <td><span class="badge-pill pill-muted">${escHtml(entry.actor)}</span></td>
      <td><code>${escHtml(entry.action)}</code></td>
      <td><code>${escHtml(entry.room || 'All rooms')}</code></td>
      <td>${escHtml(entry.outcome)}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="empty-cell">No admin actions recorded yet.</td></tr>';

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Shareli — Admin Control Center</title>
  <link rel="stylesheet" href="/admin.css?v=${BUILD_ID}">
  <noscript>
    <meta http-equiv="refresh" content="30">
    <style>.tab-panel{display:block!important}.js-only{display:none!important}</style>
  </noscript>
</head>
<body>
  <header class="admin-navbar">
    <div class="brand-group">
      <div class="logo-badge">S</div>
      <div class="brand-meta">
        <div class="brand-title">
          <span>Shareli Control Center</span>
          <span class="role-badge">${escHtml(isAuthenticated.role)}</span>
          <span class="build-badge">v${BUILD_ID}</span>
        </div>
        <div class="brand-sub">Signed in as ${escHtml(isAuthenticated.name)} · Instance <code>${escHtml(INSTANCE_ID)}</code></div>
      </div>
    </div>
    <div class="nav-actions">
      <span id="live-pill" class="live-status"><span class="live-dot"></span><span id="live-label">Live · 15s sync</span></span>
      <button type="button" id="sync-now-btn" class="btn-nav js-only">${SVG.refresh}<span>Sync</span></button>
      <a href="/" target="_blank" rel="noopener" class="btn-nav">${SVG.external}<span>Public App</span></a>
      <a href="/admin/logout" class="btn-nav danger">${SVG.logout}<span>Sign Out</span></a>
    </div>
  </header>

  <main class="admin-shell" id="admin-root"
    data-csrf="${csrfToken}"
    data-can-broadcast="${perms.canBroadcast ? '1' : '0'}"
    data-can-pause="${perms.canPause ? '1' : '0'}"
    data-can-clear="${perms.canClear ? '1' : '0'}"
    data-can-delete="${perms.canDelete ? '1' : '0'}"
    data-can-enter="${perms.canEnter ? '1' : '0'}"
    data-can-resolve="${perms.canResolve ? '1' : '0'}"
    data-can-prune="${perms.canPrune ? '1' : '0'}">

    ${successBanner}

    <section class="env-strip" aria-label="System health and cluster status">
      <div class="env-item">
        <span class="env-label">Runtime</span>
        <strong id="env-runtime-title">Backend v${BUILD_ID} · Proto 3</strong>
        <span class="env-sub" id="env-runtime-sub">${clusterStore ? `Cluster: Valkey/Redis (${escHtml(clusterInfo.prefix)}) · ${clusterInfo.latencyMs !== null ? `${clusterInfo.latencyMs}ms RTT` : 'Connected'}` : 'Single process'} · Node ${escHtml(process.version)}</span>
      </div>
      <div class="env-item">
        <span class="env-label">Storage &amp; Files</span>
        <strong id="env-storage-title">${r2Store ? 'Cloudflare R2 + Valkey' : 'Memory Ephemeral'}</strong>
        <span class="env-sub" id="env-storage-sub">${fileStorage.objectsCount} tracked objects · ${formatBytes(totalContentBytes)}</span>
      </div>
      <div class="env-item">
        <span class="env-label">Cache &amp; Audit</span>
        <strong id="env-cache-title">${clusterStore ? `${cacheHitPct}% cluster cache hit` : 'Local memory store'}</strong>
        <span class="env-sub" id="env-cache-sub">${clusterStore ? `Shared Valkey audit · ${reconciliationStats.runs} sync runs` : (auditPersistence.configured ? 'File + memory audit' : 'In-memory audit (resets on boot)')}</span>
      </div>
      <div class="env-probe">
        <button type="button" id="check-status-btn" class="btn-nav js-only">${SVG.activity}<span>Check status</span></button>
        <span id="health-probe-result" class="probe-result" hidden></span>
        <noscript><a class="btn-nav" href="/api/status" target="_blank" rel="noopener">Check /api/status</a></noscript>
      </div>
    </section>

    <section class="metrics-grid" aria-label="Key operational metrics">
      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">Connected Users</span><span class="metric-icon">${SVG.users}</span></div>
        <div class="metric-value" id="kpi-users">${totalUsers}</div>
        <div class="metric-sub" id="kpi-users-sub">${publicUsers} Public · ${privateUsers} Private · ${trafficInfo.staleClients} stale evicted</div>
      </article>

      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">Active Rooms</span><span class="metric-icon">${SVG.rooms}</span></div>
        <div class="metric-value" id="kpi-rooms">${totalRooms}</div>
        <div class="metric-sub" id="kpi-rooms-sub">${publicRoomsCount} Public · ${privateRoomsCount} Private · ${idleRoomsCount} idle</div>
      </article>

      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">Stored Content</span><span class="metric-icon">${SVG.storage}</span></div>
        <div class="metric-value" id="kpi-content">${totalMessages} <span class="metric-unit">msgs</span></div>
        <div class="metric-sub" id="kpi-content-sub">${totalFiles} files · ${formatBytes(totalContentBytes)} · ${r2Store ? 'R2 + Valkey' : 'RAM'}</div>
      </article>

      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">Today's Visitors</span><span class="metric-icon">${SVG.globe}</span></div>
        <div class="metric-value" id="kpi-visitors">${todayVisitors}</div>
        <div class="metric-sub" id="kpi-visitors-sub">Daily HMAC hashes (${visitors.source}) · UTC ${escHtml(visitors.date)}</div>
      </article>

      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">WebSocket Bandwidth</span><span class="metric-icon">${SVG.activity}</span></div>
        <div class="metric-value" id="kpi-traffic">${(trafficInfo.outboundBytes / 1048576).toFixed(1)} <span class="metric-unit">MiB out</span></div>
        <div class="metric-sub" id="kpi-traffic-sub">${(trafficInfo.inboundBytes / 1048576).toFixed(1)} MiB in · ${trafficInfo.throttled} throttled · ${trafficInfo.slowClients} slow</div>
      </article>

      <article class="metric-card">
        <div class="metric-header"><span class="metric-label">Memory &amp; Uptime</span><span class="metric-icon">${SVG.cpu}</span></div>
        <div class="metric-value" id="kpi-memory">${rssMB} <span class="metric-unit">MB RSS</span></div>
        <div class="metric-sub" id="kpi-memory-sub">Heap ${heapUsedMB} / ${heapLimitMB} MB cap (${heapLimitPercent}%) · Up ${uptimeStr}</div>
        <div class="progress-bar-bg"><div id="kpi-memory-bar" class="progress-bar-fill ${heapBarClass}" style="width:${heapLimitPercent}%"></div></div>
      </article>
    </section>

    <div class="tabs-bar js-only" role="tablist" aria-label="Control center views">
      <button type="button" role="tab" aria-selected="true" aria-controls="panel-rooms" class="tab-btn active" data-tab="rooms">Rooms &amp; Operations <span class="tab-badge" id="tab-badge-rooms">${totalRooms}</span></button>
      <button type="button" role="tab" aria-selected="false" aria-controls="panel-traffic" class="tab-btn" data-tab="traffic">Traffic &amp; Cluster</button>
      <button type="button" role="tab" aria-selected="false" aria-controls="panel-reports" class="tab-btn" data-tab="reports">User Reports <span class="tab-badge ${openReports > 0 ? 'badge-warn' : ''}" id="tab-badge-reports">${openReports > 0 ? openReports : reportsList.length}</span></button>
      <button type="button" role="tab" aria-selected="false" aria-controls="panel-audit" class="tab-btn" data-tab="audit">Audit Log <span class="tab-badge" id="tab-badge-audit">${auditEntries.length}</span></button>
    </div>

    <section id="panel-rooms" class="tab-panel active" role="tabpanel">
      <div class="ops-grid">
        <section class="panel-card rooms-card">
          <div class="panel-header">
            <h2 class="panel-title">Rooms (<span id="rooms-count-title">${totalRooms}</span>)</h2>
            <div class="filter-tabs" role="group" aria-label="Filter rooms">
              <button type="button" class="filter-tab active" data-filter="all" id="filter-all">All (${totalRooms})</button>
              <button type="button" class="filter-tab" data-filter="public" id="filter-public">Public (${publicRoomsCount})</button>
              <button type="button" class="filter-tab" data-filter="private" id="filter-private">Private (${privateRoomsCount})</button>
              <button type="button" class="filter-tab" data-filter="idle" id="filter-idle">Idle (${idleRoomsCount})</button>
            </div>
          </div>

          <div class="toolbar-row">
            <div class="search-wrap">
              ${SVG.search}
              <input type="text" id="room-search" class="search-input" placeholder="Filter rooms by ID or state..." aria-label="Filter rooms" />
            </div>
            <label class="sort-wrap">
              <span>Sort</span>
              <select id="room-sort" class="sort-select" aria-label="Sort rooms">
                <option value="users">Most users</option>
                <option value="active">Recently active</option>
                <option value="messages">Most messages</option>
                <option value="bytes">Largest size</option>
                <option value="created">Newest created</option>
              </select>
            </label>
          </div>

          <div class="table-container">
            <table id="rooms-table">
              <thead>
                <tr>
                  <th>Room</th>
                  <th>Type</th>
                  <th class="num-cell">Users</th>
                  <th>Content</th>
                  <th>Activity</th>
                  <th class="num-cell">Actions</th>
                </tr>
              </thead>
              <tbody id="rooms-tbody">
                ${totalRooms === 0 ? '<tr><td colspan="6" class="empty-cell">No active rooms right now.</td></tr>' : roomRows}
              </tbody>
            </table>
          </div>
        </section>

        <aside id="operations" class="side-stack">
          <div class="tool-card" ${perms.canBroadcast ? '' : 'hidden'}>
            <div class="tool-title">${SVG.megaphone}<span>Global Announcement</span></div>
            <p class="tool-desc">Send an immediate toast notification to every active session across all rooms.</p>
            <form method="POST" action="/admin/action">
              <input type="hidden" name="csrf" value="${csrfToken}">
              <input type="hidden" name="action" value="broadcast">
              <textarea id="broadcast-msg" name="message" class="broadcast-textarea" placeholder="Announcement message..." rows="3" maxlength="300" required></textarea>
              <div class="broadcast-row">
                <span id="broadcast-counter" class="counter">0/300</span>
                <button type="submit" class="btn-primary">Broadcast</button>
              </div>
            </form>
          </div>

          <div class="tool-card" ${perms.canPrune || perms.canClear ? '' : 'hidden'}>
            <div class="tool-title">${SVG.wrench}<span>Maintenance</span></div>
            <p class="tool-desc">Remove orphaned room entries or wipe ephemeral messages from public chat.</p>
            <div class="quick-actions">
              ${perms.canPrune ? `<form method="POST" action="/admin/action"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="pruneRooms"><button type="submit" data-confirm="Prune all inactive empty rooms and orphaned index entries?" class="btn-quick">Prune Idle &amp; Orphan Rooms</button></form>` : ''}
              ${perms.canClear ? `<form method="POST" action="/admin/action"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="clearChat"><input type="hidden" name="room" value="public"><button type="submit" data-confirm="Clear all messages in the public room?" class="btn-quick danger">Clear Public Chat</button></form>` : ''}
            </div>
          </div>

          <div class="tool-card">
            <div class="tool-title">${SVG.shield}<span>Guardrails &amp; Liveness</span></div>
            <div class="telemetry-list">
              <div class="telemetry-item"><span class="telemetry-label">Anti-Spam Limit</span><span class="telemetry-val">${escHtml(secInfo.antiSpamThreshold)}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">File Upload Rate</span><span class="telemetry-val">${escHtml(secInfo.fileRateLimit)}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">Buffer Flood Cap</span><span class="telemetry-val">${escHtml(secInfo.bufferFloodCap)}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">WS Heartbeat / Evict</span><span class="telemetry-val">${secInfo.wsPingIdleSec}s / ${secInfo.wsEvictIdleSec}s</span></div>
              <div class="telemetry-item"><span class="telemetry-label">Stale Sockets Evicted</span><span class="telemetry-val" id="tel-stale">${trafficInfo.staleClients}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">Active Mutes</span><span class="telemetry-val ${activeMutes > 0 ? 'val-warn' : 'val-ok'}" id="tel-mutes">${activeMutes}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">Failed Logins</span><span class="telemetry-val ${failedLogins > 0 ? 'val-crit' : 'val-ok'}" id="tel-failed">${failedLogins}</span></div>
              <div class="telemetry-item"><span class="telemetry-label">Node Runtime</span><span class="telemetry-val">${escHtml(process.version)}</span></div>
            </div>
          </div>
        </aside>
      </div>
    </section>

    <section id="panel-traffic" class="tab-panel" role="tabpanel">
      <div class="stats-pair-grid">
        <div class="panel-card">
          <div class="panel-header"><h2 class="panel-title">Cluster &amp; Storage Telemetry</h2><span class="badge-pill pill-public" id="cl-mode-badge">${clusterInfo.mode === 'valkey' ? 'Valkey Cluster' : 'Single Process'}</span></div>
          <div class="telemetry-grid">
            <div class="tel-box"><span>Key Prefix</span><strong id="cl-prefix">${escHtml(clusterInfo.prefix || 'local')}</strong></div>
            <div class="tel-box"><span>Valkey Ping RTT</span><strong id="cl-latency">${clusterInfo.latencyMs !== null ? `${clusterInfo.latencyMs} ms` : '—'}</strong></div>
            <div class="tel-box"><span>Cache Hit Rate</span><strong id="cl-cache">${clusterStore ? `${cacheHitPct}% (${clusterInfo.cacheHits || 0}/${clusterCacheTotal})` : '—'}</strong></div>
            <div class="tel-box"><span>CAS Commits / Retries</span><strong id="cl-cas">${clusterStore ? `${clusterInfo.casCommits || 0} / ${clusterInfo.casRetries || 0}` : '—'}</strong></div>
            <div class="tel-box"><span>Coalesced Loads</span><strong id="cl-coalesced">${clusterStore ? (clusterInfo.coalescedLoads || 0) : '—'}</strong></div>
            <div class="tel-box"><span>Reconciliation Runs</span><strong id="cl-recon">${clusterStore ? `${reconciliationStats.runs} (${reconciliationStats.recoveredMessages} rec)` : '—'}</strong></div>
            <div class="tel-box"><span>R2 Objects / Storage</span><strong id="cl-r2">${fileStorage.mode === 'r2' ? `${fileStorage.objectsCount} objects` : 'Memory only'}</strong></div>
            <div class="tel-box"><span>Throttled / Slow / Stale</span><strong id="cl-drops">${trafficInfo.throttled} / ${trafficInfo.slowClients} / ${trafficInfo.staleClients}</strong></div>
          </div>
        </div>

        <div class="panel-card">
          <div class="panel-header">
            <h2 class="panel-title">Outbound WebSocket Breakdown</h2>
            <span class="muted-sub" id="traffic-totals">${(trafficInfo.outboundBytes / 1048576).toFixed(2)} MiB out · ${(trafficInfo.inboundBytes / 1048576).toFixed(2)} MiB in</span>
          </div>
          <div class="table-container">
            <table>
              <thead><tr><th>Event Type</th><th class="num-cell">Outbound MiB</th><th>Share</th></tr></thead>
              <tbody id="traffic-tbody">${trafficRowsHtml}</tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <section id="panel-reports" class="tab-panel" role="tabpanel">
      <div class="panel-card">
        <div class="panel-header">
          <h2 class="panel-title">User Reports</h2>
          <span class="muted-sub">Metadata only — encrypted message contents and media remain private.</span>
        </div>
        <div class="table-container">
          <table>
            <thead><tr><th>Time</th><th>Room / Message</th><th>Reason</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody id="reports-tbody">${reportsRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="panel-audit" class="tab-panel" role="tabpanel">
      <div class="panel-card">
        <div class="panel-header">
          <h2 class="panel-title">Admin Audit Log</h2>
          <span class="muted-sub" id="audit-mode-note">${clusterStore ? 'Shared in Valkey across replicas (last 100 actions)' : (auditPersistence.configured ? 'Persisted to operator disk + memory (last 100)' : 'In-memory log (resets on restart)')}</span>
        </div>
        <div class="table-container">
          <table>
            <thead><tr><th>Time (UTC)</th><th>Account</th><th>Action</th><th>Room</th><th>Outcome</th></tr></thead>
            <tbody id="audit-tbody">${auditRowsHtml}</tbody>
          </table>
        </div>
      </div>
    </section>
  </main>

  <footer class="admin-footer">
    <div>Shareli Control Center · Zero-knowledge admin: message contents, keys &amp; raw IPs excluded · <span id="last-synced">Synced at load</span></div>
    <div class="refresh-ctrl js-only">
      Next sync in <strong id="refresh-timer">15s</strong>
      <button type="button" id="pause-refresh-btn" class="btn-ghost-sm">Pause Sync</button>
      <button type="button" id="sync-footer-btn" class="btn-ghost-sm">Sync Now</button>
    </div>
  </footer>

  <script src="/admin.js?v=${BUILD_ID}" defer></script>
</body>
</html>`;

    res.writeHead(200, { 'Content-Type': mimeTypes['.html'], ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  let resource;
  try {
    resource = decodeURIComponent(requestedPath);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end('Bad Request');
    return;
  }
  const filePath = staticFiles.get(resource);
  if (!filePath) {
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath);
  const version = params?.get('v');
  const cacheHeaders = process.env.NODE_ENV === 'development'
    ? { 'Cache-Control': 'no-store' }
    : browserAssets.has(resource) && version === BUILD_ID
      ? { 'Cache-Control': 'public, max-age=31536000, immutable' }
      : getCacheHeaders(filePath, version);
  const bundled = resource === '/app.js' && params?.get('bundle') === '5';
  const asset = await loadStatic(bundled ? startupKey : filePath);
  const headers = { ...SECURITY_HEADERS, ...cacheHeaders, ETag: asset.etag, Vary: 'Accept-Encoding',
    'Content-Type': mimeTypes[ext] || 'application/octet-stream' };
  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  let data = asset.content;
  if (COMPRESSIBLE_EXTENSIONS.has(ext) && /(?:^|,)\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?\s*(?:,|$))[0-9.]+)?\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '')) {
    asset.gzip ??= new Promise(resolve => zlib.gzip(asset.content, { level: 6 }, (err, result) => resolve(err ? null : result)));
    const compressed = await asset.gzip;
    if (compressed) {
      headers['Content-Encoding'] = 'gzip';
      data = compressed;
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': data.length });
  res.end(data);
}

const server = http.createServer((req, res) => {
  serveFile(req, res).catch(() => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    res.end('Temporarily unavailable');
  });
});

server.on("upgrade", (req, socket, head) => {
  handleUpgrade(req, socket, head).catch(() => socket.destroy());
});

async function handleUpgrade(req, socket, head) {
  const upgradeStarted = performance.now();
  socket.on("error", () => {});
  if (!req.headers.upgrade || req.headers.upgrade.toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  if (shuttingDown || clients.size >= MAX_TOTAL_CONNECTIONS) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }
  // CSWSH protection: if Origin header is sent by browser, require same host
  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    if (originHeader === "null") {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    try {
      const origin = new URL(originHeader);
      const host = String(req.headers.host || '').toLowerCase();
      if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== host || req.headers['sec-fetch-site'] === 'cross-site') {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
  }

  const requestUrl = parseRequestUrl(req);
  if (!requestUrl || !['/', '/ws'].includes(requestUrl.pathname)) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  const clientIp = getRequestIp(req);
  trackVisitor(clientIp);

  await ensureClusterReady();
  if (socket.destroyed || !socket.writable) return;

  const protocolVersion = requestUrl.searchParams.get('protocol') === '3' ? 3 : requestUrl.searchParams.get('protocol') === '2' ? 2 : 1;
  let verifiedIdentity = signedSessionId(req);
  let sessionCookie = null;
  // RFC 6455 permits Set-Cookie in the opening handshake. Opt-in keeps older
  // protocol-3 clients compatible, without a separate HTTP bootstrap round trip.
  if (protocolVersion >= 3 && !verifiedIdentity && requestUrl.searchParams.get('bootstrap') === '1') {
    if (req.headers['sec-fetch-site'] === 'cross-site') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const issued = issueSession(req);
    verifiedIdentity = issued.id;
    sessionCookie = issued.cookie;
  }
  if (protocolVersion >= 3 && !verifiedIdentity) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }

  // New clients keep room proofs out of request URLs. Negotiate only the fixed
  // protocol name, never echo the second (credential-bearing) offer.
  const offers = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
  const secureJoin = offers[0] === 'shareli.v3';
  let providedAdminToken = requestUrl.searchParams.get('adminToken');
  let providedAuth = requestUrl.searchParams.get('auth');
  if (secureJoin) {
    const credentials = /^join\.([a-f0-9]{64})\.([a-zA-Z0-9_-]{0,128})$/.exec(offers[1]);
    if (offers.length !== 2 || !credentials || protocolVersion !== 3 || providedAuth || providedAdminToken) {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    providedAuth = credentials[1];
    providedAdminToken = credentials[2] || null;
  }
  let storeReadMs = 0;
  const initialSync = protocolVersion === 3 && requestUrl.searchParams.get('initialSync') === '1';
  const normalizedRoomId = normalizeRoomId(requestUrl.searchParams.get("room"));
  const connectionId = crypto.randomUUID();
  const sessionId = requestUrl.searchParams.get("sessionId");
  const rawTabId = requestUrl.searchParams.get("tabId");
  const tabId = rawTabId ? String(rawTabId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : "";
  const trackTab = Boolean(sessionId || (verifiedIdentity && tabId));
  const rawInitName = requestUrl.searchParams.get("name");
  const requestedName = rawInitName ? cleanText(rawInitName).slice(0, 28) : "";
  const id = verifiedIdentity || (sessionId ? crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16) : crypto.randomUUID());

  let room = null;
  let isAuthenticated = true;
  let authRateLimited = false;
  let initialDrafts = [];
  let inheritedColor = null;
  let abuse = null;
  const authKey = `${clientIp}:${normalizedRoomId}`;

  const canReadUpgradeRoom = candidate => Boolean(
    candidate &&
    (normalizedRoomId === 'public' ||
      candidate.messages.length > 0 ||
      ((!providedAdminToken || candidate.adminToken) && (!providedAuth || candidate.authHash)))
  );

  try {
    const checkRoomAuth = async (loadedRoom, preloadedFailedAttempt = undefined) => {
      room = loadedRoom;
      roomPausedUntil.set(room.id, room.sharingPausedUntil || 0);
      if (secureJoin && (room.id === 'public' || !room.authHash)) {
        isAuthenticated = false;
      } else if (room.id !== 'public' && room.authHash) {
        const authAttempt = preloadedFailedAttempt !== undefined
          ? (preloadedFailedAttempt && (Date.now() - preloadedFailedAttempt.lastAttempt) < ROOM_AUTH_LOCKOUT_MS ? preloadedFailedAttempt : null)
          : await getFailedAttemptRecord('room', authKey, ROOM_AUTH_LOCKOUT_MS, roomAuthFailedAttempts);
        if (authAttempt && authAttempt.count >= ROOM_AUTH_MAX_FAILED && (Date.now() - authAttempt.lastAttempt) < ROOM_AUTH_LOCKOUT_MS) {
          isAuthenticated = false;
          authRateLimited = true;
        } else {
          isAuthenticated = Boolean(providedAuth && safeCompare(room.authHash, providedAuth));
          if (!isAuthenticated && providedAuth) {
            await recordFailedAttemptRecord('room', authKey, ROOM_AUTH_LOCKOUT_MS, roomAuthFailedAttempts);
          } else if (isAuthenticated && authAttempt) {
            void clearFailedAttemptRecord('room', authKey, roomAuthFailedAttempts).catch(() => {});
          }
        }
      }
      if (isAuthenticated && !clusterStore) {
        room.lastActiveAt = Date.now();
      }
    };

    if (clusterStore) {
      const isTransientClusterError = err => /Valkey\/Redis (socket unavailable|connection lost|connection timeout|command timeout)/i.test(err?.message || '');
      const readStarted = performance.now();
      let bundle;
      try {
        bundle = await clusterStore.loadUpgradeBundle(normalizedRoomId, `${normalizedRoomId}:${id}`, authKey, trackTab);
      } catch (err) {
        if (!isTransientClusterError(err) || socket.destroyed || !socket.writable) throw err;
        await new Promise(r => setTimeout(r, 200));
        bundle = await clusterStore.loadUpgradeBundle(normalizedRoomId, `${normalizedRoomId}:${id}`, authKey, trackTab);
      }
      storeReadMs = Math.round(performance.now() - readStarted);
      const existing = bundle.room;
      if (canReadUpgradeRoom(existing)) {
        await checkRoomAuth(existing, bundle.failedAttempt || null);
      } else {
        // Coalesce concurrent initial room creations on this node so N simultaneous joiners wait on 1 lock.
        let ensured = null;
        if (inflightUpgradeRooms.has(normalizedRoomId)) {
          ensured = await inflightUpgradeRooms.get(normalizedRoomId).catch(() => null);
        }
        if (canReadUpgradeRoom(ensured)) {
          await checkRoomAuth(ensured, bundle.failedAttempt || null);
        } else {
          let createPromise;
          createPromise = withRoomState(normalizedRoomId, r => {
            room = r;
            return r;
          }, {
            createIfMissing: true,
            adminToken: providedAdminToken,
            authHash: providedAuth,
            tryInsert: !existing,
            optimistic: false
          }).finally(() => {
            if (inflightUpgradeRooms.get(normalizedRoomId) === createPromise) {
              inflightUpgradeRooms.delete(normalizedRoomId);
            }
          });
          if (!inflightUpgradeRooms.has(normalizedRoomId)) {
            inflightUpgradeRooms.set(normalizedRoomId, createPromise);
          }
          const createdRoom = await createPromise;
          await checkRoomAuth(createdRoom, bundle.failedAttempt || null);
        }
      }
      if (isAuthenticated) {
        initialDrafts = bundle.drafts || [];
        inheritedColor = (bundle.presence || []).find(u => u.id === id)?.color || null;
        abuse = bundle.abuse ? { ...createDefaultAbuseState(), ...bundle.abuse } : createDefaultAbuseState();
        const abuseMapKey = `${room.id}:${id}`;
        if (!abuseStates.has(abuseMapKey)) trimAbuseStatesIfNeeded();
        abuseStates.set(abuseMapKey, abuse);
      }
    } else {
      await withRoomState(normalizedRoomId, checkRoomAuth, {
        createIfMissing: true,
        adminToken: providedAdminToken,
        authHash: providedAuth
      });
      if (isAuthenticated) {
        initialDrafts = activeTypingDrafts(room);
        abuse = getAbuseState(`${room.id}:${id}`);
      }
    }
  } catch {
    if (!socket.destroyed) socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }

  if (socket.destroyed || !socket.writable) return;
  socket.setNoDelay(true);

  const acceptKey = crypto
    .createHash("sha1")
    .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      ...(secureJoin ? ['Sec-WebSocket-Protocol: shareli.v3'] : []),
      ...(sessionCookie ? [`Set-Cookie: ${sessionCookie}`] : []),
      "",
      ""
    ].join("\r\n")
  );

  if (!isAuthenticated) {
    socket.on("close", () => {});
    sendJson(socket, {
      type: "authRequired",
      roomId: room.id,
      isPasswordProtected: true,
      message: authRateLimited
        ? "Too many incorrect password attempts. Try again in a few minutes."
        : "Password required to enter this room."
    });
    sendWsControlFrame(socket, 8);
    try { socket.end(); } catch {}
    setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 1500);
    return;
  }

  if (!abuse) { socket.destroy(); return; }

  // Close and cleanup existing stale connection from this same tab/instance (e.g. WiFi <-> Cellular switch),
  // while allowing distinct browser tabs with different tabIds to stay connected concurrently.
  if (trackTab && isAuthenticated) {
    for (const [existingConnId, existingClient] of clients.entries()) {
      if (existingClient.id === id) {
        if (!inheritedColor && existingClient.color) {
          inheritedColor = existingClient.color;
        }
        if ((!tabId && !existingClient.tabId) || (tabId && existingClient.tabId === tabId)) {
          const oldRoom = rooms.get(existingClient.roomId);
          cleanupClient(existingConnId, existingClient, oldRoom);
          try {
            existingClient.socket.destroy();
          } catch {}
        }
      }
    }
  }

  // Developer admin: verified via shareli_dev_mode cookie (set by /admin/enter)
  const devToken = parseCookies(req).shareli_dev_mode;
  const isDevAdmin = adminAuth.verify(devToken, 'dev2')?.role === 'owner';
  // Room admin: only valid if client is ALSO authenticated (knows the room password/key)
  const isRoomAdmin = Boolean(room.id !== 'public' && isAuthenticated && room.adminToken && providedAdminToken && safeCompare(room.adminToken, providedAdminToken));
  const isAdmin = Boolean((isDevAdmin || isRoomAdmin) && isAuthenticated);

  const client = {
    connectionId,
    id,
    tabId,
    socket,
    protocolVersion,
    ip: clientIp,
    roomId: room.id,
    roomCreatedAt: room.createdAt,
    roomAuthHash: room.authHash,
    deliveredMessages: new Map(),
    deliveredPinnedKey: '[]',
    isAuthenticated,
    name: requestedName || `Guest ${String(clients.size + 1).padStart(2, "0")}`,
    abuseLoadedAt: Date.now(),
    color: inheritedColor || `hsl(${Math.floor(Math.random() * 360)} 70% 45%)`,
    messageBuffer: [],
    messageBufferBytes: 0,
    actionQueue: Promise.resolve(),
    spamTextTimestamps: [],
    spamFileTimestamps: [],
    spamWarnings: 0,
    muteCount: 0,
    mutedUntil: 0,
    isAdmin,
    isRoomAdmin,
    devToken,
    isDevAdmin,
    lastFrameAt: Date.now(),
    pingSentAt: 0
  };

  client.abuse = abuse;
  for (const field of ['spamTextTimestamps', 'spamFileTimestamps', 'spamWarnings', 'muteCount', 'mutedUntil', 'typingTimestamps', 'metaTimestamps', 'pinTimestamps', 'seenTimestamps']) {
    Object.defineProperty(client, field, { get: () => client.abuse[field], set: value => { client.abuse[field] = value; client.abuse.lastActiveAt = Date.now(); } });
  }
  if (!clusterStore && !rooms.has(room.id)) rooms.set(room.id, room);
  clients.set(connectionId, client);
  socketClients.set(socket, client);
  reconciledRoomRevisions.delete(room.id);
  if (!roomConnections.has(room.id)) roomConnections.set(room.id, new Set());
  roomConnections.get(room.id).add(client);

  sendJson(socket, {
    type: "hello",
    customTimers: true,
    initialSync,
    storeReadMs,
    serverJoinMs: Math.round(performance.now() - upgradeStarted),
    protocolVersion: client.protocolVersion,
    buildId: BUILD_ID,
    instanceId: INSTANCE_ID,
    directFiles: r2Store ? { origin: r2Store.origin } : null,
    mutedUntil: client.mutedUntil,
    clientId: id,
    roomId: room.id,
    name: client.name,
    drafts: initialDrafts,
    pinnedMessageIds: room.pinnedMessageIds || [],
    pinnedMessageId: (room.pinnedMessageIds && room.pinnedMessageIds[0]) || room.pinnedMessageId || null,
    serverTime: Date.now(),
    isAdmin: client.isAdmin,
    isDevAdmin: client.isDevAdmin,
    hasAdmin: !!room.adminToken
  });

  client.directFiles = requestUrl.searchParams.get('files') === 'r2-v1';
  // Start only after authorization and registration. Reuse the normal sync budget,
  // fresh membership checks and action queue, including the cooldown response.
  if (initialSync) {
    void enqueueClientAction(client, () => processClientAction(client, { type: 'sync', known: [] })
      .catch(() => socket.destroy()));
  }
  const historyMsgs = client.protocolVersion >= 2 ? [] : room.messages.filter(m => !m.expiresAt || m.expiresAt > Date.now());
  historyMsgs.forEach(msg => { void sendStoredMessage(client, 'history', msg, {}, room.id); });
  if (!clusterStore) {
    room.lastActiveAt = Date.now();
    broadcastPresence(room.id);
  } else {
    void syncRoomPresence(room.id);
    if (trackTab) {
      void clusterStore.publish({
        type: 'evictClient',
        roomId: room.id,
        clientId: id,
        tabId,
        originConnectionId: connectionId,
        originInstanceId: INSTANCE_ID
      }).catch(() => {});
    }
  }

  let pendingChunks = [];
  let pendingBytes = 0;

  const handleSocketData = (chunk) => {
    traffic.inboundBytes += chunk.length;
    if (!consumeIngress(`session:${client.id}`, chunk.length, 320 * 1024 * 1024) ||
        !consumeIngress(`ip:${clientIp}`, chunk.length, 1024 * 1024 * 1024) ||
        !consumeIngress(`room:${room.id}`, chunk.length, 512 * 1024 * 1024)) {
      cleanupClient(connectionId, client, room);
      socket.destroy();
      return;
    }
    pendingBytes += chunk.length;

    // Memory protection: kill connection if buffer grows beyond safe limit (prevents OOM attack)
    if (pendingBytes > MAX_WS_BUFFER_BYTES) {
      cleanupClient(connectionId, client, room);
      socket.destroy();
      return;
    }
    pendingChunks.push(chunk);

    while (pendingBytes >= 2) {
      const headerBuf = peekHeaderBytes(pendingChunks, Math.min(14, pendingBytes));
      const needed = inspectFrameLength(headerBuf);
      if (needed && typeof needed === "object" && needed.error) {
        cleanupClient(connectionId, client, room);
        socket.destroy();
        return;
      }
      if (!needed || pendingBytes < needed) {
        break; // Wait for complete frame before flattening chunks
      }

      let dataBuffer = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
      pendingChunks = [];
      pendingBytes = 0;

      while (dataBuffer.length > 0) {
        const parsed = tryParseFrame(dataBuffer);
        if (parsed && parsed.error) {
          cleanupClient(connectionId, client, room);
          socket.destroy();
          return;
        }
        if (!parsed) break;

        dataBuffer = dataBuffer.subarray(parsed.bytesConsumed);

        if (parsed.frame.type === "close") {
          cleanupClient(connectionId, client, room);
          sendWsControlFrame(socket, 8);
          socket.destroy();
          return;
        }

        client.lastFrameAt = Date.now();
        client.pingSentAt = 0;

        if (parsed.frame.type === "ping") {
          sendWsControlFrame(socket, 10, parsed.frame.payload);
          continue;
        }

        if (parsed.frame.type === "pong") {
          continue;
        }

        if (parsed.frame.type === "data") {
          client.messageBufferBytes += parsed.frame.payload.length;
          if (client.messageBufferBytes > MAX_WS_BUFFER_BYTES || client.messageBuffer.length >= 4096) {
            cleanupClient(connectionId, client, room);
            socket.destroy();
            return;
          }
          client.messageBuffer.push(parsed.frame.payload);
          if (parsed.frame.fin) {
            const fullMessage = client.messageBuffer.length === 1
              ? client.messageBuffer[0]
              : Buffer.concat(client.messageBuffer);
            client.messageBuffer = [];
            client.messageBufferBytes = 0;
            try {
              const data = (client.protocolVersion >= 3 && unpackAttachment(fullMessage)) || JSON.parse(fullMessage.toString("utf8"));
              // Bound work retained behind a slow remote store, including parsed file bodies.
              const bytes = fullMessage.length;
              client.queuedBytes = (client.queuedBytes || 0) + bytes;
              client.queuedActions = (client.queuedActions || 0) + 1;
              if (client.queuedBytes > 32 * 1024 * 1024 || client.queuedActions > 256) {
                traffic.throttled++;
                socket.destroy();
                return;
              }
              const release = () => {
                client.queuedBytes -= bytes;
                client.queuedActions--;
              };
              if (data?.type === 'prepareUpload' || (data?.type === 'create' && data.uploadToken)) {
                void handleRemoteUpload(client, data).catch(() => socket.destroy()).finally(release);
              } else {
                void enqueueClientAction(client, () => handleClientAction(client, data)).finally(release);
              }
            } catch {
              // Invalid JSON, drop it
            }
          }
        }
      }

      if (dataBuffer.length > 0) {
        pendingChunks = [dataBuffer];
        pendingBytes = dataBuffer.length;
      }
    }
  };

  socket.on("data", handleSocketData);
  if (head && head.length > 0) handleSocketData(head);

  socket.on("close", () => {
    cleanupClient(connectionId, client, room);
  });

  socket.on("error", () => {
    cleanupClient(connectionId, client, room);
  });
}

let lastR2Sweep = 0;
let lastPresenceRefresh = 0;
let lastClusterRoomSweep = Date.now();
let clusterMaintenanceBusy = false;
let shuttingDown = false;
const reconciliationInterval = setInterval(() => { void reconcileClusterRooms(); }, 5000);
reconciliationInterval.unref();

async function runClusterMaintenance(now) {
  if (!clusterStore || clusterMaintenanceBusy || shuttingDown) return;
  clusterMaintenanceBusy = true;
  try {
    const localRoomIds = Array.from(roomConnections.keys());
    const refreshPresence = now - lastPresenceRefresh >= 15000;
    if (refreshPresence) lastPresenceRefresh = now;

    for (const roomId of localRoomIds) {
      const nextExp = nextExpiryAtByRoom.get(roomId);
      if (nextExp && nextExp <= now) {
        await withRoomState(roomId, (room, ctx) => {
          if (room) removeExpiredMessages(room, ctx);
        }, { optimistic: false }).catch(() => {});
      }
      if (refreshPresence) {
        await syncRoomPresence(roomId, { publish: false, refreshOnly: true });
      }
    }

    for (const roomId of Array.from(activeTypingRooms)) {
      const drafts = await clusterStore.getActiveTypingDrafts(roomId).catch(() => []);
      if (drafts.length === 0) {
        await emitClusterEvents([{ type: 'typing', roomId, drafts: [] }]);
      }
    }

    if (now - lastClusterRoomSweep >= 30000) {
      lastClusterRoomSweep = now;
      if (await clusterStore.acquireCleanupLock().catch(() => false)) {
        const summaries = await clusterStore.listRoomSummaries().catch(() => []);
        for (const s of summaries) {
          if (roomConnections.has(s.id)) {
            const nextExp = nextExpiryAtByRoom.get(s.id);
            if (s.msgCount > 0 && (!nextExp || nextExp > now)) continue;
          }
          const preview = await clusterStore.loadRoom(s.id).catch(() => null);
          if (!preview) {
            if (!roomConnections.has(s.id)) {
              const mergedOrphan = await clusterStore.getMergedPresence(s.id).catch(() => []);
              if (mergedOrphan.length === 0) {
                await clusterStore.removeOrphanedRoom(s.id).catch(() => {});
              }
            }
            continue;
          }
          const hasExpired = preview.messages.some(m => m.expiresAt && m.expiresAt <= now);
          let hasStaleCreates = false;
          for (const rec of preview.processedCreates.values()) {
            if (now - rec.at > 6 * 60 * 60 * 1000) { hasStaleCreates = true; break; }
          }
          const emptyEligible = preview.id !== 'public' && preview.messages.length === 0 &&
            (!preview.adminToken || now - (preview.lastActiveAt || preview.createdAt) >= PRIVATE_ROOM_GRACE_MS);
          if (!hasExpired && !hasStaleCreates && !emptyEligible) continue;
          if (emptyEligible) {
            const mergedPreview = await clusterStore.getMergedPresence(preview.id).catch(() => []);
            if (mergedPreview.length > 0 && !hasStaleCreates) continue;
          }
          await withRoomState(s.id, async (room, ctx) => {
            if (!room) return;
            removeExpiredMessages(room, ctx);
            for (const [k, rec] of room.processedCreates) {
              if (now - rec.at > 6 * 60 * 60 * 1000) {
                room.processedCreates.delete(k);
                ctx.dirty = true;
              }
            }
            if (room.id !== 'public' && room.messages.length === 0) {
              const merged = await clusterStore.getMergedPresence(room.id).catch(() => []);
              if (merged.length === 0) {
                if (!room.adminToken || now - (room.lastActiveAt || room.createdAt) >= PRIVATE_ROOM_GRACE_MS) {
                  ctx.deleteRoom = true;
                }
              }
            }
          }, { optimistic: false }).catch(() => {});
        }
      }
    }
  } finally {
    clusterMaintenanceBusy = false;
  }
}

const cleanupInterval = setInterval(() => {
  const now = Date.now();
  if (r2Store && now - lastR2Sweep >= 5000) {
    lastR2Sweep = now;
    const liveKeys = clusterStore
      ? null
      : new Set([...rooms.values()].flatMap(room => room.messages.filter(m => m.object && m.expiresAt > now).map(m => m.object.key)));
    void r2Store.sweep(liveKeys).catch(() => { r2Store.stats.cleanupErrors++; });
  }
  for (const [key, state] of abuseStates) {
    if (now - state.lastActiveAt > ABUSE_TTL_MS && state.mutedUntil <= now) abuseStates.delete(key);
  }
  for (const [key, budget] of ingressBudgets) {
    if (now - budget.updatedAt > ABUSE_TTL_MS) ingressBudgets.delete(key);
  }
  // Prune expired brute-force tracking entries to prevent unbounded Map growth
  for (const [ip, attempt] of adminFailedAttempts.entries()) {
    if (now - attempt.lastAttempt >= ADMIN_LOCKOUT_MS) {
      adminFailedAttempts.delete(ip);
    }
  }
  for (const [key, attempt] of roomAuthFailedAttempts.entries()) {
    if (now - attempt.lastAttempt >= ROOM_AUTH_LOCKOUT_MS) {
      roomAuthFailedAttempts.delete(key);
    }
  }

  // Prune dead, unwritable, or unresponsive zombie sockets (ping -> evict)
  for (const [clientId, c] of clients.entries()) {
    if (c.socket.destroyed || !c.socket.writable) {
      cleanupClient(clientId, c, rooms.get(c.roomId));
    } else if (now - (c.lastFrameAt || 0) >= WS_EVICT_IDLE_MS && c.socket.writableLength === 0) {
      traffic.staleClients++;
      cleanupClient(clientId, c, rooms.get(c.roomId));
      try { c.socket.destroy(); } catch {}
    } else if (now - (c.lastFrameAt || 0) >= WS_PING_IDLE_MS && !c.pingSentAt && c.socket.writableLength === 0) {
      c.pingSentAt = now;
      sendWsControlFrame(c.socket, 9, Buffer.from('hb'));
    }
  }

  if (clusterStore) {
    void runClusterMaintenance(now).catch(() => { reconciliationStats.errors++; });
    return;
  }

  for (const room of rooms.values()) {
    removeExpiredMessages(room);
    for (const [key, record] of room.processedCreates) {
      if (now - record.at > 6 * 60 * 60 * 1000) room.processedCreates.delete(key);
    }

    const beforeTypingCount = room.typingDrafts.size;
    activeTypingDrafts(room);
    if (room.typingDrafts.size !== beforeTypingCount) {
      broadcastTyping(room);
    }

    // Clean up empty rooms with no connected users
    if (room.id !== 'public' && room.messages.length === 0 && clientsInRoom(room.id).length === 0) {
      if (!room.adminToken) {
        // Public custom rooms → delete immediately
        rooms.delete(room.id);
        nextExpiryAtByRoom.delete(room.id);
      } else {
        // Private rooms → delete only after grace period expires
        const idleMs = now - (room.lastActiveAt || room.createdAt);
        if (idleMs >= PRIVATE_ROOM_GRACE_MS) {
          rooms.delete(room.id);
          nextExpiryAtByRoom.delete(room.id);
        }
      }
    }
  }
}, CLEANUP_TICK_MS);

async function initClusterRuntime() {
  if (!clusterStore) return;
  try {
    const startupTasks = [
      clusterStore.subscribe(handleClusterEvent).catch(err => {
        console.error('Cluster subscription warning:', err.message);
      })
    ];
    if (!process.env.SESSION_SECRET && !DEVELOPER_ADMIN_SECRET) {
      startupTasks.push(
        clusterStore.ensureSharedSecret(SESSION_SECRET)
          .then(secret => { activeSessionSecret = secret; })
          .catch(err => { console.error('Cluster shared secret warning:', err.message); })
      );
    }
    await Promise.all(startupTasks);
  } catch (err) {
    console.error('Cluster initialization warning:', err.message);
  }
}

async function ensureClusterReady() {
  if (clusterReadyPromise) await clusterReadyPromise;
}

async function shutdownGracefully(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(cleanupInterval);
  clearInterval(reconciliationInterval);
  for (const state of presenceSyncStates.values()) {
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  }
  // Start the deadline before any Redis await: shutdown must also finish offline.
  const deadline = setTimeout(() => process.exit(0), 2000);
  deadline.unref();
  server.close(() => {});
  const activeRooms = Array.from(roomConnections.keys());
  for (const c of clients.values()) {
    try {
      sendWsControlFrame(c.socket, 8);
      c.socket.end();
      c.socket.destroy();
    } catch {}
  }
  clients.clear();
  roomConnections.clear();
  if (clusterStore) {
    await Promise.all(activeRooms.map(async roomId => {
      await clusterStore.updatePresence(roomId, INSTANCE_ID, []).catch(() => {});
      await clusterStore.publish({ type: 'presence', roomId, originInstanceId: INSTANCE_ID }).catch(() => {});
    })).catch(() => {});
    clusterStore.close();
  }
  clearTimeout(deadline);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdownGracefully("SIGTERM"));
process.on("SIGINT", () => void shutdownGracefully("SIGINT"));

if (clusterStore) {
  clusterReadyPromise = initClusterRuntime();
}

server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(`Share Text Live is running on port ${typeof addr === 'object' && addr ? addr.port : PORT}`);
});
