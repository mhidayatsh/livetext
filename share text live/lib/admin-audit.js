const fs = require('node:fs');
const path = require('node:path');

function createAdminAudit(filePath) {
  let entries = [], error = false;
  if (filePath) {
    if (!path.isAbsolute(filePath)) throw new Error('ADMIN_AUDIT_PATH must be absolute');
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 1024 * 1024) throw new Error('Audit file exceeds size limit');
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(saved)) throw new Error('Invalid audit file');
      entries = saved.slice(0, 100).filter(e => e && ['at','actor','action','room','outcome'].every(k => typeof e[k] === 'string' && e[k].length <= 256));
    } catch (e) { if (e.code !== 'ENOENT') error = true; }
  }
  function record(entry) {
    entries.unshift(entry); entries.length = Math.min(entries.length, 100);
    if (filePath) {
      try {
        const tmp = filePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
        fs.renameSync(tmp, filePath); error = false;
      } catch { error = true; }
    }
  }
  return { entries, record, status: () => ({ configured: Boolean(filePath), error }) };
}
module.exports = { createAdminAudit };
