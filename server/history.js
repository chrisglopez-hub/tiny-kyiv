// Rolling on-disk history of every GTFS-RT report we record (hourly NDJSON files).
import fs from 'node:fs/promises';
import path from 'node:path';

export class HistoryStore {
  constructor(dir, retainHours) {
    this.dir = dir;
    this.retainHours = retainHours;
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
  }

  fileFor(tS) {
    const d = new Date(tS * 1000);
    const name = d.toISOString().slice(0, 13).replace(/[-T:]/g, ''); // YYYYMMDDHH (UTC)
    return path.join(this.dir, name + '.ndjson');
  }

  // reports: [[id, route, label, plate, t, lon, lat, bearing, speed], ...]
  async append(feedT, reports) {
    if (!reports.length) return;
    const line = JSON.stringify({ t: feedT, r: reports }) + '\n';
    await fs.appendFile(this.fileFor(feedT), line);
  }

  async load(sinceS) {
    const files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.ndjson')).sort();
    const cutoffName = new Date(sinceS * 1000 - 3600_000).toISOString().slice(0, 13).replace(/[-T:]/g, '') + '.ndjson';
    const out = [];
    for (const f of files) {
      if (f < cutoffName) continue;
      const txt = await fs.readFile(path.join(this.dir, f), 'utf8');
      for (const ln of txt.split('\n')) {
        if (!ln) continue;
        try {
          const o = JSON.parse(ln);
          if (o.t >= sinceS) out.push(o);
        } catch { /* partial line from a crash */ }
      }
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  async prune() {
    const files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.ndjson'));
    const cut = new Date(Date.now() - this.retainHours * 3600_000).toISOString().slice(0, 13).replace(/[-T:]/g, '') + '.ndjson';
    for (const f of files) if (f < cut) await fs.unlink(path.join(this.dir, f)).catch(() => {});
  }

  async stats() {
    const files = (await fs.readdir(this.dir)).filter((f) => f.endsWith('.ndjson')).sort();
    let bytes = 0;
    for (const f of files) bytes += (await fs.stat(path.join(this.dir, f))).size;
    return { files: files.length, bytes, oldest: files[0] || null };
  }
}
