// Kyivpastrans GTFS static: routes, shapes and direction destinations.
// Source: Kyiv open data portal, dataset "Розклад руху міського електричного та автомобільного транспорту".
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { parseCSV } from './csv.js';
import { Line } from './geo.js';

export const GTFS_URL = 'http://193.23.225.211:8002/export-gtfs-static';

const MODE_BY_TYPE = { 0: 'tram', 900: 'tram', 11: 'trolleybus', 800: 'trolleybus', 3: 'bus', 700: 'bus' };
const MODE_BY_PREFIX = { 1: 'tram', 2: 'trolleybus', 3: 'bus' };

export function modeFromId(id) {
  return MODE_BY_PREFIX[String(id).split('_')[0]] || 'bus';
}

export class GtfsStatic {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.routes = new Map(); // route_id -> {id, short, long, mode, url}
    this.shapes = new Map(); // shape_id -> {id, route, dir, line: Line, dest}
    this.routeShapes = new Map(); // route_id -> [shape]
    this.loadedAt = 0;
    this.version = null;
  }

  async load() {
    const file = path.join(this.dataDir, 'gtfs_static.zip');
    let buf = null;
    try {
      const res = await fetch(GTFS_URL, { signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      buf = Buffer.from(await res.arrayBuffer());
      await fs.writeFile(file, buf);
      console.log(`[gtfs] downloaded ${(buf.length / 1e6).toFixed(1)} MB`);
    } catch (e) {
      console.warn('[gtfs] download failed, using cached copy:', e.message);
      buf = await fs.readFile(file);
    }
    this.parse(buf);
  }

  parse(buf) {
    const files = unzipSync(new Uint8Array(buf));
    const read = (n) => (files[n] ? parseCSV(strFromU8(files[n])) : []);

    const routes = new Map();
    for (const r of read('routes.txt')) {
      routes.set(r.route_id, {
        id: r.route_id,
        short: r.route_short_name,
        long: (r.route_long_name || '').replace(/\s+/g, ' ').trim(),
        mode: MODE_BY_TYPE[r.route_type] || modeFromId(r.route_id),
        url: r.route_url || null,
      });
    }

    const stops = new Map();
    for (const s of read('stops.txt')) stops.set(s.stop_id, s.stop_name);

    // shapes
    const pts = new Map();
    for (const p of read('shapes.txt')) {
      let a = pts.get(p.shape_id);
      if (!a) pts.set(p.shape_id, (a = []));
      a.push([+p.shape_pt_sequence, +p.shape_pt_lon, +p.shape_pt_lat]);
    }

    // trips: shape -> route/dir, plus one representative trip per shape for its last stop
    const shapeInfo = new Map();
    const tripToShape = new Map();
    for (const t of read('trips.txt')) {
      if (!t.shape_id) continue;
      let si = shapeInfo.get(t.shape_id);
      if (!si) {
        si = { route: t.route_id, dir: +t.direction_id || 0, headsign: t.trip_headsign || '', trips: 0, sample: t.trip_id };
        shapeInfo.set(t.shape_id, si);
      }
      si.trips++;
      tripToShape.set(t.trip_id, t.shape_id);
    }
    const wanted = new Set([...shapeInfo.values()].map((s) => s.sample));
    const firstLast = new Map(); // trip -> {minSeq, first, maxSeq, last}
    const stText = files['stop_times.txt'] ? strFromU8(files['stop_times.txt']) : '';
    // stream-ish parse of stop_times limited to wanted trips (file is large)
    const lines = stText.split(/\r?\n/);
    const head = lines[0].replace(/^\ufeff/, '').split(',');
    const iTrip = head.indexOf('trip_id'), iStop = head.indexOf('stop_id'), iSeq = head.indexOf('stop_sequence');
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln) continue;
      const cols = ln.split(',');
      const trip = cols[iTrip];
      if (!wanted.has(trip)) continue;
      const seq = +cols[iSeq];
      let fl = firstLast.get(trip);
      if (!fl) firstLast.set(trip, (fl = { minSeq: Infinity, first: null, maxSeq: -Infinity, last: null }));
      if (seq < fl.minSeq) { fl.minSeq = seq; fl.first = cols[iStop]; }
      if (seq > fl.maxSeq) { fl.maxSeq = seq; fl.last = cols[iStop]; }
    }

    const shapes = new Map();
    const routeShapes = new Map();
    for (const [id, arr] of pts) {
      arr.sort((a, b) => a[0] - b[0]);
      const coords = [];
      for (const [, lon, lat] of arr) {
        const prev = coords[coords.length - 1];
        if (!prev || prev[0] !== lon || prev[1] !== lat) coords.push([lon, lat]);
      }
      if (coords.length < 2) continue;
      const si = shapeInfo.get(id) || { route: id.split('_').slice(0, 2).join('_'), dir: +id.split('_')[2] || 0, trips: 0 };
      const fl = si.sample ? firstLast.get(si.sample) : null;
      const shape = {
        id,
        route: si.route,
        dir: si.dir,
        trips: si.trips,
        line: new Line(coords),
        from: cleanStop(fl?.first ? stops.get(fl.first) || null : null),
        dest: cleanStop(si.headsign || (fl?.last ? stops.get(fl.last) || null : null)),
      };
      shapes.set(id, shape);
      if (!routeShapes.has(si.route)) routeShapes.set(si.route, []);
      routeShapes.get(si.route).push(shape);
    }
    // grid index: which shapes pass through each ~400 m cell, per mode (tram tracks and
    // trolleybus wires are shared by many routes, so any route's geometry shows the street)
    const grid = new Map();
    const CELL = 0.004;
    for (const sh of shapes.values()) {
      const mode = routes.get(sh.route)?.mode || modeFromId(sh.route);
      sh.mode = mode;
      const seen = new Set();
      const c = sh.line.c;
      for (let i = 0; i < c.length; i++) {
        const a = c[i], b = c[Math.min(i + 1, c.length - 1)];
        const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (CELL / 2)));
        for (let k = 0; k <= steps; k++) {
          const x = a[0] + ((b[0] - a[0]) * k) / steps, y = a[1] + ((b[1] - a[1]) * k) / steps;
          const key = mode + ':' + Math.floor(x / CELL) + ':' + Math.floor(y / CELL);
          if (seen.has(key)) continue;
          seen.add(key);
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(sh);
        }
      }
    }
    this.grid = grid;
    this.CELL = CELL;
    this.routes = routes;
    this.shapes = shapes;
    this.routeShapes = routeShapes;
    this.loadedAt = Date.now();
    const fi = read('feed_info.txt')[0];
    this.version = fi?.feed_version || null;
    console.log(`[gtfs] ${routes.size} routes, ${shapes.size} shapes, version ${this.version}`);
  }

  shapesNear(mode, lon, lat) {
    const out = new Set();
    const cx = Math.floor(lon / this.CELL), cy = Math.floor(lat / this.CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = this.grid?.get(mode + ':' + (cx + dx) + ':' + (cy + dy));
      if (a) for (const s of a) out.add(s);
    }
    return out;
  }

  routeMeta() {
    const out = {};
    for (const r of this.routes.values()) out[r.id] = { s: r.short, l: r.long, m: r.mode };
    return out;
  }

  shapeGeo(id) {
    const s = this.shapes.get(id);
    if (!s) return null;
    return { id, route: s.route, dir: s.dir, from: s.from, dest: s.dest, coords: s.line.c.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]) };
  }
}

// "ст.м. \"Почайна\"(101)" -> "ст.м. «Почайна»"
function cleanStop(name) {
  if (!name) return null;
  return name.replace(/\s*\([^)]*\d[^)]*\)\s*$/, '').replace(/"([^"]+)"/g, '«$1»').replace(/\s+/g, ' ').trim();
}
