import * as maplibregl from 'maplibre-gl';
import { MapboxOverlay } from '@deck.gl/mapbox';
import { IconLayer, TextLayer, PathLayer, ScatterplotLayer } from '@deck.gl/layers';
import { TripsLayer } from '@deck.gl/geo-layers';
import { Store } from './store.js';
import { loadStyle, firstSymbolId } from './style.js';
import { Tour } from './tour.js';
import { MODE, KHRESHCHATYK, kyivHM, kyivHMS, kyivParts, ago, mmss, esc, circle, getJSON, toast, distM, lerpAngle } from './util.js';

const $ = (id) => document.getElementById(id);
const IDLE_MS = 60_000;

// ---------------------------------------------------------------- state
const live = new Store();
let replay = null; // {store, from, to, T, speed, playing}
let routes = {};
let sources = {};
let metro = null;
let serverOffset = 0; // server clock - local clock (s)
let delay = 150, delayShown = 150; // display delay (s), smoothed
let status = null;
let selected = null; // {kind:'vehicle'|'station'|'cam'|'about', id}
let following = false;
let selShape = null; // {id, coords, mode}
const vis = { tram: true, trolleybus: true, bus: true, trails: true, labels: true, metro: true, cams: true, radar: true, buildings: true, rings: false, autopilot: true };
const lastCounts = {};
let ignoreMapClickUntil = 0;
const BASE = Math.floor(Date.now() / 1000) - 3 * 3600; // time origin for float32 trail timestamps

const nowS = () => Date.now() / 1000 + serverOffset;
const displayT = () => (replay ? replay.T : nowS() - delayShown);
const store = () => (replay ? replay.store : live);

// ---------------------------------------------------------------- map
const style = await loadStyle().catch(() => 'https://tiles.openfreemap.org/styles/dark');
const map = new maplibregl.Map({
  container: 'map',
  style,
  center: KHRESHCHATYK,
  zoom: window.innerWidth < 600 ? 12.4 : 13.2,
  bearing: -28,
  pitch: 0,
  minZoom: 9,
  maxZoom: 19,
  maxPitch: 75,
  maxBounds: [[29.9, 50.1], [31.2, 50.75]],
  attributionControl: { compact: true },
  fadeDuration: 150,
});
map.touchPitch.enable();
window.__map = map;
// deck.gl's interleaved renderer reads map.transform.height (MapLibre 6 no longer exposes it)
if (!map.transform) {
  Object.defineProperty(map, 'transform', {
    configurable: true,
    get: () => map._transform || { height: map.getContainer().clientHeight, width: map.getContainer().clientWidth },
  });
}

const overlay = new MapboxOverlay({ interleaved: true, layers: [], pickingRadius: 14, useDevicePixels: Math.min(window.devicePixelRatio, 2) });
map.addControl(overlay);

// mask icon for vehicles: a dot with a pointed nose (points north at angle 0)
const ICON = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.beginPath(); g.arc(32, 36, 17, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.moveTo(32, 3); g.lineTo(46, 26); g.lineTo(18, 26); g.closePath(); g.fill();
  return c.toDataURL();
})();
const ICON_MAP = { v: { x: 0, y: 0, width: 64, height: 64, anchorY: 36, mask: true } };

await new Promise((r) => (map.loaded() ? r() : map.on('load', r)));

// ---------------------------------------------------------------- static map layers
const beforeLabels = firstSymbolId(map);

// 3D buildings
map.addLayer({
  id: 'tk-buildings', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13,
  paint: {
    'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 10], 0, '#111622', 40, '#172033', 120, '#1f2b45'],
    'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13, 0, 14.5, ['coalesce', ['get', 'render_height'], 10]],
    'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
    'fill-extrusion-opacity': 0.88,
  },
}, beforeLabels);

