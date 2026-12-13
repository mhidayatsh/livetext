const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { packAttachment, unpackAttachment } = require("./lib/attachment-wire");
const { createAdminAuth } = require("./lib/admin-auth");
const { createR2Store } = require("./lib/r2-store");
const r2Store = createR2Store();
const REMOTE_ATTACHMENT = Symbol("verifiedR2Attachment");
const { createAdminAudit } = require("./lib/admin-audit");

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  'X-XSS-Protection': '1; mode=block',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' wss: ws: data: blob: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://fonts.googleapis.com https://fonts.gstatic.com; media-src 'self' data: blob:; form-action 'self';"
};

if (r2Store) SECURITY_HEADERS['Content-Security-Policy'] = SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", `connect-src 'self' ${r2Store.origin}`);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const BUILD_ID = "76";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_TEXT_LENGTH = 12000000; // ~12MB to support encrypted file uploads (5MB raw → ~9MB after double base64)
const DEFAULT_EXPIRES_IN_MS = 2 * 60 * 1000;
const ALLOWED_EXPIRES_IN_MS = new Set([10 * 1000, 30 * 1000, DEFAULT_EXPIRES_IN_MS, 10 * 60 * 1000, 0]);
const TYPING_STALE_MS = 4500;

// Anti-Spam Configuration
const SPAM_TEXT_WINDOW_MS = 10000;          // 10-second sliding window for text messages
const SPAM_TEXT_MAX = 12;                   // Max text messages per 10s window
const SPAM_FILE_WINDOW_MS = 30000;          // 30-second sliding window for file messages
const SPAM_FILE_MAX = 15;                   // Max file messages per 30s window
const SPAM_MUTE_DURATIONS = [60000, 120000]; // Escalating: 1st mute = 60s, 2nd+ mute = 120s
const MAX_CONNECTIONS_PER_IP = 200; // High limit to allow college/office NAT networks and multiple tabs
const MAX_TOTAL_CONNECTIONS = 2000;
const PRIVATE_ROOM_GRACE_MS = 10 * 60 * 1000; // 10 min grace period before deleting empty private rooms

// Memory Safety & Dual-Pool Retention Architecture
const MAX_ROOM_MEMORY_BYTES = 50 * 1024 * 1024;  // 50MB absolute ceiling per room
const MAX_MEDIA_POOL_BYTES  = 45 * 1024 * 1024;  // 45MB dedicated file/media pool
const MAX_TEXT_POOL_BYTES   = 5 * 1024 * 1024;   // 5MB dedicated chat/text reserve pool
const MAX_ROOM_MESSAGES     = 200;               // Max 200 active text messages per room (rolling chat)
const SERVER_CRITICAL_HEAP_BYTES = 450 * 1024 * 1024; // 450MB emergency circuit breaker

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
const traffic = { inboundBytes: 0, outboundBytes: 0, byType: Object.create(null), throttled: 0, slowClients: 0, resumedMessages: 0 };
// Bounded operational history: no message bodies, credentials or IP addresses.
const adminActions = adminAudit.entries;
const moderationReports = [];
const SESSION_SECRET = process.env.SESSION_SECRET || DEVELOPER_ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
function signedSessionId(req) {
  const value = parseCookies(req).shareli_session || '';
  const [id, expires, signature] = value.split('.');
  if (!/^[a-f0-9]{32}$/.test(id || '') || !/^\d{13}$/.test(expires || '') || Number(expires) <= Date.now()) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(`${id}.${expires}`).digest('hex');
  return safeCompare(signature, expected) ? `signed-${id}` : null;
}
// Anonymous identity only: private-room authorization is checked separately.
function issueSession(req) {
  if (!consumeIngress(`sessionIssue:${getRequestIp(req)}`, 1, 60)) return null;
  const id = crypto.randomBytes(16).toString('hex');
  const value = `${id}.${Date.now() + 30 * 86400000}`;
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
  return {
    id: `signed-${id}`,
    cookie: `shareli_session=${value}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`
  };
}
function recordAdminAction(action, room, outcome, actor = 'owner') {
  adminAudit.record({ at: new Date().toISOString(), actor, action, room: String(room || '').slice(0, 128), outcome });
}

function getAbuseState(key) {
  let state = abuseStates.get(key);
  if (!state) {
    // Never evict an active mute to admit an attacker-created identity.
    if (abuseStates.size >= MAX_ABUSE_RECORDS) return null;
    state = { spamTextTimestamps: [], spamFileTimestamps: [], spamWarnings: 0, muteCount: 0, mutedUntil: 0 };
    abuseStates.set(key, state);
  }
  state.lastActiveAt = Date.now();
  return state;
}

function consumeIngress(key, bytes, limit) {
  const now = Date.now();
  let budget = ingressBudgets.get(key);
  if (!budget) {
    if (ingressBudgets.size >= MAX_ABUSE_RECORDS) return false;
    budget = { tokens: limit, updatedAt: now };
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


// Daily unique visitor tracking (resets each day)
let dailyVisitors = new Set();
let dailyVisitorDate = new Date().toDateString();

function trackVisitor(ip) {
  const today = new Date().toDateString();
  if (today !== dailyVisitorDate) {
    dailyVisitors = new Set();
    dailyVisitorDate = today;
  }
  dailyVisitors.add(ip);
}

const mimeTypes = {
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

// --- Bandwidth Optimization: Gzip Compression & Caching ---
// In-memory cache for compressed static files (compress once, serve many times)
const gzipCache = new Map();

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

function writeJsonFrame(socket, frame, type) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  if (socket.writableLength + frame.length > MAX_OUTGOING_BYTES) {
    traffic.slowClients++;
    socket.destroy();
    return false;
  }
  try {
    socket.write(frame);
    traffic.outboundBytes += frame.length;
    traffic.byType[type] = (traffic.byType[type] || 0) + frame.length;
    return true;
  } catch { socket.destroy(); return false; }
}

function sendJson(socket, payload) {
  return writeJsonFrame(socket, encodeJsonFrame(payload), payload.type);
}

function normalizeRoomId(value) {
  const roomId = String(value || "public").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 48);
  return roomId || "public";
}

function getRoom(roomId, adminToken = null, authHash = null) {
  const id = normalizeRoomId(roomId);
  const safeAdminToken = id === "public" ? null : (adminToken ? String(adminToken).slice(0, 128) : null);
  const safeAuthHash = id === "public" ? null : (authHash ? String(authHash).slice(0, 128) : null);

  if (!rooms.has(id)) {
    rooms.set(id, {
      id,
      messages: [],
      processedCreates: new Map(),
      typingDrafts: new Map(),
      pinnedMessageIds: [],
      pinnedMessageId: null,
      adminToken: safeAdminToken,
      authHash: safeAuthHash,
      createdAt: Date.now(),
      lastActiveAt: Date.now()
    });
  }

  const room = rooms.get(id);

  // Safe upgrade: if private room was just auto-created (no messages, no users)
  // and now the real creator provides an adminToken or authHash, set them.
  // Never upgrade an active room (has messages or users) or the public room — prevents hijacking.
  if (id !== "public" && !room.adminToken && safeAdminToken && room.messages.length === 0 && clientsInRoom(id).length === 0) {
    room.adminToken = safeAdminToken;
  }
  if (id !== "public" && !room.authHash && safeAuthHash && room.messages.length === 0 && clientsInRoom(id).length === 0) {
    room.authHash = safeAuthHash;
  }

  return room;
}

function clientsInRoom(roomId) {
  return Array.from(roomConnections.get(roomId) || []);
}

function cleanupClient(connectionId, client, room) {
  if (!clients.has(connectionId)) return;
  clients.delete(connectionId);
  const connections = roomConnections.get(client.roomId);
  if (connections) {
    connections.delete(client);
    if (!connections.size) roomConnections.delete(client.roomId);
  }
  if (room) {
    const stillConnectedInRoom = clientsInRoom(room.id).some((c) => c.id === client.id);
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
      } else {
        // Private rooms → mark empty timestamp, let grace period handle deletion
        room.lastActiveAt = Date.now();
      }
    }
  }
}

function broadcastToRoom(roomId, payload) {
  const frame = encodeJsonFrame(payload);
  for (const { socket } of clientsInRoom(roomId)) writeJsonFrame(socket, frame, payload.type);
}

function broadcastToAll(payload) {
  for (const client of clients.values()) {
    if (client.socket && client.socket.writable) {
      sendJson(client.socket, payload);
    }
  }
}

