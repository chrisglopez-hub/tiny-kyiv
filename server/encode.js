// Compact track encoding: flat int array of deltas [dLon*1e5, dLat*1e5, dT*10]; a break is [0,0,-1].
export function encodePts(pts) {
  const out = [];
  let plon = 0, plat = 0, pt = 0, first = true;
  for (const p of pts) {
    if (p === null) { if (!first) out.push(0, 0, -1); continue; }
    const lon = Math.round(p[0] * 1e5), lat = Math.round(p[1] * 1e5), t = Math.round(p[2] * 10);
    if (first) { out.push(lon, lat, t); first = false; }
    else out.push(lon - plon, lat - plat, Math.max(0, t - pt));
    plon = lon; plat = lat; pt = t;
  }
  return out;
}
