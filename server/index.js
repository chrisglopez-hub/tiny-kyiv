// Tiny Kyiv — server: polls live feeds, keeps a rolling history, serves the web app.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import GtfsRealtime from 'gtfs-realtime-bindings';
import { GtfsStatic } from './gtfs.js';
import { Tracker } from './tracker.js';
import { HistoryStore } from './history.js';
import { loadMetro } from './metro.js';
import { Radar } from './radar.js';
import { Webcams } from './webcams.js';
import { encodePts } from './encode.js';

const { transit_realtime: RT } = GtfsRealtime;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const WEB = path.join(ROOT, 'web');
const PORT = +process.env.PORT || 8787;
const HOST = process.env.HOST || '0.0.0.0';

export const RT_URL = 'http://193.23.225.214:732/api/realtime';
const POLL_MS = 10_000;
const KEEP_MS = 75 * 60_000; // in-memory tracks (replay needs the last hour)
const RETAIN_H = 48; // on-disk history

await fs.mkdir(DATA, { recursive: true });
const gtfs = new GtfsStatic(DATA);
await gtfs.load();
const tracker = new Tracker(gtfs, { keepMs: KEEP_MS });
const history = new HistoryStore(path.join(DATA, 'history'), RETAIN_H);
await history.init();
let metro = await loadMetro(DATA).catch((e) => { console.error('[metro]', e); return null; });
const radar = new Radar();
await radar.refresh();
const cams = new Webcams(DATA);
await cams.init();

// ---- rebuild in-memory tracks from disk (survives restarts) ----
{
  const since = Math.floor(Date.now() / 1000 - KEEP_MS / 1000);
  const rows = await history.load(since);
  let n = 0;
  for (const row of rows) for (const r of row.r) { tracker.ingest(unpack(r)); n++; }
  for (const v of tracker.vehicles.values()) v._sentT = v.lastT;
  console.log(`[history] replayed ${n} stored reports from ${rows.length} polls`);
}

function unpack(r) {
  return { id: r[0], route: r[1], label: r[2], plate: r[3], t: r[4], lon: r[5], lat: r[6], bearing: r[7], speed: r[8] };
}

// ---- live feed polling ----
const state = {
  feedT: 0, polledAt: 0, etag: null, ok: false, error: null, lastChangeAt: 0,
  intervals: [], // recent per-vehicle report intervals (s)
  lags: [], // feed time minus report time (s)
  delay: 75,
};
const clients = new Set();