// distance rings around Khreshchatyk
const RINGS = [1000, 2000, 3000, 5000];
map.addSource('tk-rings', {
  type: 'geojson',
  data: { type: 'FeatureCollection', features: RINGS.map((r) => ({ type: 'Feature', properties: { r }, geometry: { type: 'LineString', coordinates: circle(KHRESHCHATYK, r) } })) },
});
map.addSource('tk-ring-labels', {
  type: 'geojson',
  data: { type: 'FeatureCollection', features: RINGS.map((r) => ({ type: 'Feature', properties: { t: `${r / 1000} km` }, geometry: { type: 'Point', coordinates: [KHRESHCHATYK[0], KHRESHCHATYK[1] + r / 110574] } })) },
});
map.addSource('tk-center', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'Point', coordinates: KHRESHCHATYK }, properties: {} } });
map.addLayer({ id: 'tk-rings', type: 'line', source: 'tk-rings', layout: { visibility: 'none' }, paint: { 'line-color': '#9fb3d9', 'line-opacity': 0.45, 'line-width': 1.2, 'line-dasharray': [3, 3] } });
map.addLayer({ id: 'tk-ring-labels', type: 'symbol', source: 'tk-ring-labels', layout: { visibility: 'none', 'text-field': ['get', 't'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-offset': [0, -0.7] }, paint: { 'text-color': '#c3d0ea', 'text-halo-color': '#06080d', 'text-halo-width': 1.5 } });
map.addLayer({ id: 'tk-center', type: 'circle', source: 'tk-center', layout: { visibility: 'none' }, paint: { 'circle-radius': 4, 'circle-color': '#fff', 'circle-stroke-color': '#9fb3d9', 'circle-stroke-width': 2 } });

// ---------------------------------------------------------------- metro (timetable only)
async function loadMetro() {
  metro = await getJSON('/api/metro');
  map.addSource('tk-metro-lines', { type: 'geojson', data: metro.lines });
  map.addSource('tk-metro-stations', { type: 'geojson', data: metro.stations });
  map.addLayer({ id: 'tk-metro-glow', type: 'line', source: 'tk-metro-lines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4, 15, 12], 'line-opacity': 0.08, 'line-blur': 4 } }, beforeLabels);
  map.addLayer({ id: 'tk-metro-lines', type: 'line', source: 'tk-metro-lines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.4, 15, 3.2], 'line-opacity': 0.42, 'line-dasharray': [2, 1.2] } }, beforeLabels);
  map.addLayer({ id: 'tk-metro-stations', type: 'circle', source: 'tk-metro-stations', paint: {
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.2, 13, 3.6, 16, 6],
    'circle-color': ['case', ['==', ['get', 'hallsOpen'], 0], '#06080d', '#0b0f17'],
    'circle-stroke-color': ['case', ['==', ['get', 'hallsOpen'], 0], '#666', ['get', 'color']],
    'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 15, 2],
    'circle-opacity': 0.85, 'circle-stroke-opacity': 0.6,
  } });
  map.addLayer({ id: 'tk-metro-names', type: 'symbol', source: 'tk-metro-stations', minzoom: 13.2, layout: {
    'text-field': ['get', 'en'], 'text-font': ['Noto Sans Regular'], 'text-size': 10.5, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true,
  }, paint: { 'text-color': ['get', 'color'], 'text-opacity': 0.65, 'text-halo-color': '#06080d', 'text-halo-width': 1.2 } });
}
loadMetro().catch((e) => { console.error(e); toast('Metro layer unavailable right now'); });

// ---------------------------------------------------------------- rain (EUMETSAT satellite precipitation)
const radar = { frames: [], i: 0, timer: 0, latest: null };
async function loadRadar() {
  const info = await getJSON('/api/radar');
  if (!info.frames?.length || info.latest === radar.latest) return;
  radar.latest = info.latest;
  for (const t of radar.frames) for (const k of ['tk-rain-', 'tk-cloud-']) { if (map.getLayer(k + t)) map.removeLayer(k + t); if (map.getSource(k + t)) map.removeSource(k + t); }
  radar.frames = info.frames;
  for (const t of radar.frames) {
    map.addSource('tk-cloud-' + t, { type: 'raster', tiles: [`/clouds/${t}/{z}/{x}/{y}.png`], tileSize: 256, maxzoom: 7, attribution: 'Clouds: © EUMETSAT' });
    map.addLayer({ id: 'tk-cloud-' + t, type: 'raster', source: 'tk-cloud-' + t, layout: { visibility: vis.radar ? 'visible' : 'none' },
      paint: { 'raster-opacity': 0, 'raster-opacity-transition': { duration: 600 }, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } }, map.getLayer('tk-metro-glow') ? 'tk-metro-glow' : beforeLabels);
    map.addSource('tk-rain-' + t, { type: 'raster', tiles: [`/radar/${t}/{z}/{x}/{y}.png`], tileSize: 256, maxzoom: 8, attribution: 'Rain: © EUMETSAT H SAF' });
    map.addLayer({ id: 'tk-rain-' + t, type: 'raster', source: 'tk-rain-' + t, layout: { visibility: vis.radar ? 'visible' : 'none' },
      paint: { 'raster-opacity': 0, 'raster-opacity-transition': { duration: 600 }, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } }, map.getLayer('tk-metro-glow') ? 'tk-metro-glow' : beforeLabels);
  }
  radar.i = radar.frames.length - 1;
  showRadarFrame();
}
function radarFrameFor(T) {
  let k = -1;
  for (let i = 0; i < radar.frames.length; i++) if (radar.frames[i] <= T) k = i;
  return k;
}
function showRadarFrame() {
  radar.frames.forEach((t, i) => {
    const on = i === radar.i;
    if (map.getLayer('tk-rain-' + t)) map.setPaintProperty('tk-rain-' + t, 'raster-opacity', on ? ['interpolate', ['linear'], ['zoom'], 9, 0.66, 14, 0.5, 17, 0.32] : 0);
    // clouds are ~3 km pixels: lovely over the city, a grey wash at street level, so fade them out
    if (map.getLayer('tk-cloud-' + t)) map.setPaintProperty('tk-cloud-' + t, 'raster-opacity', on ? ['interpolate', ['linear'], ['zoom'], 9, 0.34, 12.5, 0.22, 14.5, 0] : 0);
  });
  const t = radar.frames[radar.i];
  $('c-rain').textContent = t ? `${kyivHM(t)} (${radar.i === radar.frames.length - 1 ? 'latest' : 'loop'})` : '–';
}
function radarTick() {
  if (!radar.frames.length) return;
  if (replay) {
    const k = radarFrameFor(replay.T);
    if (k !== radar.i && k >= 0) { radar.i = k; showRadarFrame(); }
    return;
  }
  // loop the last two hours of rain, pausing on the newest frame
  radar.hold = (radar.hold || 0) + 1;
  const last = radar.i === radar.frames.length - 1;
  if (last && radar.hold < 4) return;
  radar.hold = 0;
  radar.i = (radar.i + 1) % radar.frames.length;
  showRadarFrame();
}
loadRadar().catch((e) => console.warn('radar', e));
setInterval(radarTick, 750);

// ---------------------------------------------------------------- webcams
let cams = [];
const camMarkers = new Map();
const CAM_SVG = '<svg viewBox="0 0 24 24"><path d="M4 7h11a2 2 0 0 1 2 2v1.5l4-2.5v8l-4-2.5V15a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z"/></svg>';
async function loadCams() {
  cams = await getJSON('/api/cams');
  for (const cam of cams) {
    let m = camMarkers.get(cam.id);
    if (!m) {
      const el = document.createElement('div');
      el.className = 'cam-marker';
      el.innerHTML = `<div class="c">${CAM_SVG}</div>`;
      el.title = cam.name;
      el.addEventListener('click', (e) => { e.stopPropagation(); ignoreMapClickUntil = performance.now() + 400; openCam(cam.id); });
      m = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([cam.lon, cam.lat]).addTo(map);
      camMarkers.set(cam.id, m);
    }
    const el = m.getElement();
    el.classList.toggle('live', cam.live);
    el.classList.toggle('off', !cam.live);
    el.title = `${cam.name} — ${cam.live ? 'live now' : 'offline now'}`;
    el.style.display = vis.cams ? '' : 'none';
  }
  const n = cams.filter((c) => c.live).length;
  $('c-cams').textContent = `${n} of ${cams.length}`;
  if (selected?.kind === 'cam' && !selected.video) openCam(selected.id, true);
}
loadCams().catch((e) => console.warn('cams', e));
setInterval(() => loadCams().catch(() => {}), 60_000);

// ---------------------------------------------------------------- live data
async function loadMeta() {
  const m = await getJSON('/api/meta');
  routes = m.routes;
  sources = m.sources;
}
async function loadLive() {
  const d = await getJSON('/api/live');
  applyStatus(d);
  for (const v of d.v) live.upsert(v);
}
function applyStatus(s) {
  status = s;
  serverOffset = s.now - Date.now() / 1000;
  if (s.delay) delay = s.delay;
  if (!replay) renderCounts(s.counts);
  if (s.radar && s.radar !== radar.latest) loadRadar().catch(() => {});
  if (s.cams && cams.length && s.cams.live !== cams.filter((c) => c.live).length) loadCams().catch(() => {});
  updateModeline();
}

let es;
function connect() {
  es = new EventSource('/api/stream');
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    applyStatus(msg);
    if (msg.type === 'tick') for (const v of msg.v) live.upsert(v);
  };
  es.onopen = () => { if (connect.opened) loadLive().catch(() => {}); connect.opened = true; };
  es.onerror = () => { setLive(false); };
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadLive().catch(() => {}); });
setInterval(() => live.prune(nowS() - 15 * 60), 60_000);

await loadMeta().catch((e) => console.warn(e));
await loadLive().catch((e) => { console.warn(e); toast('Live feed unreachable — retrying'); });
connect();

// ---------------------------------------------------------------- counters / status line
function setNum(id, n) {
  const el = $(id);
  const s = String(n);
  if (el.textContent !== s) {
    el.textContent = s;
    if (lastCounts[id] !== undefined) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
    lastCounts[id] = n;
  }
}
function renderCounts(c) {
  if (!c) return;
  setNum('c-tram', c.tram); setNum('c-trolleybus', c.trolleybus); setNum('c-bus', c.bus);
  const moving = c.movingTram + c.movingTrolleybus + c.movingBus;
  setNum('c-total', moving);
  for (const m of ['tram', 'trolleybus', 'bus']) {
    $('a-' + m).textContent = c[m];
    $('m-' + m).textContent = c['moving' + m[0].toUpperCase() + m.slice(1)];
  }
  $('a-all').textContent = c.tram + c.trolleybus + c.bus;
  $('m-all').textContent = moving;
}
function setLive(ok) {
  const d = $('live-dot');
  d.className = 'dot ' + (replay ? 'replay' : ok ? 'live' : 'err');
}
function updateModeline() {
  const el = $('modeline');
  if (replay) { el.textContent = `Replay of recorded GPS · ×${replay.speed}`; setLive(true); return; }
  if (!status) return;
  const fresh = status.ok && nowS() - status.feedT < 240;
  setLive(fresh);
  el.textContent = fresh
    ? `Live GPS · drawn ${mmss(delayShown)} behind to glide between real fixes`
    : `Live feed not answering (${status.error || 'stale'}) — retrying every 10 s`;
}
setInterval(() => { $('clock').textContent = kyivHM(nowS()); updateModeline(); }, 1000);
$('clock').textContent = kyivHM(nowS());

$('counter-toggle').addEventListener('click', () => {
  const more = $('counter-more');
  more.hidden = !more.hidden;
  $('counter-toggle').setAttribute('aria-expanded', String(!more.hidden));
});
$('open-about').addEventListener('click', (e) => { e.preventDefault(); openAbout(); });

// ---------------------------------------------------------------- per-frame rendering
let trips = [], tripsVersion = -1, tripsStore = null, tripsBuiltAt = 0;
let tripsShown = [], tripsShownKey = '';
let heads = [];
let lastFrame = performance.now();

function sizeForZoom(z) {
  return z < 11 ? 9 : z < 13 ? 9 + (z - 11) * 1.8 : z < 16 ? 12.6 + (z - 13) * 2.6 : 20.4 + (z - 16) * 2.6;
}

function frame(now) {
  const dt = Math.min(0.25, (now - lastFrame) / 1000);
  lastFrame = now;
  // ease display delay changes so the whole city never jumps
  delayShown += (delay - delayShown) * Math.min(1, dt * 0.2);
  if (replay && replay.playing) {
    replay.T = Math.min(replay.to, replay.T + dt * replay.speed);
    if (replay.T >= replay.to) { replay.playing = false; syncReplayUI(); toast('End of recorded hour — tap LIVE to return'); }
    updateReplayClock();
  }
  const s = store();
  const T = displayT();
  const hold = replay ? 240 : 360;

  // trails geometry (rebuild when tracks change)
  if (s !== tripsStore || (s.version !== tripsVersion && now - tripsBuiltAt > 1000)) {
    trips = s.trips(BASE);
    tripsVersion = s.version; tripsStore = s; tripsBuiltAt = now;
  }

  const key = `${tripsVersion}|${vis.tram}|${vis.trolleybus}|${vis.bus}|${replay ? 'r' : 'l'}`;
  if (key !== tripsShownKey) { tripsShown = trips.filter((t) => vis[t.mode]); tripsShownKey = key; }

  heads = [];
  for (const veh of s.v.values()) {
    const m = veh.meta.m;
    if (!vis[m]) continue;
    const p = s.at(veh, T, hold);
    if (!p) continue;
    heads.push({ id: veh.id, m, lon: p.lon, lat: p.lat, b: p.b, n: veh.meta.n, moving: p.moving });
  }

  const z = map.getZoom();
  const mapBearing = map.getBearing();
  const size = sizeForZoom(z) * (map.getPitch() > 30 ? 1.12 : 1);
  const selId = selected?.kind === 'vehicle' ? selected.id : null;
  const selHead = selId ? heads.find((h) => h.id === selId) : null;
  const trailLen = replay ? Math.min(900, Math.max(120, replay.speed * 3)) : 110;

  const layers = [];
  if (selShape && selId) {
    layers.push(new PathLayer({ id: 'sel-route', data: [selShape], getPath: (d) => d.coords, getColor: [...MODE[selShape.mode].color, 110], getWidth: 4, widthUnits: 'pixels', capRounded: true, jointRounded: true }));
  }
  if (vis.trails) {
    layers.push(new TripsLayer({
      id: 'trails', data: tripsShown, getPath: (d) => d.path, getTimestamps: (d) => d.times,
      getColor: (d) => MODE[d.mode].color, widthMinPixels: Math.max(1.5, size * 0.28), getWidth: 3, capRounded: true, jointRounded: true,
      trailLength: trailLen, currentTime: T - BASE, fadeTrail: true, opacity: 0.85,

    }));
  }
  if (selHead) {
    layers.push(new ScatterplotLayer({ id: 'sel-ring', data: [selHead], getPosition: (d) => [d.lon, d.lat], getRadius: size * 1.25 + 4 + Math.sin(now / 250) * 1.5, radiusUnits: 'pixels', stroked: true, filled: false, getLineColor: [255, 255, 255, 220], lineWidthMinPixels: 2 }));
  }
  layers.push(new IconLayer({
    id: 'heads-shadow', data: heads, iconAtlas: ICON, iconMapping: ICON_MAP, getIcon: () => 'v', billboard: true,
    getPosition: (d) => [d.lon, d.lat], getAngle: (d) => mapBearing - d.b, getSize: size + 3.5, sizeUnits: 'pixels', getColor: [5, 7, 12, 235],
    updateTriggers: { getPosition: T, getAngle: [T, mapBearing] }, parameters: { depthCompare: 'always' },
  }));
  layers.push(new IconLayer({
    id: 'heads', data: heads, iconAtlas: ICON, iconMapping: ICON_MAP, getIcon: () => 'v', billboard: true, pickable: true,
    getPosition: (d) => [d.lon, d.lat], getAngle: (d) => mapBearing - d.b, getSize: size, sizeUnits: 'pixels',
    getColor: (d) => [...MODE[d.m].color, d.moving ? 255 : 200],
    updateTriggers: { getPosition: T, getAngle: [T, mapBearing], getColor: T }, parameters: { depthCompare: 'always' },
  }));
  if (vis.labels && z >= 14.2) {
    layers.push(new TextLayer({
      id: 'labels', data: heads, getPosition: (d) => [d.lon, d.lat], getText: (d) => d.n, getSize: Math.min(15, 10 + (z - 14) * 1.5),
      getPixelOffset: [0, -(size * 0.9 + 9)], getColor: [235, 240, 250, 255], fontFamily: '-apple-system, Inter, Roboto, sans-serif', fontWeight: 700,
      characterSet: 'auto', outlineWidth: 3, outlineColor: [5, 7, 12, 255], fontSettings: { sdf: true, buffer: 4 },
      updateTriggers: { getPosition: T }, parameters: { depthCompare: 'always' },
    }));
  }
  overlay.setProps({ layers });

  // camera follow
  if (following && selHead) {
    const c = map.getCenter();
    const f = Math.min(1, dt * 3);
    map.jumpTo({ center: [c.lng + (selHead.lon - c.lng) * f, c.lat + (selHead.lat - c.lat) * f] });
  }
  // compass
  $('compass-needle').style.transform = `rotate(${-map.getBearing()}deg)`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// replay counters + open sheet refresh once a second
setInterval(() => {
  if (replay) renderCounts(replay.store.countsAt(replay.T));
  if (selected?.kind === 'vehicle') renderVehicleSheet();
}, 1000);

// ---------------------------------------------------------------- picking / sheets
map.on('click', (e) => {
  if (performance.now() < ignoreMapClickUntil) return;
  const info = overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 16, layerIds: ['heads'] });
  if (info?.object) return selectVehicle(info.object.id);
  if (vis.metro && map.getLayer('tk-metro-stations')) {
    const r = 14;
    const fs = map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ['tk-metro-stations'] });
    if (fs.length) return openStation(fs[0].properties.code);
  }
  if (selected) closeSheet();
});
map.on('mousemove', (e) => {
  const info = overlay.pickObject({ x: e.point.x, y: e.point.y, radius: 8, layerIds: ['heads'] });
  const st = !info && vis.metro && map.getLayer('tk-metro-stations') && map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: ['tk-metro-stations'] }).length;
  map.getCanvas().style.cursor = info?.object || st ? 'pointer' : '';
});

