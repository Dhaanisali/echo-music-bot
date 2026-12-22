// Turns what someone typed into songs. Only the listed hosts are ever asked. The link rules come from Echo (MIT).
import * as yt from './youtube.js';

export const MAX_TRACKS = 100;
const ALLOWED_HOSTS = ['youtube.com', 'youtu.be', 'soundcloud.com', 'bandcamp.com', 'open.spotify.com', 'music.apple.com', 'deezer.com'];
export const hostIn = (host, list) => list.some((d) => host === d || host.endsWith(`.${d}`));
const REFUSED = 'Only YouTube, SoundCloud, Bandcamp, Spotify, Apple Music and Deezer links work, or type a search.';
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const seconds = (ms) => (ms ? Math.round(ms / 1000) : null);
const cap = (tracks) => ({ tracks: tracks.slice(0, MAX_TRACKS), truncated: tracks.length > MAX_TRACKS });

// Pure: says what kind of input this is. Throws for links to other sites.
export function classify(input) {
  const typed = String(input ?? '').trim();
  if (!typed) throw new Error('Give me a search or a link.');
  let url;
  try { url = new URL(typed); } catch { return { kind: 'search', query: typed }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'search', query: typed };
  const host = url.hostname;
  if (!hostIn(host, ALLOWED_HOSTS)) throw new Error(REFUSED);
  if (hostIn(host, ['youtube.com', 'youtu.be'])) {
    const id = url.searchParams.get('v') ?? (host.endsWith('youtu.be') ? url.pathname.slice(1) : url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1]);
    if (id && /^[\w-]{11}$/.test(id)) return { kind: 'yt', id };
    const list = url.searchParams.get('list');
    if (list && /^[\w-]+$/.test(list)) return { kind: 'yt-list', id: list };
    return { kind: 'yt-page', url: `https://www.youtube.com${url.pathname}` };
  }
  if (host === 'open.spotify.com') {
    const m = url.pathname.match(/^\/(?:intl-[a-z]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/);
    if (!m) throw new Error('Only Spotify track, album and playlist links work.');
    return { kind: 'spotify', type: m[1], id: m[2] };
  }
  if (host === 'music.apple.com') {
    const m = url.pathname.match(/^\/([a-z]{2})\/(album|song)\/(?:[^/]+\/)?(\d+)/i);
    if (!m) throw new Error('Only Apple Music song and album links work.');
    const song = url.searchParams.get('i');
    return { kind: 'apple', country: m[1].toLowerCase(), id: /^\d+$/.test(song ?? '') ? song : m[3] };
  }
  if (hostIn(host, ['deezer.com'])) {
    if (host === 'link.deezer.com') return { kind: 'deezer-short', url: `https://link.deezer.com${url.pathname}` };
    const m = url.pathname.match(/\/(track|album|playlist)\/(\d+)/);
    if (!m) throw new Error('Only Deezer track, album and playlist links work.');
    return { kind: 'deezer', type: m[1], id: m[2] };
  }
  return { kind: hostIn(host, ['soundcloud.com']) ? 'soundcloud' : 'bandcamp', url: `https://${host}${url.pathname}` };
}

async function get(url, { json = true, headers = {} } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { 'user-agent': BROWSER, 'accept-language': 'en', ...headers } });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`the site answered ${res.status}`); }
  return json ? res.json() : res.text();
}
// A song known by name only. Its YouTube version is looked up when it is about to play.
const named = (title, artist, duration, page, artwork) => ({ title, artist: artist || null, duration: duration || null, src: 'find', id: [artist, title].filter(Boolean).join(' '), page: httpsOnly(page), artwork: httpsOnly(artwork) });

