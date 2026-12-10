// Attachment descriptions stay encrypted on the wire. Cache stores ciphertext only.
(() => {
  const LIMIT = 24 * 1024 * 1024;
  const uploads = new Map();
  let dbPromise;
  function describe(value) {
    if (!value || typeof value !== 'object') return null;
    const name = typeof value.name === 'string' ? value.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) : 'File';
    const type = typeof value.type === 'string' ? value.type.slice(0, 100).toLowerCase() : '';
    const size = Number(value.size);
    const preview = typeof value.preview === 'string' ? value.preview.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 1200).split('\n').slice(0, 24).join('\n') : '';
    return { name: name || 'File', type, size: Number.isFinite(size) && size >= 0 ? size : null, preview, previewTruncated: value.previewTruncated === true || preview !== (value.preview || '') };
  }
  function summary(text) {
    try {
      const file = JSON.parse(text).file;
      if (!file || typeof file.data !== 'string') return null;
      const comma = file.data.indexOf(',');
      const encoded = file.data.slice(comma + 1);
      const meta = describe({ name: file.name, type: file.type, size: Math.max(0, Math.floor(encoded.length * 3 / 4) - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0)) });
      if (['Code', 'Text'].includes(kind(meta)) && /^data:[^,]*;base64,/i.test(file.data)) {
        try {
          // Decode only a small prefix, never the complete multi-megabyte file.
          const prefix = encoded.slice(0, 3200);
          const bytes = Uint8Array.from(atob(prefix), c => c.charCodeAt(0));
          const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: prefix.length < encoded.length });
          // Binary or unsupported text encoding: retain the recognizable file card.
          if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(decoded)) {
            return describe({ ...meta, preview: decoded, previewTruncated: prefix.length < encoded.length });
          }
        } catch {}
      }
      return meta;
    } catch { return null; }
  }
  function kind(meta) {
    if (!meta) return 'Attachment';
    if (meta.type.startsWith('image/')) return 'Image';
    if (meta.type.startsWith('video/')) return 'Video';
    if (meta.type.startsWith('audio/')) return 'Audio';
    if (/\.(js|ts|tsx|jsx|py|java|c|cpp|h|css|html|json|yaml|yml|sh|sql|rs|go)$/i.test(meta.name)) return 'Code';
    if (meta.type === 'application/pdf' || /\.pdf$/i.test(meta.name)) return 'PDF';
    if (/\.(zip|rar|7z|tar|gz)$/i.test(meta.name)) return 'Archive';
    if (meta.type.startsWith('text/') || /\.(txt|md|csv|log|ini|toml|xml)$/i.test(meta.name)) return 'Text';
    return 'File';
  }
  // A bounded queue prevents a restored room from starting every transfer at once.
  function createLoader({ canRun, changed = () => {}, concurrency = 2 }) {
    const jobs = new Map();
    let active = 0, generation = 0, pausedUntil = 0, wakeTimer;
    function pump() {
      clearTimeout(wakeTimer);
      for (const [key, job] of jobs) if (!job.valid() && job.state !== 'loading') jobs.delete(key);
      if (!canRun()) return;
      if (pausedUntil > Date.now()) {
        wakeTimer = setTimeout(pump, pausedUntil - Date.now());
        return;
      }
      for (const [key, job] of jobs) {
        if (active >= concurrency) break;
        if (job.state !== 'queued') continue;
        job.state = 'loading'; active++;
        const startedGeneration = generation;
        Promise.resolve().then(() => job.valid() ? job.run() : undefined).then(() => {
          if (generation === startedGeneration) jobs.delete(key);
        }, error => {
          if (generation !== startedGeneration) return;
          if (error?.retryAfterMs && job.retries < 2) {
            job.retries++;
            job.state = 'queued';
            pausedUntil = Date.now() + Math.min(120000, Math.max(1000, error.retryAfterMs));
          } else { job.state = 'failed'; job.error = error?.message || 'Transfer interrupted.'; }
        }).finally(() => {
          if (generation !== startedGeneration) return;
          active--; changed(); pump();
        });
      }
      changed();
    }
    return {
      enqueue(key, task, retry = false) {
        const old = jobs.get(key);
        if (old && !(retry && old.state === 'failed')) return;
        jobs.set(key, { ...task, state: 'queued', retries: 0 }); pump();
      },
      state(key) { const job = jobs.get(key); return job ? { state: job.state, error: job.error } : null; },
      resume: pump,
      reset() { generation++; clearTimeout(wakeTimer); jobs.clear(); active = 0; pausedUntil = 0; }
    };
  }
  function open() {
    if (!dbPromise) dbPromise = new Promise(resolve => {
      try {
        const timeout = setTimeout(() => resolve(null), 1000);
        const request = indexedDB.open('shareli-encrypted-attachments', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('files', { keyPath: 'key' });
        request.onsuccess = () => {
          clearTimeout(timeout);
          const db = request.result;
          const tx = db.transaction('files', 'readwrite');
          const cursor = tx.objectStore('files').openCursor();
          cursor.onsuccess = () => { const item = cursor.result; if (!item) return; if (item.value.expiresAt <= Date.now()) item.delete(); item.continue(); };
          resolve(db);
        };
        request.onerror = request.onblocked = () => { clearTimeout(timeout); resolve(null); };
      } catch { resolve(null); }
    });
    return dbPromise;
  }
  const keyFor = (room, message) => JSON.stringify([room, message.id, message.updatedAt]);
  async function get(room, message) {
    const db = await open(); if (!db) return null;
    return new Promise(resolve => {
      try {
        const timeout = setTimeout(() => resolve(null), 1000);
        const tx = db.transaction('files', 'readonly');
        const request = tx.objectStore('files').get(keyFor(room, message));
        request.onsuccess = () => {
          clearTimeout(timeout);
          const saved = request.result;
          resolve(saved && saved.expiresAt > Date.now() ? saved.text : null);
        };
        request.onerror = () => { clearTimeout(timeout); resolve(null); };
      } catch { resolve(null); }
    });
  }
  async function put(room, message, text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+={0,2}$/.test(text)) return;
    const bytes = text.length * 2;
    if (bytes > LIMIT || !(message.expiresAt > Date.now())) return;
    const db = await open(); if (!db) return;
    return new Promise(resolve => {
      try {
        const tx = db.transaction('files', 'readwrite'), store = tx.objectStore('files');
        const key = keyFor(room, message);
        const request = store.getAll();
        request.onsuccess = () => {
          let total = bytes;
          const keep = [];
          for (const entry of request.result) {
            if (entry.expiresAt <= Date.now() || entry.key === key) store.delete(entry.key);
            else { total += entry.bytes; keep.push(entry); }
          }
          keep.sort((a,b) => a.savedAt - b.savedAt);
          while (total > LIMIT && keep.length) { const entry = keep.shift(); total -= entry.bytes; store.delete(entry.key); }
          store.put({ key, text, bytes, savedAt: Date.now(), expiresAt: Math.min(message.expiresAt, Date.now() + 6 * 3600000) });
        };
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      } catch { resolve(); }
    });
  }
  async function clear() {
    const db = await open(); if (!db) return;
    return new Promise(resolve => {
      try { const tx = db.transaction('files', 'readwrite'); tx.objectStore('files').clear(); tx.oncomplete = tx.onerror = tx.onabort = () => resolve(); } catch { resolve(); }
    });
  }
  function remember(payload) {
    if (!payload.isFile || !payload.clientMsgId) return;
    uploads.set(payload.clientMsgId, { text: payload.text, at: Date.now() });
    let total = 0;
    for (const [id, entry] of [...uploads].reverse()) {
      total += entry.text.length * 2;
      if (total > LIMIT || Date.now() - entry.at > 120000) uploads.delete(id);
    }
  }
  function take(id) { const value = uploads.get(id); uploads.delete(id); return value?.text; }
  window.ShareliAttachments = { describe, summary, kind, createLoader, get, put, clear, remember, take };
})();
