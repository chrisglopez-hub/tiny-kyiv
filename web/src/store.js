// Holds vehicle tracks (real GPS reports, snapped to the route between reports) and answers
// "where was each vehicle at time T" by interpolating between two real reports.
import { bearing as bearingOf } from './util.js';

export function decode(c) {
  const out = [];
  let lon = 0, lat = 0, t = 0, first = true;
  for (let i = 0; i + 2 < c.length; i += 3) {
    if (!first && c[i] === 0 && c[i + 1] === 0 && c[i + 2] === -1) { out.push(null); continue; }
    if (first) { lon = c[i]; lat = c[i + 1]; t = c[i + 2]; first = false; }
    else { lon += c[i]; lat += c[i + 1]; t += c[i + 2]; }
    out.push([lon / 1e5, lat / 1e5, t / 10]);
  }
  return out;
}

export class Store {
  constructor() {
    this.v = new Map(); // id -> vehicle
    this.version = 0; // bumps when tracks change (trail geometry must rebuild)
  }

  // meta: {id, m, r, n, p, d, dir, sh, v, b, lt, mt, c}
  upsert(meta) {
    let veh = this.v.get(meta.id);
    if (!veh) {
      veh = { id: meta.id, ts: [], xs: [], ys: [], brk: new Set(), hb: meta.b ?? 0, idx: 0 };
      this.v.set(meta.id, veh);
    }
    const { c, ...m } = meta;
    veh.meta = m;
    if (c && c.length) {
      const pts = decode(c);
      const lastT = veh.ts.length ? veh.ts[veh.ts.length - 1] : -Infinity;
      let pendingBreak = false;
      for (const p of pts) {
        if (p === null) { pendingBreak = true; continue; }
        if (p[2] <= lastT && veh.ts.length) continue; // already have it
        if (pendingBreak && veh.ts.length) veh.brk.add(veh.ts.length);
        pendingBreak = false;
        veh.ts.push(p[2]); veh.xs.push(p[0]); veh.ys.push(p[1]);
      }
    }
    this.version++;
    return veh;
  }

  load(list) {
    this.v.clear();
    for (const m of list) this.upsert(m);
  }

  prune(beforeT) {
    for (const [id, veh] of this.v) {
      let k = 0;
      while (k < veh.ts.length - 1 && veh.ts[k + 1] < beforeT) k++;
      if (k > 0) {
        veh.ts.splice(0, k); veh.xs.splice(0, k); veh.ys.splice(0, k);
        const nb = new Set();
        for (const b of veh.brk) if (b - k > 0) nb.add(b - k);
        veh.brk = nb;
        veh.idx = 0;
      }
      if (!veh.ts.length || veh.ts[veh.ts.length - 1] < beforeT - 600) this.v.delete(id);
    }
    this.version++;
  }

  // Interpolated state at time T, or null when the vehicle is not on the map at T.
  at(veh, T, holdS = 300) {
    const ts = veh.ts, n = ts.length;
    if (!n || T < ts[0]) return null;
    if (T >= ts[n - 1]) {
      if (T - ts[n - 1] > holdS) return null;
      return { lon: veh.xs[n - 1], lat: veh.ys[n - 1], b: veh.hb, moving: false };
    }
    // find i with ts[i] <= T < ts[i+1], starting from the cached index
    let i = veh.idx;
    if (i >= n - 1 || ts[i] > T) i = 0;
    if (ts[i + 1] <= T) {
      let lo = i, hi = n - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid] <= T) lo = mid; else hi = mid; }
      i = lo;
    }
    veh.idx = i;
    const a = [veh.xs[i], veh.ys[i]], b = [veh.xs[i + 1], veh.ys[i + 1]];
    if (veh.brk.has(i + 1)) return { lon: a[0], lat: a[1], b: veh.hb, moving: false };
    const dt = ts[i + 1] - ts[i];
    const f = dt > 0 ? (T - ts[i]) / dt : 1;
    const moving = a[0] !== b[0] || a[1] !== b[1];
    if (moving) veh.hb = bearingOf(a, b);
    return { lon: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, b: veh.hb, moving };
  }

  // Trail geometry for deck.gl TripsLayer, split at breaks; timestamps relative to base.
  trips(base) {
    const out = [];
    for (const veh of this.v.values()) {
      let path = [], times = [];
      const flush = () => { if (path.length >= 2) out.push({ id: veh.id, mode: veh.meta.m, path, times }); path = []; times = []; };
      for (let i = 0; i < veh.ts.length; i++) {
        if (veh.brk.has(i)) flush();
        path.push([veh.xs[i], veh.ys[i]]);
        times.push(veh.ts[i] - base);
      }
      flush();
    }
    return out;
  }

  range() {
    let lo = Infinity, hi = -Infinity;
    for (const veh of this.v.values()) {
      if (!veh.ts.length) continue;
      if (veh.ts[0] < lo) lo = veh.ts[0];
      if (veh.ts[veh.ts.length - 1] > hi) hi = veh.ts[veh.ts.length - 1];
    }
    return [lo, hi];
  }

  // counts at time T (used during replay; live counts come from the server)
  countsAt(T) {
    const c = { tram: 0, trolleybus: 0, bus: 0, movingTram: 0, movingTrolleybus: 0, movingBus: 0 };
    for (const veh of this.v.values()) {
      const s = this.at(veh, T, 300);
      if (!s) continue;
      const m = veh.meta.m;
      c[m]++;
      // moving if its position changes within ±75 s (one report window)
      const p0 = this.at(veh, T - 75, 600), p1 = this.at(veh, T + 75, 600);
      if (p0 && p1 && (Math.abs(p0.lon - p1.lon) > 1.5e-4 || Math.abs(p0.lat - p1.lat) > 1e-4)) c['moving' + m[0].toUpperCase() + m.slice(1)]++;
    }
    return c;
  }
}