async function spotify({ type, id }) {
  const html = await get(`https://open.spotify.com/embed/${type}/${id}`, { json: false });
  const raw = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/s)?.[1];
  const e = raw && JSON.parse(raw).props?.pageProps?.state?.data?.entity;
  if (!e) throw new Error('Spotify did not show that link. Is it private?');
  const cover = e.visualIdentity?.image?.at(-1)?.url ?? e.coverArt?.sources?.[0]?.url ?? null;
  if (type === 'track') return [named(e.name ?? e.title, e.artists?.map((a) => a.name).join(', '), seconds(e.duration), `https://open.spotify.com/track/${id}`, cover)];
  return (e.trackList ?? []).map((t) => named(t.title, t.subtitle?.replace(/\u00a0/g, ' '), seconds(t.duration), `https://open.spotify.com/track/${String(t.uri).split(':').pop()}`, type === 'album' ? cover : null));
}
async function apple({ id, country }) {
  const j = await get(`https://itunes.apple.com/lookup?id=${id}&entity=song&country=${country}&limit=200`);
  return j.results.filter((r) => r.wrapperType === 'track').map((r) => named(r.trackName, r.artistName, seconds(r.trackTimeMillis), r.trackViewUrl, r.artworkUrl100?.replace('100x100bb', '600x600bb')));
}
async function deezer({ type, id }) {
  const j = await get(`https://api.deezer.com/${type}/${id}`);
  if (j.error) throw new Error('Deezer link not found.');
  const cover = type === 'album' ? j.cover_big : null;
  return (type === 'track' ? [j] : j.tracks?.data ?? []).map((t) => named(t.title, t.artist?.name, t.duration, t.link, t.album?.cover_big ?? cover));
}
async function deezerShort({ url }) {
  let at = url;
  for (let hop = 0; hop < 4; hop++) { // each step is checked against the list
    const res = await fetch(at, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    const to = res.headers.get('location');
    if (!to) break;
    at = new URL(to, at).href;
    if (!hostIn(new URL(at).hostname, ['deezer.com'])) throw new Error('Deezer link not found.');
    if (new URL(at).hostname !== 'link.deezer.com') return resolveInput(at, null);
  }
  throw new Error('Deezer link not found.');
}

// SoundCloud's web player uses a public id that is written in its scripts.
let scId = null;
async function soundcloudId(fresh = false) {
  if (scId && !fresh) return scId;
  const html = await get('https://soundcloud.com/', { json: false });
  const inline = html.match(/"hydratable":"apiClient","data":\{"id":"(\w+)"/)?.[1];
  if (inline) return (scId = inline);
  for (const src of [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/[^"]+)"/g)].map((m) => m[1]).reverse().slice(0, 5)) {
    const id = (await get(src, { json: false })).match(/client_id[:=]"?(\w{32})"?/)?.[1];
    if (id) return (scId = id);
  }
  throw new Error('SoundCloud changed something, so its links do not work right now.');
}
async function sc(path, params = {}) {
  for (const fresh of [false, true]) {
    try { return await get(`https://api-v2.soundcloud.com/${path}?${new URLSearchParams({ ...params, client_id: await soundcloudId(fresh) })}`); }
    catch (e) { if (fresh || !/ 40[13]$/.test(e.message)) throw e; }
  }
}
const scTrack = (t) => ({ title: t.title, artist: t.publisher_metadata?.artist || t.user?.username || null, duration: seconds(t.full_duration ?? t.duration), src: 'sc', id: String(t.id), page: httpsOnly(t.permalink_url), artwork: httpsOnly((t.artwork_url ?? t.user?.avatar_url)?.replace('-large.', '-t500x500.')) });
async function soundcloud({ url }) {
  const r = await sc('resolve', { url });
  if (r.kind === 'track') return [scTrack(r)];
  let list = r.tracks;
  if (r.kind === 'user') list = (await sc(`users/${r.id}/tracks`, { limit: 50 })).collection;
  if (!list?.length) throw new Error('That SoundCloud page has no songs.');
  const bare = list.slice(0, MAX_TRACKS + 1).filter((t) => !t.title).map((t) => t.id); // only the first few come complete
  const full = new Map(list.filter((t) => t.title).map((t) => [t.id, t]));
  for (let i = 0; i < bare.length; i += 50) for (const t of await sc('tracks', { ids: bare.slice(i, i + 50).join(',') })) full.set(t.id, t);
  return list.map((t) => full.get(t.id)).filter(Boolean).map(scTrack);
}
async function soundcloudAudio(id) {
  const t = await sc(`tracks/${id}`);
  const open = (t.media?.transcodings ?? []).filter((x) => !/encrypted/.test(x.format.protocol) && !x.snipped);
  const best = open.find((x) => x.format.protocol === 'progressive') ?? open.find((x) => x.format.protocol === 'hls' && /mp4|mpeg/.test(x.format.mime_type));
  if (!best) throw new Error('SoundCloud does not let this song be played');
  const { url } = await get(`${best.url}?${new URLSearchParams({ client_id: await soundcloudId(), track_authorization: t.track_authorization })}`);
  return best.format.protocol === 'hls' ? { hls: url } : { url, type: 'audio/mpeg', size: null };
}

const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
async function bandcampPage(url) {
  const html = await get(url, { json: false });
  const raw = html.match(/data-tralbum="([^"]+)"/)?.[1];
  if (/<title>Client Challenge/.test(html)) throw new Error('Bandcamp only answers real browsers right now, so its links do not work.');
  if (!raw) throw new Error('Open a song or an album on Bandcamp and copy that link.');
  return { ...JSON.parse(unescapeHtml(raw)), cover: html.match(/<meta property="og:image" content="([^"]+)"/)?.[1] ?? null };
}
async function bandcamp({ url }) {
  const p = await bandcampPage(url);
  return p.trackinfo.filter((t) => t.file?.['mp3-128']).map((t) => ({ title: t.title, artist: t.artist || p.artist || null, duration: Math.round(t.duration) || null, src: 'bc', id: new URL(t.title_link ?? url, url).href, page: new URL(t.title_link ?? url, url).href, artwork: httpsOnly(p.cover) }));
}
async function bandcampAudio(page) {
  if (!hostIn(new URL(page).hostname, ['bandcamp.com'])) throw new Error(REFUSED);
  const p = await bandcampPage(page);
  const url = httpsOnly(p.trackinfo?.[0]?.file?.['mp3-128']);
  if (!url) throw new Error('Bandcamp does not let this song be played');
  return { url, type: 'audio/mpeg', size: null };
}

// Whole songs only: many entries are 30-second previews.
export async function soundcloudSearch(q) {
  return (await sc('search/tracks', { q, limit: 20 })).collection.filter((t) => t.policy !== 'SNIP' && t.policy !== 'BLOCK').map(scTrack);
}
// Songs like this one, for autoplay.
export async function mixTracks({ src, id }) {
  return src === 'sc' ? (await sc(`tracks/${id}/related`, { limit: 30 })).collection.filter((t) => t.policy !== 'SNIP' && t.policy !== 'BLOCK').map(scTrack) : yt.mix(id);
}

// ask: { search(query), video(id), playlist(id, max) }, how to ask YouTube.
export async function resolveInput(input, ask) {
  const c = classify(input);
  switch (c.kind) {
    case 'search': return cap((await ask.search(c.query)).slice(0, 1));
    case 'yt': return cap([await ask.video(c.id)]);
    case 'yt-list': return cap(await ask.playlist(c.id, MAX_TRACKS + 1));
    case 'yt-page': return cap(await yt.channel(c.url, MAX_TRACKS));
    case 'spotify': return cap(await spotify(c));
    case 'apple': return cap(await apple(c));
    case 'deezer': return cap(await deezer(c));
    case 'deezer-short': return deezerShort(c);
    case 'soundcloud': return cap(await soundcloud(c));
    case 'bandcamp': return cap(await bandcamp(c));
    default: throw new Error(REFUSED);
  }
}

// The address of a song's audio: { url, type, size } or { hls }. up: a file uploaded to Discord.
export async function audioOf({ src, id }, { opus = true } = {}) {
  if (src === 'yt') return yt.audio(id, { opus });
  if (src === 'sc') return soundcloudAudio(id);
  if (src === 'bc') return bandcampAudio(id);
  if (src === 'up') {
    const u = new URL(id);
    if (u.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(u.hostname)) throw new Error('That is not a Discord upload.');
    return { url: u.href, type: null, size: null };
  }
  throw new Error('This song has no audio yet');
}
