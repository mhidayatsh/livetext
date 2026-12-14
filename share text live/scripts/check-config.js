// Offline check only: never prints credentials, contacts providers or creates resources.
const { createAdminAuth } = require('../lib/admin-auth');
const { detectClusterUrl } = require('../lib/cluster-state');

function checkConfig(env, { nodeMajor = Number(process.versions.node.split('.')[0]), production = false } = {}) {
  const errors = [], warnings = [];
  const mode = env.ATTACHMENT_STORAGE || 'memory';
  const rawClusterUrl = detectClusterUrl(env);
  const clusterMode = rawClusterUrl ? 'valkey' : 'single';
  if (nodeMajor < 22) errors.push('Use Node.js 22 or newer.');
  if (!['memory', 'r2'].includes(mode)) errors.push('ATTACHMENT_STORAGE must be memory or r2.');
  if (rawClusterUrl) {
    warnings.push('Verify shared Redis/Valkey ACL access to EVAL and TIME; build 77 requires atomic room commits and a non-sharded endpoint.');
    if (/^['"]|['"]$/.test(rawClusterUrl) || /\s/.test(rawClusterUrl)) {
      errors.push('Cluster database URL contains surrounding quotes or whitespace; paste only the raw connection URL.');
    } else if (!/^(rediss?|valkeys?):\/\/[^\s]+$/i.test(rawClusterUrl)) {
      errors.push('Cluster database URL must start with valkey://, valkeys://, redis://, or rediss://.');
    }
  } else if (production) {
    warnings.push('VALKEY_URL / REDIS_URL is unset: running in single-process RAM mode. If the hosting platform routes WebSockets across multiple nodes, connect a Valkey or Redis URL for shared room sync.');
  }
  if (env.PORT && (!/^\d+$/.test(env.PORT) || Number(env.PORT) < 1 || Number(env.PORT) > 65535)) errors.push('PORT must be an integer from 1 to 65535; normally use the provider-assigned value.');
  if (production) {
    if (!env.ADMIN_SECRET) errors.push('Set ADMIN_SECRET in the hosting dashboard to enable developer admin.');
    else if (env.ADMIN_SECRET.length < 32) warnings.push('Use a randomly generated ADMIN_SECRET of at least 32 characters; coordinate rotation of an existing secret.');
    if (!env.SESSION_SECRET) warnings.push('SESSION_SECRET is unset: identity signing falls back to ADMIN_SECRET. Preserve that secret across restarts, or configure a stable SESSION_SECRET.');
    else if (env.SESSION_SECRET.length < 32) warnings.push('Use a randomly generated SESSION_SECRET of at least 32 characters; coordinate rotation of an existing secret.');
    if (env.NODE_ENV !== 'production') warnings.push('Set NODE_ENV=production on the hosted service.');
    if (env.HOST && env.HOST !== '0.0.0.0' && env.HOST !== '::') warnings.push('HOST is not a wildcard listen address; the hosting proxy may be unable to reach it.');
  }
  try { createAdminAuth(env.ADMIN_SECRET || null, env.ADMIN_USERS); }
  catch { errors.push('ADMIN_USERS configuration is invalid; check account names, owner role and secrets without sharing their values.'); }
  if (mode === 'r2') {
    const values = {};
    for (const key of ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
      const raw = env[key];
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      values[key] = trimmed;
      if (!trimmed) { errors.push(`Set ${key} in the hosting dashboard.`); continue; }
      if (raw !== trimmed) warnings.push(`${key} has leading or trailing whitespace; re-paste cleanly without spaces or newlines.`);
      if (/^['"]|['"]$/.test(trimmed) || /[\s\r\n]/.test(trimmed)) errors.push(`${key} contains surrounding quotes or internal whitespace; paste only the raw credential value.`);
    }
    if (values.R2_ACCOUNT_ID && !/^[a-f0-9]{32}$/.test(values.R2_ACCOUNT_ID)) errors.push('R2_ACCOUNT_ID must be the 32-character lowercase account ID, not an endpoint or API token.');
    if (values.R2_BUCKET && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.R2_BUCKET)) errors.push('R2_BUCKET must contain the bucket name only.');
    if (values.R2_ACCESS_KEY_ID && !/^[a-f0-9]{32}$/i.test(values.R2_ACCESS_KEY_ID)) warnings.push('R2_ACCESS_KEY_ID normally has 32 hex characters; confirm you pasted the S3 Access Key ID.');
    if (values.R2_SECRET_ACCESS_KEY && !/^[a-f0-9]{64}$/i.test(values.R2_SECRET_ACCESS_KEY)) warnings.push('R2_SECRET_ACCESS_KEY normally has 64 hex characters; verify you pasted the R2 Secret Access Key, not the Cloudflare API Token value.');
    warnings.push('Verify private bucket access, exact-origin CORS and a one-day shareli/ lifecycle rule in Cloudflare. This offline check cannot verify credentials, permissions, CORS or deletion.');
  } else if (Object.keys(env).some(key => key.startsWith('R2_') && env[key])) {
    warnings.push('R2 values are present but file storage remains in memory until ATTACHMENT_STORAGE=r2.');
  }
  return { mode, clusterMode, errors, warnings };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--production')) {
    console.error('Usage: npm run check:config -- [--production]. Supply secrets through environment variables, not arguments.');
    process.exitCode = 1;
  } else {
    const result = checkConfig(process.env, { production: args.includes('--production') });
    console.log(`File storage: ${['memory', 'r2'].includes(result.mode) ? result.mode : 'invalid'}`);
    console.log(`Cluster state: ${result.clusterMode}`);
    for (const warning of result.warnings) console.log(`CHECK: ${warning}`);
    for (const error of result.errors) console.error(`FAIL: ${error}`);
    console.log(result.errors.length ? 'Configuration needs correction. No settings were changed.' : 'PASS: local configuration shape. Hosted behaviour still requires deployment checks.');
    process.exitCode = result.errors.length ? 1 : 0;
  }
}
module.exports = { checkConfig };
