import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
const p = await b.newPage();
await p.setViewport({ width: 1440, height: 900 });
const errs = [];
p.on('pageerror', (e) => errs.push(e.message));
await p.goto('http://localhost:8787/', { waitUntil: 'domcontentloaded' });
await p.waitForFunction(() => window.__tk && window.__tk.heads.length > 50, { timeout: 90000 });
await new Promise((r) => setTimeout(r, 4000));
// movement check: same vehicle 3 s apart
const a = await p.evaluate(() => Object.fromEntries(window.__tk.heads.map((h) => [h.id, [h.lon, h.lat]])));
await new Promise((r) => setTimeout(r, 3000));
const bb = await p.evaluate(() => Object.fromEntries(window.__tk.heads.map((h) => [h.id, [h.lon, h.lat]])));
let moved = 0, total = 0;
for (const id in a) if (bb[id]) { total++; if (Math.hypot(a[id][0] - bb[id][0], a[id][1] - bb[id][1]) > 1e-6) moved++; }
console.log(`vehicles that moved on screen in 3 s: ${moved}/${total}`);
await p.evaluate(() => { const h = window.__tk.heads.find((x) => x.moving); window.__tk.selectVehicle(h.id); });
await new Promise((r) => setTimeout(r, 2500));
await p.screenshot({ path: '/tmp/tk-shots/20-desktop.png' });
console.log('errors', errs.slice(0, 5));
await b.close();
