// Sends audio and artwork to the players. Discord lets an Activity load media only from its own address, so it passes through here.
import { audioOf, hostIn } from './sources.js';
import { UPSTREAM_HEADERS, isRefusal, dropVisitor } from './youtube.js';
import { seal, open } from './sign.js';

const CHUNK = 2 * 1024 * 1024; // one request sends at most this much; the player asks for the next part itself
const KEEP_MS = 20 * 60_000;
const HLS_HOSTS = ['googlevideo.com', 'soundcloud.cloud', 'sndcdn.com'];
const ART_HOSTS = ['ytimg.com', 'ggpht.com', 'scdn.co', 'spotifycdn.com', 'mzstatic.com', 'dzcdn.net', 'sndcdn.com', 'bcbits.com'];
const REFUSED_MS = 2 * 60_000;
const refused = new Map(); // songs YouTube just refused. It says no to one song while it plays others, so only that song is left alone
export const isRefused = (id) => Date.now() - (refused.get(id) ?? 0) < REFUSED_MS;
const refuse = (id) => { if (refused.size > 200) refused.clear(); refused.set(id, Date.now()); };
const found = new Map(); // address of recently used audio, or the lookup for it, while this Worker stays loaded

const fail = (status, message) => Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });

async function locate(track, opus, fresh = false) {
  const key = `${track.src}:${track.id}:${opus}`;
  const hit = found.get(key);
  if (hit && !fresh && Date.now() - hit.at < KEEP_MS) { const audio = await hit.audio; if (!audio.dead) return audio; }
  if (track.src === 'yt' && isRefused(track.id)) throw new Error('YouTube answered 403');
  const audio = audioOf(track, { opus }); // kept before it is done, so people who ask at the same moment share one lookup
  if (found.size > 200) found.delete(found.keys().next().value);
  found.set(key, { audio, at: Date.now() });
  try { return await audio; } catch (e) {
    if (found.get(key)?.audio === audio) found.delete(key);
    if (track.src === 'yt' && isRefusal(e.message)) refuse(track.id);
    throw e;
  }
}

