// Zero-dependency RESP2 client for Valkey/Redis (commands + dedicated Pub/Sub).
const net = require('node:net');
const tls = require('node:tls');

function encodeCommand(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`), buf, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

/** Incrementally decodes binary-safe RESP2 values from a growing Buffer. */
class RespParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const values = [];
    while (this.buf.length > 0) {
      const parsed = this.readAt(0);
      if (!parsed) break;
      this.buf = this.buf.subarray(parsed.next);
      values.push(parsed.value);
    }
    return values;
  }
  readLine(offset) {
    const idx = this.buf.indexOf('\r\n', offset);
    if (idx === -1) return null;
    return { text: this.buf.subarray(offset, idx).toString('utf8'), next: idx + 2 };
  }
  readAt(offset) {
    if (offset >= this.buf.length) return null;
    const prefix = this.buf[offset];
    if (prefix === 43 || prefix === 45 || prefix === 58) { // '+', '-', ':'
      const line = this.readLine(offset + 1);
      if (!line) return null;
      if (prefix === 45) return { value: { __respError: line.text }, next: line.next };
      if (prefix === 58) return { value: Number(line.text), next: line.next };
      return { value: line.text, next: line.next };
    }
    if (prefix === 36) { // '$'
      const line = this.readLine(offset + 1);
      if (!line) return null;
      const len = Number(line.text);
      if (len < 0) return { value: null, next: line.next };
      const end = line.next + len;
      if (this.buf.length < end + 2) return null;
      return { value: this.buf.subarray(line.next, end).toString('utf8'), next: end + 2 };
    }
    if (prefix === 42) { // '*'
      const line = this.readLine(offset + 1);
      if (!line) return null;
      const count = Number(line.text);
      if (count < 0) return { value: null, next: line.next };
      let cursor = line.next;
      const items = [];
      for (let i = 0; i < count; i++) {
        const item = this.readAt(cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.next;
      }
      return { value: items, next: cursor };
    }
    throw new Error(`Unsupported RESP2 prefix byte: ${prefix}`);
  }
}

function parseRedisUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (!['redis:', 'rediss:', 'valkey:', 'valkeys:'].includes(url.protocol)) {
    throw new Error('Cluster URL must use redis://, rediss://, valkey://, or valkeys://');
  }
  const useTls = url.protocol === 'rediss:' || url.protocol === 'valkeys:';
  const port = Number(url.port || (useTls ? 6380 : 6379));
  const dbMatch = (url.pathname || '').match(/^\/(\d+)$/);
  return {
    host: url.hostname,
    port,
    useTls,
    username: url.username ? decodeURIComponent(url.username) : '',
    password: url.password ? decodeURIComponent(url.password) : '',
    db: dbMatch ? Number(dbMatch[1]) : 0
  };
}

class RespConnection {
  constructor(cfg, { onPush = null, onReady = null, commandTimeoutMs = 12000, connectTimeoutMs = 15000 } = {}) {
    Object.assign(this, { cfg, onPush, onReady, commandTimeoutMs, connectTimeoutMs });
    this.connection = null;
    this.closed = false;
    this.ready = false;
    this.reconnectDelay = 250;
    this.reconnectTimer = null;
    this.connectPromise = null;
  }

  connect() {
    if (this.closed) return Promise.reject(new Error('Connection closed'));
    if (this.ready) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    const socket = this.cfg.useTls
      ? tls.connect({ host: this.cfg.host, port: this.cfg.port, servername: net.isIP(this.cfg.host) ? undefined : this.cfg.host })
      : net.createConnection({ host: this.cfg.host, port: this.cfg.port });
    const conn = { socket, parser: new RespParser(), pending: [], failed: false, headTimer: null };
    this.connection = conn;
    this.connectPromise = new Promise((resolve, reject) => {
      conn.rejectConnect = reject;
      conn.timer = setTimeout(() => this.drop(conn, new Error('Valkey/Redis connection timeout')), this.connectTimeoutMs);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15000);
      socket.once(this.cfg.useTls ? 'secureConnect' : 'connect', async () => {
        try {
          if (this.cfg.password) {
            await this.rawSend(this.cfg.username
              ? ['AUTH', this.cfg.username, this.cfg.password]
              : ['AUTH', this.cfg.password], this.connectTimeoutMs);
          }
          if (this.cfg.db > 0) await this.rawSend(['SELECT', String(this.cfg.db)], this.connectTimeoutMs);
          if (this.onReady) await this.onReady(this);
          if (conn.failed || this.connection !== conn || this.closed) return;
          clearTimeout(conn.timer);
          this.ready = true;
          this.reconnectDelay = 250;
          this.connectPromise = null;
          resolve();
        } catch (error) { this.drop(conn, error); }
      });
      socket.on('data', chunk => {
        if (conn.failed || this.connection !== conn) return;
        try {
          let shifted = 0;
          for (const value of conn.parser.push(chunk)) {
            if (this.onPush && Array.isArray(value) && value[0] === 'message') {
              this.onPush(value[1], value[2]);
              continue;
            }
            const job = conn.pending.shift();
            if (!job) continue;
            shifted++;
            if (value && typeof value === 'object' && value.__respError) job.reject(new Error(value.__respError));
            else job.resolve(value);
          }
          if (conn.pending.length === 0) {
            clearTimeout(conn.headTimer);
            conn.headTimer = null;
          } else if (shifted > 0 || conn.parser.buf.length > 0) {
            this.armHeadTimer(conn);
          }
        } catch (error) { this.drop(conn, error); }
      });
      socket.on('error', () => this.drop(conn, new Error('Valkey/Redis connection lost')));
      socket.on('close', () => this.drop(conn, new Error('Valkey/Redis connection lost')));
    });
    return this.connectPromise;
  }

  armHeadTimer(conn) {
    clearTimeout(conn.headTimer);
    conn.headTimer = null;
    if (!conn || conn.failed || conn.pending.length === 0) return;
    const head = conn.pending[0];
    conn.headTimer = setTimeout(() => {
      this.drop(conn, new Error(`Valkey/Redis command timeout: ${head.cmd}`));
    }, head.timeoutMs);
  }

  drop(conn, error) {
    if (!conn || conn.failed) return;
    conn.failed = true;
    clearTimeout(conn.timer);
    clearTimeout(conn.headTimer);
    conn.headTimer = null;
    // Fail the entire FIFO: RESP2 has no IDs to match a late reply after timeout.
    for (const job of conn.pending.splice(0)) {
      job.reject(error);
    }
    conn.rejectConnect?.(error);
    conn.socket.destroy();
    // An old socket's close event must never reset a replacement connection.
    if (this.connection === conn) {
      this.connection = null;
      this.ready = false;
      this.connectPromise = null;
      if (!this.closed) this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(5000, this.reconnectDelay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref();
  }

  rawSendBatch(commands, timeoutMs = this.commandTimeoutMs) {
    if (!Array.isArray(commands) || commands.length === 0) return Promise.resolve([]);
    const conn = this.connection;
    if (this.closed || !conn || conn.failed || conn.socket.destroyed || !conn.socket.writable) {
      return Promise.reject(new Error('Valkey/Redis socket unavailable'));
    }
    const wasEmpty = conn.pending.length === 0;
    const encoded = [];
    const promises = commands.map(args => {
      encoded.push(encodeCommand(args));
      return new Promise((resolve, reject) => {
        conn.pending.push({ resolve, reject, cmd: args[0], timeoutMs });
      });
    });
    if (wasEmpty) this.armHeadTimer(conn);
    try { conn.socket.write(encoded.length === 1 ? encoded[0] : Buffer.concat(encoded)); }
    catch (error) { this.drop(conn, error); }
    return Promise.all(promises);
  }

  rawSend(args, timeoutMs = this.commandTimeoutMs) {
    return this.rawSendBatch([args], timeoutMs).then(results => results[0]);
  }

  async pipeline(commands) {
    if (!Array.isArray(commands) || commands.length === 0) return [];
    if (!this.ready) await this.connect();
    return this.rawSendBatch(commands);
  }

  async command(args) {
    if (!this.ready) await this.connect();
    return this.rawSend(args);
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.drop(this.connection, new Error('Connection closed'));
  }
}

function createRespClient(url, options = {}) {
  const cfg = parseRedisUrl(url);
  const subscriptions = new Map();
  const activeChannels = new Set();
  const cmd = new RespConnection(cfg, options);
  const sub = new RespConnection(cfg, {
    ...options,
    onPush: (channel, message) => {
      const handlers = subscriptions.get(channel);
      if (!handlers) return;
      for (const fn of handlers) {
        try { fn(message); } catch {}
      }
    },
    onReady: async conn => {
      activeChannels.clear();
      for (const channel of subscriptions.keys()) {
        await conn.rawSend(['SUBSCRIBE', channel], 5000);
        activeChannels.add(channel);
      }
    }
  });

  // Start background connection eagerly without blocking HTTP boot.
  cmd.connect().catch(() => cmd.scheduleReconnect());

  const cmdKeepalive = setInterval(() => {
    if (cmd.ready && cmd.connection && !cmd.connection.failed && cmd.connection.pending.length === 0) {
      cmd.rawSend(['PING'], 3000).catch(() => {});
    }
  }, 45000);
  cmdKeepalive.unref();

  const subKeepalive = setInterval(() => {
    if (sub.ready && subscriptions.size > 0) {
      sub.rawSend(['PING'], 5000).catch(() => {});
    }
  }, 30000);
  subKeepalive.unref();

  return {
    isReady: () => cmd.ready,
    command: (...args) => cmd.command(args),
    pipeline: commands => cmd.pipeline(commands),
    async hgetall(key) {
      const flat = await cmd.command(['HGETALL', key]);
      const out = Object.create(null);
      if (!Array.isArray(flat)) return out;
      for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]] = flat[i + 1];
      return out;
    },
    async subscribe(channel, handler) {
      let set = subscriptions.get(channel);
      if (!set) { set = new Set(); subscriptions.set(channel, set); }
      set.add(handler);
      try {
        if (!sub.ready) await sub.connect();
        if (!activeChannels.has(channel)) {
          await sub.rawSend(['SUBSCRIBE', channel], 5000);
          activeChannels.add(channel);
        }
      } catch {
        activeChannels.delete(channel);
        sub.scheduleReconnect();
      }
      return () => {
        set.delete(handler);
        if (set.size === 0) {
          subscriptions.delete(channel);
          activeChannels.delete(channel);
          if (sub.ready) sub.rawSend(['UNSUBSCRIBE', channel], 5000).catch(() => {});
        }
      };
    },
    close() {
      clearInterval(cmdKeepalive);
      clearInterval(subKeepalive);
      cmd.close();
      sub.close();
    }
  };
}

module.exports = { createRespClient, parseRedisUrl, RespParser, encodeCommand };