function layoutForSheet() {
  const sh = $('sheet');
  const h = sh.hidden || window.innerWidth >= 760 ? 0 : sh.offsetHeight;
  document.documentElement.style.setProperty('--sheet-h', h + 'px');
}
function openSheet(html) {
  const body = $('sheet-body');
  // keep scroll position when a sheet refreshes itself
  const keep = $('sheet').hidden ? 0 : $('sheet').scrollTop;
  $('sheet').hidden = false; // visible before content so embedded players size correctly
  body.innerHTML = html;
  $('sheet').scrollTop = keep;
  layoutForSheet();
}
function closeSheet() {
  selected = null; selShape = null; following = false;
  $('sheet').hidden = true;
  $('sheet-body').innerHTML = '';
  layoutForSheet();
}
window.addEventListener('resize', layoutForSheet);
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => {
  const which = b.dataset.close;
  if (which === 'sheet') closeSheet(); else togglePanel(which, false);
}));
// swipe the sheet down to close it
{
  let y0 = null;
  const sh = $('sheet');
  sh.addEventListener('touchstart', (e) => { y0 = sh.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
  sh.addEventListener('touchend', (e) => { if (y0 !== null && e.changedTouches[0].clientY - y0 > 70) closeSheet(); y0 = null; }, { passive: true });
}

async function selectVehicle(id) {
  const veh = store().v.get(id);
  if (!veh) return;
  selected = { kind: 'vehicle', id };
  following = false;
  selShape = null;
  renderVehicleSheet();
  const sh = veh.meta.sh;
  if (sh) {
    try {
      const g = await getJSON('/api/shape/' + encodeURIComponent(sh));
      if (selected?.id === id) selShape = { id: sh, coords: g.coords, mode: veh.meta.m };
    } catch { /* route outline is optional */ }
  }
}

function compass(b) { return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((b % 360) + 360) % 360 / 45) % 8]; }