// GET /api/source/<token>: how to play a song. The player asks this first, so a song that cannot play says why.
export async function source(env, token, url) {
  const t = await open(env, 'audio', token);
  if (!t) return fail(403, 'This link has expired');
  const f = url.searchParams.get('f') === 'aac' ? 'aac' : 'opus';
  try {
    const a = await locate(t, f === 'opus');
    return Response.json({ kind: a.hls ? 'hls' : 'file', live: t.src === 'yt' && Boolean(a.hls), url: `/api/${a.hls ? 'hls' : 'audio'}/${token}?f=${f}` }, { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    console.warn(`source: ${t.src}:${t.id} failed: ${e.message}`);
    return Response.json({ error: e.message, refused: t.src === 'yt' && isRefusal(e.message) }, { status: 502, headers: { 'cache-control': 'no-store' } });
  }
}

const rangeOf = (h) => { const m = /^bytes=(\d+)-(\d*)$/.exec(h ?? ''); return m ? { from: Number(m[1]), to: m[2] ? Number(m[2]) : null } : null; };

// GET /api/audio/<token>: the audio itself.
export async function audio(req, env, token, url) {
  const t = await open(env, 'audio', token);
  if (!t) return fail(403, 'This link has expired');
  const opus = url.searchParams.get('f') !== 'aac';
  const range = rangeOf(req.headers.get('range')) ?? { from: 0, to: null };
  let res, a;
  // YouTube ties an address to the machine and the visitor id that asked for it. When it does not work, ask once more with a new id.
  for (const fresh of [false, true]) {
    try { a = await locate(t, opus); } catch (e) { return fail(502, e.message); }
    if (!a.url) return fail(409, 'This song is a stream');
    if (a.size && range.from >= a.size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${a.size}` } });
    const to = Math.min(range.to ?? Infinity, range.from + CHUNK - 1, a.size ? a.size - 1 : Infinity);
    res = await fetch(a.url, { headers: { ...(t.src === 'yt' && UPSTREAM_HEADERS), range: `bytes=${range.from}-${to}` }, signal: AbortSignal.timeout(60_000) });
    if (res.ok) break;
    await res.body?.cancel();
    if (res.status === 416) break;
    a.dead = true; // a refused address is not used again, and people who were refused together share the next one
    if (a.visitor) dropVisitor(a.visitor);
    console.warn(`audio: ${new URL(a.url).hostname} answered ${res.status} for ${t.src}:${t.id} from byte ${range.from}, ${fresh ? 'new' : 'first'} address`);
  }
  if (res.status === 416) return new Response(null, { status: 416 });
  if (!res.ok) {
    if (t.src === 'yt' && [403, 429].includes(res.status)) refuse(t.id);
    return fail(502, `The song's site answered ${res.status}`);
  }
  const type = a.type ?? res.headers.get('content-type') ?? '';
  const headers = new Headers({
    // Never a type a browser would run: uploads come from people.
    'content-type': /^(audio|video)\/[\w.+-]+$/.test(type.split(';')[0]) ? type.split(';')[0] : 'application/octet-stream',
    'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600',
  });
  for (const h of ['content-range', 'content-length']) if (res.headers.has(h)) headers.set(h, res.headers.get(h));
  return new Response(res.body, { status: res.status, headers });
}

// Pure: the audio-only list of a master playlist, or its smallest one. Null when the text already is a list of parts.
export function audioPlaylist(text) {
  if (!text.includes('#EXT-X-STREAM-INF')) return null;
  const media = [...text.matchAll(/#EXT-X-MEDIA:(.*TYPE=AUDIO.*)/g)].map((m) => m[1]).filter((l) => /URI="/.test(l));
  const best = media.find((l) => /GROUP-ID="234"/.test(l)) ?? media[0];
  if (best) return best.match(/URI="([^"]+)"/)[1];
  return [...text.matchAll(/#EXT-X-STREAM-INF:.*?BANDWIDTH=(\d+).*\r?\n([^#\s]+)/g)].sort((a, b) => a[1] - b[1])[0]?.[2] ?? null;
}
const allowed = (u) => { const x = new URL(u); return x.protocol === 'https:' && hostIn(x.hostname, HLS_HOSTS); };
async function getText(u) {
  if (!allowed(u)) throw new Error('unexpected stream address');
  const res = await fetch(u, { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`the stream answered ${res.status}`); }
  return res.text();
}
// GET /api/hls/<token>: a live stream's list of parts, with every address pointing back here.
export async function hls(env, token, url) {
  const t = await open(env, 'audio', token);
  if (!t) return fail(403, 'This link has expired');
  let body, at, why;
  for (const fresh of [false, true]) {
    try {
      at = (await locate(t, url.searchParams.get('f') !== 'aac', fresh)).hls;
      body = await getText(at);
      const inner = audioPlaylist(body);
      if (inner) { at = new URL(inner, at).href; body = await getText(at); }
      why = null;
      break;
    } catch (e) { why = e.message; }
  }
  if (why) return fail(502, why);
  const part = async (u) => `/api/part/${await seal(env, 'part', { u: new URL(u, at).href }, 6 * 3600_000)}`;
  const lines = await Promise.all(body.split(/\r?\n/).map(async (l) => {
    if (!l) return l;
    if (!l.startsWith('#')) return part(l);
    const uri = l.match(/URI="([^"]+)"/)?.[1];
    return uri ? l.replace(uri, await part(uri)) : l;
  }));
  return new Response(lines.join('\n'), { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' } });
}
export async function part(env, token) {
  const t = await open(env, 'part', token);
  if (!t || !allowed(t.u)) return fail(403, 'This link has expired');
  const res = await fetch(t.u, { headers: UPSTREAM_HEADERS, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) { await res.body?.cancel(); return fail(502, `The stream answered ${res.status}`); }
  return new Response(res.body, { headers: { 'content-type': 'video/mp2t', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=600' } });
}

// GET /api/art?u=: album art, from the known picture hosts only.
export async function art(url) {
  let u;
  try { u = new URL(url.searchParams.get('u')); } catch { return fail(400, 'No picture'); }
  if (u.protocol !== 'https:' || !hostIn(u.hostname, ART_HOSTS)) return fail(403, 'That picture host is not allowed');
  const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !/^image\/(jpeg|png|webp|gif|avif)/.test(type)) { await res.body?.cancel(); return fail(502, 'No picture'); }
  return new Response(res.body, { headers: { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=86400' } });
}