async function poll() {
  try {
    const headers = state.etag ? { 'If-None-Match': state.etag } : {};
    const res = await fetch(RT_URL, { headers, signal: AbortSignal.timeout(15_000) });
    state.polledAt = Date.now();
    if (res.status === 304) { state.ok = true; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    state.etag = res.headers.get('etag');
    const buf = new Uint8Array(await res.arrayBuffer());
    const msg = RT.FeedMessage.toObject(RT.FeedMessage.decode(buf), { longs: Number });
    const feedT = msg.header?.timestamp || Math.floor(Date.now() / 1000);
    const fresh = [];
    const updated = [];
    const nowS = Date.now() / 1000;
    for (const e of msg.entity || []) {
      const v = e.vehicle;
      if (!v?.position || !v.vehicle?.id) continue;
      const id = v.vehicle.id;
      const r = {
        id,
        route: v.trip?.routeId || null,
        label: v.vehicle.label || '',
        plate: v.vehicle.licensePlate || '',
        t: v.timestamp || feedT,
        lon: +v.position.longitude.toFixed(6),
        lat: +v.position.latitude.toFixed(6),
        bearing: v.position.bearing ?? null,
        speed: v.position.speed ?? null,
      };
      if (r.t > nowS + 120) continue; // clock garbage
      const prev = tracker.vehicles.get(id);
      if (prev && r.t > prev.lastT && prev.lastT > 0) {
        state.intervals.push(r.t - prev.lastT);
      }
      const changed = tracker.ingest(r);
      if (changed) {
        if (prev && prev.lastT > 0 && state.polledOnce) state.lags.push(nowS - r.t); // how late a fresh report reaches us
        fresh.push([r.id, r.route, r.label, r.plate, r.t, r.lon, r.lat, r.bearing, r.speed]);
        updated.push(changed);
      }
    }
    if (state.intervals.length > 3000) state.intervals.splice(0, state.intervals.length - 3000);
    if (state.lags.length > 3000) state.lags.splice(0, state.lags.length - 3000);
    state.delay = computeDelay();
    state.feedT = feedT;
    state.polledOnce = true;
    state.ok = true;
    state.error = null;
    if (fresh.length) state.lastChangeAt = Date.now();
    await history.append(feedT, fresh).catch((e) => console.warn('[history] append', e.message));
    tracker.prune(nowS);
    broadcast(updated);
  } catch (e) {
    state.ok = false;
    state.error = e.message;
    console.warn('[rt] poll failed:', e.message);
    broadcastStatus();
  }
}

// Display delay: how far behind real time the map draws, so that nearly every vehicle
// already has its *next* real GPS report and can move smoothly between two real points.
function computeDelay() {
  const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
  // Kyivpastrans publishes in batches roughly every two minutes, ~20 s after the GPS fix.
  const iv = q(state.intervals.filter((x) => x < 300), 0.85) ?? 120;
  const lag = q(state.lags.filter((x) => x >= 0 && x < 600), 0.5) ?? 25;
  return Math.round(Math.min(240, Math.max(60, lag + iv + 12)));
}

function counts() {
  const nowS = Date.now() / 1000;
  const c = { tram: 0, trolleybus: 0, bus: 0, movingTram: 0, movingTrolleybus: 0, movingBus: 0 };
  for (const v of tracker.vehicles.values()) {
    if (nowS - v.lastT > 300) continue;
    c[v.mode]++;
    const moving = nowS - v.moveT < 150;
    if (moving) c['moving' + v.mode[0].toUpperCase() + v.mode.slice(1)]++;
  }
  return c;
}

function statusObj() {
  return {
    now: Date.now() / 1000,
    feedT: state.feedT,
    ok: state.ok,
    error: state.error,
    polledAt: state.polledAt / 1000,
    delay: state.delay,
    counts: counts(),
    cams: cams.summary(),
    radar: radar.latest,
  };
}

function broadcast(updated) {
  const msg = {
    type: 'tick',
    ...statusObj(),
    v: updated.map((v) => {
      // only send points the client hasn't seen: those after its previous last report
      const meta = tracker.meta(v);
      const fromT = v._sentT ?? -Infinity;
      const pts = [];
      for (let i = v.pts.length - 1; i >= 0; i--) {
        const p = v.pts[i];
        if (p && p[2] <= fromT) { pts.unshift(p); break; } // include the anchor point
        pts.unshift(p);
      }
      v._sentT = v.lastT;
      meta.c = encodePts(pts);
      return meta;
    }),
  };
  send(msg);
}
function broadcastStatus() { send({ type: 'status', ...statusObj() }); }
function send(obj) {
  const data = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of clients) res.write(data);
}

// ---- HTTP ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.map': 'application/json' };

function sendJSON(req, res, obj, cache = 'no-store') {
  const body = Buffer.from(JSON.stringify(obj));
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 1024;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': cache, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(gz ? zlib.gzipSync(body, { level: 6 }) : body);
}