function renderVehicleSheet() {
  const s = store();
  const veh = s.v.get(selected.id);
  if (!veh) { openSheet('<p class="note">This vehicle is no longer in the feed.</p>'); return; }
  const m = veh.meta;
  const r = routes[m.r] || {};
  const mode = MODE[m.m];
  const T = displayT();
  const p = s.at(veh, T, 600);
  const lastFix = m.lt;
  const kmh = m.v ? Math.round(m.v * 3.6) : null;
  const avgKmh = m.a != null ? Math.round(m.a * 3.6) : null;
  const dirLine = m.d ? `→ ${esc(m.d)}` : p ? `heading ${compass(p.b)}` : '';
  const html = `
    <div class="sh-head">
      <div class="route-badge ${m.m}">${esc(m.n || r.s || '?')}</div>
      <div>
        <div class="sh-title">${mode.name} ${esc(m.n || r.s || '')}</div>
        <div class="sh-dir">${dirLine}</div>
        <div class="sh-sub">${esc(r.l || '')}</div>
      </div>
    </div>
    <dl class="kv">
      <dt>Fleet number</dt><dd>${esc(m.p || '—')}</dd>
      <dt>Speed</dt><dd>${avgKmh != null ? `${avgKmh} km/h <small class="dim">average between its last two fixes</small>` : '—'}${kmh ? ` · ${kmh} km/h reported` : ''}</dd>
      <dt>Last GPS fix</dt><dd>${lastFix ? `${kyivHMS(lastFix)} · ${ago(nowS() - lastFix)}` : '—'}</dd>
      <dt>On the map</dt><dd>${p ? (replay ? `replay ${kyivHMS(T)}` : `${kyivHMS(T)} (${mmss(nowS() - T)} behind)`) : 'not on the map at this moment'}${p && !p.moving ? ' · standing' : ''}</dd>
      <dt>Track</dt><dd>${m.sh ? 'following its route between fixes' : 'off its published route — straight line between fixes'}</dd>
    </dl>
    <div class="actions">
      <button class="btn ${following ? 'on' : 'primary'}" id="sh-follow">${following ? 'Following ✓' : 'Follow'}</button>
      <button class="btn" id="sh-zoom">Zoom to</button>
      ${r.s ? `<a class="btn" href="https://kpt.kyiv.ua/schedule/${m.m === 'tram' ? 'tram' : m.m === 'trolleybus' ? 'trolleybus' : 'bus'}/${encodeURIComponent(r.s)}" target="_blank" rel="noopener">Timetable ↗</a>` : ''}
    </div>
    <p class="note">Real GPS from Kyivpastrans’ on-board equipment, published about every two minutes. Between two real fixes the vehicle glides along its route; it is never moved past its latest fix.</p>`;
  openSheet(html);
  $('sh-follow').onclick = () => { following = !following; if (following) { tour.stop(); map.easeTo({ zoom: Math.max(map.getZoom(), 15.5), duration: 800 }); } renderVehicleSheet(); };
  $('sh-zoom').onclick = () => { if (p) map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 16), duration: 1200 }); };
}