function broadcastPresence(roomId) {
  const roomClients = clientsInRoom(roomId);
  const uniqueUsers = new Map();
  for (const client of roomClients) {
    if (!uniqueUsers.has(client.id)) {
      uniqueUsers.set(client.id, {
        id: client.id,
        name: client.name,
        color: client.color,
        isDevAdmin: client.isDevAdmin || false
      });
    }
  }
  const users = Array.from(uniqueUsers.values());

  broadcastToRoom(roomId, {
    type: "presence",
    roomId,
    count: users.length,
    users
  });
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
function sendStoredMessage(client, type, message, extra = {}) {
  if (!message.object || client.protocolVersion >= 3) {
    sendJson(client.socket, { type, message: messageForRecipient(message, client), ...extra });
    return Promise.resolve();
  }
  if (!allowAction(client, 'legacyFileReads', 20, 60000) || !consumeIngress(`download:${client.id}`, message.object.bytes, 64 * 1024 * 1024)) {
    sendJson(client.socket, { type: 'error', message: 'File receiving paused briefly to protect your download allowance. Reconnect to retry.' });
    return Promise.resolve();
  }
  client.fileDelivery = (client.fileDelivery || Promise.resolve()).then(async () => {
    const stillActive = () => !client.socket.destroyed && rooms.get(client.roomId)?.messages.includes(message) && message.expiresAt > Date.now();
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
  const room = rooms.get(client.roomId);
  const valid = () => !client.socket.destroyed && clients.get(client.connectionId) === client && rooms.get(client.roomId) === room && client.isAuthenticated !== false;
  if (!r2Store || !room || !valid() || client.protocolVersion < 3) { reply({ error: 'File storage unavailable. Reconnect to retry.' }); return; }
  if (client.mutedUntil > Date.now()) { reply({ error: 'You are muted. Wait before sending files.' }); return; }
  try {
    if (action.type === 'prepareUpload') {
      if (typeof action.requestId !== 'string' || action.requestId.length > 64) return;
      if (!allowAction(client, 'uploadTickets', 15, 30000) || !consumeIngress(`uploads:${client.id}`, Number.isSafeInteger(action.bytes) && action.bytes > 0 ? action.bytes : 0, 64 * 1024 * 1024)) throw new Error('Upload limit reached. Please wait a moment.');
      const ticket = await r2Store.prepare(client.id, client.roomId, action.bytes);
      if (valid()) reply(ticket);
      return;
    }
    if (!allowAction(client, 'uploadCommits', 20, 30000)) throw new Error('Upload limit reached. Please wait a moment.');
    const id = typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null;
    if (!id) throw new Error('Upload message ID required.');
    if (room.processedCreates.has(`${client.id}:${id}`)) {
      handleClientAction(client, { ...action, text: 'remote', isFile: true }); return;
    }
    const record = await r2Store.verify(action.uploadToken, client.id, client.roomId);
    if (!valid()) return;
    handleClientAction(client, { ...action, type: 'create', isFile: true, text: 'remote', [REMOTE_ATTACHMENT]: record });
  } catch (error) {
    if (action.type === 'prepareUpload') reply({ error: error.message });
    else sendJson(client.socket, { type: 'error', clientMsgId: action.clientMsgId, message: error.message });
  }
}

function acknowledgeMessage(client, message, clientMsgId) {
  const metadata = formatMessageForClient(message);
  delete metadata.text;
  sendJson(client.socket, { type: "messageAck", clientMsgId, message: metadata });
}

function broadcastNewMessage(room, message, clientMsgId = null, sender = null) {
  const frames = new Map();
  for (const recipient of clientsInRoom(room.id)) {
    if (recipient === sender && recipient.protocolVersion >= 2 && clientMsgId) {
      acknowledgeMessage(recipient, message, clientMsgId);
    } else if (message.object && recipient.protocolVersion < 3) {
      void sendStoredMessage(recipient, 'newMessage', message, { clientMsgId });
    } else {
      const mode = recipient.protocolVersion >= 3 ? 3 : 1;
      if (!frames.has(mode)) frames.set(mode, encodeJsonFrame({ type: 'newMessage', message: messageForRecipient(message, recipient), clientMsgId }));
      writeJsonFrame(recipient.socket, frames.get(mode), 'newMessage');
    }
  }
}

async function syncRoom(client, known = []) {
  const room = rooms.get(client.roomId);
  if (!room) return;
  removeExpiredMessages(room);
  const versions = new Map(known.slice(0, 5000).filter(m => m && typeof m.id === 'string').map(m => [m.id, m.updatedAt]));
  const active = room.messages.filter(m => !m.expiresAt || m.expiresAt > Date.now());
  for (const message of active) {
    if (versions.get(message.id) === message.updatedAt) { traffic.resumedMessages++; continue; }
    await sendStoredMessage(client, 'history', message);
  }
  sendJson(client.socket, { type: 'syncComplete', ids: activeMessages(room).map(m => m.id), pinnedMessageIds: room.pinnedMessageIds, serverTime: Date.now() });
}

function broadcastUpdateMessage(room, message) {
  const frames = new Map();
  for (const client of clientsInRoom(room.id)) {
    if (message.object && client.protocolVersion < 3) { void sendStoredMessage(client, 'updateMessage', message); continue; }
    const mode = client.protocolVersion >= 3 ? 3 : 1;
    if (!frames.has(mode)) frames.set(mode, encodeJsonFrame({ type: 'updateMessage', message: messageForRecipient(message, client) }));
    writeJsonFrame(client.socket, frames.get(mode), 'updateMessage');
  }
}

function broadcastDeleteMessage(room, messageId) {
  if (Array.isArray(room.pinnedMessageIds)) {
    room.pinnedMessageIds = room.pinnedMessageIds.filter(id => id !== messageId);
    room.pinnedMessageId = room.pinnedMessageIds[0] || null;
  }
  broadcastToRoom(room.id, {
    type: "deleteMessage",
    messageId,
    pinnedMessageIds: room.pinnedMessageIds || [],
    pinnedMessageId: room.pinnedMessageId
  });
}

function broadcastPin(room) {
  if (!Array.isArray(room.pinnedMessageIds)) {
    room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
  }
  room.pinnedMessageIds = room.pinnedMessageIds.filter(id => room.messages.some(m => m.id === id));
  room.pinnedMessageId = room.pinnedMessageIds[0] || null;

  broadcastToRoom(room.id, {
    type: "pinMessage",
    pinnedMessageIds: room.pinnedMessageIds,
    pinnedMessageId: room.pinnedMessageId
  });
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
  const expiresInMs = Number(value);
  return ALLOWED_EXPIRES_IN_MS.has(expiresInMs) ? expiresInMs : DEFAULT_EXPIRES_IN_MS;
}

function removeExpiredMessages(room) {
  const now = Date.now();
  let index = room.messages.length - 1;
  let removed = false;

  while (index >= 0) {
    if (room.messages[index].expiresAt && room.messages[index].expiresAt <= now) {
      const expiredId = room.messages[index].id;
      if (Array.isArray(room.pinnedMessageIds)) {
        room.pinnedMessageIds = room.pinnedMessageIds.filter(id => id !== expiredId);
        room.pinnedMessageId = room.pinnedMessageIds[0] || null;
      } else if (room.pinnedMessageId === expiredId) {
        room.pinnedMessageId = null;
      }
      room.messages.splice(index, 1);
      broadcastDeleteMessage(room, expiredId);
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
function evictRoomMemoryIfNeeded(room, incomingBytes = 0, isIncomingMedia = false, isUpdate = false, excludedId = null) {
  if (!room || !Array.isArray(room.messages)) return true;
  removeExpiredMessages(room);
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
  }
  // Plan first: a rejected change must not delete unrelated retained messages.
  if (!fits()) return false;
  const ids = new Set(evictions);
  room.messages = room.messages.filter(m => !ids.has(m.id));
  for (const id of evictions) broadcastDeleteMessage(room, id);
  return true;
}

function handleClientAction(client, action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) return;
  if (client.isDevAdmin && adminAuth.verify(client.devToken, 'dev2')?.role !== 'owner') {
    client.isDevAdmin = false;
    client.isAdmin = Boolean(client.isRoomAdmin);
  }
  // Refreshes share the anonymous identity's sync budget. Never silently drop
  // history requests: a new page has no retained messages to fall back to.
  if (action.type === 'sync') {
    if (allowAction(client, 'syncs', 6, 10000)) {
      syncRoom(client, Array.isArray(action.known) ? action.known : []);
    } else {
      const oldest = client.abuse.syncs[0] || Date.now();
      sendJson(client.socket, { type: 'syncDeferred', retryAfterMs: Math.max(250, oldest + 10000 - Date.now() + 100) });
    }
    return;
  }
  if (!allowAction(client, 'allActions', 180, 10000)) return;
  if (['create', 'update', 'typing'].includes(action.type) && typeof action.text !== 'string') return;
  if (action.type === 'typing' && Buffer.byteLength(action.text) > MAX_TYPING_BYTES) {
    sendJson(client.socket, { type: 'error', message: 'Typing preview is too large.' });
    return;
  }
  if (action.type === 'update' && !allowAction(client, 'updates', 12, 10000)) {
    sendJson(client.socket, { type: 'error', message: 'Too many edits. Please wait a moment.' });
    return;
  }
  
  // Heartbeat ping: Keep connection alive through college/corporate proxies and sync server clock
  if (action.type === "ping") {
    sendJson(client.socket, { type: "pong", serverTime: Date.now() });
    return;
  }

  // Security Gate: Unauthenticated clients in private rooms CANNOT perform any action
  const currentRoom = rooms.get(client.roomId);
  if (!currentRoom) return;
  if (currentRoom.id !== "public" && client.isAuthenticated === false) {
    sendJson(client.socket, { type: "error", message: "Access denied. Valid room authentication required." });
    return;
  }

  if (action.type === 'fetchAttachment') {
    if (typeof action.id !== 'string' || action.id.length > 36 || !Number.isFinite(action.updatedAt)) return;
    removeExpiredMessages(currentRoom);
    const message = currentRoom.messages.find(m => m.id === action.id && m.updatedAt === action.updatedAt && (m.isFile || m.text.length > 40000));
    const reject = (message, retryAfterMs) => sendJson(client.socket, { type: 'attachmentError', id: action.id, updatedAt: action.updatedAt, message, ...(retryAfterMs ? { retryAfterMs } : {}) });
    if (!message) { reject('This attachment expired, changed or was removed.'); return; }
    if (!allowAction(client, 'attachmentReads', 20, 60000) || !consumeIngress(`download:${client.id}`, message.object?.bytes || Buffer.byteLength(message.text), 64 * 1024 * 1024)) {
      reject('Receiving will resume after the download cooldown.', 61000); return;
    }
    if (message.object) {
      void (async () => {
        try {
          const active = () => !client.socket.destroyed && currentRoom.messages.includes(message) && message.expiresAt > Date.now();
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
    removeExpiredMessages(currentRoom);
    const target = currentRoom.messages.find(m => m.id === action.id);
    const reasons = ['spam', 'harassment', 'unsafe', 'other'];
    if (!target || !reasons.includes(action.reason)) {
      sendJson(client.socket, { type: 'reportResult', ok: false, message: 'Message unavailable or invalid report reason.' }); return;
    }
    if (!allowAction(client, 'reports', 5, 600000)) {
      sendJson(client.socket, { type: 'reportResult', ok: false, message: 'Report limit reached. Please try later.' }); return;
    }
    if (!moderationReports.some(r => r.room === currentRoom.id && r.messageId === target.id && r.reporter === client.id)) {
      moderationReports.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), room: currentRoom.id, messageId: target.id, author: target.authorId, reporter: client.id, reason: action.reason, status: 'open' });
      if (moderationReports.length > 200) moderationReports.length = 200;
    }
    sendJson(client.socket, { type: 'reportResult', ok: true, message: 'Report received. Only message identifiers and your selected reason were shared, not message content.' });
    return;
  }

  // Anti-Spam: Typing events have their own lightweight limiter
  const now = Date.now();
  if (currentRoom.sharingPausedUntil > now && ['create', 'update', 'typing'].includes(action.type)) {
    if (action.type !== 'typing') sendJson(client.socket, {
      type: 'error',
      clientMsgId: typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null,
      message: `Sharing is temporarily paused by the administrator. Please retry in ${Math.ceil((currentRoom.sharingPausedUntil - now) / 1000)} seconds. Existing messages remain available.`
    });
    return;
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

  const reqClientMsgId = typeof action.clientMsgId === 'string' ? action.clientMsgId.slice(0, 64) : null;

  // Idempotency is scoped to the authenticated room and sender, never to a socket.
  if (action.type === 'create' && reqClientMsgId) {
    removeExpiredMessages(currentRoom);
    const previous = currentRoom.processedCreates.get(`${client.id}:${reqClientMsgId}`);
    if (previous) {
      const message = currentRoom.messages.find(m => m.id === previous.id);
      if (message) void sendStoredMessage(client, 'newMessage', message, { clientMsgId: reqClientMsgId });
      else sendJson(client.socket, { type: 'error', clientMsgId: reqClientMsgId, message: 'This message was already accepted and has since been removed.' });
      return;
    }
  }

  // Anti-Spam: Rate check on 'create' messages (only DevAdmin is exempt — room admins are not)
  if (action.type === "create" && !client.isDevAdmin) {
    const safeText = String(action.text || "");
    const isFileMessage = action.isFile === true || safeText.length > 50000;

    if (isFileMessage) {
      // File counter: 15 per 30 seconds
      client.spamFileTimestamps = client.spamFileTimestamps.filter(t => now - t < SPAM_FILE_WINDOW_MS);
      if (client.spamFileTimestamps.length >= SPAM_FILE_MAX) {
        sendJson(client.socket, {
          type: 'error',
          message: 'Too many files (limit: 15 files per 30s). Please wait a moment.',
          ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
        });
        return;
      }
      client.spamFileTimestamps.push(now);
    } else {
      // Text counter: 12 per 10 seconds
      client.spamTextTimestamps = client.spamTextTimestamps.filter(t => now - t < SPAM_TEXT_WINDOW_MS);
      if (client.spamTextTimestamps.length >= SPAM_TEXT_MAX) {
        // STRIKE SYSTEM
        client.spamWarnings++;

        if (client.spamWarnings >= 2) {
          // STRIKE 2: MUTE + DELETE all messages from this user
          const muteDuration = SPAM_MUTE_DURATIONS[Math.min(client.muteCount, SPAM_MUTE_DURATIONS.length - 1)];
          client.mutedUntil = now + muteDuration;
          client.muteCount++;
          client.spamWarnings = 0;
          client.spamTextTimestamps = [];

          // Delete all messages from this spammer in the room
          const room = getRoom(client.roomId);
          const spammerMsgIds = room.messages.filter(m => m.authorId === client.id).map(m => m.id);
          room.messages = room.messages.filter(m => m.authorId !== client.id);

          // Broadcast deletion to all clients
          for (const msgId of spammerMsgIds) {
            broadcastDeleteMessage(room, msgId);
          }

          // Broadcast system notice to ALL users in the room
          broadcastToRoom(room.id, {
            type: 'systemNotice',
            message: `${client.name} was muted for spamming.`
          });

          // Tell the spammer they are muted
          const muteSec = Math.ceil(muteDuration / 1000);
          sendJson(client.socket, {
            type: 'muted',
            message: `You have been muted for ${muteSec} seconds. All your messages have been removed.`,
            mutedUntil: client.mutedUntil,
            ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
          });
          return;
        }

        // STRIKE 1: Warning only
        sendJson(client.socket, {
          type: 'error',
          message: '⚠️ Slow down! You are sending too fast.',
          ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
        });
        return;
      }
      client.spamTextTimestamps.push(now);
    }
  }

  const room = getRoom(client.roomId);

  if (action.type === "setName") {
    client.metaTimestamps = (client.metaTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.metaTimestamps.length >= 10) return;
    client.metaTimestamps.push(now);

    const nextName = cleanText(action.name).slice(0, 28);
    client.name = nextName || client.name;
    const draft = room.typingDrafts.get(client.id);
    if (draft) draft.authorName = client.name;
    broadcastPresence(room.id);
    broadcastTyping(room);
    return;
  }

  if (action.type === "create") {
    // Anti-OOM Global Circuit Breaker: Safeguard process against heap exhaustion
    if (process.memoryUsage().heapUsed > SERVER_CRITICAL_HEAP_BYTES) {
      for (const r of rooms.values()) {
        removeExpiredMessages(r);
      }
      if (process.memoryUsage().heapUsed > SERVER_CRITICAL_HEAP_BYTES) {
        sendJson(client.socket, {
          type: 'error',
          message: '⚠️ Server memory is temporarily at capacity. Please wait a moment.',
          ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
        });
        return;
      }
    }

    const safeText = String(action.text || "");
    if (safeText.length > MAX_TEXT_LENGTH) {
      sendJson(client.socket, {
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
      sendJson(client.socket, { type: 'error', message: 'Text is too large. Send it as a file instead.', ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {}) });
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
      expiresAt: expiresInMs === 0 ? createdAt + 6 * 60 * 60 * 1000 : createdAt + expiresInMs,
      seenBy: new Set([client.id])
    };

    // Calculate memory footprint and enforce room ceiling using Dual-Pool reservation
    const incomingBytes = calculateMessageBytes(message);
    const hasSpace = evictRoomMemoryIfNeeded(room, incomingBytes, isFile, false);
    if (!hasSpace) {
      sendJson(client.socket, {
        type: 'error',
        message: isFile
          ? '⚠️ Room file storage is full (50MB). Please unpin or remove older files before uploading.'
          : '⚠️ Room text storage is full. Please unpin or remove older messages.',
        ...(reqClientMsgId ? { clientMsgId: reqClientMsgId } : {})
      });
      return;
    }

    if (message.object) r2Store.commit(message.object, message.expiresAt);
    room.messages.push(message);
    if (clientMsgId) {
      room.processedCreates.set(`${client.id}:${clientMsgId}`, { id: message.id, at: Date.now() });
      if (room.processedCreates.size > 5000) room.processedCreates.delete(room.processedCreates.keys().next().value);
    }
    room.lastActiveAt = Date.now();
    room.typingDrafts.delete(client.id);
    broadcastNewMessage(room, message, clientMsgId, client);
    broadcastTyping(room);
    return;
  }

  if (action.type === "update") {
    removeExpiredMessages(room);
    const safeUpdateText = String(action.text || "");
    if (safeUpdateText.length > MAX_TEXT_LENGTH) {
      sendJson(client.socket, { type: 'error', message: 'Message too large. Maximum file size is 5MB.' });
      return;
    }
    const text = safeUpdateText;
    const message = room.messages.find((item) => item.id === action.id);
    if (!message || !text) return;
    if (message.authorId !== client.id) return; // Only author can edit
    if (message.isFile === false && text.length > 350000) {
      sendJson(client.socket, { type: 'error', message: 'Text is too large. Send it as a file instead.' });
      return;
    }
    
    const EDIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
    if (Date.now() - message.createdAt > EDIT_WINDOW_MS) return; // Edit window expired

    const isFile = isMediaMessage(message);
    const oldBytes = calculateMessageBytes(message);
    const newBytes = calculateMessageBytes({ text });
    const deltaBytes = newBytes - oldBytes;

    if (deltaBytes > 0) {
      const hasSpace = evictRoomMemoryIfNeeded(room, deltaBytes, isFile, true, message.id);
      if (!hasSpace) {
        sendJson(client.socket, {
          type: 'error',
          message: '⚠️ Room storage is full. Cannot expand message size.'
        });
        return;
      }
    }

    message.object = null;
    message.text = text;
    message.updatedAt = Math.max(Date.now(), (message.updatedAt || message.createdAt) + 1);
    message.editorId = client.id;
    message.editorName = client.name;
    broadcastUpdateMessage(room, message);
    return;
  }

  if (action.type === "typing") {
    const text = action.text;

    if (!text) {
      room.typingDrafts.delete(client.id);
    } else {
      room.typingDrafts.set(client.id, {
        id: client.id,
        authorName: client.name,
        authorColor: client.color,
        text: text,
        updatedAt: Date.now()
      });
    }

    broadcastTyping(room);
    return;
  }

  if (action.type === "delete") {
    removeExpiredMessages(room);
    const index = room.messages.findIndex((item) => item.id === action.id);
    if (index === -1) return;
    if (room.messages[index].authorId !== client.id && !client.isAdmin) return; // Only author or admin can delete

    room.messages.splice(index, 1);
    if (room.pinnedMessageId === action.id) {
      room.pinnedMessageId = null;
    }
    broadcastDeleteMessage(room, action.id);
    return;
  }

  if (action.type === "pin") {
    client.pinTimestamps = (client.pinTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.pinTimestamps.length >= 15) return;
    client.pinTimestamps.push(now);

    if (!Array.isArray(room.pinnedMessageIds)) {
      room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
    }
    if (room.messages.some(m => m.id === action.id)) {
      // Add to front of pinned array, deduplicate
      room.pinnedMessageIds = [action.id, ...room.pinnedMessageIds.filter(id => id !== action.id)];
      if (room.pinnedMessageIds.length > 20) {
        room.pinnedMessageIds = room.pinnedMessageIds.slice(0, 20);
      }
      broadcastPin(room);
    }
    return;
  }

  if (action.type === "unpin") {
    client.pinTimestamps = (client.pinTimestamps || []).filter(t => now - t < SPAM_TEXT_WINDOW_MS);
    if (client.pinTimestamps.length >= 15) return;
    client.pinTimestamps.push(now);

    if (!Array.isArray(room.pinnedMessageIds)) {
      room.pinnedMessageIds = room.pinnedMessageId ? [room.pinnedMessageId] : [];
    }
    if (action.id) {
      room.pinnedMessageIds = room.pinnedMessageIds.filter(id => id !== action.id);
    } else {
      room.pinnedMessageIds.shift();
    }
    broadcastPin(room);
    return;
  }

  if (action.type === "clear") {
    if (room.id === "public") return; // Public room cannot be cleared
    if (!client.isAdmin) return; // Only verified room admin or dev admin can clear private rooms

    if (room.messages.length === 0) return;

    room.messages.length = 0;
    room.pinnedMessageIds = [];
    room.pinnedMessageId = null;
    broadcastClearMessages(room);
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

    const rawIds = Array.isArray(action.ids) ? action.ids : (action.id ? [action.id] : []);
    // Cap batch size to prevent oversized payloads
    const cappedIds = rawIds.slice(0, 50);
    const updates = [];
    for (const rawId of cappedIds) {
      if (typeof rawId !== "string") continue;
      const targetId = rawId.slice(0, 36);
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
      broadcastToRoom(room.id, {
        type: "messagesSeen",
        roomId: room.id,
        updates: updates
      });
    }
    return;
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

function serveFile(req, res) {
  const pathname = (req.url || "/").split("?")[0] || "/";
  const requestedPath = pathname === "/" ? "/index.html" : pathname;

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
    if (!verifyAdminToken(cookies.shareli_admin)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); res.end('Forbidden'); return;
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ buildId: BUILD_ID, uptimeSeconds: process.uptime(), connections: clients.size, rooms: rooms.size, memory: process.memoryUsage(), traffic, adminActions, auditPersistence: adminAudit.status(), fileStorage: { mode: r2Store ? 'r2' : 'memory', ...(r2Store ? r2Store.stats : {}) } }));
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

    readFormBody(req, res, 4096, (formData) => {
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
        const report = moderationReports.find(r => r.id === formData.get('report'));
        if (!report) { res.writeHead(404, SECURITY_HEADERS); res.end('Report not found'); return; }
        if (action === 'muteReportedUser') {
          const state = getAbuseState(`${report.room}:${report.author}`);
          if (!state) { res.writeHead(503, SECURITY_HEADERS); res.end('Moderation capacity reached'); return; }
          state.mutedUntil = Date.now() + 10 * 60000;
          for (const client of clientsInRoom(report.room)) {
            if (client.id === report.author) sendJson(client.socket, { type: 'muted', mutedUntil: state.mutedUntil, message: 'Sharing has been restricted for 10 minutes by the administrator.' });
          }
          rooms.get(report.room)?.typingDrafts.delete(report.author);
          const room = rooms.get(report.room); if (room) broadcastTyping(room);
          report.status = 'muted';
        } else report.status = 'resolved';
        formData.set('room', report.room);
        successMsg = report.status;
      } else if (action === 'pauseSharing' || action === 'resumeSharing') {
        const room = rooms.get(formData.get('room'));
        if (!room) {
          res.writeHead(404, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
          res.end('Room not found'); return;
        }
        room.sharingPausedUntil = action === 'pauseSharing' ? Date.now() + 10 * 60 * 1000 : 0;
        if (action === 'pauseSharing') {
          room.typingDrafts.clear();
          broadcastTyping(room);
        }
        broadcastToRoom(room.id, { type: 'broadcast', message: action === 'pauseSharing'
          ? 'Sharing is paused for up to 10 minutes while the administrator handles an issue. Existing messages remain available.'
          : 'Sharing has resumed. You can send messages and files again.', timestamp: Date.now() });
        successMsg = action === 'pauseSharing' ? 'paused' : 'resumed';
      } else if (action === "deleteRoom") {
        const targetRoom = formData.get("room");
        if (targetRoom && targetRoom !== "public") {
          const room = rooms.get(targetRoom);
          if (room) {
            broadcastToRoom(targetRoom, { type: "clearMessages" });
            broadcastToRoom(targetRoom, { type: "error", message: "This room has been closed by the administrator." });
            room.messages.length = 0;
            for (const client of clientsInRoom(targetRoom)) client.socket.destroy();
            rooms.delete(targetRoom);
            successMsg = "deleted";
          }
        }
      } else if (action === "clearChat") {
        const targetRoom = formData.get("room");
        if (targetRoom) {
          const room = rooms.get(targetRoom);
          if (room && room.messages.length > 0) {
            room.messages.length = 0;
            room.pinnedMessageIds = [];
            room.pinnedMessageId = null;
            broadcastToRoom(targetRoom, { type: "clearMessages" });
            successMsg = "cleared";
          }
        }
      } else if (action === "pruneRooms") {
        let pruned = 0;
        for (const [id] of rooms.entries()) {
          if (id !== "public" && clientsInRoom(id).length === 0) {
            rooms.delete(id);
            pruned++;
          }
        }
        successMsg = `pruned_${pruned}`;
      } else if (action === "broadcast") {
        const msg = String(formData.get("message") || "").trim().slice(0, 300);
        if (msg) {
          broadcastToAll({ type: "broadcast", message: msg, timestamp: Date.now() });
          successMsg = "broadcasted";
        }
      }

      recordAdminAction(action, formData.get('room'), successMsg, actor.name);
      res.writeHead(302, { 'Location': `/admin?success=${encodeURIComponent(successMsg)}`, ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
      res.end();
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
    const attempt = adminFailedAttempts.get(reqIp);
    if (attempt && attempt.count >= ADMIN_MAX_FAILED && (Date.now() - attempt.lastAttempt) < ADMIN_LOCKOUT_MS) {
      res.writeHead(429, { 'Content-Type': mimeTypes['.html'], ...SECURITY_HEADERS });
      res.end("<!DOCTYPE html><html><body style='font-family:monospace;padding:40px;background:#0d0d12;color:#ef4444'><h2>429 Too Many Requests</h2><p>Too many failed attempts. Try again in 15 minutes.</p></body></html>");
      return;
    }

    readFormBody(req, res, 1024, (formData) => {
      const providedKey = formData.get('key') || '';
      const identity = adminAuth.authenticate(formData.get('username'), providedKey);

      if (!identity) {
        const prev = adminFailedAttempts.get(reqIp) || { count: 0, lastAttempt: 0 };
        adminFailedAttempts.set(reqIp, { count: prev.count + 1, lastAttempt: Date.now() });
        res.writeHead(302, { 'Location': '/admin?error=1', ...SECURITY_HEADERS });
        res.end();
        return;
      }

      // Success — set session cookie and redirect
      adminFailedAttempts.delete(reqIp);
      const token = generateAdminToken(identity);
      res.writeHead(302, {
        'Location': '/admin',
        'Set-Cookie': `shareli_admin=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=7200${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`,
        ...SECURITY_HEADERS
      });
      res.end();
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
    const totalUsers = clients.size;
    const totalRooms = rooms.size;
    let publicRoomsCount = 0;
    let privateRoomsCount = 0;
    let totalMessages = 0;

    for (const room of rooms.values()) {
      if (room.adminToken) privateRoomsCount++;
      else publicRoomsCount++;
      totalMessages += (room.messages ? room.messages.length : 0);
    }

    const todayVisitors = dailyVisitors.size;
    const uptime = process.uptime();
    const days = Math.floor(uptime / 86400);
    const hours = Math.floor((uptime % 86400) / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const uptimeStr = days > 0 ? `${days}d ${hours}h ${minutes}m` : `${hours}h ${minutes}m`;
    const memUsage = process.memoryUsage();
    const memMB = (memUsage.rss / 1024 / 1024).toFixed(1);
    const heapUsedMB = (memUsage.heapUsed / 1024 / 1024).toFixed(1);
    const heapTotalMB = (memUsage.heapTotal / 1024 / 1024).toFixed(1);
    const heapPercent = Math.min(100, Math.round((memUsage.heapUsed / memUsage.heapTotal) * 100));
    const userPercent = Math.min(100, Math.round((totalUsers / MAX_TOTAL_CONNECTIONS) * 100));

    let failedLogins = 0;
    for (const attempt of adminFailedAttempts.values()) {
      failedLogins += (attempt.count || 0);
    }

    const now = Date.now();
    let activeMutes = 0;
    for (const state of abuseStates.values()) {
      if (state.mutedUntil > now) activeMutes++;
    }

    const successParam = urlParams.searchParams.get("success");
    let successBanner = "";
    if (successParam === 'paused' || successParam === 'resumed') {
      successBanner = `<div class="alert-success">Sharing ${successParam === 'paused' ? 'paused for 10 minutes. Existing messages are preserved.' : 'resumed.'}</div>`;
    } else if (successParam === "broadcasted") {
      successBanner = '<div class="alert-success">📢 Global announcement has been broadcasted to all active rooms!</div>';
    } else if (successParam === "deleted") {
      successBanner = '<div class="alert-success">🗑️ The room was successfully terminated and closed.</div>';
    } else if (successParam === "cleared") {
      successBanner = '<div class="alert-success">🧹 All messages in the room were successfully cleared.</div>';
    } else if (successParam && successParam.startsWith("pruned_")) {
      const count = Number.parseInt(successParam.split("_")[1], 10) || 0;
      successBanner = `<div class="alert-success">✂️ Successfully pruned ${count} inactive empty rooms.</div>`;
    } else if (successParam) {
      successBanner = '<div class="alert-success">✅ Action executed successfully.</div>';
    }

    // Escape HTML to prevent XSS in admin dashboard
    const escHtml = (str) => String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    const csrfToken = escHtml(generateAdminCsrfToken(cookies.shareli_admin));

    // Relative time helper
    function timeAgo(ts) {
      if (!ts) return '—';
      const diff = Date.now() - ts;
      const sec = Math.floor(diff / 1000);
      if (sec < 60) return `${sec}s ago`;
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m ago`;
      const hr = Math.floor(min / 60);
      if (hr < 24) return `${hr}h ago`;
      const d = Math.floor(hr / 24);
      return `${d}d ago`;
    }

    const roomRows = Array.from(rooms.entries()).map(([id, room]) => {
      const userCount = clientsInRoom(id).length;
      const msgCount = room.messages.length;
      const created = timeAgo(room.createdAt);
      const isPrivate = !!room.adminToken;
      const typeLabel = isPrivate ? 'private' : 'public';
      const typeBadge = isPrivate 
        ? '<span class="badge-pill pill-private">🔒 Private E2EE</span>'
        : '<span class="badge-pill pill-public">🌐 Public</span>';

      const userBadge = userCount > 0
        ? `<span class="badge-pill pill-online"><span class="dot-online"></span>${userCount} online</span>`
        : `<span class="badge-pill pill-muted">0 users</span>`;

      const enterBtn = !isPrivate
        ? `<a href="/admin/enter?room=${encodeURIComponent(id)}" class="btn-table-action btn-enter" title="Enter room as Dev Admin">▶ Enter</a>`
        : '';
      const clearBtn = msgCount > 0
        ? `<form method="POST" action="/admin/action" style="display:inline"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="clearChat"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" data-confirm="Clear all ${msgCount} messages in room '${escHtml(id)}'?" class="btn-table-action btn-clear" title="Clear messages">⟳ Clear</button></form>`
        : '';
      const deleteBtn = id !== 'public'
        ? `<form method="POST" action="/admin/action" style="display:inline"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="deleteRoom"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" data-confirm="Terminate room '${escHtml(id)}'? All connected users will be disconnected." class="btn-table-action btn-delete" title="Terminate room">✕ Delete</button></form>`
        : '';

      const paused = room.sharingPausedUntil > Date.now();
      const pauseBtn = `<form method="POST" action="/admin/action" style="display:inline"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="${paused ? 'resumeSharing' : 'pauseSharing'}"><input type="hidden" name="room" value="${escHtml(id)}"><button type="submit" class="btn-table-action btn-clear" data-confirm="${paused ? 'Resume sharing in this room?' : 'Pause new messages, files and edits for 10 minutes? Existing messages will remain available.'}">${paused ? 'Resume sharing' : 'Pause 10 min'}</button></form>`;
      const actions = [adminAuth.can(isAuthenticated, 'enterRoom') && enterBtn, adminAuth.can(isAuthenticated, 'pauseSharing') && pauseBtn, adminAuth.can(isAuthenticated, 'clearChat') && clearBtn, adminAuth.can(isAuthenticated, 'deleteRoom') && deleteBtn].filter(Boolean).join(' ');

      return `<tr data-room-id="${escHtml(id)}" data-room-type="${typeLabel}">
        <td>
          <div class="room-id-cell">
            <code class="room-id-text">${escHtml(id)}</code>
            <button type="button" class="copy-room-id" data-room="${escHtml(id)}" title="Copy Room ID">📋</button>
          </div>
        </td>
        <td>${typeBadge}${paused ? '<span class="badge-pill pill-muted">Sharing paused</span>' : ''}</td>
        <td style="text-align:center">${userBadge}</td>
        <td style="text-align:center"><span class="badge-count">${msgCount}</span></td>
        <td style="text-align:center;color:#9ba1a6;font-size:0.8rem">${created}</td>
        <td style="text-align:center">${actions || '<span style="color:#6b7280;font-size:0.8rem">—</span>'}</td>
      </tr>`;
    }).join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Shareli — Admin Control Center</title>
  <noscript><meta http-equiv="refresh" content="30"></noscript>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Inter',system-ui,-apple-system,sans-serif;background:#0c0d14;color:#f3f4f8;padding:24px 28px;min-height:100vh;-webkit-font-smoothing:antialiased}
    
    /* Top Header Bar */
    .admin-navbar{display:flex;align-items:center;justify-content:space-between;padding-bottom:20px;border-bottom:1px solid rgba(255,255,255,0.08);margin-bottom:24px;flex-wrap:wrap;gap:16px}
    .brand-group{display:flex;align-items:center;gap:12px}
    .logo-badge{background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;width:38px;height:38px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:1.1rem;box-shadow:0 4px 16px rgba(99,102,241,0.35)}
    .brand-title{font-size:1.3rem;font-weight:800;letter-spacing:-0.02em;display:flex;align-items:center;gap:8px}
    .dev-badge{background:rgba(99,102,241,0.18);border:1px solid rgba(99,102,241,0.35);color:#a5b4fc;font-size:0.68rem;font-weight:800;padding:2px 8px;border-radius:6px;letter-spacing:0.04em}
    .live-status{display:inline-flex;align-items:center;gap:6px;font-size:0.75rem;font-weight:600;color:#10b981;background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.25);padding:3px 10px;border-radius:20px}
    .live-dot{width:7px;height:7px;border-radius:50%;background:#10b981;box-shadow:0 0 8px #10b981;animation:pulse 2s infinite}
    @keyframes pulse{0%{opacity:1;transform:scale(1)}50%{opacity:0.4;transform:scale(0.85)}100%{opacity:1;transform:scale(1)}}
    
    .nav-actions{display:flex;align-items:center;gap:10px}
    .btn-nav{display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);color:#e2e8f0;font-size:0.8rem;font-weight:600;padding:7px 14px;border-radius:8px;text-decoration:none;transition:all 0.15s}
    .btn-nav:hover{background:rgba(255,255,255,0.08);border-color:rgba(255,255,255,0.2)}
    .btn-nav.danger{color:#fca5a5;border-color:rgba(239,68,68,0.3);background:rgba(239,68,68,0.08)}
    .btn-nav.danger:hover{background:rgba(239,68,68,0.18);border-color:rgba(239,68,68,0.5)}

    /* Alert Success Banner */
    .alert-success{background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.3);color:#6ee7b7;padding:12px 18px;border-radius:10px;margin-bottom:24px;font-size:0.88rem;font-weight:600;display:flex;align-items:center;gap:8px}

    /* KPI Metrics Grid */
    .metrics-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin-bottom:28px}
    .metric-card{background:#151622;border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:18px 20px;display:flex;flex-direction:column;gap:6px;position:relative;overflow:hidden;transition:border-color 0.2s}
    .metric-card:hover{border-color:rgba(99,102,241,0.4)}
    .metric-header{display:flex;justify-content:space-between;align-items:center}
    .metric-label{font-size:0.72rem;font-weight:700;color:#9ba1a6;text-transform:uppercase;letter-spacing:0.05em}
    .metric-icon{font-size:1.1rem;opacity:0.8}
    .metric-value{font-size:1.9rem;font-weight:800;color:#f3f4f8;letter-spacing:-0.03em}
    .metric-sub{font-size:0.75rem;color:#818cf8;font-weight:500}
    .progress-bar-bg{width:100%;height:4px;background:rgba(255,255,255,0.08);border-radius:2px;margin-top:6px;overflow:hidden}
    .progress-bar-fill{height:100%;background:linear-gradient(90deg,#6366f1,#10b981);border-radius:2px}

    /* Two-Column Dashboard Layout */
    .dashboard-layout{display:grid;grid-template-columns:1fr 340px;gap:24px;align-items:start}
    @media (max-width: 992px){.dashboard-layout{grid-template-columns:1fr}}

    /* Main Section: Active Rooms Table */
    .rooms-card{background:#151622;border:1px solid rgba(255,255,255,0.07);border-radius:14px;overflow:hidden}
    .rooms-header{padding:18px 20px;border-bottom:1px solid rgba(255,255,255,0.07);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px}
    .rooms-title{font-size:1.05rem;font-weight:700}
    .filter-tabs{display:flex;background:#0e0f18;padding:3px;border-radius:8px;border:1px solid rgba(255,255,255,0.06);gap:2px}
    .filter-tab{background:transparent;border:none;color:#9ba1a6;font-size:0.75rem;font-weight:600;padding:5px 12px;border-radius:6px;cursor:pointer;transition:all 0.15s}
    .filter-tab.active{background:#6366f1;color:#fff}
    
    .search-row{padding:12px 20px;background:rgba(0,0,0,0.15);border-bottom:1px solid rgba(255,255,255,0.05)}
    .search-input{width:100%;background:#0e0f18;border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:8px 14px;color:#f3f4f8;font-size:0.85rem;outline:none;transition:border-color 0.15s}
    .search-input:focus{border-color:#6366f1}

    .table-container{overflow-x:auto}
    table{width:100%;border-collapse:collapse;text-align:left}
    thead{background:#11121c}
    th{padding:12px 16px;font-size:0.72rem;font-weight:700;color:#9ba1a6;text-transform:uppercase;letter-spacing:0.05em;border-bottom:1px solid rgba(255,255,255,0.06)}
    td{padding:12px 16px;border-bottom:1px solid rgba(255,255,255,0.04);font-size:0.85rem}
    tr:hover td{background:rgba(255,255,255,0.02)}
    
    .room-id-cell{display:flex;align-items:center;gap:8px}
    .room-id-text{font-family:ui-monospace,SFMono-Regular,monospace;color:#e0e7ff;font-weight:600;font-size:0.82rem}
    .copy-room-id{background:transparent;border:none;cursor:pointer;font-size:0.85rem;opacity:0.6;transition:opacity 0.15s;padding:2px 4px;border-radius:4px}
    .copy-room-id:hover{opacity:1;background:rgba(255,255,255,0.08)}
    .copy-room-id.copied{color:#10b981;opacity:1;font-size:0.75rem;font-weight:700}

    /* Badges */
    .badge-pill{display:inline-flex;align-items:center;gap:5px;font-size:0.72rem;font-weight:700;padding:2px 8px;border-radius:20px;white-space:nowrap}
    .pill-public{background:rgba(14,165,233,0.12);color:#38bdf8;border:1px solid rgba(14,165,233,0.25)}
    .pill-private{background:rgba(168,85,247,0.12);color:#c084fc;border:1px solid rgba(168,85,247,0.25)}
    .pill-online{background:rgba(16,185,129,0.12);color:#34d399;border:1px solid rgba(16,185,129,0.25)}
    .dot-online{width:5px;height:5px;border-radius:50%;background:#34d399;box-shadow:0 0 5px #34d399}
    .pill-muted{background:rgba(255,255,255,0.04);color:#9ba1a6;border:1px solid rgba(255,255,255,0.08)}
    .badge-count{font-weight:700;color:#f3f4f8;background:rgba(255,255,255,0.06);padding:2px 8px;border-radius:10px;font-size:0.75rem}

    /* Action Buttons in Table */
    .btn-table-action{display:inline-block;padding:3px 8px;border-radius:6px;font-size:0.74rem;font-weight:600;text-decoration:none;transition:all 0.15s;margin:0 2px;cursor:pointer;font-family:inherit;line-height:1.3}
    .btn-enter{color:#34d399;background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.25)}
    .btn-enter:hover{background:rgba(16,185,129,0.2)}
    .btn-clear{color:#fbbf24;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.25)}
    .btn-clear:hover{background:rgba(245,158,11,0.2)}
    .btn-delete{color:#f87171;background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.25)}
    .btn-delete:hover{background:rgba(239,68,68,0.2)}

    /* Side Column Cards */
    .side-stack{display:flex;flex-direction:column;gap:20px}
    .tool-card{background:#151622;border:1px solid rgba(255,255,255,0.07);border-radius:14px;padding:20px}
    .tool-title{font-size:0.92rem;font-weight:700;margin-bottom:6px;display:flex;align-items:center;gap:8px}
    .tool-desc{font-size:0.76rem;color:#9ba1a6;line-height:1.4;margin-bottom:14px}
    
    /* Broadcast Form */
    .broadcast-textarea{width:100%;padding:10px 12px;background:#0e0f18;border:1px solid rgba(255,255,255,0.1);border-radius:8px;color:#f3f4f8;font-size:0.82rem;font-family:inherit;resize:vertical;outline:none;transition:border-color 0.15s}
    .broadcast-textarea:focus{border-color:#6366f1}
    .broadcast-row{display:flex;justify-content:space-between;align-items:center;margin-top:8px}
    .counter{font-size:0.72rem;color:#9ba1a6}
    .btn-broadcast{background:linear-gradient(135deg,#6366f1,#8b5cf6);border:none;color:#fff;font-size:0.78rem;font-weight:700;padding:7px 14px;border-radius:8px;cursor:pointer;transition:opacity 0.15s}
    .btn-broadcast:hover{opacity:0.9}

    /* Maintenance Actions */
    .quick-actions{display:flex;flex-direction:column;gap:8px}
    .btn-quick{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);color:#e2e8f0;font-size:0.78rem;font-weight:600;padding:9px;border-radius:8px;text-decoration:none;transition:all 0.15s;cursor:pointer;font-family:inherit}
    .btn-quick:hover{background:rgba(255,255,255,0.07);border-color:rgba(255,255,255,0.15)}
    .btn-quick.danger{color:#fca5a5;border-color:rgba(239,68,68,0.25);background:rgba(239,68,68,0.06)}
    .btn-quick.danger:hover{background:rgba(239,68,68,0.15);border-color:rgba(239,68,68,0.4)}

    /* Telemetry List */
    .telemetry-list{display:flex;flex-direction:column;gap:10px}
    .telemetry-item{display:flex;justify-content:space-between;align-items:center;font-size:0.76rem}
    .telemetry-label{color:#9ba1a6}
    .telemetry-val{color:#f3f4f8;font-weight:600;font-family:ui-monospace,SFMono-Regular,monospace}

    /* Footer & Auto-Refresh */
    .admin-footer{margin-top:32px;padding-top:16px;border-top:1px solid rgba(255,255,255,0.06);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;font-size:0.78rem;color:#9ba1a6}
    .refresh-ctrl{display:inline-flex;align-items:center;gap:8px}
    .btn-ghost-sm{background:transparent;border:1px solid rgba(255,255,255,0.1);color:#9ba1a6;font-size:0.72rem;padding:3px 8px;border-radius:6px;cursor:pointer;transition:all 0.15s}
    .btn-ghost-sm:hover{background:rgba(255,255,255,0.06);color:#f3f4f8}
    .btn-ghost-sm.paused{background:rgba(245,158,11,0.15);color:#fbbf24;border-color:rgba(245,158,11,0.3)}
  </style>
  <link rel="stylesheet" href="/admin.css?v=76">
</head>
<body>
  <!-- Header Bar -->
  <header class="admin-navbar">
    <div class="brand-group">
      <div class="logo-badge">S</div>
      <div>
        <div class="brand-title">
          SHARELI <span class="dev-badge">DEV ADMIN</span>
        </div>
      </div>
      <span class="live-status"><span class="live-dot"></span> SERVER ONLINE</span>
    </div>
    <div class="nav-actions">
      <a href="/" target="_blank" class="btn-nav" title="Open Public App">🌐 Public App</a>
      <a href="/admin" class="btn-nav" title="Refresh Dashboard">⟳ Refresh</a>
      <a href="/admin/logout" class="btn-nav danger" title="Sign Out">🚪 Sign Out</a>
    </div>
  </header>

  <section class="overview-heading">
    <div><p class="eyebrow">OPERATIONS / OVERVIEW</p><h1>Control center</h1><p>Monitor delivery, review reports and manage your service.</p></div>
    <div class="account-label">Signed in as ${escHtml(isAuthenticated.name)}<span>${escHtml(isAuthenticated.role)} access · Build ${BUILD_ID}</span></div>
  </section>
  <section class="deployment-strip" aria-label="Deployment status">
    <div><strong>Backend v${BUILD_ID}</strong><span>Protocol 3 · /ws · ${r2Store ? 'R2 files' : 'Memory files'}</span></div>
    <div><strong>${moderationReports.filter(r => r.status === 'open').length} open reports</strong><span>Metadata only · review required</span></div>
    <div><strong>${adminAudit.status().error ? 'Audit needs attention' : adminAudit.status().configured ? 'Audit file configured' : 'Audit in memory'}</strong><span>${adminAudit.status().configured ? 'Check persistent disk retention' : 'History resets on restart'}</span></div>
    <a class="btn-nav" href="/api/status" target="_blank" rel="noopener">Check backend status ↗</a>
  </section>
  <nav class="section-nav" aria-label="Dashboard sections"><a href="#traffic">Traffic</a><a href="#reports">Reports</a><a href="#rooms">Rooms</a><a href="#operations">Operations</a></nav>
  ${successBanner}

  <!-- 6 Metrics Cards -->
  <section class="metrics-grid">
    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">Active Users</span>
        <span class="metric-icon">👥</span>
      </div>
      <div class="metric-value">${totalUsers}</div>
      <div class="metric-sub">${userPercent}% of ${MAX_TOTAL_CONNECTIONS} limit</div>
      <div class="progress-bar-bg"><div class="progress-bar-fill" style="width:${userPercent}%"></div></div>
    </div>

    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">Active Rooms</span>
        <span class="metric-icon">🚪</span>
      </div>
      <div class="metric-value">${totalRooms}</div>
      <div class="metric-sub">${publicRoomsCount} Public · ${privateRoomsCount} Private</div>
    </div>

    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">Messages in Memory</span>
        <span class="metric-icon">💬</span>
      </div>
      <div class="metric-value">${totalMessages}</div>
      <div class="metric-sub">Temporary ephemeral storage</div>
    </div>

    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">Today's Visitors</span>
        <span class="metric-icon">📅</span>
      </div>
      <div class="metric-value">${todayVisitors}</div>
      <div class="metric-sub">Unique daily IPs (UTC reset)</div>
    </div>

    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">Server Uptime</span>
        <span class="metric-icon">⏱️</span>
      </div>
      <div class="metric-value" style="font-size:1.5rem;padding-top:4px">${uptimeStr}</div>
      <div class="metric-sub">Continuous running time</div>
    </div>

    <div class="metric-card">
      <div class="metric-header"><span class="metric-label">WebSocket traffic</span><span class="metric-icon">↗</span></div>
      <div class="metric-value">${(traffic.outboundBytes / 1024 / 1024).toFixed(1)}<span style="font-size:1rem;color:#9ba1a6"> MiB out</span></div>
      <div class="metric-sub">${(traffic.inboundBytes / 1024 / 1024).toFixed(1)} MiB in · since server start</div>
      <div class="metric-sub"><a href="/admin/metrics" style="color:#a5b4fc">Traffic breakdown</a></div>
    </div>

    <div class="metric-card">
      <div class="metric-header">
        <span class="metric-label">RAM Usage</span>
        <span class="metric-icon">⚡</span>
      </div>
      <div class="metric-value">${memMB}<span style="font-size:1rem;color:#9ba1a6">MB</span></div>
      <div class="metric-sub">Heap: ${heapUsedMB} / ${heapTotalMB} MB (${heapPercent}%)</div>
      <div class="progress-bar-bg"><div class="progress-bar-fill" style="width:${heapPercent}%"></div></div>
    </div>
  </section>

  <!-- Two Column Layout -->
  <section class="rooms-card" style="padding:20px;margin-bottom:20px">
    <h2 id="traffic" class="rooms-title">Traffic and moderation</h2>
    <p style="color:#9ba1a6;margin:10px 0">WebSocket bytes since restart; excludes HTTP and provider overhead. Compare with hosting-provider billing. Pausing sharing does not stop history downloads.</p>
    <div class="table-container"><table><thead><tr><th>Event</th><th>Outbound MiB</th><th>Share</th></tr></thead><tbody>
      ${Object.entries(traffic.byType).sort((a,b) => b[1]-a[1]).map(([type, bytes]) => `<tr><td>${escHtml(type)}</td><td>${(bytes / 1048576).toFixed(2)}</td><td>${traffic.outboundBytes ? (100 * bytes / traffic.outboundBytes).toFixed(1) : '0'}%</td></tr>`).join('') || '<tr><td colspan="3">No traffic recorded yet.</td></tr>'}
    </tbody></table></div>
    <p style="color:#9ba1a6;margin:12px 0">${traffic.throttled} throttled events · ${traffic.slowClients} slow connections closed. Private message content is not available to this dashboard.</p>
    <details><summary style="cursor:pointer">Recent admin actions (${adminActions.length})</summary>
      <p style="color:#9ba1a6;margin:10px 0">Last 100 actions. ${adminAudit.status().configured ? 'Persistence configured; stored on the operator-provided disk.' : 'In memory only; cleared on restart.'} ${adminAudit.status().error ? 'WARNING: audit file could not be read or written.' : ''} This is not a tamper-proof audit log.</p>
      <div class="table-container"><table><thead><tr><th>Time (UTC)</th><th>Account</th><th>Action</th><th>Room</th><th>Outcome</th></tr></thead><tbody>
      ${adminActions.map(entry => `<tr><td>${escHtml(entry.at)}</td><td>${escHtml(entry.actor)}</td><td>${escHtml(entry.action)}</td><td>${escHtml(entry.room || 'All rooms')}</td><td>${escHtml(entry.outcome)}</td></tr>`).join('') || '<tr><td colspan="5">No admin actions recorded.</td></tr>'}
      </tbody></table></div>
    </details>
  </section>
  <section class="rooms-card" style="padding:20px;margin-bottom:20px">
    <h2 id="reports" class="rooms-title">User reports</h2>
    <p style="color:#9ba1a6;margin:10px 0">Up to 200 reports in memory, cleared on restart. Reports contain metadata only, not evidence of message content. Review patterns before restricting a user.</p>
    <div class="table-container"><table><thead><tr><th>Time</th><th>Room / message</th><th>Reason</th><th>Status</th><th>Actions</th></tr></thead><tbody>
    ${moderationReports.map(r => `<tr><td>${escHtml(r.at)}</td><td>${escHtml(r.room)}<br>${escHtml(r.messageId)}</td><td>${escHtml(r.reason)}</td><td>${escHtml(r.status)}</td><td>${r.status === 'open' && adminAuth.can(isAuthenticated, 'resolveReport') ? ['resolveReport', 'muteReportedUser'].map(action => `<form method="POST" action="/admin/action" style="display:inline"><input type="hidden" name="csrf" value="${csrfToken}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="report" value="${escHtml(r.id)}"><button class="btn-table-action btn-clear" data-confirm="${action === 'muteReportedUser' ? 'Restrict this sender in this room for 10 minutes? Reports are unverified.' : 'Mark this report resolved?'}">${action === 'muteReportedUser' ? 'Mute 10 min' : 'Resolve'}</button></form>`).join(' ') : escHtml(r.status === 'open' ? 'Read-only access' : 'Reviewed')}</td></tr>`).join('') || '<tr><td colspan="5">No reports received.</td></tr>'}
    </tbody></table></div>
  </section>
  <main class="dashboard-layout">
    <!-- Active Rooms Table -->
    <section class="rooms-card">
      <div class="rooms-header">
        <h2 id="rooms" class="rooms-title">Active Rooms (${totalRooms})</h2>
        <div class="filter-tabs">
          <button type="button" class="filter-tab active" data-filter="all">All (${totalRooms})</button>
          <button type="button" class="filter-tab" data-filter="public">Public (${publicRoomsCount})</button>
          <button type="button" class="filter-tab" data-filter="private">Private (${privateRoomsCount})</button>
        </div>
      </div>

      <div class="search-row">
        <input type="text" id="room-search" class="search-input" placeholder="🔍 Search room by ID or status..." />
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>Room ID</th>
              <th>Type</th>
              <th style="text-align:center">Connected</th>
              <th style="text-align:center">Messages</th>
              <th style="text-align:center">Created</th>
              <th style="text-align:center">Actions</th>
            </tr>
          </thead>
          <tbody id="rooms-tbody">
            ${totalRooms === 0 ? `<tr><td colspan="6" style="text-align:center;padding:32px;color:#9ba1a6">No active rooms right now.</td></tr>` : roomRows}
            <tr id="no-search-results" style="display:none"><td colspan="6" style="text-align:center;padding:24px;color:#9ba1a6">No rooms matching your search.</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- Side Tools & Telemetry -->
    <aside id="operations" class="side-stack">
      <!-- Broadcast Tool -->
      <div class="tool-card" ${adminAuth.can(isAuthenticated, 'broadcast') ? '' : 'hidden'}>
        <div class="tool-title">📢 Global Announcement</div>
        <p class="tool-desc">Broadcast an instant popup toast notification to every user currently online in all rooms.</p>
        <form method="POST" action="/admin/action">
          <input type="hidden" name="csrf" value="${csrfToken}">
          <input type="hidden" name="action" value="broadcast">
          <textarea id="broadcast-msg" name="message" class="broadcast-textarea" placeholder="Type announcement message..." rows="3" maxlength="300" required></textarea>
          <div class="broadcast-row">
            <span id="broadcast-counter" class="counter">0/300</span>
            <button type="submit" class="btn-broadcast">Broadcast</button>
          </div>
        </form>
      </div>

      <!-- Quick Maintenance Actions -->
      <div class="tool-card" ${adminAuth.can(isAuthenticated, 'pruneRooms') ? '' : 'hidden'}>
        <div class="tool-title">⚡ Quick Server Actions</div>
        <p class="tool-desc">Execute immediate room cleanup or maintenance routines.</p>
        <div class="quick-actions">
          <form method="POST" action="/admin/action">
            <input type="hidden" name="csrf" value="${csrfToken}">
            <input type="hidden" name="action" value="pruneRooms">
            <button type="submit" data-confirm="Prune all inactive empty rooms with 0 users?" class="btn-quick">✂️ Prune Empty Rooms</button>
          </form>
          <form method="POST" action="/admin/action">
            <input type="hidden" name="csrf" value="${csrfToken}">
            <input type="hidden" name="action" value="clearChat">
            <input type="hidden" name="room" value="public">
            <button type="submit" data-confirm="Clear all messages in the public room?" class="btn-quick danger">🧹 Clear Public Chat</button>
          </form>
        </div>
      </div>

      <!-- Telemetry & Security -->
      <div class="tool-card">
        <div class="tool-title">🛡️ Security & Telemetry</div>
        <div class="telemetry-list">
          <div class="telemetry-item">
            <span class="telemetry-label">Anti-Spam Threshold</span>
            <span class="telemetry-val">12 msg / 10s</span>
          </div>
          <div class="telemetry-item">
            <span class="telemetry-label">File Rate Limit</span>
            <span class="telemetry-val">15 file / 30s</span>
          </div>
          <div class="telemetry-item">
            <span class="telemetry-label">Buffer Flood Cap</span>
            <span class="telemetry-val">15MB (Anti-OOM)</span>
          </div>
          <div class="telemetry-item">
            <span class="telemetry-label">Active muted identities</span>
            <span class="telemetry-val" style="color:${activeMutes > 0 ? '#f59e0b' : '#34d399'}">${activeMutes}</span>
          </div>
          <div class="telemetry-item">
            <span class="telemetry-label">Failed Admin Logins</span>
            <span class="telemetry-val" style="color:${failedLogins > 0 ? '#ef4444' : '#34d399'}">${failedLogins}</span>
          </div>
          <div class="telemetry-item">
            <span class="telemetry-label">Runtime Environment</span>
            <span class="telemetry-val">Node ${process.version}</span>
          </div>
        </div>
      </div>
    </aside>
  </main>

  <!-- Footer / Auto-Refresh Indicator -->
  <footer class="admin-footer">
    <div>Shareli Control Center · Private message contents are not accessible</div>
    <div class="refresh-ctrl">
      Auto-refreshing in <strong id="refresh-timer">30s</strong>
      <button type="button" id="pause-refresh-btn" class="btn-ghost-sm">⏸ Pause</button>
      <a href="/admin" class="btn-ghost-sm" style="text-decoration:none">⟳ Refresh Now</a>
    </div>
  </footer>

  <script src="/admin.js?v=76" defer></script>
</body>
</html>`;

    res.writeHead(200, { 'Content-Type': mimeTypes['.html'], ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  let safePath;
  try {
    safePath = path.normalize(decodeURIComponent(requestedPath)).replace(/^(\.\.[/\\])+/, "");
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end("Bad Request");
    return;
  }
  let filePath = path.join(PUBLIC_DIR, safePath);

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end("Forbidden");
    return;
  }

  // Resolve clean URLs and directory routes (e.g. /blog -> /blog.html, /about -> /about.html, /blog/slug -> /blog/slug.html)
  const cleanPath = filePath.replace(/[/\\]+$/, "");
  if (!fs.existsSync(filePath)) {
    if (fs.existsSync(cleanPath + ".html")) {
      filePath = cleanPath + ".html";
    }
  } else {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        if (fs.existsSync(cleanPath + ".html")) {
          filePath = cleanPath + ".html";
        } else if (fs.existsSync(path.join(filePath, "index.html"))) {
          filePath = path.join(filePath, "index.html");
        }
      }
    } catch {}
  }

  // Re-validate after path rewriting
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Not found");
      return;
    }

    const ext = path.extname(filePath);
    const contentType = mimeTypes[ext] || "application/octet-stream";
    const version = parseRequestUrl(req)?.searchParams.get('v');
    const cacheHeaders = process.env.NODE_ENV === 'development'
      ? { 'Cache-Control': 'no-store' }
      : getCacheHeaders(filePath, version);
    const etag = '"' + crypto.createHash('sha256').update(content).digest('hex').slice(0, 24) + '"';
    cacheHeaders.ETag = etag;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...cacheHeaders, Vary: 'Accept-Encoding' }); res.end(); return;
    }

    // Check if client accepts Gzip and file type is compressible
    const acceptEncoding = req.headers['accept-encoding'] || '';
    const clientAcceptsGzip = acceptEncoding.includes('gzip');
    const isCompressible = COMPRESSIBLE_EXTENSIONS.has(ext);

    if (clientAcceptsGzip && isCompressible) {
      // Check in-memory cache first (compress once, serve many times)
      const cached = gzipCache.get(filePath);
      if (cached && cached.etag === etag) {
        // Serve from cache — zero CPU cost
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          ...SECURITY_HEADERS,
          ...cacheHeaders
        });
        res.end(cached.data);
        return;
      }

      // Compress and store in cache for future requests
      zlib.gzip(content, { level: 6 }, (gzipErr, compressed) => {
        if (gzipErr) {
          // Gzip failed — fall back to uncompressed (never break the response)
          res.writeHead(200, { 'Content-Type': contentType, 'Vary': 'Accept-Encoding', ...SECURITY_HEADERS, ...cacheHeaders });
          res.end(content);
          return;
        }

        // Store in cache for instant serving on next request
        gzipCache.set(filePath, { data: compressed, etag });

        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          ...SECURITY_HEADERS,
          ...cacheHeaders
        });
        res.end(compressed);
      });
      return;
    }

    // Client doesn't accept Gzip OR file is binary (images) — serve uncompressed
    res.writeHead(200, { 'Content-Type': contentType, 'Vary': 'Accept-Encoding', ...SECURITY_HEADERS, ...cacheHeaders });
    res.end(content);
  });
}

const server = http.createServer(serveFile);

server.on("upgrade", (req, socket) => {
  if (!req.headers.upgrade || req.headers.upgrade.toLowerCase() !== "websocket" || !req.headers["sec-websocket-key"]) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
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
      const originHost = new URL(originHeader).host.toLowerCase().replace(/:(80|443)$/, '');
      const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase().replace(/:(80|443)$/, '');
      if (rawHost && originHost !== rawHost) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
  }

  const requestUrl = parseRequestUrl(req);
  if (!requestUrl) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return;
  }

  // Connection limits
  const clientIp = getRequestIp(req);
  if (!consumeIngress(`connections:${clientIp}`, 1, 300)) {
    socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    return;
  }
  trackVisitor(clientIp);
  if (clients.size >= MAX_TOTAL_CONNECTIONS) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return;
  }

  // Whitelist internal/private IPs from per-IP limits (Render proxy router, localhost, 10.x, etc.)
  const isPrivateOrProxy = isTrustedProxyAddress(clientIp);

  if (!isPrivateOrProxy) {
    const ipCount = Array.from(clients.values()).filter(c => c.ip === clientIp).length;
    if (ipCount >= MAX_CONNECTIONS_PER_IP) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      return;
    }
  }

  const protocolVersion = requestUrl.searchParams.get('protocol') === '3' ? 3 : requestUrl.searchParams.get('protocol') === '2' ? 2 : 1;
  let verifiedIdentity = signedSessionId(req);
  let sessionCookie = null;
  // RFC 6455 permits Set-Cookie in the opening handshake. Opt-in keeps older
  // protocol-3 clients compatible, without a separate HTTP bootstrap round trip.
  if (protocolVersion >= 3 && !verifiedIdentity && requestUrl.searchParams.get('bootstrap') === '1') {
    if (req.headers['sec-fetch-site'] === 'cross-site') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const issued = issueSession(req);
    if (!issued) { socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return; }
    verifiedIdentity = issued.id;
    sessionCookie = issued.cookie;
  }
  if (protocolVersion >= 3 && !verifiedIdentity) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }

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
      ...(sessionCookie ? [`Set-Cookie: ${sessionCookie}`] : []),
      "",
      ""
    ].join("\r\n")
  );

  const providedAdminToken = requestUrl.searchParams.get("adminToken");
  const providedAuth = requestUrl.searchParams.get("auth");
  const room = getRoom(requestUrl.searchParams.get("room"), providedAdminToken, providedAuth);
  const connectionId = crypto.randomUUID();
  const sessionId = requestUrl.searchParams.get("sessionId");
  const rawTabId = requestUrl.searchParams.get("tabId");
  const tabId = rawTabId ? String(rawTabId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : "";
  const id = verifiedIdentity || (sessionId ? crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 16) : crypto.randomUUID());

  // Authentication check for private room:
  // If private room has an authHash, client MUST provide matching auth token (with brute-force protection).
  let isAuthenticated = true;
  let authRateLimited = false;
  if (room.id !== 'public' && room.authHash) {
    const authKey = `${clientIp}:${room.id}`;
    const authAttempt = roomAuthFailedAttempts.get(authKey);
    if (authAttempt && authAttempt.count >= ROOM_AUTH_MAX_FAILED && (Date.now() - authAttempt.lastAttempt) < ROOM_AUTH_LOCKOUT_MS) {
      isAuthenticated = false;
      authRateLimited = true;
    } else {
      isAuthenticated = !!(providedAuth && safeCompare(room.authHash, providedAuth));
      if (!isAuthenticated && providedAuth) {
        const prev = authAttempt && (Date.now() - authAttempt.lastAttempt) < ROOM_AUTH_LOCKOUT_MS ? authAttempt : { count: 0 };
        roomAuthFailedAttempts.set(authKey, { count: prev.count + 1, lastAttempt: Date.now() });
      } else if (isAuthenticated) {
        roomAuthFailedAttempts.delete(authKey);
      }
    }
  }

  // Close and cleanup existing stale connection from this same tab/instance (e.g. WiFi <-> Cellular switch),
  // while allowing distinct browser tabs with different tabIds to stay connected concurrently.
  let inheritedColor = null;
  if (sessionId && isAuthenticated) {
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
    isAuthenticated,
    name: `Guest ${String(clients.size + 1).padStart(2, "0")}`,
    color: inheritedColor || `hsl(${Math.floor(Math.random() * 360)} 70% 45%)`,
    messageBuffer: [],
    messageBufferBytes: 0,
    // Anti-spam tracking
    spamTextTimestamps: [],   // Text message send times (10s window)
    spamFileTimestamps: [],   // File message send times (30s window)
    spamWarnings: 0,          // Strike counter: 0 → warning, 1 → mute
    muteCount: 0,             // How many times muted (for escalation: 1st=60s, 2nd+=120s)
    mutedUntil: 0,            // Timestamp when mute expires
    isAdmin,
    isRoomAdmin,
    devToken,
    isDevAdmin
  };

  if (!isAuthenticated) {
    socket.on("error", () => {});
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

  const abuse = getAbuseState(`${room.id}:${client.id}`);
  if (!abuse) { socket.destroy(); return; }
  client.abuse = abuse;
  for (const field of ['spamTextTimestamps', 'spamFileTimestamps', 'spamWarnings', 'muteCount', 'mutedUntil', 'typingTimestamps', 'metaTimestamps', 'pinTimestamps', 'seenTimestamps']) {
    Object.defineProperty(client, field, { get: () => abuse[field], set: value => { abuse[field] = value; abuse.lastActiveAt = Date.now(); } });
  }
  if (!rooms.has(room.id)) rooms.set(room.id, room);
  clients.set(connectionId, client);
  if (!roomConnections.has(room.id)) roomConnections.set(room.id, new Set());
  roomConnections.get(room.id).add(client);

  sendJson(socket, {
    type: "hello",
    protocolVersion: client.protocolVersion,
    buildId: BUILD_ID,
    directFiles: r2Store ? { origin: r2Store.origin } : null,
    mutedUntil: client.mutedUntil,
    clientId: id,
    roomId: room.id,
    name: client.name,
    drafts: activeTypingDrafts(room),
    pinnedMessageIds: room.pinnedMessageIds || [],
    pinnedMessageId: (room.pinnedMessageIds && room.pinnedMessageIds[0]) || room.pinnedMessageId || null,
    serverTime: Date.now(),
    isAdmin: client.isAdmin,
    isDevAdmin: client.isDevAdmin,
    hasAdmin: !!room.adminToken
  });

  client.directFiles = requestUrl.searchParams.get('files') === 'r2-v1';
  const historyMsgs = client.protocolVersion >= 2 ? [] : room.messages.filter(m => !m.expiresAt || m.expiresAt > Date.now());
  historyMsgs.forEach(msg => { void sendStoredMessage(client, 'history', msg); });
  room.lastActiveAt = Date.now();
  broadcastPresence(room.id);

  let pendingChunks = [];
  let pendingBytes = 0;

  socket.on("data", (chunk) => {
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

        if (parsed.frame.type === "ping") {
          sendWsControlFrame(socket, 10, parsed.frame.payload);
          continue;
        }

        if (parsed.frame.type === "data") {
          client.messageBufferBytes += parsed.frame.payload.length;
          if (client.messageBufferBytes > MAX_WS_BUFFER_BYTES) {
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
              if (data?.type === 'prepareUpload' || (data?.type === 'create' && data.uploadToken)) void handleRemoteUpload(client, data);
              else handleClientAction(client, data);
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
  });

  socket.on("close", () => {
    cleanupClient(connectionId, client, room);
  });

  socket.on("error", () => {
    cleanupClient(connectionId, client, room);
  });
});

let lastR2Sweep = 0;
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  if (r2Store && now - lastR2Sweep >= 5000) {
    lastR2Sweep = now;
    const liveKeys = new Set([...rooms.values()].flatMap(room => room.messages.filter(m => m.object && m.expiresAt > now).map(m => m.object.key)));
    void r2Store.sweep(liveKeys);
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

  // Prune any dead/destroyed sockets from memory
  for (const [clientId, c] of clients.entries()) {
    if (c.socket.destroyed || !c.socket.writable) {
      cleanupClient(clientId, c, rooms.get(c.roomId));
    }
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
      } else {
        // Private rooms → delete only after grace period expires
        const idleMs = now - (room.lastActiveAt || room.createdAt);
        if (idleMs >= PRIVATE_ROOM_GRACE_MS) {
          rooms.delete(room.id);
        }
      }
    }
  }
}, 1000);

function shutdownGracefully(signal) {
  clearInterval(cleanupInterval);
  for (const c of clients.values()) {
    try {
      sendWsControlFrame(c.socket, 8);
      c.socket.end();
      c.socket.destroy();
    } catch {}
  }
  clients.clear();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => shutdownGracefully("SIGTERM"));
process.on("SIGINT", () => shutdownGracefully("SIGINT"));

server.listen(PORT, HOST, () => {
  console.log(`Share Text Live is running on port ${PORT}`);
});
