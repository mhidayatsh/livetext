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
  constructor(cfg, { onPush = null, onReady = null } = {}) {
    this.cfg = cfg;
    this.onPush = onPush;
    this.onReady = onReady;
    this.socket = null;
    this.parser = new RespParser();
    this.pending = [];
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
    this.connectPromise = new Promise((resolve, reject) => {
      const sock = this.cfg.useTls
        ? tls.connect({ host: this.cfg.host, port: this.cfg.port, servername: this.cfg.host })
        : net.createConnection({ host: this.cfg.host, port: this.cfg.port });
      this.socket = sock;
      this.parser = new RespParser();
      let settled = false;

      const failPending = err => {
        while (this.pending.length) {
          const job = this.pending.shift();
          clearTimeout(job.timer);
          job.reject(err);
        }
      };

      sock.setKeepAlive(true, 15000);
      sock.once(this.cfg.useTls ? 'secureConnect' : 'connect', async () => {
        try {
          if (this.cfg.password) {
            if (this.cfg.username) await this.rawSend(['AUTH', this.cfg.username, this.cfg.password], 12000);
            else await this.rawSend(['AUTH', this.cfg.password], 12000);
          }
          if (this.cfg.db > 0) await this.rawSend(['SELECT', String(this.cfg.db)], 12000);
          this.ready = true;
          this.reconnectDelay = 250;
          if (this.onReady) await this.onReady(this);
          this.connectPromise = null;
          settled = true;
          resolve();
        } catch (err) {
          this.ready = false;
          this.connectPromise = null;
          try { sock.destroy(); } catch {}
          if (!settled) { settled = true; reject(err); }
        }
      });

      sock.on('data', chunk => {
        let values;
        try { values = this.parser.push(chunk); }
        catch (err) {
          failPending(err);
          try { sock.destroy(); } catch {}
          return;
        }
        for (const val of values) {
          if (this.onPush && Array.isArray(val) && val[0] === 'message') {
            this.onPush(val[1], val[2]);
            continue;
          }
          const job = this.pending.shift();
          if (job) {
            clearTimeout(job.timer);
            if (val && typeof val === 'object' && val.__respError) job.reject(new Error(val.__respError));
            else job.resolve(val);
          }
        }
      });

      const onDrop = () => {
        const wasReady = this.ready;
        this.ready = false;
        this.connectPromise = null;
        failPending(new Error('Valkey/Redis connection lost'));
        if (!settled) { settled = true; reject(new Error('Valkey/Redis connection failed')); }
        if (!this.closed && (wasReady || !this.reconnectTimer)) this.scheduleReconnect();
      };
      sock.on('error', () => {});
      sock.on('close', onDrop);
    });
    return this.connectPromise;
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(5000, this.reconnectDelay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => { if (!this.closed) this.scheduleReconnect(); });
    }, delay);
    this.reconnectTimer.unref();
  }

  rawSend(args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed || !this.socket.writable) {
        reject(new Error('Valkey/Redis socket unavailable'));
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex(j => j.timer === timer);
        if (idx !== -1) this.pending.splice(idx, 1);
        reject(new Error(`Valkey/Redis command timeout: ${args[0]}`));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      this.socket.write(encodeCommand(args));
    });
  }

  async command(args, timeoutMs = 5000) {
    if (!this.ready) await this.connect();
    return this.rawSend(args, timeoutMs);
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    while (this.pending.length) {
      const job = this.pending.shift();
      clearTimeout(job.timer);
      job.reject(new Error('Connection closed'));
    }
    try { this.socket?.destroy(); } catch {}
  }
}

function createRespClient(url) {
  const cfg = parseRedisUrl(url);
  const subscriptions = new Map();
  const activeChannels = new Set();
  const cmd = new RespConnection(cfg);
  const sub = new RespConnection(cfg, {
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

  const subKeepalive = setInterval(() => {
    if (sub.ready && subscriptions.size > 0) {
      sub.rawSend(['PING'], 5000).catch(() => { try { sub.socket?.destroy(); } catch {} });
    }
  }, 30000);
  subKeepalive.unref();

  return {
    isReady: () => cmd.ready,
    command: (...args) => cmd.command(args),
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
      clearInterval(subKeepalive);
      cmd.close();
      sub.close();
    }
  };
}

module.exports = { createRespClient, parseRedisUrl, RespParser, encodeCommand };
