import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';

const watch = process.argv.includes('--watch');
await fs.mkdir('web/dist', { recursive: true });
await fs.copyFile('node_modules/maplibre-gl/dist/maplibre-gl.css', 'web/dist/maplibre-gl.css');
await fs.copyFile('node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs', 'web/dist/maplibre-gl-worker.mjs');

const opts = {
  entryPoints: ['web/src/main.js'],
  bundle: true,
  minify: !watch && !process.env.DEV,
  sourcemap: true,
  format: 'esm',
  target: ['es2022', 'safari15.4'],
  outfile: 'web/dist/app.js',
  legalComments: 'none',
  logLevel: 'info',
};
if (watch) {
  const ctx = await esbuild.context(opts);
  await ctx.watch();
} else {
  await esbuild.build(opts);
}
