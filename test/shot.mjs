// Headless Chrome check: loads the app in a phone viewport, reports console errors and state,
// and saves screenshots. Usage: node test/shot.mjs [outdir] [script]
import puppeteer from 'puppeteer-core';
import fs from 'node:fs/promises';

const out = process.argv[2] || '/tmp/tk-shots';
const script = process.argv[3] || 'basic';
await fs.mkdir(out, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('error', (e) => logs.push('[crash] ' + e.message));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.stack || e.message}`.slice(0, 900)));
page.on('requestfailed', (r) => { if (!/youtube|google|doubleclick/.test(r.url())) logs.push(`[reqfail] ${r.url().slice(0, 120)} ${r.failure()?.errorText}`); });
await page.goto('http://localhost:8787/', { waitUntil: 'domcontentloaded', timeout: 60000 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await page.waitForFunction(() => window.__tk && window.__map, { timeout: 60000 });
} catch (e) {
  await page.screenshot({ path: `${out}/00-fail.png` });
  console.log('LOAD FAILED', await page.evaluate(() => ({ map: !!window.__map, loaded: window.__map?.loaded?.(), tk: !!window.__tk })));
  console.log(logs.join('\n'));
  await browser.close();
  process.exit(1);
}
await wait(6000);
const state = async () => page.evaluate(() => ({
  heads: window.__tk.heads.length,
  vehicles: window.__tk.live.v.size,
  zoom: window.__map.getZoom().toFixed(2),
  pitch: window.__map.getPitch().toFixed(1),
  modeline: document.getElementById('modeline').textContent,
  counts: ['c-tram', 'c-trolleybus', 'c-bus', 'c-total'].map((id) => document.getElementById(id).textContent).join('/'),
}));
console.log('state', JSON.stringify(await state()));
await page.screenshot({ path: `${out}/01-home.png` });

if (script === 'basic' || script === 'all') {
  // zoom into Khreshchatyk street level
  await page.evaluate(() => window.__map.jumpTo({ center: [30.5226, 50.4483], zoom: 16.5 }));
  await wait(4000);
  await page.screenshot({ path: `${out}/02-street.png` });
  // tap a vehicle
  const picked = await page.evaluate(() => {
    const h = window.__tk.heads.find((x) => x.moving) || window.__tk.heads[0];
    if (!h) return null;
    window.__map.jumpTo({ center: [h.lon, h.lat], zoom: 16 });
    return h.id;
  });
  await wait(1500);
  const box = await page.evaluate((id) => { const h = window.__tk.heads.find((x) => x.id === id) || window.__tk.heads[0]; const p = window.__map.project([h.lon, h.lat]); return { x: p.x, y: p.y }; }, picked);
  await page.mouse.click(box.x, box.y);
  await wait(1500);
  console.log('picked', picked, 'sheet:', await page.evaluate(() => document.getElementById('sheet').hidden ? 'hidden' : document.getElementById('sheet-body').innerText.slice(0, 200)));
  await page.screenshot({ path: `${out}/03-vehicle.png` });
  // 3D
  await page.click('#btn-tilt');
  await wait(3000);
  console.log('after tilt', JSON.stringify(await state()));
  await page.screenshot({ path: `${out}/04-3d.png` });
}
if (script === 'all') {
  await page.click('[data-close="sheet"]').catch(() => {});
  await page.click('#btn-home');
  await wait(2500);
  await page.screenshot({ path: `${out}/05-home-rings.png` });
  await page.click('#btn-layers');
  await wait(600);
  await page.screenshot({ path: `${out}/06-layers.png` });
  await page.click('#btn-layers');
  // station
  await page.evaluate(() => window.__tk.openStation(window.__map.querySourceFeatures('tk-metro-stations')[0]?.properties.code));
  await wait(800);
  await page.screenshot({ path: `${out}/07-station.png` });
  // cam
  await page.evaluate(() => window.__tk.openCam('maidan'));
  await wait(800);
  await page.screenshot({ path: `${out}/08-cam.png` });
  await page.evaluate(() => window.__tk.openCam('lavra'));
  await wait(3000);
  await page.screenshot({ path: `${out}/09-cam-live.png` });
  await page.click('[data-close="sheet"]');
  // replay
  await page.click('#btn-replay');
  await wait(5000);
  console.log('replay', await page.evaluate(() => ({ range: document.getElementById('rp-range').textContent, clock: document.getElementById('rp-clock').textContent, heads: window.__tk.heads.length })));
  await page.screenshot({ path: `${out}/10-replay.png` });
  await page.click('#rp-live');
  await wait(1000);
  // counter expand
  await page.click('#counter-toggle');
  await wait(500);
  await page.screenshot({ path: `${out}/11-counter.png` });
}
console.log(logs.filter((l) => !/Download the React DevTools/.test(l)).slice(0, 40).join('\n'));
await browser.close();
