// Turns raw GTFS-Realtime reports into per-vehicle tracks that follow the streets.
// Between two real GPS reports a vehicle is moved along its route's GTFS shape
// (when both reports lie on it), never extrapolated beyond the latest report.
import { dist, angleDiff, bearingOf } from './geo.js';
import { modeFromId } from './gtfs.js';

const SNAP_M = 45; // a report this close to the route shape is placed on it
const MATCH_M = 70; // max distance to consider a shape at all
const STILL_M = 12; // smaller moves are GPS jitter
const MAX_SPEED = 28; // m/s, anything faster between reports is a jump

export class Tracker {
  constructor(gtfs, { keepMs }) {
    this.gtfs = gtfs;
    this.keepMs = keepMs;
    this.vehicles = new Map();
  }

  // r: {id, route, label, plate, t (s), lon, lat, bearing, speed}
  // returns the vehicle if its track grew
  ingest(r) {
    let v = this.vehicles.get(r.id);
    if (!v) {
      v = { id: r.id, mode: modeFromId(r.id), pts: [], shape: null, s: null, lastT: 0, lastRaw: null, moveT: 0 };
      this.vehicles.set(r.id, v);
    }
    v.route = r.route;
    v.label = r.label;
    v.plate = r.plate;
    v.speed = r.speed;
    v.bearing = r.bearing;
    if (r.t <= v.lastT) return null;
    const added = this.#advance(v, r);
    v.lastT = r.t;
    v.lastRaw = r;
    return added ? v : null;
  }

