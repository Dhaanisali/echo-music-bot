// YouTube without yt-dlp: search, lists, mixes, and the address of a song's audio.
// Client details follow yt-dlp's public definitions (Unlicense). Update them there first when YouTube changes something.
const API = 'https://www.youtube.com/youtubei/v1/';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
const WEB = { clientName: 'WEB', clientVersion: '2.20261215.01.00', hl: 'en', gl: 'US' };
// Answers with plain audio links that need no deciphering.
const PLAYER = { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', userAgent: UA, osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en', gl: 'US' };
const VISITOR_MS = 3 * 3600_000;
const VIDEOS_ONLY = 'EgIQAQ%3D%3D';
const VIDEOS_TAB = 'EgZ2aWRlb3PyBgQKAjoA';

let visitor = null; // { id, at }, kept while this Worker stays loaded

async function call(endpoint, client, body, { headers = {}, timeout = 10_000 } = {}) {
  const res = await fetch(`${API}${endpoint}?prettyPrint=false`, {
    method: 'POST', signal: AbortSignal.timeout(timeout),
    headers: { 'content-type': 'application/json', 'user-agent': UA, origin: 'https://www.youtube.com', ...headers },
    body: JSON.stringify({ context: { client }, ...body }),
  });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`YouTube answered ${res.status}`); }
  return res.json();
}

async function visitorId(fresh = false) {
  if (!fresh && visitor && Date.now() - visitor.at < VISITOR_MS) return visitor.id;
  const j = await call('visitor_id', WEB, {});
  const id = j.responseContext?.visitorData;
  if (!id) throw new Error('YouTube gave no visitor id');
  visitor = { id, at: Date.now() };
  return id;
}

// Some visitor ids get addresses that never work, for any song. Such an id is not used again.
export const dropVisitor = (id) => { if (visitor?.id === id) visitor = null; };

const notViews = (s) => (s && !/\b(views?|watching)\b|\bago$/i.test(s) ? s : null); // a channel page shows views where others show the channel
const text = (o) => (typeof o === 'string' ? o : o?.simpleText ?? o?.content ?? o?.runs?.map((r) => r.text).join('') ?? '');
export const clock = (s) => {
  if (!/^\d+(:\d{1,2}){1,2}$/.test(s ?? '')) return null;
  return s.split(':').reduce((n, p) => n * 60 + Number(p), 0);
};
const art = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
export const videoTrack = ({ id, title, artist = null, duration = null, live = false }) => ({
  title: title || id, artist: artist?.replace(/ - Topic$/, '') || null, duration, src: 'yt', id, page: `https://www.youtube.com/watch?v=${id}`, artwork: art(id), ...(live && { live: true }),
});

