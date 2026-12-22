// Discord cards: state in, message out. The layouts follow Echo's (MIT), written as plain Components V2 JSON.
import { V2, EPHEMERAL } from './discord.js';

const GREY = 0x393a41;
export const PAGE = 10;
const cut = (s, n) => String(s ?? '').slice(0, n).replace(/[\ud800-\udbff]$/, ''); // never half an emoji
// Escapes Markdown and whatever could pass for a link, a mention or an emoji.
export const esc = (s, max = 300) => cut(s, max).replace(/[\\*_~`|>[\]()<#@]/g, '\\$&');
export const fmt = (sec) => {
  if (sec == null) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), ss = String(Math.floor(sec % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const https = (u) => { try { const x = new URL(u); return x.protocol === 'https:' ? x.href : null; } catch { return null; } };
const link = (t) => { const u = https(t.page); return u ? `[${esc(t.title, 150)}](${u.replace(/[()[\]]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)})` : esc(t.title, 150); };
const length = (t) => (t.live ? 'live' : fmt(t.duration));
const ic = (icons, key) => (icons?.[key] ? `<:mb_${key.replace(/-/g, '_')}:${icons[key]}> ` : '');

const text = (content) => ({ type: 10, content: cut(content, 3900) });
const line = { type: 14 };
const row = (...components) => ({ type: 1, components });
const GREY_BUTTON = 2, BLUE = 1, GREEN = 3, RED = 4;
export const button = (icons, key, label, id, style = GREY_BUTTON, disabled = false) => ({ type: 2, style, label, custom_id: id, disabled, ...(icons?.[key] && { emoji: { id: icons[key] } }) });
const select = (custom_id, placeholder, options) => ({ type: 3, custom_id, placeholder, options });
const card = (components, { accent = GREY, ephemeral = true } = {}) => ({ flags: V2 | (ephemeral ? EPHEMERAL : 0), components: [{ type: 17, accent_color: accent, components }] });

function song(track, status, details) {
  const texts = [text(status), text(`### ${link(track)}`), text(`-# ${details.filter(Boolean).join(' · ')}`)];
  const art = https(track.artwork);
  return art ? [{ type: 9, components: texts, accessory: { type: 11, media: { url: art }, description: `Artwork for ${cut(track.title, 100)}` } }] : texts;
}

const LOOPS = { off: 'off', current: 'one', all: 'all' };
export function nowPlaying({ track, paused, loading, upcoming = [], loop = 'off', settings = [], icons }) {
  const c = song(track, `${ic(icons, paused ? 'pause' : loading ? 'clock' : 'play')}**${paused ? 'Paused' : loading ? 'Loading' : 'Now playing'}**`,
    [track.artist && esc(track.artist), length(track), `requested by ${esc(track.requestedBy)}`]);
  if (settings.length) c.push(text(`-# ${settings.map((s) => esc(s)).join(' · ')}`));
  if (upcoming.length) c.push(line, text(`${ic(icons, 'queue')}**Up next:** ${link(upcoming[0])}${upcoming.length > 1 ? ` · ${upcoming.length - 1} more in queue` : ''}`));
  c.push(row(button(icons, 'music', 'Open player', 'e:open', BLUE), button(icons, paused ? 'play' : 'pause', paused ? 'Resume' : 'Pause', 'e:toggle'), button(icons, 'skip', 'Skip', 'e:skip'), button(icons, 'stop', 'Stop', 'e:stop'), button(icons, 'queue', 'Queue', 'e:queue')));
  c.push(row(button(icons, 'previous', 'Previous', 'e:previous'), button(icons, 'loop', `Loop: ${LOOPS[loop]}`, 'e:loop'), button(icons, 'shuffle', 'Shuffle', 'e:shuffle'), button(icons, 'heart', 'Like', 'e:like'), button(icons, 'lyrics', 'Lyrics', 'e:lyrics')));
  return card(c, { accent: track.accent ?? GREY, ephemeral: false });
}
export const finished = ({ track, stopped, icons }) => card(track ? song(track, `${ic(icons, 'check')}**${stopped ? 'Stopped' : 'Finished'}**`, [track.artist && esc(track.artist), length(track)]) : [text(`${ic(icons, 'check')}**Finished**`)], { accent: track?.accent ?? GREY, ephemeral: false });

export function added({ first, count, position, truncated, wrong, icons }) {
  if (count > 1) return card([text(`${ic(icons, 'queue')}**${count} songs added**\n-# starting at position ${position}${truncated ? ' · only the first 100 were read' : ''}\nFirst: ${link(first)}`)]);
  const c = song(first, `${ic(icons, 'music')}**Added to queue**`, [first.artist && esc(first.artist), length(first), `position ${position}`]);
  if (wrong) c.push(row(button(icons, 'search', 'Wrong song? Pick another', `e:wrong:${wrong}`)));
  return card(c);
}
export const pages = (n) => Math.max(1, Math.ceil(n / PAGE));
const page = (p, n) => Math.min(Math.max(1, Math.trunc(Number(p)) || 1), pages(n));
const turner = (icons, id, p, last) => row(button(icons, 'previous', 'Previous page', `${id}:${p - 1}`, GREY_BUTTON, p <= 1), button(icons, 'next', 'Next page', `${id}:${p + 1}`, GREY_BUTTON, p >= last));

export function queue({ current, queue: list, left, unknown, page: want = 1, icons }) {
  const p = page(want, list.length), last = pages(list.length);
  const lines = [`### ${ic(icons, 'queue')}Queue`];
  if (current) lines.push(`${ic(icons, 'play')}**Now playing:** ${esc(current.title, 80)} · ${length(current)}`);
  if (list.length) {
    lines.push(`-# ${list.length} in queue · ${unknown ? 'at least ' : ''}${fmt(left)} left · page ${p} of ${last}`);
    list.slice((p - 1) * PAGE, p * PAGE).forEach((t, i) => lines.push(songLine(t, (p - 1) * PAGE + i + 1)));
  } else lines.push('Nothing else in the queue.');
  return card([text(lines.join('\n')), ...(last > 1 ? [turner(icons, 'e:q', p, last)] : [])]);
}
export const pick = ({ query, tracks, id, icons }) => card([text(`### ${ic(icons, 'search')}Pick the version you want\n-# Results for ${esc(query, 150)}`),
  row(select(`e:pick:${id}`, 'Choose a version', tracks.slice(0, 25).map((t, i) => ({ label: cut(t.title, 100) || 'Untitled', description: cut([t.artist, length(t)].filter(Boolean).join(' · '), 100), value: String(i) }))))]);

export const songLine = (t, n, extra = null) => `${n}. ${esc(t.title, 80)} · ${extra ?? length(t)}`;
export function list({ icon, title, note = null, lines = [], buttons = [], ephemeral = true, icons }) {
  let room = 3300;
  const fit = lines.filter((l) => (room -= l.length + 1) > 0);
  if (fit.length < lines.length) fit.push(`-# and ${lines.length - fit.length} more`);
  return card([text([`### ${ic(icons, icon)}${esc(title, 150)}`, note && `-# ${esc(note)}`, ...fit].filter(Boolean).join('\n')), ...(buttons.length ? [row(...buttons)] : [])], { ephemeral });
}
export function playlist({ p, page: want = 1, icons }) {
  const n = page(want, p.tracks.length), last = pages(p.tracks.length);
  const c = list({ icon: 'playlist', title: p.name, note: `${p.tracks.length} song${p.tracks.length === 1 ? '' : 's'} · page ${n} of ${last}`, lines: p.tracks.slice((n - 1) * PAGE, n * PAGE).map((t, i) => songLine(t, (n - 1) * PAGE + i + 1)), icons });
  if (last > 1) c.components[0].components.push(turner(icons, `e:pv:${p.id}`, n, last));
  return c;
}
export function lyrics({ title, artist, parts, id, page: want = 1, icons }) {
  const p = Math.min(Math.max(1, Number(want) || 1), parts.length);
  return card([text(`### ${ic(icons, 'lyrics')}${esc(title, 150)}\n-# ${esc(artist, 100)}`), text(esc(parts[p - 1], 2000)), text(`-# ${parts.length > 1 ? `page ${p} of ${parts.length} · ` : ''}lyrics from LRCLIB`), ...(parts.length > 1 ? [turner(icons, `e:ly:${id}`, p, parts.length)] : [])]);
}
export const error = (message, icons) => card([text(`${ic(icons, 'error')}**${esc(message)}**`)]);
export const notice = ({ icon = 'check', title, detail = null, icons, ephemeral = true }) => card([text(`${ic(icons, icon)}**${esc(title, 150)}**${detail ? `\n-# ${esc(detail)}` : ''}`)], { ephemeral });
// The reply for what a room answered.
export const outcome = (res, icons) => (res.error ? error(res.error, icons) : notice({ icon: res.icon, title: res.ok, detail: res.detail, icons, ephemeral: !res.vote }));

const GROUPS = { Play: ['play', 'Find a song and play it'], Queue: ['queue', 'See and change what comes next'], Library: ['playlist', 'Playlists, top songs and history'], Controls: ['skip', 'Pause, skip, seek and loop'], Effects: ['volume', 'Volume, bass, speed and more'], Settings: ['settings', '24/7, autoplay and DJ roles'], Other: ['help', 'Help and troubleshooting'] };
export function help({ specs, name = null, group = null, commands = {}, icons, app }) {
  const say = (path) => (commands[path.split(' ')[0]] ? `</${path}:${commands[path.split(' ')[0]]}>` : `**/${path}**`);
  const spec = specs.find((s) => s.name === name);
  const shown = spec?.group ?? (GROUPS[group] ? group : null);
  const isSub = (o) => o.type === 1;
  const c = [];
  if (spec) c.push(text([`### /${spec.name}`, spec.description, ...(spec.options ?? []).map((o) => (isSub(o) ? `${say(`${spec.name} ${o.name}`)} · ${o.description}` : `**${o.name}** · ${o.required ? 'required' : 'optional'}\n-# ${o.description}`))].join('\n')));
  else if (shown) c.push(text([`### ${ic(icons, GROUPS[shown][0])}${shown}`, GROUPS[shown][1], ...specs.filter((s) => s.group === shown).flatMap((s) => (s.options?.some(isSub) ? s.options.map((o) => `${say(`${s.name} ${o.name}`)} · ${o.description}`) : [`${say(s.name)} · ${s.description}`]))].join('\n')));
  else c.push(text(`### ${ic(icons, 'music')}${esc(app)} help\n${say('play')} · a song name or a link. It opens the player and the music starts\n${say('search')} · pick the exact version\n${say('playlist play')} · one of your playlists\n-# Everyone who wants to listen opens the player. All players stay in sync.`), line, text(Object.entries(GROUPS).map(([g, [i, what]]) => `${ic(icons, i)}**${g}** · ${what}`).join('\n')));
  c.push(row(select('e:help', 'Choose a category', Object.entries(GROUPS).map(([g, [, what]]) => ({ label: g, value: g, description: what, default: g === shown })))));
  return card(c);
}
const VOLUMES = [25, 50, 75, 100, 125, 150, 200];
export function config({ settings: s, icons }) {
  const flip = (label, on, id) => ({ type: 2, style: on ? GREEN : GREY_BUTTON, label: `${label}: ${on ? 'on' : 'off'}`, custom_id: `e:cfg:${id}` });
  return card([
    text([`### ${ic(icons, 'settings')}Settings`, `24/7 mode: **${s.alwaysOn ? 'on' : 'off'}**`, `Autoplay similar songs: **${s.autoplay ? 'on' : 'off'}**`, `Voice channel status: **${s.voiceStatus ? 'on' : 'off'}**`, `Default volume: **${s.defaultVolume}%**`,
      `DJ roles: ${s.djRoleIds.length ? s.djRoleIds.map((r) => `<@&${r}>`).join(' ') : '**none**. Manage Messages, Kick Members or Ban Members decide who is a DJ.'}`, '-# Only members with Manage Server can change these.'].join('\n')),
    row(flip('24/7', s.alwaysOn, 'alwaysOn'), flip('Autoplay', s.autoplay, 'autoplay'), flip('Voice status', s.voiceStatus, 'voiceStatus')),
    row(select('e:cfg:defaultVolume', 'Default volume', VOLUMES.map((v) => ({ label: `${v}%`, value: String(v), default: v === s.defaultVolume })))),
    row({ type: 6, custom_id: 'e:cfg:djRoleIds', placeholder: 'DJ roles (up to 10)', min_values: 0, max_values: 10, default_values: s.djRoleIds.map((id) => ({ id, type: 'role' })) }),
  ]);
}
export const confirmDelete = (p, icons) => list({ icon: 'error', title: `Delete ${p.name}?`, note: `${p.tracks.length} songs. This cannot be undone.`, buttons: [button(icons, 'error', 'Delete playlist', `e:pd:${p.id}`, RED)], icons });
export const plain = (lines) => card([text(lines.join('\n'))]);