  #candidates(v, r) {
    const shapes = this.gtfs.routeShapes.get(r.route) || [];
    const out = [];
    for (const sh of shapes) {
      const b = sh.line.bbox;
      const pad = 0.0012;
      if (r.lon < b[0] - pad || r.lon > b[2] + pad || r.lat < b[1] - pad || r.lat > b[3] + pad) continue;
      for (const c of sh.line.projectAll(r.lon, r.lat, MATCH_M)) out.push({ ...c, shape: sh });
    }
    return out;
  }

  #pushPts(v, coords, t0, t1) {
    // distribute timestamps along the path by distance
    let total = 0;
    const seg = [0];
    for (let i = 1; i < coords.length; i++) {
      total += dist(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
      seg.push(total);
    }
    v.avg = t1 > t0 ? total / (t1 - t0) : null; // m/s between the two real fixes
    for (let i = 1; i < coords.length; i++) {
      const t = total > 0 ? t0 + ((t1 - t0) * seg[i]) / total : t1;
      v.pts.push([round6(coords[i][0]), round6(coords[i][1]), Math.round(t * 10) / 10]);
    }
  }

  #advance(v, r) {
    const cands = this.#candidates(v, r);
    const moving = r.speed > 0.5;
    const last = v.pts.length ? v.pts[v.pts.length - 1] : null;

    if (!last) {
      const c = pickByBearing(cands, r.bearing, moving);
      if (c && c.d <= SNAP_M) { v.shape = c.shape; v.s = c.s; v.pts.push([round6(c.lon), round6(c.lat), r.t]); v.dest = c.shape.dest; v.dir = c.shape.dir; }
      else { v.shape = null; v.s = null; v.pts.push([round6(r.lon), round6(r.lat), r.t]); }
      v.moveT = moving ? r.t : 0;
      return true;
    }

    const dt = Math.max(1, r.t - last[2]);
    const straight = dist(last[0], last[1], r.lon, r.lat);

    if (straight > MAX_SPEED * dt + 400) {
      // a jump (GPS glitch, depot transfer): break the trail instead of drawing a line across town
      v.pts.push(null);
      v.shape = null; v.s = null;
      const c = pickByBearing(cands, r.bearing, moving);
      if (c && c.d <= SNAP_M) { v.shape = c.shape; v.s = c.s; v.dest = c.shape.dest; v.dir = c.shape.dir; v.pts.push([round6(c.lon), round6(c.lat), r.t]); }
      else v.pts.push([round6(r.lon), round6(r.lat), r.t]);
      v.moveT = r.t;
      return true;
    }

    // 1) continue along the current shape
    if (v.shape) {
      const maxAdv = MAX_SPEED * dt + 150;
      let best = null;
      for (const c of cands) {
        if (c.shape !== v.shape || c.d > SNAP_M) continue;
        const ds = c.s - v.s;
        if (ds < -40 || ds > maxAdv) continue;
        if (!best || Math.abs(ds) < Math.abs(best.s - v.s) || (ds >= 0 && best.s < v.s)) best = c;
      }
      if (best) {
        if (best.s - v.s < STILL_M) {
          // stationary (or tiny backward jitter): hold position
          v.pts.push([last[0], last[1], r.t]);
          v.avg = 0;
        } else {
          const path = v.shape.line.slice(v.s, best.s);
          path[0] = [last[0], last[1]];
          this.#pushPts(v, path, last[2], r.t);
          v.s = best.s;
          v.moveT = r.t;
        }
        return true;
      }
    }

    // 2) (re)match: a different shape (terminus turn-around, first fix on route, detour end)
    const c = pickByBearing(cands.filter((x) => x.d <= SNAP_M), r.bearing, moving, last);
    if (c) {
      // can we follow this shape from the previous position?
      const a = c.shape.line.project(last[0], last[1], c.s, MAX_SPEED * dt + 200);
      let path = null;
      if (a && a.d <= SNAP_M && c.s >= a.s) {
        const along = c.s - a.s;
        if (along <= straight * 2.5 + 150) path = c.shape.line.slice(a.s, c.s);
      }
      if (!path) path = this.#streetPath(v.mode, last, [c.lon, c.lat], straight);
      if (straight < STILL_M && v.shape) v.pts.push([last[0], last[1], r.t]);
      else if (path) { path[0] = [last[0], last[1]]; this.#pushPts(v, path, last[2], r.t); v.moveT = r.t; }
      else this.#jump(v, last, [c.lon, c.lat], r.t, straight);
      v.shape = c.shape; v.s = c.s; v.dest = c.shape.dest; v.dir = c.shape.dir;
      return true;
    }

    // 3) off any known shape (detour, depot): straight line between real reports
    v.shape = null; v.s = null;
    if (straight < STILL_M) { v.pts.push([last[0], last[1], r.t]); return true; }
    const path = this.#streetPath(v.mode, last, [r.lon, r.lat], straight);
    if (path) { path[0] = [last[0], last[1]]; this.#pushPts(v, path, last[2], r.t); v.moveT = r.t; }
    else this.#jump(v, last, [r.lon, r.lat], r.t, straight);
    return true;
  }

  // Path along any known street geometry of the same mode (tram tracks, trolleybus wires and
  // bus streets are shared between routes) connecting two real fixes; null if none fits.
  #streetPath(mode, a, b, straight) {
    const near = this.gtfs.shapesNear(mode, b[0], b[1]);
    if (!near.size) return null;
    const nearA = this.gtfs.shapesNear(mode, a[0], a[1]);
    let best = null;
    for (const sh of near) {
      if (!nearA.has(sh)) continue;
      const pa = sh.line.project(a[0], a[1]);
      if (!pa || pa.d > SNAP_M) continue;
      for (const pb of sh.line.projectAll(b[0], b[1], SNAP_M)) {
        const along = pb.s - pa.s;
        if (along < 0 || along > straight * 2.2 + 150) continue;
        if (!best || along < best.along) best = { along, sh, s0: pa.s, s1: pb.s };
      }
    }
    if (!best) return null;
    const path = best.sh.line.slice(best.s0, best.s1);
    path[path.length - 1] = [b[0], b[1]];
    return path;
  }

  // No street path known: short hops are drawn straight; long ones become an honest jump
  // (the vehicle waits at its last fix and appears at the new one) instead of a line across blocks.
  #jump(v, last, b, t, straight) {
    if (straight <= 350) { this.#pushPts(v, [[last[0], last[1]], b], last[2], t); v.moveT = t; return; }
    v.avg = null;
    v.pts.push([last[0], last[1], t - 0.1]);
    v.pts.push(null);
    v.pts.push([round6(b[0]), round6(b[1]), t]);
    v.moveT = t;
  }

  prune(nowS) {
    const cut = nowS - this.keepMs / 1000;
    for (const [id, v] of this.vehicles) {
      let i = 0;
      while (i < v.pts.length - 1 && (v.pts[i] === null || v.pts[i][2] < cut) && (v.pts[i + 1] === null || v.pts[i + 1][2] < cut)) i++;
      if (i > 0) v.pts.splice(0, i);
      while (v.pts.length && v.pts[0] === null) v.pts.shift();
      if (!v.pts.length || v.lastT < cut) this.vehicles.delete(id);
    }
  }

  meta(v) {
    return {
      id: v.id,
      m: v.mode,
      r: v.route,
      n: v.label,
      p: v.plate,
      d: v.dest || null,
      dir: v.dir ?? null,
      sh: v.shape?.id || null,
      v: v.speed,
      a: v.avg != null ? Math.round(v.avg * 10) / 10 : null,
      b: v.bearing,
      lt: v.lastT,
      mt: v.moveT,
    };
  }
}

function pickByBearing(cands, bearing, moving, last = null) {
  if (!cands.length) return null;
  let best = null, bestScore = Infinity;
  for (const c of cands) {
    let score = c.d;
    if (moving && bearing != null) score += angleDiff(bearing, c.bearing) > 90 ? 200 : angleDiff(bearing, c.bearing) * 0.4;
    else if (last) {
      // use direction of travel since the last report
      const travel = dist(last[0], last[1], c.lon, c.lat);
      if (travel > 25) score += angleDiff(bearingOf(last[0], last[1], c.lon, c.lat), c.bearing) > 90 ? 150 : 0;
    }
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function round6(x) { return Math.round(x * 1e6) / 1e6; }
