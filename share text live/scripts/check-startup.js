// Run from a development checkout. Opens fresh, empty test rooms without posting.
const { chromium } = require('playwright-core');
const { randomUUID } = require('node:crypto');
const target = new URL(process.argv[2] || 'http://127.0.0.1:3000');
const local = ['localhost', '127.0.0.1'].includes(target.hostname);
if (target.username || target.password || target.pathname !== '/' || target.search || target.hash ||
    !(local || (target.protocol === 'https:' && /^livetext-[a-z0-9]{8}\.enzonic\.dev$/.test(target.hostname)))) {
  throw new Error('Use a localhost or Shareli preview origin without credentials or room parameters.');
}

async function run() {
  const browser = await chromium.launch(process.env.CHROME_BIN
    ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' });
  const results = [];
  try {
    for (let i = 0; i < 5; i++) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      try {
        await page.addInitScript(() => {
          const observer = new MutationObserver(() => {
            if (document.querySelector('#status-dot.online')) {
              window.shareliReadyAt = performance.now();
              observer.disconnect();
            }
          });
          observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
        });
        await page.goto(target.origin + '/?room=probe-' + randomUUID(), { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.waitForFunction(() => window.shareliReadyAt, null, { timeout: 15000 });
        results.push(await page.evaluate(() => {
          const n = performance.getEntriesByType('navigation')[0];
          const t = window.getShareliConnectionTimings().at(-1);
          return {
            firstByte: Math.round(n.responseStart), beforeConnect: Math.round(window.shareliReadyAt - t.totalMs),
            handshake: t.handshakeMs, serverJoin: t.serverJoinMs ?? null, storeRead: t.storeReadMs ?? null,
            sync: t.syncMs, ready: Math.round(window.shareliReadyAt)
          };
        }));
      } catch (error) {
        console.warn('Sample', i + 1, 'failed', error.name);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
  console.table(results);
  const times = results.map(r => r.ready).sort((a, b) => a - b);
  if (times.length !== 5) throw new Error('Incomplete run. Check preview connectivity.');
  console.log('Median ready (ms)', times[2], 'under 3s', times.filter(t => t <= 3000).length, '/ 5');
  console.log('Times in ms. First byte is included in beforeConnect. Store read is part of server join, within handshake.');
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
