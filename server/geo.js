// Local planar approximation around Kyiv — accurate to well under 1% across the city.
const LAT0 = 50.45;
export const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180); // metres per degree lon
export const KY = 110574; // metres per degree lat

export function dist(lon1, lat1, lon2, lat2) {
  const dx = (lon2 - lon1) * KX;
  const dy = (lat2 - lat1) * KY;
  return Math.hypot(dx, dy);
}

export function bearingOf(lon1, lat1, lon2, lat2) {
  const dx = (lon2 - lon1) * KX;
  const dy = (lat2 - lat1) * KY;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

export function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// A polyline with cumulative distances for projection / slicing.
export class Line {
  constructor(coords) {
    this.c = coords; // [[lon,lat],...]
    this.cum = new Float64Array(coords.length);
    for (let i = 1; i < coords.length; i++) {
      this.cum[i] = this.cum[i - 1] + dist(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]);
    }
    this.length = this.cum[coords.length - 1] || 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of coords) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    this.bbox = [minX, minY, maxX, maxY];
  }

  // Nearest point on the line. Returns {s, d, i, lon, lat, bearing}.
  // If near (s) is given, prefer candidates within `window` metres of it.
  project(lon, lat, near = null, window = Infinity) {
    const c = this.c;
    let best = null;
    for (let i = 0; i < c.length - 1; i++) {
      const s0 = this.cum[i];
      if (near !== null && (s0 > near + window || this.cum[i + 1] < near - window)) continue;
      const ax = c[i][0] * KX, ay = c[i][1] * KY;
      const bx = c[i + 1][0] * KX, by = c[i + 1][1] * KY;
      const px = lon * KX, py = lat * KY;
      const vx = bx - ax, vy = by - ay;
      const L2 = vx * vx + vy * vy;
      let t = L2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const qx = ax + t * vx, qy = ay + t * vy;
      const d = Math.hypot(px - qx, py - qy);
      if (!best || d < best.d) {
        best = { s: s0 + t * Math.sqrt(L2), d, i, lon: qx / KX, lat: qy / KY, bearing: bearingOf(c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]) };
      }
    }
    return best;
  }

  // All local minima within maxD — a looped route can pass the same street twice.
  projectAll(lon, lat, maxD) {
    const c = this.c;
    const out = [];
    for (let i = 0; i < c.length - 1; i++) {
      const ax = c[i][0] * KX, ay = c[i][1] * KY;
      const bx = c[i + 1][0] * KX, by = c[i + 1][1] * KY;
      const px = lon * KX, py = lat * KY;
      const vx = bx - ax, vy = by - ay;
      const L2 = vx * vx + vy * vy;
      let t = L2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const qx = ax + t * vx, qy = ay + t * vy;
      const d = Math.hypot(px - qx, py - qy);
      if (d <= maxD) {
        const s = this.cum[i] + t * Math.sqrt(L2);
        const prev = out[out.length - 1];
        // merge consecutive segments into one candidate (keep the closest)
        if (prev && s - prev.s < 2 * maxD + 1) {
          if (d < prev.d) Object.assign(prev, { s, d, i, lon: qx / KX, lat: qy / KY, bearing: bearingOf(c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]) });
        } else {
          out.push({ s, d, i, lon: qx / KX, lat: qy / KY, bearing: bearingOf(c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]) });
        }
      }
    }
    return out;
  }

  pointAt(s) {
    const c = this.c, cum = this.cum;
    if (s <= 0) return c[0];
    if (s >= this.length) return c[c.length - 1];
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
    const seg = cum[hi] - cum[lo];
    const t = seg > 0 ? (s - cum[lo]) / seg : 0;
    return [c[lo][0] + t * (c[hi][0] - c[lo][0]), c[lo][1] + t * (c[hi][1] - c[lo][1])];
  }

  // Coordinates from s0 to s1 (s1 >= s0), including the interpolated end points.
  slice(s0, s1) {
    const out = [this.pointAt(s0)];
    for (let i = 0; i < this.c.length; i++) {
      if (this.cum[i] > s0 && this.cum[i] < s1) out.push(this.c[i]);
    }
    out.push(this.pointAt(s1));
    return out;
  }
}

export function inBBox(bbox, lon, lat, padDeg = 0.002) {
  return lon >= bbox[0] - padDeg && lon <= bbox[2] + padDeg && lat >= bbox[1] - padDeg && lat <= bbox[3] + padDeg;
}

// Polygon circle (for rings)
export function circle(lon, lat, radiusM, n = 96) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push([lon + (Math.sin(a) * radiusM) / KX, lat + (Math.cos(a) * radiusM) / KY]);
  }
  return out;
}
