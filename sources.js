// Turns what a user typed into playable tracks. Only the allowlisted hosts are ever fetched.
import spotifyUrlInfo from 'spotify-url-info';
import { ytdlpJson } from './audio.js';

export const MAX_TRACKS = 100;
const ALLOWED_HOSTS = ['youtube.com', 'youtu.be', 'soundcloud.com', 'bandcamp.com', 'open.spotify.com', 'music.apple.com', 'deezer.com'];
const hostAllowed = (host) => ALLOWED_HOSTS.some((d) => host === d || host.endsWith('.' + d));
const spotify = spotifyUrlInfo(fetch);
const REFUSED = 'Only YouTube, SoundCloud, Bandcamp, Spotify, Apple Music and Deezer links work, or type a search.';
const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const secs = (s) => (s ? Math.round(s) : null); // yt-dlp and Deezer give seconds
const msToSecs = (ms) => (ms ? Math.round(ms / 1000) : null); // Spotify and Apple give milliseconds

// Pure: says what kind of input this is. Throws for http(s) links from other hosts.
export function classify(text) {
  const input = String(text ?? '').trim();
  if (!input) throw new Error('Give me a search or a link.');
  let url;
  try { url = new URL(input); } catch { return { kind: 'search', query: `ytsearch1:${input}` }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'search', query: `ytsearch1:${input}` };
  if (!hostAllowed(url.hostname)) throw new Error(REFUSED);
  const host = url.hostname;
  if (host === 'open.spotify.com') {
    const m = url.pathname.match(/^\/(?:intl-[a-z]+\/)?(track|album|playlist)\/([A-Za-z0-9]+)/);
    if (!m) throw new Error('Only Spotify track, album and playlist links work.');
    return { kind: 'spotify', url: url.href, type: m[1] };
  }
  if (host === 'music.apple.com') {
    const m = url.pathname.match(/^\/([a-z]{2})\/(album|song)\/(?:[^/]+\/)?(\d+)/i);
    if (!m) throw new Error('Only Apple Music song and album links work.');
    const songId = url.searchParams.get('i');
    const id = songId && /^\d+$/.test(songId) ? songId : m[3];
    return { kind: 'apple', country: m[1].toLowerCase(), id };
  }
  if (host === 'deezer.com' || host.endsWith('.deezer.com')) {
    if (host === 'link.deezer.com') return { kind: 'deezer-short', url: url.href };
    const m = url.pathname.match(/\/(track|album|playlist)\/(\d+)/);
    if (!m) throw new Error('Only Deezer track, album and playlist links work.');
    return { kind: 'deezer', type: m[1], id: m[2] };
  }
  return { kind: 'ytdl', url: url.href };
}