// The newer layout keeps the title, channel and length in different places.
function fromLockup(l) {
  if (l.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO' || !l.contentId) return null;
  const meta = l.metadata?.lockupMetadataViewModel;
  const badges = JSON.stringify(l.contentImage ?? {});
  const length = badges.match(/"text":"((?:\d+:)?\d{1,2}:\d{2})"/)?.[1];
  const live = /"text":"LIVE"/i.test(badges);
  if (!length && !live) return null;
  return videoTrack({ id: l.contentId, title: text(meta?.title), artist: notViews(text(meta?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text)), duration: clock(length), live });
}
function fromRenderer(v) {
  if (!v.videoId || v.isPlayable === false || v.upcomingEventData) return null;
  const length = text(v.lengthText) || text(v.thumbnailOverlays?.map((o) => o.thumbnailOverlayTimeStatusRenderer?.text).find(Boolean));
  const live = /BADGE_STYLE_TYPE_LIVE_NOW|"style":"LIVE"/.test(JSON.stringify([v.badges ?? 0, v.thumbnailOverlays ?? 0]));
  const duration = Number(v.lengthSeconds) || clock(length);
  if (!duration && !live) return null; // private, deleted or upcoming
  return videoTrack({ id: v.videoId, title: text(v.title), artist: text(v.ownerText ?? v.shortBylineText ?? v.longBylineText) || null, duration, live });
}
const RENDERERS = { videoRenderer: fromRenderer, playlistVideoRenderer: fromRenderer, playlistPanelVideoRenderer: fromRenderer, gridVideoRenderer: fromRenderer, compactVideoRenderer: fromRenderer, lockupViewModel: fromLockup };
// Every song in an answer, in page order, wherever the layout puts it.
export function songsIn(node, out = [], seen = new Set()) {
  if (Array.isArray(node)) { for (const n of node) songsIn(n, out, seen); return out; }
  if (!node || typeof node !== 'object') return out;
  for (const [key, value] of Object.entries(node)) {
    const read = RENDERERS[key];
    if (!read) { if (value && typeof value === 'object') songsIn(value, out, seen); continue; }
    const t = read(value);
    if (t && !seen.has(t.id)) { seen.add(t.id); out.push(t); }
  }
  return out;
}

export async function search(query, n = 10) {
  const j = await call('search', WEB, { query, params: decodeURIComponent(VIDEOS_ONLY) });
  return songsIn(j.contents).slice(0, n);
}
export async function playlist(id, max) {
  if (/^RD/.test(id)) return mix(id.slice(-11), id, max);
  const j = await call('browse', WEB, { browseId: `VL${id}` });
  const tracks = songsIn(j.contents);
  if (!tracks.length) throw new Error('That playlist is empty, private, or cannot be read.');
  return tracks.slice(0, max);
}
export async function channel(url, max) {
  const r = await call('navigation/resolve_url', WEB, { url });
  const browseId = r.endpoint?.browseEndpoint?.browseId;
  if (!browseId?.startsWith('UC')) throw new Error('That YouTube page has no songs. Use a video, playlist or channel link.');
  const j = await call('browse', WEB, { browseId, params: VIDEOS_TAB });
  const name = j.metadata?.channelMetadataRenderer?.title ?? null;
  return songsIn(j.contents).slice(0, max).map((t) => ({ ...t, artist: t.artist ?? name }));
}
// YouTube's mix for a video: songs like it. The first is the video itself.
export async function mix(videoId, list = `RD${videoId}`, max = 50) {
  const j = await call('next', WEB, { videoId, playlistId: list });
  return songsIn(j.contents?.twoColumnWatchNextResults?.playlist).slice(0, max);
}

// YouTube asks to prove a person is there. That is a no, so nothing here tries again or in another way.
export const isRefusal = (message) => /not a bot|answered 4(03|29)/i.test(String(message));

// Asks for one video's player data. A stale visitor id is the usual reason for a failure, so one retry gets a new one.
async function player(id) {
  let last;
  for (const fresh of [false, true]) {
    const v = await visitorId(fresh);
    const j = await call('player', { ...PLAYER, visitorData: v }, { videoId: id, contentCheckOk: true, racyCheckOk: true },
      { timeout: 8_000, headers: { 'x-youtube-client-name': '101', 'x-youtube-client-version': PLAYER.clientVersion, 'x-goog-visitor-id': v } });
    if (j.playabilityStatus?.status === 'OK') return { ...j, visitor: v };
    last = j.playabilityStatus?.reason || j.playabilityStatus?.status || 'not available';
    if (isRefusal(last)) break;
  }
  throw new Error(last);
}
export async function video(id) {
  const d = (await player(id)).videoDetails ?? {};
  return videoTrack({ id, title: d.title, artist: d.author, duration: Number(d.lengthSeconds) || null, live: d.isLive === true });
}
// Where the audio is. opus: the listener's player can decode WebM Opus. Returns { url, type, size } or { hls }.
export async function audio(id, { opus = true } = {}) {
  const j = await player(id);
  if (j.videoDetails?.isLive && j.streamingData?.hlsManifestUrl) return { hls: j.streamingData.hlsManifestUrl };
  const all = j.streamingData?.adaptiveFormats ?? [];
  const pick = (itag) => { // dubbed videos list every language: the original has audioIsDefault
    const same = all.filter((f) => f.itag === itag && f.url);
    return same.find((f) => f.audioTrack?.audioIsDefault) ?? same.find((f) => !f.audioTrack) ?? same[0];
  };
  const f = (opus ? [251, 250, 140, 139] : [140, 139]).map(pick).find(Boolean);
  if (f) return { url: f.url, type: f.mimeType.split(';')[0], size: Number(f.contentLength) || null, visitor: j.visitor };
  if (j.streamingData?.hlsManifestUrl) return { hls: j.streamingData.hlsManifestUrl };
  throw new Error('YouTube offers no audio for this video');
}
export const UPSTREAM_HEADERS = { 'user-agent': UA };
