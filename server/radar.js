// Live precipitation over Kyiv.
// Ukraine's ground weather radars are not published to any open feed since 2022 (RainViewer's
// coverage mask is blank over Kyiv), so we use EUMETSAT's operational H SAF blended
// precipitation-rate product (geostationary IR calibrated by microwave satellites), a new frame
// every 15 minutes, served through EUMETSAT's public WMS.
import { PNG } from 'pngjs';
const WMS = 'https://view.eumetsat.int/geoserver/wms';
export const CLOUD_LAYER = 'msg_fes:clm'; // EUMETSAT cloud mask, same 15-min cadence
export const RADAR_LAYER = 'msg_fes:h60b';
const STEP_S = 15 * 60;

export class Radar {
  constructor() {
    this.latest = null; // epoch seconds of newest frame
    this.checkedAt = 0;
    this.tiles = new Map(); // key -> {buf, at}
    this.inflight = new Map();
  }

  async refresh() {
    try {
      const url = `${WMS}?service=WMS&version=1.3.0&request=GetCapabilities&layers=${RADAR_LAYER}`;
      const res = await fetch(`https://view.eumetsat.int/geoserver/msg_fes/h60b/ows?service=WMS&version=1.3.0&request=GetCapabilities`, { signal: AbortSignal.timeout(60_000) }).catch(() => fetch(url));
      const xml = await res.text();
      const m = xml.match(/<Dimension[^>]*name="time"[^>]*>([^<]+)<\/Dimension>/);
      if (!m) throw new Error('no time dimension');
      const parts = m[1].trim().split(',').pop().split('/');
      const end = Date.parse(parts.length >= 2 ? parts[1] : parts[0]);
      if (!Number.isFinite(end)) throw new Error('bad time ' + m[1].slice(-60));
      this.latest = Math.floor(end / 1000);
      this.checkedAt = Date.now();
    } catch (e) {
      console.warn('[radar] capabilities failed:', e.message);
    }
  }

  frames(hours = 2) {
    if (!this.latest) return [];
    const out = [];
    for (let t = this.latest - hours * 3600; t <= this.latest; t += STEP_S) out.push(t);
    return out;
  }

  info() {
    return {
      layer: RADAR_LAYER,
      stepS: STEP_S,
      latest: this.latest,
      frames: this.frames(2),
      checkedAt: this.checkedAt,
      source: 'EUMETSAT H SAF H60B — blended satellite precipitation rate (mm/h), 15-min frames',
    };
  }

  // Tile proxy with an in-memory cache (tiles for a given time never change).
  async tile(t, z, x, y, kind = 'rain') {
    const key = `${kind}/${t}/${z}/${x}/${y}`;
    const hit = this.tiles.get(key);
    if (hit) return hit.buf;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      const R = 6378137 * Math.PI;
      const size = (2 * R) / 2 ** z;
      const minx = -R + x * size, maxx = minx + size;
      const maxy = R - y * size, miny = maxy - size;
      const time = new Date(t * 1000).toISOString().replace('.000Z', 'Z');
      const layer = kind === 'clouds' ? CLOUD_LAYER : RADAR_LAYER;
      const url = `${WMS}?service=WMS&version=1.3.0&request=GetMap&layers=${layer}&styles=&format=image/png&transparent=true&crs=EPSG:3857&bbox=${minx},${miny},${maxx},${maxy}&width=256&height=256&time=${time}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('image/png')) throw new Error('not png: ' + ct);
      let buf = Buffer.from(await res.arrayBuffer());
      if (kind === 'clouds') buf = cloudsOnly(buf);
      this.tiles.set(key, { buf, at: Date.now() });
      if (this.tiles.size > 3000) {
        const old = [...this.tiles.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 600);
        for (const [k] of old) this.tiles.delete(k);
      }
      return buf;
    })();
    this.inflight.set(key, p);
    try { return await p; } finally { this.inflight.delete(key); }
  }
}

// The cloud mask is a classification (green = clear land, blue = clear water, white = cloud).
// Keep only the clouds, as soft translucent white, so the city shows through.
function cloudsOnly(buf) {
  const png = PNG.sync.read(buf);
  const d = png.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
    const cloud = a > 0 && r > 180 && g > 180 && b > 180;
    if (cloud) { d[i] = 214; d[i + 1] = 226; d[i + 2] = 245; d[i + 3] = 150; }
    else { d[i + 3] = 0; }
  }
  return PNG.sync.write(png);
}
