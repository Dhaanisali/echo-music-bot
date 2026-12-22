// Bundles the player into public/. Wrangler runs this before every dev start and deploy.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
const at = (p) => new URL(p, import.meta.url);
rmSync(at('./public/js'), { recursive: true, force: true });
await build({ absWorkingDir: import.meta.dirname, entryPoints: { app: 'client/app.js', pitch: 'client/pitch.js' }, outdir: 'public/js', chunkNames: '[name]-[hash]', bundle: true, splitting: true, format: 'esm', minify: true, target: ['chrome120', 'safari17', 'firefox128'], logLevel: 'warning' });
// The fonts are open (OFL): their licences travel with them. Discord lets the player load them only from its own address.
mkdirSync(at('./public/fonts'), { recursive: true });
for (const f of ['@fontsource/gochi-hand/files/gochi-hand-latin-400-normal', ...['latin', 'latin-ext', 'cyrillic', 'vietnamese'].map((s) => `@fontsource-variable/nunito/files/nunito-${s}-wght-normal`)]) copyFileSync(at(`./node_modules/${f}.woff2`), at(`./public/fonts/${f.split('/').pop()}.woff2`));
for (const f of ['@fontsource/gochi-hand', '@fontsource-variable/nunito']) copyFileSync(at(`./node_modules/${f}/LICENSE`), at(`./public/fonts/${f.split('/').pop()}-LICENSE.txt`));
