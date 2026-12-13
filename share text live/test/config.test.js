const test = require('node:test');
const assert = require('node:assert/strict');
const { checkConfig } = require('../scripts/check-config');

test('Default development configuration requires no cloud credentials', () => {
  const result = checkConfig({}, { nodeMajor: 22 });
  assert.equal(result.mode, 'memory');
  assert.deepEqual(result.errors, []);
});

test('Production config flags missing admin access and retains existing session fallback', () => {
  assert.match(checkConfig({}, { production: true }).errors.join(' '), /ADMIN_SECRET/);
  const result = checkConfig({ ADMIN_SECRET: 'a'.repeat(40), NODE_ENV: 'production' }, { production: true });
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join(' '), /falls back/);
});

test('Invalid storage, Node version, port and admin configuration fail without leaking values', () => {
  const secretMarker = 'DO_NOT_PRINT_PRIVATE_VALUE';
  const result = checkConfig({ ATTACHMENT_STORAGE: secretMarker, PORT: secretMarker, ADMIN_USERS: secretMarker }, { nodeMajor: 18 });
  assert.equal(result.errors.length, 4);
  assert.ok(!JSON.stringify(result.errors).includes(secretMarker));
});

test('R2 configuration requires all four values and does not claim remote verification', () => {
  assert.equal(checkConfig({ ATTACHMENT_STORAGE: 'r2' }).errors.length, 4);
  const valid = { ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'shareli-stage', R2_ACCESS_KEY_ID: 'dummy', R2_SECRET_ACCESS_KEY: 'dummy-secret' };
  const result = checkConfig(valid);
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join(' '), /cannot verify/);
  assert.equal(checkConfig({ ...valid, R2_ACCOUNT_ID: 'https://example.test', R2_BUCKET: 'bad/bucket' }).errors.length, 2);
});

test('Configured but disabled R2 is reported without enabling it', () => {
  const result = checkConfig({ R2_ACCESS_KEY_ID: 'dummy' });
  assert.equal(result.mode, 'memory');
  assert.match(result.warnings.join(' '), /remains in memory/);
});
