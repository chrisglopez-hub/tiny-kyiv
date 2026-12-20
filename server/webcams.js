// Public webcams in central Kyiv. Each camera lists every public source we know for it;
// the server re-checks them every few minutes and a camera is "live" only when one of its
// sources is broadcasting right now and can be played in the app.
// Positions are the cameras' published locations (landmarks), not live data.
import fs from 'node:fs/promises';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const CHECK_MS = 5 * 60_000;

const yt = (id) => ({ kind: 'yt-video', id });
const ytc = (id) => ({ kind: 'yt-channel', id });
const sky = (slug) => ({ kind: 'skyline', url: `https://www.skylinewebcams.com/en/webcam/ukraine/kyiv-city-council/kyiv/${slug}.html` });

export const CATALOG = [
  { id: 'maidan', name: 'Maidan Nezalezhnosti', uk: 'Майдан Незалежності', lon: 30.5237, lat: 50.4502,
    sources: [ytc('UCWNnXGngfztTX50bQlMGbPw'), yt('Y0iiXiq39sE'), sky('maidan-square')] },
  { id: 'khreshchatyk', name: 'Khreshchatyk, towards Maidan', uk: 'Хрещатик', lon: 30.5212, lat: 50.4476,
    sources: [ytc('UCYNJHHfMhMLn2noMEUQG3Hw')] },
  { id: 'khreshchatyk-shevchenka', name: 'Khreshchatyk × Shevchenka Blvd', uk: 'Хрещатик — бул. Шевченка', lon: 30.5203, lat: 50.4421,
    sources: [yt('r8tyY7jO2d0')] },
  { id: 'european-sq', name: 'European Square', uk: 'Європейська площа', lon: 30.5292, lat: 50.4539,
    sources: [yt('OhI9GP9mBcg'), sky('european-square')] },
  { id: 'mykhailivska', name: "St Michael's & city panorama", uk: 'Михайлівська площа', lon: 30.5226, lat: 50.4553,
    sources: [sky('panorama')] },
  { id: 'hrushevskoho', name: 'Hrushevskoho Street', uk: 'вул. Грушевського', lon: 30.5338, lat: 50.4487,
    sources: [ytc('UCcsQvgqUyzuPJk_03CDbE3g'), yt('ROrLeOqME98')] },
  { id: 'hrushevskoho-parkova', name: 'Hrushevskoho × Parkova Road', uk: 'Грушевського — Паркова дорога', lon: 30.5372, lat: 50.4503,
    sources: [yt('fvUJK0cgqak')] },
  { id: 'hrushevskoho-arsenalna', name: 'Hrushevskoho near Arsenalna', uk: 'Грушевського біля м. «Арсенальна»', lon: 30.5440, lat: 50.4440,
    sources: [yt('6vigMHxRcaU')] },
  { id: 'rada', name: 'Verkhovna Rada & Mariinskyi Park', uk: 'Верховна Рада, Маріїнський парк', lon: 30.5367, lat: 50.4470,
    sources: [ytc('UCZasZCkD6SabaWtIDxnBrUA')] },
  { id: 'ukrainian-house', name: 'Ukrainian House & Volodymyrskyi Descent', uk: 'Український дім', lon: 30.5283, lat: 50.4555,
    sources: [ytc('UCA10sIJzq2dzE9AE9RQY0EA')] },
  { id: 'poshtova', name: 'Poshtova Square', uk: 'Поштова площа', lon: 30.5250, lat: 50.4590,
    sources: [yt('BAD5nSHUmXY')] },
  { id: 'shevchenka-volodymyrska', name: 'Shevchenka Blvd × Volodymyrska', uk: 'бул. Шевченка — Володимирська', lon: 30.5146, lat: 50.4446,
    sources: [yt('WAqDqzAPhm4'), yt('35sGRmutgeE')] },
  { id: 'tereshchenkivska', name: 'Tereshchenkivska × Lva Tolstoho', uk: 'Терещенківська — Льва Толстого', lon: 30.5137, lat: 50.4404,
    sources: [yt('PxXRJik8ddQ')] },
  { id: 'kontraktova', name: 'Kontraktova Square', uk: 'Контрактова площа', lon: 30.5150, lat: 50.4653,
    sources: [yt('ahzr14azT-0'), yt('YADaIbrbIH0')] },
  { id: 'pedestrian-bridge', name: 'Pedestrian Bridge over the Dnipro', uk: 'Пішохідний міст', lon: 30.5355, lat: 50.4565,
    sources: [yt('ABfmzMGDfW8')] },
  { id: 'parkova-exit', name: 'Parkova Road to Naberezhne Highway', uk: 'Паркова дорога', lon: 30.5440, lat: 50.4495,
    sources: [yt('9goadPMu5Eg')] },
  { id: 'metro-bridge', name: 'Naberezhne Highway at Metro Bridge', uk: 'Набережне шосе, міст Метро', lon: 30.5620, lat: 50.4435,
    sources: [yt('VoVDIv6lCLg')] },
  { id: 'podilskyi-bridge', name: 'Podilsko-Voskresenskyi Bridge', uk: 'Подільсько-Воскресенський міст', lon: 30.5330, lat: 50.4745,
    sources: [yt('1J0ewcKZacw')] },
  { id: 'paton-bridge', name: 'Paton Bridge', uk: 'Міст Патона', lon: 30.5760, lat: 50.4245,
    sources: [yt('sApkEcaJ6Go')] },
  { id: 'lavra', name: 'Kyiv Pechersk Lavra', uk: 'Києво-Печерська лавра', lon: 30.5573, lat: 50.4345,
    sources: [ytc('UCKzsQXAGrL_0jWlTBgGey1Q'), yt('eLAKNh2QC6w')] },
];

