const crypto = require('node:crypto');

// Configuration is supplied by the operator, never by HTTP requests.
function createAdminAuth(signingSecret, usersJson) {
  const named = Boolean(usersJson);
  const users = named ? JSON.parse(usersJson) : {};
  if (named) {
    if (!signingSecret || !users || Array.isArray(users) || typeof users !== 'object' || Object.keys(users).length > 20) throw new Error('Invalid admin account configuration');
    if (!Object.values(users).some(u => u?.role === 'owner')) throw new Error('At least one owner account is required');
    for (const [name, user] of Object.entries(users)) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name) || !['owner', 'moderator', 'viewer'].includes(user?.role) || typeof user.secret !== 'string' || user.secret.length < 24) throw new Error('Each admin needs a valid name, role and secret of at least 24 characters');
    }
  }
  function equal(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const one = Buffer.from(a), two = Buffer.from(b);
    return one.length === two.length && crypto.timingSafeEqual(one, two);
  }
  function account(name) {
    if (!named) return name === 'owner' && signingSecret ? { role: 'owner', secret: signingSecret } : null;
    return Object.hasOwn(users, name) ? users[name] : null;
  }
  function sign(payload, user) {
    return crypto.createHmac('sha256', signingSecret).update(payload).update('\0').update(user.secret).update('\0').update(user.role).digest('hex');
  }
  function authenticate(name, secret) {
    const username = named ? String(name || '') : 'owner';
    const user = account(username);
    return user && equal(secret, user.secret) ? { name: username, role: user.role } : null;
  }
  function issue(identity, purpose = 'admin2') {
    const user = account(identity.name);
    if (!user) throw new Error('Unknown admin account');
    if (!['admin2', 'dev2'].includes(purpose)) throw new Error('Invalid token purpose');
    const payload = `${purpose}:${identity.name}:${Date.now() + 7200000}`;
    return `${payload}:${sign(payload, user)}`;
  }
  function verify(token, purpose = 'admin2') {
    if (!signingSecret || typeof token !== 'string') return null;
    const parts = token.split(':');
    if (parts.length !== 4 || parts[0] !== purpose || !/^\d{13}$/.test(parts[2]) || Number(parts[2]) <= Date.now()) return null;
    const user = account(parts[1]);
    if (!user || !equal(parts[3], sign(parts.slice(0, 3).join(':'), user))) return null;
    return { name: parts[1], role: user.role };
  }
  function can(identity, action) {
    if (!identity) return false;
    if (identity.role === 'owner') return true;
    return identity.role === 'moderator' && ['pauseSharing', 'resumeSharing', 'resolveReport', 'muteReportedUser'].includes(action);
  }
  return { authenticate, issue, verify, can, named };
}
module.exports = { createAdminAuth };
