export const MODE = {
  tram: { name: 'Tram', plural: 'Trams', color: [255, 181, 71], hex: '#ffb547' },
  trolleybus: { name: 'Trolleybus', plural: 'Trolleybuses', color: [63, 214, 255], hex: '#3fd6ff' },
  bus: { name: 'Bus', plural: 'Buses', color: [255, 92, 147], hex: '#ff5c93' },
};

export const KHRESHCHATYK = [30.5226, 50.4483]; // mid-Khreshchatyk, at Maidan

const KYIV_TZ = 'Europe/Kyiv';
const fmtHM = new Intl.DateTimeFormat('en-GB', { timeZone: KYIV_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fmtHMS = new Intl.DateTimeFormat('en-GB', { timeZone: KYIV_TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const fmtParts = new Intl.DateTimeFormat('en-GB', { timeZone: KYIV_TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const kyivHM = (s) => fmtHM.format(new Date(s * 1000));
export const kyivHMS = (s) => fmtHMS.format(new Date(s * 1000));
export function kyivParts(s) {
  const p = Object.fromEntries(fmtParts.formatToParts(new Date(s * 1000)).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, hour: +p.hour, minute: +p.minute };
}

export function ago(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s ago`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return s && m < 5 ? `${m} min ${s} s ago` : `${m} min ago`;
  return `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

export function mmss(sec) {
  sec = Math.max(0, Math.round(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const KX = 111320 * Math.cos((50.45 * Math.PI) / 180), KY = 110574;
export function distM(a, b) { return Math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * KY); }
export function bearing(a, b) { return ((Math.atan2((b[0] - a[0]) * KX, (b[1] - a[1]) * KY) * 180) / Math.PI + 360) % 360; }
export function circle(center, r, n = 128) {
  const out = [];
  for (let i = 0; i <= n; i++) { const a = (i / n) * 2 * Math.PI; out.push([center[0] + (Math.sin(a) * r) / KX, center[1] + (Math.cos(a) * r) / KY]); }
  return out;
}
export function offsetM(p, dx, dy) { return [p[0] + dx / KX, p[1] + dy / KY]; }

export async function getJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

let toastTimer;
export function toast(msg, ms = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

export function lerpAngle(a, b, t) {
  let d = ((b - a + 540) % 360) - 180;
  return (a + d * t + 360) % 360;
}