// A track: { title, artist, duration (s), target (what yt-dlp plays), page (link to the original), artwork (https or null) }
export const trackFromEntry = (e) => {
  const target = e.webpage_url ?? (/^https?:\/\//.test(e.url ?? '') ? e.url : `https://www.youtube.com/watch?v=${e.id}`);
  const thumb = e.thumbnail ?? e.thumbnails?.at(-1)?.url;
  return { title: e.title || target, artist: e.uploader ?? e.channel ?? null, duration: secs(e.duration), target, page: target, artwork: httpsOnly(thumb), videoId: ytId(target) };
};
// YouTube video id from a watch or short link, else null. Lets /duplicates match songs before they play.
export const ytId = (u) => String(u ?? '').match(/(?:[?&]v=|youtu\.be\/|youtube\.com\/(?:shorts|live)\/)([\w-]{11})/)?.[1] ?? null;
// The songs in yt-dlp's answer for a list. A channel link gives one list per tab. Private and deleted videos cannot play.
export function tracksOf(meta) {
  const all = (meta.entries ?? []).flatMap((e) => e?.entries ?? e ?? []).filter((e) => !/^\[(Private|Deleted) video\]$/.test(e.title ?? ''));
  const songs = all.filter((e) => e.ie_key !== 'YoutubeTab' && !/soundcloud\.com\/[^/]+\/sets\//.test(e.url ?? ''));
  if (all.length && !songs.length) throw new Error('that page lists playlists, not songs. Open one and copy its link.');
  return songs.map(trackFromEntry);
}
const cap = (tracks) => ({ tracks: tracks.slice(0, MAX_TRACKS), truncated: tracks.length > MAX_TRACKS });

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Lookup failed (HTTP ${res.status}).`);
  return res.json();
}

// Several versions of a song to pick from.
export async function searchTracks(query, n = 10) {
  const meta = await ytdlpJson(`ytsearch${n}:${query}`);
  return (meta.entries ?? []).map(trackFromEntry);
}
// YouTube's mix for a video: songs like it. The first entry is the video itself.
export async function mixTracks(videoId) {
  const meta = await ytdlpJson(`https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`, { mix: true });
  return (meta.entries ?? []).map(trackFromEntry);
}

// Resolve a user's input to tracks. Spotify/Apple/Deezer give artist+title and a YouTube search target.
export async function resolveInput(text) {
  const c = classify(text);
  if (c.kind === 'search') {
    const meta = await ytdlpJson(c.query);
    if (!meta.entries?.length) throw new Error('No results found.');
    return cap(tracksOf(meta));
  }
  if (c.kind === 'ytdl') {
    const meta = await ytdlpJson(c.url);
    if (!meta.entries) {
      return { tracks: [{ title: meta.title || c.url, artist: meta.uploader ?? meta.channel ?? null, duration: secs(meta.duration), target: c.url, page: c.url, artwork: httpsOnly(meta.thumbnail), videoId: ytId(c.url) }], truncated: false };
    }
    return cap(tracksOf(meta));
  }
  if (c.kind === 'spotify') {
    const tracks = await spotify.getTracks(c.url);
    const list = tracks.map((t) => ({
      title: t.name,
      artist: t.artist,
      duration: msToSecs(t.duration),
      target: `ytsearch1:${t.artist} ${t.name}`,
      page: `https://open.spotify.com/track/${t.uri.split(':').pop()}`,
      artwork: null,
    }));
    if (c.type === 'track' && list.length) list[0].artwork = httpsOnly((await spotify.getPreview(c.url)).image);
    return cap(list);
  }
  if (c.kind === 'apple') {
    const data = await getJson(`https://itunes.apple.com/lookup?id=${c.id}&entity=song&country=${c.country}&limit=200`);
    const tracks = data.results.filter((r) => r.wrapperType === 'track').map((r) => ({
      title: r.trackName,
      artist: r.artistName,
      duration: msToSecs(r.trackTimeMillis),
      target: `ytsearch1:${r.artistName} ${r.trackName}`,
      page: r.trackViewUrl ?? null,
      artwork: httpsOnly(r.artworkUrl100?.replace('100x100bb', '600x600bb')),
    }));
    if (!tracks.length) throw new Error('Apple Music link had no songs.');
    return cap(tracks);
  }
  if (c.kind === 'deezer-short') {
    // Follow redirects by hand so each hop is checked against the allowlist.
    let url = c.url;
    for (let hop = 0; hop < 3; hop++) {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel();
      if (res.status < 300 || res.status >= 400) break;
      url = new URL(res.headers.get('location'), url).href;
      if (!hostAllowed(new URL(url).hostname)) throw new Error(REFUSED);
    }
    if (new URL(url).hostname === 'link.deezer.com') throw new Error('Deezer link not found.');
    return resolveInput(url);
  }
  if (c.kind === 'deezer') {
    const data = await getJson(`https://api.deezer.com/${c.type}/${c.id}`);
    if (data.error) throw new Error('Deezer link not found.');
    const list = c.type === 'track' ? [data] : data.tracks?.data ?? [];
    return cap(list.map((t) => ({
      title: t.title,
      artist: t.artist?.name ?? null,
      duration: t.duration ?? null,
      target: `ytsearch1:${t.artist?.name} ${t.title}`,
      page: t.link ?? null,
      artwork: httpsOnly(t.album?.cover_big),
    })));
  }
  throw new Error(REFUSED);
}
