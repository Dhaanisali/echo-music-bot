// Finds songs by name. YouTube turns away searches from Cloudflare's shared addresses, so with a free key its official
// API is used (100 searches a day). Answers are remembered, so a repeat costs nothing. SoundCloud steps in when YouTube cannot.
import * as yt from './youtube.js';
import { soundcloudSearch } from './sources.js';
import { norm } from './library.js';

const API = 'https://www.googleapis.com/youtube/v3/';
const REST_MS = 6 * 3600_000; // how long to leave YouTube alone after a no
const SLOW_MS = 10 * 60_000;     // and after no answer at all

// Pure: "PT1H2M3S" to seconds.
export const isoSeconds = (s) => { const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s ?? ''); return m ? (m[1] ?? 0) * 86400 + (m[2] ?? 0) * 3600 + (m[3] ?? 0) * 60 + Number(m[4] ?? 0) : null; };

async function api(path, params, key) {
  const res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(8_000) });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`YouTube search: ${j?.error?.errors?.[0]?.reason ?? res.status}`), { rest: res.status === 403 || res.status === 429 });
  return j;
}
async function official(query, key) {
  const ids = (await api('search', { part: 'id', type: 'video', maxResults: 15, q: query }, key)).items.map((i) => i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  return details(ids, key);
}
// Titles and lengths. Costs next to nothing.
async function details(ids, key) {
  const items = [];
  for (let i = 0; i < ids.length; i += 50) items.push(...(await api('videos', { part: 'snippet,contentDetails', id: ids.slice(i, i + 50).join() }, key)).items);
  const byId = new Map(items.map((v) => [v.id, v]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(({ id, snippet: s, contentDetails: d }) => {
    const live = s.liveBroadcastContent === 'live';
    return { title: s.title, artist: s.channelTitle?.replace(/ - Topic$/, '') || null, duration: live ? null : isoSeconds(d.duration) || null, src: 'yt', id, page: `https://www.youtube.com/watch?v=${id}`, artwork: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, ...(live && { live }) };
  });
}

// A YouTube link's title, from the official API or from the one YouTube offers to every website. The length then comes from the player.
export async function linkedVideo(id, key) {
  if (key) {
    try { const [t] = await details([id], key); if (t) return t; } catch (e) { console.warn(e.message); }
  }
  const page = `https://www.youtube.com/watch?v=${id}`;
  const res = await fetch(`https://www.youtube.com/oembed?${new URLSearchParams({ format: 'json', url: page })}`, { signal: AbortSignal.timeout(8_000) });
  if (res.ok) { const j = await res.json(); return { title: j.title, artist: j.author_name?.replace(/ - Topic$/, '') || null, duration: null, src: 'yt', id, page, artwork: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` }; }
  await res.body?.cancel();
  if (res.status === 404 || res.status === 400) throw new Error('that video does not exist or is private');
  return yt.video(id);
}
export async function linkedPlaylist(id, max, key) {
  if (key && !/^RD/.test(id)) { // a mix is made for the moment, and the API does not know it
    try {
      const ids = [];
      for (let pageToken = ''; pageToken != null && ids.length < max;) {
        const j = await api('playlistItems', { part: 'contentDetails', maxResults: 50, playlistId: id, ...(pageToken && { pageToken }) }, key);
        ids.push(...j.items.map((i) => i.contentDetails.videoId));
        pageToken = j.nextPageToken ?? null;
      }
      const tracks = await details(ids.slice(0, max), key);
      if (tracks.length) return tracks;
    } catch (e) { console.warn(e.message); }
  }
  return yt.playlist(id, max);
}

// memory: { get(query), set(query, tracks), rest(until?) } kept by the room.
export async function searchSongs(query, { key = null, memory }) {
  const q = String(query).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);
  const known = memory.get(q);
  if (known) return known;
  if (Date.now() > memory.rest()) {
    try {
      const found = key ? await official(q, key) : await yt.search(q, 15);
      if (found.length) { memory.set(q, found); return found; }
    } catch (e) { console.warn(e.message); memory.rest(Date.now() + (e.rest ?? / (403|429)$/.test(e.message) ? REST_MS : SLOW_MS)); }
  }
  return soundcloudSearch(q); // not remembered: YouTube may answer next time
}
// Pure: the same song among SoundCloud results: its name must be in the title, and the length must fit when it is known.
// more: the film and singers from the video's title. One of them must be there too, since many songs share a short name.
const OTHER = /\b(remix|flip|slowed|reverb|sped|nightcore|cover|karaoke|instrumental|unplugged|mashup|bootleg|8d|lofi)/g;
const COMMON = new Set(['video', 'audio', 'song', 'songs', 'music', 'official', 'lyric', 'lyrics', 'lyrical', 'full', 'movie', 'film', 'tamil', 'telugu', 'hindi', 'malayalam', 'kannada', 'india', 'records']);
export function sameElsewhere(all, { title, duration, more = [] }) {
  const kinds = (s) => norm(s).match(OTHER) ?? [], mine = kinds([title, ...more].join(' '));
  const hints = norm(more.join(' ')).split(' ').filter((w) => w.length > 3 && !COMMON.has(w));
  const results = all.filter((t) => kinds(t.title).every((k) => mine.includes(k)) && (!hints.length || hints.some((h) => norm(`${t.title} ${t.artist}`).split(' ').includes(h))));
  const words = norm(title).split(' ').filter(Boolean);
  const named = words.length ? results.filter((t) => { const has = new Set(norm(t.title).split(' ')); return words.every((w) => has.has(w)); }) : [];
  return (duration ? named.find((t) => t.duration && Math.abs(t.duration - duration) <= 12) : named[0]) ?? null;
}
// Pure: of the first few results, the one as long as the wanted song. Else the first.
export function bestMatch(results, duration = null) {
  return (duration && results.slice(0, 8).find((t) => t.duration && Math.abs(t.duration - duration) <= 7)) || results[0] || null;
}
