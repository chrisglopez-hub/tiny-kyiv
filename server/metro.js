// Kyiv Metro — official city GIS layers (KYIV_API/transport_public), timetable data only.
// The metro publishes no live train positions, so nothing here moves.
import fs from 'node:fs/promises';
import path from 'node:path';

const BASE = 'https://gis.kyivcity.gov.ua/server/rest/services/KYIV_API/transport_public/FeatureServer';
const LAYERS = { stations: 4, segments: 5, transfers: 18, intervals: 19, firstLast: 20, hours: 21 };

export const LINE_STYLE = {
  'Святошинсько-Броварська': { id: 'M1', color: '#e8403a', en: 'Sviatoshynsko-Brovarska' },
  'Оболонсько-Теремківська': { id: 'M2', color: '#2f7fd8', en: 'Obolonsko-Teremkivska' },
  'Сирецько-Печерська': { id: 'M3', color: '#2fae5b', en: 'Syretsko-Pecherska' },
};

async function layer(id) {
  const url = `${BASE}/${id}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`metro layer ${id}: HTTP ${res.status}`);
  const j = await res.json();
  if (j.error) throw new Error(`metro layer ${id}: ${j.error.message}`);
  return j.features || [];
}

export async function loadMetro(dataDir) {
  const file = path.join(dataDir, 'metro.json');
  try {
    const raw = {};
    for (const [k, id] of Object.entries(LAYERS)) raw[k] = await layer(id);
    const built = build(raw);
    built.fetchedAt = new Date().toISOString();
    await fs.writeFile(file, JSON.stringify(built));
    console.log(`[metro] ${built.stations.features.length} stations, ${built.lines.features.length} lines from city GIS`);
    return built;
  } catch (e) {
    console.warn('[metro] fetch failed, using cached copy:', e.message);
    return JSON.parse(await fs.readFile(file, 'utf8'));
  }
}

function build(raw) {
  // line geometry: one direction's segments, chained in order
  const byLine = new Map();
  const terminals = new Map(); // line|direction -> terminal name (where trains in that direction go)
  for (const f of raw.segments) {
    const p = f.properties;
    const key = p.num_route;
    const dir = (p.napryamok || '').trim();
    const k2 = key + '|' + dir;
    const prevT = terminals.get(k2);
    if (!prevT || p.order_ > prevT.order) terminals.set(k2, { order: p.order_, name: p.to_stop_ });
    if (!/прям/i.test(dir)) continue;
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push({ order: p.order_, coords: f.geometry.coordinates, from: p.from_stop_, to: p.to_stop_ });
  }
  const lines = [];
  for (const [name, segs] of byLine) {
    segs.sort((a, b) => a.order - b.order);
    const coords = [];
    for (const s of segs) for (const c of s.coords) {
      const prev = coords[coords.length - 1];
      if (!prev || prev[0] !== c[0] || prev[1] !== c[1]) coords.push([+c[0].toFixed(6), +c[1].toFixed(6)]);
    }
    const st = LINE_STYLE[name] || { id: '?', color: '#888', en: name };
    lines.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { line: name, id: st.id, en: st.en, color: st.color } });
  }

  const fl = new Map();
  for (const f of raw.firstLast) {
    const p = f.properties;
    if (!fl.has(p.code1)) fl.set(p.code1, []);
    const term = terminals.get(p.line + '|' + (p.napryamok || '').trim());
    fl.get(p.code1).push({ dir: (p.napryamok || '').trim(), towards: term?.name || null, first: p.first_trn1 || null, last: p.last_trn1 || null });
  }
  const hours = new Map();
  for (const f of raw.hours) hours.set(f.properties.code1, f.properties);
  const transfers = new Map();
  for (const f of raw.transfers) {
    const p = f.properties;
    if (!transfers.has(p.from_code1)) transfers.set(p.from_code1, []);
    transfers.get(p.from_code1).push({ to: p.to_name, kind: p.comment || '' });
  }

  const stations = raw.stations.map((f) => {
    const p = f.properties;
    const h = hours.get(p.code1) || {};
    const st = LINE_STYLE[p.line] || { id: '?', color: '#888' };
    const tr = transfers.get(p.code1) || [];
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: f.geometry.coordinates.map((x) => +x.toFixed(6)) },
      properties: {
        code: p.code1,
        name: p.name,
        en: p.name_eng,
        line: p.line,
        lineId: st.id,
        color: st.color,
        halls: h.halls_cnt ?? null,
        hallsOpen: h.halls_open ?? null,
        opens: h.open_max || null,
        closes: h.close_min || null,
        trains: fl.get(p.code1) || [],
        metroTransfer: tr.filter((t) => /метро|пересад/i.test(t.kind) && !/наземн/i.test(t.kind)).map((t) => t.to),
        surfaceStops: tr.filter((t) => /наземн/i.test(t.kind)).length,
      },
    };
  });

  const intervals = {};
  for (const f of raw.intervals) {
    const p = f.properties;
    (intervals[p.line] ||= []).push({ period: p.timeperiod, weekday: (p.st_weekday || '').trim(), weekdayEvening: (p.rv_weekday || '').trim(), holiday: (p.st_holiday || '').trim(), holidayEvening: (p.rv_holiday || '').trim() });
  }
  for (const k in intervals) intervals[k].sort((a, b) => a.period.localeCompare(b.period));

  return {
    lines: { type: 'FeatureCollection', features: lines },
    stations: { type: 'FeatureCollection', features: stations },
    intervals,
    source: 'Kyiv City GIS open data (KYIV_API/transport_public layers 4, 5, 18–21)',
  };
}