function intervalNow(line) {
  const rows = metro?.intervals?.[line];
  if (!rows) return null;
  const k = kyivParts(nowS());
  const hol = k.weekday === 'Sat' || k.weekday === 'Sun';
  const row = rows.find((r) => { const [a, b] = r.period.split('-').map((x) => parseInt(x, 10)); return k.hour >= a && k.hour < (b || 24); });
  if (!row) return { closed: true, hol };
  return { hol, period: row.period, fwd: hol ? row.holiday : row.weekday, back: hol ? row.holidayEvening : row.weekdayEvening };
}

function openStation(code) {
  const f = metro?.stations.features.find((x) => x.properties.code === code);
  if (!f) return;
  selected = { kind: 'station', id: code };
  following = false; selShape = null;
  const p = f.properties;
  const trains = typeof p.trains === 'string' ? JSON.parse(p.trains) : p.trains;
  const transfer = typeof p.metroTransfer === 'string' ? JSON.parse(p.metroTransfer) : p.metroTransfer;
  const iv = intervalNow(p.line);
  const enName = (uk) => metro.stations.features.find((x) => x.properties.name === uk)?.properties.en || uk;
  for (const t of trains) if (t.towards) t.towardsEn = enName(t.towards);
  const fwd = trains.find((t) => /прям/i.test(t.dir)), back = trains.find((t) => !/прям/i.test(t.dir));
  const closed = p.hallsOpen === 0;
  const html = `
    <div class="sh-head">
      <div class="line-badge" style="background:${p.color}">${esc(p.lineId)}</div>
      <div>
        <div class="sh-title">${esc(p.en)}</div>
        <div class="sh-sub">${esc(p.name)} · ${esc(p.line)} line</div>
      </div>
    </div>
    <p style="margin:12px 0 4px"><span class="warn">Timetable only · not live</span></p>
    <dl class="kv">
      <dt>Today</dt><dd>${closed ? '<span class="status-off">Station closed</span>' : `open ${esc(p.opens || '?')}–${esc(p.closes || '?')}`}</dd>
      <dt>Entrances</dt><dd>${p.hallsOpen ?? '?'} of ${p.halls ?? '?'} open</dd>
      ${iv && !iv.closed ? `<dt>Scheduled interval</dt><dd>${esc(iv.fwd)} min towards ${esc(fwd?.towardsEn || '…')}<br>${esc(iv.back)} min towards ${esc(back?.towardsEn || '…')}<br><small class="dim">${iv.hol ? 'weekend' : 'weekday'} timetable, ${esc(iv.period)}</small></dd>` : iv?.closed ? '<dt>Scheduled interval</dt><dd>no service this hour</dd>' : ''}
      ${transfer?.length ? `<dt>Transfer</dt><dd>${transfer.map(esc).join(', ')}</dd>` : ''}
    </dl>
    <table class="tt"><thead><tr><th>Towards</th><th>First train</th><th>Last train</th></tr></thead><tbody>
      ${trains.map((t) => `<tr><td>${esc(t.towardsEn || t.dir)}</td><td>${esc(t.first || '—')}</td><td>${esc(t.last || '—')}</td></tr>`).join('')}
    </tbody></table>
    <p class="note">The Kyiv Metro publishes no live train positions, so no trains are drawn. Hours, entrances, intervals and first/last trains come from the city’s official open-data GIS (${metro.fetchedAt ? 'fetched ' + new Date(metro.fetchedAt).toLocaleDateString() : ''}).</p>`;
  openSheet(html);
}

