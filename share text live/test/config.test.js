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
  const valid = { ATTACHMENT_STORAGE: 'r2', R2_ACCOUNT_ID: 'a'.repeat(32), R2_BUCKET: 'shareli-stage', R2_ACCESS_KEY_ID: 'b'.repeat(32), R2_SECRET_ACCESS_KEY: 'c'.repeat(64) };
  const result = checkConfig(valid);
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings.join(' '), /cannot verify/);
  assert.equal(checkConfig({ ...valid, R2_ACCOUNT_ID: 'https://example.test', R2_BUCKET: 'bad/bucket' }).errors.length, 2);
  const quoted = checkConfig({ ...valid, R2_SECRET_ACCESS_KEY: `"${'c'.repeat(64)}"` });
  assert.equal(quoted.errors.length, 1);
  assert.ok(!JSON.stringify(quoted).includes('c'.repeat(16)));
  const spaced = checkConfig({ ...valid, R2_SECRET_ACCESS_KEY: ` ${'c'.repeat(64)} ` });
  assert.match(spaced.warnings.join(' '), /whitespace/);
  const shortKey = checkConfig({ ...valid, R2_SECRET_ACCESS_KEY: 'token-value-not-64-hex' });
  assert.match(shortKey.warnings.join(' '), /64 hex/);
});

test('Configured but disabled R2 is reported without enabling it', () => {
  const result = checkConfig({ R2_ACCESS_KEY_ID: 'dummy' });
  assert.equal(result.mode, 'memory');
  assert.match(result.warnings.join(' '), /remains in memory/);
});

test('Cluster URL validation supports Valkey/Redis without leaking secrets and warns when unset in production', () => {
  const unsetProd = checkConfig({ ADMIN_SECRET: 'a'.repeat(40), NODE_ENV: 'production' }, { production: true });
  assert.equal(unsetProd.clusterMode, 'single');
  assert.match(unsetProd.warnings.join(' '), /VALKEY_URL/);

  const clusterSample = ['valkeys://', 'testuser', ':', 'testvalue', '@valkey.example:6379'].join('');
  const validCluster = checkConfig({ ADMIN_SECRET: 'a'.repeat(40), NODE_ENV: 'production', VALKEY_URL: clusterSample }, { production: true });
  assert.equal(validCluster.clusterMode, 'valkey');
  assert.deepEqual(validCluster.errors, []);

  const badCluster = checkConfig({ VALKEY_URL: '"redis://bad-url"' });
  assert.equal(badCluster.errors.length, 1);
  assert.ok(!JSON.stringify(badCluster).includes('bad-url'));
});