function vehiclesPayload(fromS, toS) {
  const out = [];
  for (const v of tracker.vehicles.values()) {
    if (v.lastT < fromS - 60) continue;
    const pts = [];
    let started = false;
    for (let i = 0; i < v.pts.length; i++) {
      const p = v.pts[i];
      if (p === null) { if (started) pts.push(null); continue; }
      const next = v.pts[i + 1];
      if (p[2] < fromS - 60 && next && next[2] < fromS - 60) continue;
      if (p[2] > toS + 60) break;
      pts.push(p); started = true;
    }
    if (!pts.length) continue;
    const meta = tracker.meta(v);
    meta.c = encodePts(pts);
    out.push(meta);
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify({ type: 'status', ...statusObj() })}\n\n`);
      clients.add(res);
      const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }
    if (p === '/api/live') {
      const nowS = Date.now() / 1000;
      return sendJSON(req, res, { ...statusObj(), v: vehiclesPayload(nowS - 8 * 60, nowS + 60) });
    }
    if (p === '/api/history') {
      const nowS = Date.now() / 1000;
      const from = Math.max(+url.searchParams.get('from') || nowS - 3600, nowS - KEEP_MS / 1000);
      const to = Math.min(+url.searchParams.get('to') || nowS, nowS);
      const st = await history.stats();
      let oldest = Infinity;
      for (const v of tracker.vehicles.values()) for (const q of v.pts) if (q) { if (q[2] < oldest) oldest = q[2]; break; }
      return sendJSON(req, res, { from, to, oldest: Number.isFinite(oldest) ? oldest : null, disk: st, v: vehiclesPayload(from, to) });
    }
    if (p === '/api/meta') {
      return sendJSON(req, res, { routes: gtfs.routeMeta(), gtfsVersion: gtfs.version, sources: SOURCES }, 'public, max-age=600');
    }
    if (p.startsWith('/api/shape/')) {
      const g = gtfs.shapeGeo(decodeURIComponent(p.slice(11)));
      if (!g) { res.writeHead(404); return res.end(); }
      return sendJSON(req, res, g, 'public, max-age=3600');
    }
    if (p === '/api/metro') {
      if (!metro) { res.writeHead(503); return res.end('metro unavailable'); }
      return sendJSON(req, res, metro, 'public, max-age=3600');
    }
    if (p === '/api/radar') return sendJSON(req, res, radar.info());
    if (p === '/api/cams') return sendJSON(req, res, cams.list());
    if (p === '/api/status') return sendJSON(req, res, { ...statusObj(), history: await history.stats(), vehiclesTracked: tracker.vehicles.size, clients: clients.size, gtfsVersion: gtfs.version, metroFetchedAt: metro?.fetchedAt });
    const m = p.match(/^\/(radar|clouds)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (m) {
      const [t, z, x, y] = m.slice(2).map(Number);
      if (t % radar.info().stepS || z > 10) { res.writeHead(400); return res.end(); }
      const buf = await radar.tile(t, z, x, y, m[1] === 'clouds' ? 'clouds' : 'rain');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' });
      return res.end(buf);
    }
    // static
    let fp = path.normalize(path.join(WEB, p === '/' ? 'index.html' : p));
    if (!fp.startsWith(WEB)) { res.writeHead(403); return res.end(); }
    if (!existsSync(fp) || (await fs.stat(fp)).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(fp);
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300' };
    const accept = req.headers['accept-encoding'] || '';
    if (/\bgzip\b/.test(accept) && ['.js', '.mjs', '.css', '.html', '.json', '.svg'].includes(ext)) {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      createReadStream(fp).pipe(zlib.createGzip()).pipe(res);
    } else {
      res.writeHead(200, headers);
      createReadStream(fp).pipe(res);
    }
  } catch (e) {
    console.warn('[http]', p, e.message);
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
});

const SOURCES = {
  vehicles: { name: 'Kyivpastrans GPS (GTFS-Realtime), Kyiv open data portal', url: 'https://data.kyivcity.gov.ua/dataset/dani-pro-mistseznakhodzhennia-miskoho-elektrychnoho-ta-pasazhyrskoho-avtomobilnoho-tra-dep-transport', feed: RT_URL },
  routes: { name: 'Kyivpastrans GTFS static', url: 'https://data.kyivcity.gov.ua/dataset/rozklad-rukhu-miskoho-elektrychnoho-ta-avtomobilnoho-transportu-dep-transport' },
  metro: { name: 'Kyiv City GIS — Kyiv Metro layers (timetable only)', url: 'https://gis.kyivcity.gov.ua/server/rest/services/KYIV_API/transport_public/FeatureServer' },
  radar: { name: 'EUMETSAT H SAF H60B precipitation rate', url: 'https://view.eumetsat.int/' },
  map: { name: 'OpenFreeMap / OpenStreetMap contributors', url: 'https://openfreemap.org/' },
};

server.listen(PORT, HOST, () => console.log(`Tiny Kyiv on http://${HOST}:${PORT}`));

await poll();
setInterval(poll, POLL_MS);
setInterval(() => radar.refresh().then(broadcastStatus), 5 * 60_000);
setInterval(() => history.prune().catch(() => {}), 30 * 60_000);
setInterval(async () => { try { await gtfs.load(); } catch (e) { console.warn('[gtfs] reload', e.message); } }, 6 * 3600_000);
setInterval(async () => { try { metro = await loadMetro(DATA); } catch {} }, 12 * 3600_000);
cams.start(() => broadcastStatus());