function openCam(id, refreshOnly = false) {
  const cam = cams.find((c) => c.id === id);
  if (!cam) return;
  if (refreshOnly && selected?.kind === 'cam' && selected.video) return;
  selected = { kind: 'cam', id, video: false };
  following = false; selShape = null;
  const checked = cam.checkedAt ? `${kyivHM(cam.checkedAt)} (${ago(nowS() - cam.checkedAt)})` : 'not yet';
  let body;
  if (cam.live && cam.embed) {
    selected.video = true;
    body = `<div class="video"><iframe src="${esc(cam.embed)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" title="${esc(cam.name)}"></iframe></div>
      <p class="note">${esc(cam.provider)}${cam.title ? ' · “' + esc(cam.title) + '”' : ''} · starts muted, tap the video for sound. <a href="${esc(cam.link)}" target="_blank" rel="noopener">Open ↗</a></p>`;
  } else if (cam.live && cam.link) {
    body = `<p><span class="status-live">● Live now</span> on ${esc(cam.provider)}, which doesn’t allow playing inside other apps.</p>
      <div class="actions"><a class="btn primary" href="${esc(cam.link)}" target="_blank" rel="noopener">Watch live ↗</a></div>`;
  } else {
    body = `<p><span class="status-off">● Offline right now</span></p>
      <p class="note">Checked ${checked}: ${esc(cam.note || 'not broadcasting')}.</p>
      <p class="note">Most public cameras in central Kyiv have been taken off the air during the war. Tiny Kyiv re-checks every source every 5 minutes; this dot turns green and becomes playable by itself as soon as a stream is back.</p>`;
  }
  openSheet(`
    <div class="sh-head"><div class="route-badge" style="background:${cam.live ? 'var(--cam)' : '#3a4152'};font-size:18px">📷</div>
      <div><div class="sh-title">${esc(cam.name)}</div><div class="sh-sub">${esc(cam.uk)}</div></div></div>
    ${body}`);
}

