// Lyrics, autoplay picks, and the shape of a saved song. Adapted from Echo (MIT).
export const LIKED = 'Liked songs';

// What is kept of a song in playlists and history. Uploaded files are not kept: their links expire.
export const savable = (t) => Boolean(t) && t.src !== 'up';
export const pack = ({ title, artist = null, duration = null, src, id, page = null, artwork = null, live = false }) => ({ title, artist, duration, src, id, page, artwork, ...(live && { live }) });
// Pure: a song sent by a player, checked field by field. Null when it is not one.
export function cleanTrack(t) {
  const text = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
  const link = (v) => (typeof v === 'string' && /^https:\/\/[^\s<>"]{1,500}$/.test(v) ? v : null);
  if (!t || !['yt', 'sc', 'bc', 'find'].includes(t.src) || !text(t.id, 500) || !text(t.title, 300) || (t.src === 'yt' && !/^[\w-]{11}$/.test(t.id))) return null;
  return pack({ title: text(t.title, 300), artist: text(t.artist, 200), duration: Number.isFinite(t.duration) && t.duration > 0 ? t.duration : null, src: t.src, id: text(t.id, 500), page: link(t.page), artwork: link(t.artwork), live: t.live === true });
}
export const keyOf = (t) => (t.src === 'find' ? t.page ?? t.id : `${t.src}:${t.id}`);
export const sameSong = (a, b) => keyOf(a) === keyOf(b) || (a.page != null && a.page === b.page);

export const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// "Artist - Song (Official Video) ft. X" -> { artist, title }. Video titles carry far more than the song name.
// Film songs are named 'Song | Film | Singer | Singer' or 'Song (From "Film")': more is what follows the song, in its parts.
// A bare "ft. X" runs to the end of its half, so it is cut only after the split at the dash.
const noFeat = (s) => s.replace(/\b(feat|ft)\b\.?.*$/i, '').trim();
export function songName({ title, artist }) {
  const film = [];
  let t = String(title ?? '')
    .replace(/[([]\s*from\s+["“']([^"”)\]]+)["”']\s*[)\]]/gi, (_all, name) => { film.push(name.trim()); return ' '; })
    .replace(/[([][^)\]]*(official|video|audio|lyric|visuali[sz]er|remaster|hd|4k|mv)[^)\]]*[)\]]/gi, ' ')
    .replace(/[([]\s*(feat|ft)\b[^)\]]*[)\]]/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const [first, ...more] = t.split('|').map((p) => p.trim()).filter(Boolean);
  if (more.length) t = first.replace(/(\s+(official|full|lyric|lyrical|music))*\s+(video|audio|lyric)(\s+song)?$/i, '');
  let a = String(artist ?? '').replace(/\s*-\s*topic$/i, '').replace(/vevo$/i, '').split(/,|&| x /i)[0].trim();
  const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m) { a = m[1].split(/,|&| x /i)[0].trim(); t = m[2]; }
  return { title: noFeat(t) || String(title ?? ''), artist: noFeat(a), more: [...film, ...more] };
}

// Pure: the best LRCLIB result, or null. The title must match; a wrong artist or length is refused rather than guessed.
export function pickLyrics(results, { title, artist, duration }) {
  const T = norm(title), A = norm(artist);
  if (!T) return null;
  const ok = (results ?? []).filter((r) => (r.plainLyrics || r.instrumental) && norm(r.trackName).includes(T)
    && (!A || norm(r.artistName).includes(A) || A.includes(norm(r.artistName))));
  const off = (r) => (duration ? Math.abs((r.duration ?? 0) - duration) : 0);
  return ok.sort((x, y) => (norm(y.trackName) === T) - (norm(x.trackName) === T) || off(x) - off(y))[0] ?? null;
}

async function lrclib(params) {
  const res = await fetch(`https://lrclib.net/api/search?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'echo-plus' } });
  if (!res.ok) throw new Error(`the lyrics service answered ${res.status}`);
  return res.json();
}
// song: a track, or { query } for typed text. Returns { title, artist, text, synced } or null.
export async function findLyrics(song) {
  if (song.query) {
    const r = (await lrclib({ q: song.query })).find((x) => x.plainLyrics);
    return r ? { title: r.trackName, artist: r.artistName, text: r.plainLyrics, synced: r.syncedLyrics || null } : null;
  }
  const s = songName(song);
  const r = pickLyrics(await lrclib({ track_name: s.title, ...(s.artist && { artist_name: s.artist }) }), { ...s, duration: song.duration });
  return r ? { title: r.trackName, artist: r.artistName, text: r.plainLyrics || 'This song is instrumental.', synced: r.syncedLyrics || null } : null;
}

// Pure: splits long text into pages at line ends.
export function pagesOf(text, max = 1500) {
  const pages = [];
  let cur = '';
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.slice(0, max);
    if (cur && cur.length + line.length + 1 > max) { pages.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + line;
  }
  pages.push(cur);
  return pages.filter((p) => p.trim()).slice(0, 20);
}

// Pure: similar songs that were not played recently. Same song under another upload counts as played.
export function pickSimilar(candidates, recent, n = 5) {
  const keys = new Set(recent.map(keyOf));
  const names = new Set(recent.map((t) => norm(songName(t).title)));
  const out = [];
  for (const t of candidates) {
    const name = norm(songName(t).title);
    // Autoplay skips very long uploads (mixes, full albums) and livestreams.
    if (keys.has(keyOf(t)) || names.has(name) || !t.duration || t.duration > 900) continue;
    keys.add(keyOf(t)); names.add(name);
    out.push(t);
    if (out.length === n) break;
  }
  return out;
}

export const PERIODS = { today: 1, week: 7, month: 30, year: 365 };
