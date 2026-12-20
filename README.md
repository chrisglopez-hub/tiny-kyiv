# Tiny Kyiv

Downtown Kyiv moving right now, on one dark map, built for phones first.

```
npm install
npm run build      # bundles web/src → web/dist
npm start          # http://localhost:8787  (PORT, HOST, DATA_DIR env vars)
```

## What is live, and where it comes from

| Layer | Source | Live? |
|---|---|---|
| Trams, trolleybuses, buses | Kyivpastrans GPS, GTFS-Realtime feed on the Kyiv open-data portal (`http://193.23.225.214:732/api/realtime`). Polled every 10 s. | **Live.** The operator publishes a fix for each vehicle about every 2 minutes, ~20 s after it is taken. |
| Routes, destinations, street geometry | Kyivpastrans GTFS static (`http://193.23.225.211:8002/export-gtfs-static`), refreshed every 6 h | Schedule data |
| Metro lines, stations, hours, open entrances, intervals, first/last trains | Kyiv City GIS open data, `KYIV_API/transport_public` layers 4, 5, 18–21 | **Timetable only — not live.** The metro publishes no live train positions, so no trains are drawn. |
| Rain and clouds | EUMETSAT H SAF H60B precipitation rate + MSG cloud mask (public WMS), 15-min frames, proxied and cached by the server | Live satellite product (~30–45 min latency). Ukraine publishes no ground-radar feed; RainViewer has no coverage over Kyiv. |
| Webcams | Public YouTube / SkylineWebcams streams for central Kyiv, every source re-checked every 5 min | A dot is green and playable only when its stream is broadcasting now. |
| Base map | OpenFreeMap (OpenStreetMap data) | — |

Nothing is simulated. To keep motion smooth with 2-minute fixes, the map is drawn a couple of
minutes behind real time (the exact delay is computed from the feed and shown on screen), and each
vehicle moves between two real fixes along its route's street geometry. It is never moved past its
latest fix. When no street path between two fixes is known and they are far apart, the vehicle
jumps instead of crossing blocks.

## History and replay

Every report is appended to hourly NDJSON files in `data/history/` (kept 48 h). The server rebuilds
the last 75 minutes from disk on restart, and the Replay button plays the last hour at ×20, ×60 or
×180.

## Layout

- `server/` — feed polling, route snapping (`tracker.js`), history, metro, rain/cloud tile proxy, webcam checks, HTTP/SSE.
- `web/` — `index.html`, `style.css`, `src/` (MapLibre + deck.gl), bundled to `web/dist/`.
- `test/` — headless-Chrome checks (`shot.mjs`, `idle.mjs`, `desktop.mjs`).

## Running it permanently on this Mac

A LaunchAgent (`~/Library/LaunchAgents/com.tinykyiv.server.plist`) keeps the server running and
recording. Stop it with `launchctl unload ~/Library/LaunchAgents/com.tinykyiv.server.plist`.