function openAbout() {
  selected = { kind: 'about' };
  following = false; selShape = null;
  const s = sources;
  const li = (k, extra = '') => (s[k] ? `<li><a href="${esc(s[k].url)}" target="_blank" rel="noopener">${esc(s[k].name)}</a>${extra}</li>` : '');
  openSheet(`
    <div class="sh-title">About the data</div>
    <ul class="note" style="padding-left:18px;line-height:1.6">
      ${li('vehicles', ' — every Kyivpastrans tram, trolleybus and bus with GPS. Polled every 10 s; the operator publishes fixes about every 2 min.')}
      ${li('routes', ' — route names, destinations and street geometry.')}
      ${li('metro', ' — station hours, open entrances, intervals, first/last trains. <b>Timetable only.</b>')}
      ${li('radar', ' — satellite rain rate, new frame every 15 min. Ukraine publishes no ground-radar feed.')}
      <li>Webcams — public YouTube / SkylineWebcams streams, re-checked every 5 min.</li>
      ${li('map')}
    </ul>
    <p class="note">Nothing on this map is simulated. Positions are drawn ${mmss(delayShown)} behind real time so each vehicle can move between two real GPS fixes instead of jumping. Everything recorded is kept as a rolling history for replay.</p>`);
}

// ---------------------------------------------------------------- controls
function togglePanel(id, force) {
  const el = $(id);
  const show = force ?? el.hidden;
  el.hidden = !show;
  if (id === 'layers') { $('btn-layers').classList.toggle('on', show); $('btn-layers').setAttribute('aria-expanded', String(show)); }
}

function setRings(on) {
  vis.rings = on;
  for (const id of ['tk-rings', 'tk-ring-labels', 'tk-center']) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  document.querySelector('[data-layer="rings"]').checked = on;
}

$('btn-home').addEventListener('click', () => {
  tour.stop(); following = false;
  setRings(true);
  map.flyTo({ center: KHRESHCHATYK, zoom: window.innerWidth < 600 ? 12.6 : 13.3, bearing: -28, pitch: map.getPitch() > 10 ? 50 : 0, duration: 1800, essential: true });
});

function syncTilt() {
  const on = map.getPitch() > 10;
  $('btn-tilt').classList.toggle('on', on);
  $('btn-tilt').setAttribute('aria-pressed', String(on));
  $('btn-tilt').title = on ? 'Back to flat 2D' : 'Tilt to 3D';
  $('btn-tilt').querySelector('.ctl-text').textContent = on ? '2D' : '3D';
}
$('btn-tilt').addEventListener('click', () => {
  tour.stop();
  const on = map.getPitch() > 10;
  map.easeTo({ pitch: on ? 0 : 62, zoom: on ? map.getZoom() : Math.max(map.getZoom(), 14.2), duration: 1200 });
});
map.on('pitchend', syncTilt);
map.on('pitch', syncTilt);

$('btn-compass').addEventListener('click', () => { tour.stop(); map.easeTo({ bearing: 0, duration: 700 }); });
$('btn-layers').addEventListener('click', () => togglePanel('layers'));

