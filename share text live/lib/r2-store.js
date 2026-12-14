const crypto = require('node:crypto');
const { AwsClient } = require('aws4fetch');
const MAX_BYTES = 8 * 1024 * 1024; // Includes the encrypted JSON/data-URL envelope of a 5 MiB file.
const TICKET_MS = 120000;

/** Normalize and validate an R2 setting without leaking its value on failure. */
function readR2Setting(env, key) {
  const raw = env[key];
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")) || /[\s\r\n]/.test(trimmed)) {
    throw new Error(`Invalid R2 configuration for ${key}: remove surrounding quotes or internal whitespace.`);
  }
  return trimmed;
}

function createR2Store(env = process.env, options = {}) {
  if (env.ATTACHMENT_STORAGE !== 'r2') return null;
  const accountId = readR2Setting(env, 'R2_ACCOUNT_ID');
  const bucket = readR2Setting(env, 'R2_BUCKET');
  const accessKeyId = readR2Setting(env, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = readR2Setting(env, 'R2_SECRET_ACCESS_KEY');
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) throw new Error('R2 mode requires all R2 configuration variables.');
  if (!/^[a-f0-9]{32}$/.test(accountId) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Invalid R2 account or bucket.');
  const origin = `https://${accountId}.r2.cloudflarestorage.com`;
  const signer = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
  const fetcher = options.fetch || fetch;
  const now = options.now || Date.now;
  const cluster = options.cluster || null;
  const records = new Map();
  const stats = { uploadedBytes: 0, issuedDownloadBytes: 0, deleted: 0, cleanupErrors: 0 };
  let sweeping = false;
  let sweepFailures = 0;
  let nextSweepAt = 0;
  async function presign(method, key, seconds, headers = {}) {
    const url = new URL(`/${bucket}/${key}`, origin);
    url.searchParams.set('X-Amz-Expires', String(seconds));
    const request = await signer.sign(url, { method, headers, aws: { signQuery: true, allHeaders: true } });
    return request.url;
  }
  async function request(method, key) {
    const url = await presign(method, key, 60);
    return fetcher(url, { method, redirect: 'error', signal: AbortSignal.timeout(15000) });
  }
  function assertTicketOwner(record, owner, room) {
    if (!record || record.owner !== owner || record.room !== room || record.expiresAt <= now()) throw new Error('Upload expired. Please retry sending.');
    return record;
  }
  return {
    origin,
    stats,
    async prepare(owner, room, bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 28 || bytes > MAX_BYTES) throw new Error('Encrypted file exceeds the upload limit.');
      const token = crypto.randomUUID();
      const key = `shareli/${crypto.randomUUID()}`; // Never a filename, room ID or user-supplied path.
      const record = { token, key, owner, room, bytes, expiresAt: now() + TICKET_MS, uploadUntil: now() + TICKET_MS, committed: false };
      if (cluster) {
        const ttlSec = Math.ceil(TICKET_MS / 1000) + 20;
        if (cluster.prepareR2Ticket) {
          const ok = await cluster.prepareR2Ticket(record, ttlSec, 1000);
          if (!ok) throw new Error('Upload capacity reached. Please retry shortly.');
        } else {
          const trackedCount = cluster.countR2Objects ? await cluster.countR2Objects() : (await cluster.listR2Objects()).length;
          if (trackedCount >= 1000) throw new Error('Upload capacity reached. Please retry shortly.');
          await cluster.putR2Ticket(token, record, ttlSec);
        }
      } else {
        const entries = [...records.values()];
        if (entries.length >= 1000 || entries.reduce((sum, r) => sum + r.bytes, 0) + bytes > 512 * 1024 * 1024 ||
            entries.filter(r => r.owner === owner && !r.committed).length >= 4) throw new Error('Upload capacity reached. Please retry shortly.');
        records.set(token, record);
      }
      try {
        const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes), 'If-None-Match': '*' };
        const url = await presign('PUT', key, TICKET_MS / 1000, headers);
        // Browsers set Content-Length from the byte array; scripts cannot set it.
        return { token, url, headers: { 'Content-Type': headers['Content-Type'], 'If-None-Match': '*' } };
      } catch (error) {
        if (cluster) {
          await cluster.deleteR2Ticket(token).catch(() => {});
          await cluster.deleteR2ObjectRecord(key).catch(() => {});
        } else records.delete(token);
        throw error;
      }
    },
    async verify(token, owner, room, verifyOptions = {}) {
      if (cluster) {
        let record;
        if (cluster.claimR2Verify) {
          const claimed = await cluster.claimR2Verify(token, owner, room, 15000, now());
          if (claimed.status === 'busy') throw new Error('This upload is already being processed.');
          if (claimed.status !== 'ok') throw new Error('Upload expired. Please retry sending.');
          record = claimed.record;
        } else {
          record = assertTicketOwner(await cluster.getR2Ticket(token), owner, room);
          if (record.committed) throw new Error('This upload is already being processed.');
          const locked = await cluster.acquireR2VerifyLock(token);
          if (!locked) throw new Error('This upload is already being processed.');
        }
        let succeeded = false;
        try {
          const response = await request('HEAD', record.key);
          if (!response.ok || Number(response.headers.get('content-length')) !== record.bytes) throw new Error('Upload could not be verified. Please retry.');
          if (record.expiresAt <= now()) throw new Error('Upload expired. Please retry sending.');
          succeeded = true;
          return record;
        } finally {
          if (!succeeded || !verifyOptions.keepVerifyLock) await cluster.releaseR2VerifyLock(token);
        }
      }
      const record = assertTicketOwner(records.get(token), owner, room);
      if (record.committed || record.verifying) throw new Error('This upload is already being processed.');
      record.verifying = true;
      try {
        const response = await request('HEAD', record.key);
        if (!response.ok || Number(response.headers.get('content-length')) !== record.bytes) throw new Error('Upload could not be verified. Please retry.');
        assertTicketOwner(records.get(token), owner, room); // Recheck after the network wait.
        return record;
      } finally { record.verifying = false; }
    },
    releaseVerify(token) {
      if (cluster && token) return cluster.releaseR2VerifyLock(token);
    },
    commit(record, expiresAt) {
      if (record.committed) throw new Error('Upload already used.');
      record.committed = true;
      record.expiresAt = expiresAt;
      stats.uploadedBytes += record.bytes;
      if (cluster) return Promise.all([cluster.deleteR2Ticket(record.token), cluster.trackR2Object(record)]);
    },
    markDeleted(record) {
      if (cluster && record?.key) return cluster.markR2ObjectDeleted(record.key);
    },
    async download(record, expiresAt) {
      const seconds = Math.min(30, Math.floor((expiresAt - now()) / 1000));
      if (seconds < 1) throw new Error('This file expired.');
      const url = await presign('GET', record.key, seconds);
      stats.issuedDownloadBytes += record.bytes;
      return { url, bytes: record.bytes };
    },
    async read(record, expiresAt) {
      const { url } = await this.download(record, expiresAt);
      const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (!response.ok || Number(response.headers.get('content-length')) !== record.bytes) throw new Error('File unavailable.');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== record.bytes || bytes.length > MAX_BYTES) throw new Error('Invalid encrypted file size.');
      return `${bytes.subarray(0, 12).toString('base64')}:${bytes.subarray(12).toString('base64')}`;
    },
    async sweep(liveKeys) {
      if (sweeping || now() < nextSweepAt) return;
      sweeping = true;
      try {
        if (cluster) {
          if (!(await cluster.acquireSweepLock())) return;
          const entries = await cluster.listR2Objects();
          const candidates = entries.filter(r => r.uploadUntil < now() && (r.deleted || r.expiresAt <= now())).slice(0, 20);
          for (const entry of candidates) {
            try {
              const response = await request('DELETE', entry.key);
              if (!response.ok && response.status !== 404) throw new Error('Delete failed');
              await cluster.deleteR2ObjectRecord(entry.key);
              stats.deleted++;
            } catch { stats.cleanupErrors++; }
          }
          sweepFailures = 0;
          nextSweepAt = 0;
          return;
        }
        // Keep a tombstone until the PUT URL expires so it cannot recreate a deleted object.
        const candidates = [...records.values()].filter(r => !r.verifying && r.uploadUntil < now() && (!liveKeys.has(r.key) || r.expiresAt <= now())).slice(0, 20);
        for (const record of candidates) {
          try {
            const response = await request('DELETE', record.key);
            if (!response.ok && response.status !== 404) throw new Error('Delete failed');
            records.delete(record.token); stats.deleted++;
          } catch { stats.cleanupErrors++; }
        }
        sweepFailures = 0;
        nextSweepAt = 0;
      } catch {
        stats.cleanupErrors++;
        sweepFailures++;
        nextSweepAt = now() + Math.min(60000, 5000 * 2 ** Math.min(sweepFailures - 1, 4));
      } finally { sweeping = false; }
    }
  };
}
module.exports = { createR2Store, MAX_BYTES };
