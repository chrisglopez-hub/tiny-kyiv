// Idle autopilot: a slow, continuous camera flight over the centre and along the Dnipro.
import { distM, bearing, lerpAngle } from './util.js';

// [lon, lat, zoom]
const WAYPOINTS = [
  [30.5226, 50.4483, 15.6], // Khreshchatyk / Maidan
  [30.5282, 50.4533, 15.8], // European Square
  [30.5228, 50.4558, 15.9], // St Michael's
  [30.5174, 50.4590, 15.6], // Andriivskyi Descent
  [30.5150, 50.4655, 15.4], // Kontraktova Square, Podil
  [30.5305, 50.4685, 14.8], // Dnipro by Podil
  [30.5390, 50.4590, 14.6], // Pedestrian bridge, Trukhaniv island
  [30.5560, 50.4470, 14.4], // along the river, Metro bridge
  [30.5675, 50.4330, 14.4], // Lavra on the right bank
  [30.5790, 50.4215, 14.4], // Paton bridge
  [30.5610, 50.4260, 15.0], // Motherland monument
  [30.5470, 50.4395, 15.2], // Arsenalna / Pechersk
  [30.5380, 50.4470, 15.4], // Mariinskyi Park
];
const SPEED_MPS = 38; // ground speed of the camera
const PITCH = 58;

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return p1.map((_, k) => 0.5 * (2 * p1[k] + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3));
}

function buildPath() {
  const n = WAYPOINTS.length;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const p0 = WAYPOINTS[(i - 1 + n) % n], p1 = WAYPOINTS[i], p2 = WAYPOINTS[(i + 1) % n], p3 = WAYPOINTS[(i + 2) % n];
    for (let s = 0; s < 60; s++) pts.push(catmull(p0, p1, p2, p3, s / 60));
  }
  pts.push(pts[0]);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + distM(pts[i - 1], pts[i]));
  return { pts, cum, length: cum[cum.length - 1] };
}

export class Tour {
  constructor(map, { onStart, onStop }) {
    this.map = map;
    this.path = buildPath();
    this.active = false;
    this.onStart = onStart;
    this.onStop = onStop;
    this.raf = 0;
  }

  sample(s) {
    const { pts, cum, length } = this.path;
    s = ((s % length) + length) % length;
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
    const f = (s - cum[lo]) / (cum[hi] - cum[lo] || 1);
    return pts[lo].map((v, k) => v + (pts[hi][k] - v) * f);
  }

  nearestS(lon, lat) {
    let best = 0, bd = Infinity;
    const { pts, cum } = this.path;
    for (let i = 0; i < pts.length; i += 3) { const d = distM(pts[i], [lon, lat]); if (d < bd) { bd = d; best = cum[i]; } }
    return best;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.onStart?.();
    const c = this.map.getCenter();
    this.s = this.nearestS(c.lng, c.lat);
    const p = this.sample(this.s);
    const ahead = this.sample(this.s + 450);
    this.bearing = bearing(p, ahead);
    // glide into the path, then fly it frame by frame
    this.map.flyTo({ center: [p[0], p[1]], zoom: p[2], pitch: PITCH, bearing: this.bearing, duration: 4000, essential: true });
    this.map.once('moveend', () => {
      if (!this.active) return;
      this.last = performance.now();
      const step = (now) => {
        if (!this.active) return;
        const dt = Math.min(0.1, (now - this.last) / 1000);
        this.last = now;
        this.s += SPEED_MPS * dt;
        const q = this.sample(this.s);
        const target = bearing(this.sample(this.s - 200), this.sample(this.s + 900));
        this.bearing = lerpAngle(this.bearing, target, Math.min(1, dt * 0.3));
        this.map.jumpTo({ center: [q[0], q[1]], zoom: q[2], pitch: PITCH, bearing: this.bearing });
        this.raf = requestAnimationFrame(step);
      };
      this.raf = requestAnimationFrame(step);
    });
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.raf);
    this.map.stop();
    this.onStop?.();
  }
}