document.querySelectorAll('[data-layer]').forEach((inp) => inp.addEventListener('change', () => {
  const k = inp.dataset.layer;
  const on = inp.checked;
  vis[k] = on;
  if (k === 'metro') {
    for (const id of ['tk-metro-glow', 'tk-metro-lines', 'tk-metro-stations', 'tk-metro-names']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    $('metro-badge').hidden = !on;
  } else if (k === 'cams') {
    for (const m of camMarkers.values()) m.getElement().style.display = on ? '' : 'none';
  } else if (k === 'radar') {
    for (const t of radar.frames) for (const k of ['tk-rain-', 'tk-cloud-']) if (map.getLayer(k + t)) map.setLayoutProperty(k + t, 'visibility', on ? 'visible' : 'none');
  } else if (k === 'buildings') {
    map.setLayoutProperty('tk-buildings', 'visibility', on ? 'visible' : 'none');
  } else if (k === 'rings') {
    setRings(on);
  } else if (k === 'autopilot') {
    if (!on) tour.stop();
  }
  if (selected?.kind === 'vehicle' && !vis[store().v.get(selected.id)?.meta.m]) closeSheet();
}));

// ---------------------------------------------------------------- replay
async function startReplay() {
  tour.stop();
  closeSheet();
  togglePanel('layers', false);
  $('replay').hidden = false;
  $('controls').style.bottom = '';
  $('rp-range').textContent = 'loading the recorded hour…';
  try {
    const now = nowS();
    const d = await getJSON(`/api/history?from=${Math.floor(now - 3600)}&to=${Math.floor(now)}`);
    const st = new Store();
    st.load(d.v);
    const [lo] = st.range();
    const to = now - delayShown;
    const from = Math.max(d.from, Number.isFinite(lo) ? lo : d.from);
    replay = { store: st, from, to, T: from, speed: replay?.speed || 60, playing: true };
    const mins = Math.round((to - from) / 60);
    $('rp-range').textContent = `${kyivHM(from)} → ${kyivHM(to)} · ${mins} min recorded${mins < 55 ? ' (history fills up as Tiny Kyiv keeps running)' : ''}`;
    document.body.classList.add('replaying');
    syncReplayUI();
    updateModeline();
    renderCounts(st.countsAt(replay.T));
    radar.i = Math.max(0, radarFrameFor(replay.T)); showRadarFrame();
  } catch (e) {
    $('replay').hidden = true;
    toast('Could not load history: ' + e.message);
  }
}
function stopReplay() {
  replay = null;
  $('replay').hidden = true;
  document.body.classList.remove('replaying');
  if (selected?.kind === 'vehicle') closeSheet();
  if (status) renderCounts(status.counts);
  radar.i = radar.frames.length - 1; showRadarFrame();
  updateModeline();
}
function syncReplayUI() {
  if (!replay) return;
  $('rp-play').textContent = replay.playing ? '❚❚' : '▶';
  $('rp-play').setAttribute('aria-label', replay.playing ? 'Pause' : 'Play');
  document.querySelectorAll('.spd').forEach((b) => b.classList.toggle('on', +b.dataset.speed === replay.speed));
  updateReplayClock();
}
let scrubbing = false;
function updateReplayClock() {
  if (!replay) return;
  $('rp-clock').textContent = kyivHMS(replay.T);
  if (!scrubbing) $('rp-scrub').value = String(Math.round(((replay.T - replay.from) / Math.max(1, replay.to - replay.from)) * 1000));
}
$('btn-replay').addEventListener('click', () => (replay ? stopReplay() : startReplay()));
$('rp-live').addEventListener('click', stopReplay);
$('rp-play').addEventListener('click', () => {
  if (!replay) return;
  if (!replay.playing && replay.T >= replay.to - 1) replay.T = replay.from; // restart from the beginning
  replay.playing = !replay.playing;
  syncReplayUI();
});
document.querySelectorAll('.spd').forEach((b) => b.addEventListener('click', () => { if (!replay) return; replay.speed = +b.dataset.speed; syncReplayUI(); updateModeline(); }));
const scrub = $('rp-scrub');
scrub.addEventListener('input', () => {
  if (!replay) return;
  scrubbing = true;
  replay.T = replay.from + (scrub.value / 1000) * (replay.to - replay.from);
  for (const veh of replay.store.v.values()) veh.idx = 0;
  $('rp-clock').textContent = kyivHMS(replay.T);
});
scrub.addEventListener('change', () => { scrubbing = false; });

// ---------------------------------------------------------------- idle autopilot
const tour = new Tour(map, {
  onStart: () => { $('autopilot').hidden = false; following = false; },
  onStop: () => { $('autopilot').hidden = true; },
});
let lastInput = performance.now();
const onInput = () => { lastInput = performance.now(); if (tour.active) tour.stop(); };
for (const ev of ['pointerdown', 'wheel', 'keydown', 'touchstart']) window.addEventListener(ev, onInput, { capture: true, passive: true });
setInterval(() => {
  if (!vis.autopilot || tour.active || following || document.hidden) return;
  if (selected?.kind === 'cam' && selected.video) return; // someone is watching a camera
  if (performance.now() - lastInput >= IDLE_MS) {
    if (selected?.kind === 'about' || selected?.kind === 'station') closeSheet();
    togglePanel('layers', false);
    tour.start();
  }
}, 1000);

// expose for debugging / tests
window.__tk = { live, get replay() { return replay; }, tour, get heads() { return heads; }, selectVehicle, openStation, openCam, startReplay, stopReplay };