export class Webcams {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'webcams.json');
    this.state = new Map(); // id -> {live, embed, title, checkedAt, sourceUrl, note}
    this.checking = false;
  }

  async init() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      for (const [k, v] of Object.entries(saved)) this.state.set(k, { ...v, stale: true });
    } catch { /* first run */ }
  }

  start(onChange) {
    const run = async () => {
      if (this.checking) return;
      this.checking = true;
      try { await this.checkAll(); onChange?.(); } finally { this.checking = false; }
    };
    run();
    setInterval(run, CHECK_MS);
  }

  async checkAll() {
    for (const cam of CATALOG) {
      let result = null;
      const notes = [];
      for (const src of cam.sources) {
        try {
          const r = await checkSource(src);
          if (r.live) { result = r; break; }
          notes.push(r.note);
        } catch (e) {
          notes.push(`${src.kind}: ${e.message}`);
        }
      }
      this.state.set(cam.id, result
        ? { live: true, ...result, checkedAt: Date.now() / 1000 }
        : { live: false, note: notes.filter(Boolean).join(' · ') || 'not broadcasting', checkedAt: Date.now() / 1000 });
    }
    await fs.writeFile(this.file, JSON.stringify(Object.fromEntries(this.state))).catch(() => {});
    const live = CATALOG.filter((c) => this.state.get(c.id)?.live).map((c) => c.id);
    console.log(`[cams] ${live.length}/${CATALOG.length} live: ${live.join(', ') || '—'}`);
  }

  list() {
    return CATALOG.map((c) => {
      const s = this.state.get(c.id) || { live: false, note: 'not checked yet', checkedAt: null };
      return { id: c.id, name: c.name, uk: c.uk, lon: c.lon, lat: c.lat, live: !!s.live && !s.stale, embed: s.embed || null, link: s.link || null, title: s.title || null, note: s.note || null, checkedAt: s.checkedAt, provider: s.provider || null };
    });
  }

  summary() {
    let live = 0;
    for (const c of CATALOG) { const s = this.state.get(c.id); if (s?.live && !s.stale) live++; }
    return { live, total: CATALOG.length };
  }
}

async function get(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(20_000), redirect: 'follow' });
  return { status: res.status, url: res.url, text: await res.text() };
}

async function ytVideo(id) {
  const { text } = await get(`https://www.youtube.com/watch?v=${id}`);
  const status = (text.match(/"playabilityStatus":\{"status":"(\w+)"/) || [])[1] || 'UNKNOWN';
  const liveNow = text.includes('"isLiveNow":true');
  const embeddable = text.includes('"playableInEmbed":true');
  const title = decodeEntities((text.match(/<meta name="title" content="([^"]*)"/) || [])[1] || '');
  if (status === 'OK' && liveNow && embeddable) {
    return { live: true, provider: 'YouTube', title, embed: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1`, link: `https://www.youtube.com/watch?v=${id}` };
  }
  const why = status !== 'OK' ? `YouTube ${id}: ${status === 'ERROR' ? 'video removed' : status.toLowerCase().replace(/_/g, ' ')}` : !liveNow ? `YouTube ${id}: not live` : `YouTube ${id}: embedding disabled`;
  return { live: false, note: why };
}

async function checkSource(src) {
  if (src.kind === 'yt-video') return ytVideo(src.id);
  if (src.kind === 'yt-channel') {
    const { text } = await get(`https://www.youtube.com/channel/${src.id}/live`);
    const vid = (text.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/) || [])[1];
    if (!vid) return { live: false, note: `YouTube channel ${src.id.slice(0, 8)}…: no live broadcast` };
    return ytVideo(vid);
  }
  if (src.kind === 'skyline') {
    const { text } = await get(src.url);
    if (/\.m3u8\?a=/.test(text) && !/temporarily not live/i.test(text)) {
      return { live: true, provider: 'SkylineWebcams', title: null, embed: null, link: src.url };
    }
    return { live: false, note: 'SkylineWebcams: temporarily not live' };
  }
  return { live: false, note: 'unknown source' };
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
