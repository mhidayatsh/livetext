// Optional end-to-end checks. Run against a disposable loopback server only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const playwright = require('playwright-core');
const axe = require('axe-core');
const { startShareliNode } = require('./helpers/cluster');

async function checkAccessibility(page) {
  await page.evaluate(axe.source);
  const violations = await page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] }
    });
    return result.violations.map(v => [v.id, v.nodes.map(n => n.target)]);
  });
  assert.deepEqual(violations, []);
}

async function connected(page, url) {
  if (url) await page.goto(url);
  await page.waitForSelector('#status-dot.online', { state: 'attached' });
}

for (const engine of (process.env.BROWSERS || 'chromium').split(',')) {
  test(`Shareli browser checks in ${engine}`, { timeout: 90000 }, async t => {
    assert.ok(['chromium', 'firefox', 'webkit'].includes(engine));
    const admin = randomUUID();
    const server = await startShareliNode({ NODE_ENV: 'production', ADMIN_SECRET: admin });
    t.after(() => server.stop());
    const base = 'http://127.0.0.1:' + server.port;
    const browser = await playwright[engine].launch({
      executablePath: engine === 'chromium' ? process.env.CHROME_BIN : undefined
    });
    t.after(() => browser.close());
    const errors = [];
    const secret = 'test-message-' + randomUUID();
    async function pageAt(width, height) {
      const page = await browser.newPage({
        viewport: { width, height }, isMobile: engine !== 'firefox' && width < 920, hasTouch: width < 920
      });
      page.setDefaultTimeout(10000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => {
        if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== base) errors.push('External request');
      });
      page.on('websocket', ws => {
        if (/[?&](auth|name|adminToken|sessionId)=/.test(ws.url())) errors.push('Sensitive URL');
        ws.on('framesent', ({ payload }) => {
          if (String(payload).includes(secret)) errors.push('Plaintext sent');
        });
      });
      return page;
    }

    const desktop = await pageAt(1366, 840);
    const phone = await pageAt(390, 844);
    await connected(desktop, base + '/?utm_source=test');
    await connected(phone, base);
    assert.equal(await phone.locator('script[src]').count(), 1);
    assert.ok(await phone.evaluate(() => getShareliConnectionTimings()[0].serverJoinMs >= 0));
    assert.ok(await desktop.isVisible('.topbar .mobile-brand'));
    assert.equal(await desktop.textContent('#room-chip'), 'Public');
    await checkAccessibility(desktop);
    await desktop.click('#theme-toggle-desktop');
    await desktop.waitForTimeout(350); // Wait for the color transition.
    await checkAccessibility(desktop);
    await checkAccessibility(phone);
    for (const [width, height] of [[320,568], [360,640], [768,1024], [844,390], [1024,768], [390,844]]) {
      await phone.setViewportSize({ width, height });
      for (const selector of ['#mobile-room-name', '#expiry-select', '#message-input', '#share-button', '#board-menu-btn', '#empty-state-private-btn']) {
        const box = await phone.locator(selector).boundingBox();
        assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1,
          selector + ' at width ' + width);
      }
    }
    await phone.click('#toggle-sidebar');
    await phone.click('#show-qr-btn');
    await phone.waitForSelector('#qrcode-container canvas', { state: 'attached' });
    await phone.keyboard.press('Escape');
    await phone.keyboard.press('Escape');
    await desktop.click('#new-room');
    await desktop.click('#pw-confirm');
    await desktop.waitForURL(/#key=/);
    await connected(desktop);
    const invite = await desktop.inputValue('#room-link');
    assert.ok(!invite.includes('utm_source'));
    await connected(phone, invite);
    await desktop.fill('#message-input', secret + ' **bold**');
    await desktop.press('#message-input', 'Enter');
    await phone.getByText(secret, {exact:false}).first().waitFor();
    await phone.waitForSelector('#messages strong:text("bold")');
    await phone.selectOption('#expiry-select', 'custom');
    assert.equal(await desktop.textContent('#room-chip'), 'Private');
    await checkAccessibility(phone);
    for (const [width, height] of [[320, 568], [1366, 768], [390, 844]]) {
      await phone.setViewportSize({ width, height });
      const box = await phone.locator('#timer-dialog').boundingBox();
      assert.ok(Math.abs(box.x * 2 + box.width - width) < 2);
      assert.ok(Math.abs(box.y * 2 + box.height - height) < 2);
    }
    const fields = phone.locator('#timer-form input');
    await fields.nth(1).fill('0');
    await fields.nth(2).fill('9');
    await phone.click('#timer-form button[type=submit]');
    await phone.waitForSelector('#timer-error:not(:empty)');
    await fields.nth(2).fill('47');
    await phone.click('#timer-form button[type=submit]');
    await phone.selectOption('#expiry-select', 'custom');
    await phone.click('#timer-cancel');
    assert.equal(await phone.inputValue('#expiry-select'), '47000');
    await phone.fill('#message-input', 'line one');
    await phone.press('#message-input', 'Enter');
    assert.equal(await phone.inputValue('#message-input'), 'line one\n');
    await phone.keyboard.type('line two');
    await phone.click('#share-button');
    await desktop.waitForFunction(() => messages.some(m => m.text === 'line one\nline two' && m.expiresAt - m.createdAt === 47000));
    await phone.fill('#message-input', '```js\nconst test = 1;\n```');
    await phone.click('#share-button');
    await desktop.waitForSelector('#messages .code-block-wrapper');
    await phone.reload();
    await connected(phone);
    assert.equal(await phone.inputValue('#expiry-select'), '47000');
    await phone.waitForSelector('#messages .code-block-wrapper');
    const file = Buffer.from('Small private test file');
    await desktop.setInputFiles('#file-input', { name: 'sample.txt', mimeType: 'text/plain', buffer: file });
    await desktop.click('#share-button');
    await phone.waitForFunction(bytes => messages.some(m => m.text?.includes(bytes)), file.toString('base64'));

    await desktop.click('#new-room');
    await desktop.fill('#pw-input', 'disposable test password');
    await desktop.click('#pw-confirm');
    await desktop.waitForURL(/#pwd=1/);
    await connected(desktop);
    await phone.goto(desktop.url());
    await phone.fill('#pw-input', 'wrong');
    await phone.click('#pw-confirm');
    await phone.fill('#pw-input', 'disposable test password');
    await phone.click('#pw-confirm');
    await connected(phone);
    await desktop.fill('#message-input', 'after retry');
    await desktop.click('#share-button');
    await phone.getByText('after retry').first().waitFor();

    const restricted = await pageAt(375, 670);
    await restricted.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() { throw new Error('disabled'); }
    }));
    await connected(restricted, invite);
    await restricted.waitForSelector('#messages .code-block-wrapper');

    const small = await pageAt(360, 740);
    await small.goto(base + '/admin');
    await small.fill('input[name=key]', admin);
    await small.click('button[type=submit]');
    await small.waitForFunction(() => document.title.includes('Control Center'));
    const sitemap = await (await fetch(base + '/sitemap.xml')).text();
    const links = new Set();
    for (const [, url] of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      const path = new URL(url).pathname;
      if (path === '/') continue;
      await small.goto(base + path);
      await small.evaluate(() => document.fonts.ready);
      assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), path);
      for (const link of await small.evaluate(() => Array.from(document.links)
        .filter(a => a.origin === location.origin).map(a => a.pathname))) links.add(link);
    }
    for (const link of links) assert.ok((await fetch(base + link, {method:'HEAD'})).ok, link);
    assert.deepEqual(errors, []);
    await phone.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await phone.context().setOffline(true);
    await phone.goto(base + '/');
    await phone.waitForSelector('#message-input');
  });
}
