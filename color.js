// Accent colour from album art. Decodes the art to 24x24 RGB with ffmpeg, takes the dominant vivid hue, then
// adjusts its lightness so the card edge shows on Discord's dark (#2b2d31) and light (#f2f3f5) card backgrounds.
// No Discord imports, so it can be tested alone.
import { spawnTracked } from './audio.js';

const SIZE = 24;
const MAX_BYTES = 5 * 1024 * 1024;
const FETCH_MS = 5_000;
const DECODE_MS = 15_000; // the antivirus can hold ffmpeg's start for seconds
const CACHE_MAX = 200;
// Known artwork CDNs only (YouTube, Spotify, Apple, Deezer, SoundCloud). Other hosts get no colour.
const CDN = ['ytimg.com', 'scdn.co', 'spotifycdn.com', 'mzstatic.com', 'dzcdn.net', 'sndcdn.com', 'bcbits.com'];
// Relative luminance window that keeps 3:1 contrast on both card backgrounds, aiming for the middle.
const LO = 0.18, HI = 0.265, TARGET = 0.22;
const cache = new Map();

const lum = ([r, g, b]) => {
  const lin = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const mix = (rgb, t) => rgb.map((c) => c + (255 - c) * t); // toward white
const scale = (rgb, k) => rgb.map((c) => c * k);           // toward black, same hue

// Dominant vivid colour of an rgb24 buffer, or null for greys and near-blank art. Pixels vote by hue (12 bins of
// 30 degrees), weighted by saturation times chroma, so grey backgrounds lose to a coloured subject.
export function dominantVivid(buf) {
  const bins = {};
  for (let i = 0; i + 2 < buf.length; i += 3) {
    const r = buf[i], g = buf[i + 1], b = buf[i + 2];
    const M = Math.max(r, g, b), d = M - Math.min(r, g, b);
    if (!d) continue;
    const h = M === r ? (((g - b) / d) + 6) % 6 : M === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const w = (d / M) * (d / 255);
    const e = (bins[Math.floor(h * 2)] ??= [0, 0, 0, 0]);
    e[0] += r * w; e[1] += g * w; e[2] += b * w; e[3] += w;
  }
  const top = Object.values(bins).sort((a, b) => b[3] - a[3])[0];
  if (!top || top[3] < 4) return null;
  return top.slice(0, 3).map((v) => v / top[3]);
}

// Lifts a too-dark colour toward white, or darkens a too-light one, until its luminance is in the window.
export function fitContrast(rgb) {
  const L = lum(rgb);
  if (L >= LO && L <= HI) return rgb;
  let lo = 0, hi = 1;
  if (L < LO) {
    for (let i = 0; i < 30; i++) { const t = (lo + hi) / 2; if (lum(mix(rgb, t)) < TARGET) lo = t; else hi = t; }
    return mix(rgb, hi);
  }
  for (let i = 0; i < 30; i++) { const k = (lo + hi) / 2; if (lum(scale(rgb, k)) > TARGET) hi = k; else lo = k; }
  return scale(rgb, lo);
}

// Pure: rgb24 pixels in, 0xRRGGBB out (or null when the art has no usable hue).
export function accentFromPixels(buf) {
  const avg = dominantVivid(buf);
  if (!avg) return null;
  const [r, g, b] = fitContrast(avg).map((c) => Math.round(c));
  return (r << 16) | (g << 8) | b;
}

function decode(bytes) {
  return new Promise((resolve) => {
    const ff = spawnTracked('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-vf', `scale=${SIZE}:${SIZE}`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    const out = [];
    const timer = setTimeout(() => resolve(null), DECODE_MS);
    ff.stdout.on('data', (d) => out.push(d));
    ff.stdin.on('error', () => {});
    ff.on('error', () => { clearTimeout(timer); resolve(null); });
    ff.on('close', () => {
      clearTimeout(timer);
      const px = Buffer.concat(out);
      resolve(px.length === SIZE * SIZE * 3 ? px : null);
    });
    ff.stdin.end(bytes);
  });
}

// Reads the body with a size limit. Returns null when it is too big.
async function readCapped(res) {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_BYTES) return null;
  const chunks = [];
  let n = 0;
  for await (const c of res.body) {
    n += c.length;
    if (n > MAX_BYTES) { await res.body.cancel(); return null; }
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

async function fetchAccent(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !CDN.some((d) => u.hostname === d || u.hostname.endsWith('.' + d))) return null;
    // redirect: 'error' so nothing can send us to a private address.
    const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(FETCH_MS) });
    if (!res.ok) return null;
    const bytes = await readCapped(res);
    if (!bytes) return null;
    const px = await decode(bytes);
    return px ? accentFromPixels(px) : null;
  } catch {
    return null;
  }
}

// Cached by URL (bounded). Resolves to 0xRRGGBB or null. Callers never wait on it: they post first, then edit.
export function artAccent(url) {
  if (!cache.has(url)) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(url, fetchAccent(url));
  }
  return cache.get(url);
}
