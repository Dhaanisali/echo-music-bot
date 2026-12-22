// Card builders: state in, Components V2 payload out. No Discord connection needed.
import {
  ContainerBuilder, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder, SeparatorBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, StringSelectMenuBuilder, RoleSelectMenuBuilder, MediaGalleryBuilder,
} from 'discord.js';

// Icon keys map to icons/<key>.png and to the app emojis named mb_<key>.
export const ICON_KEYS = ['play', 'pause', 'skip', 'stop', 'shuffle', 'queue', 'music', 'check', 'error', 'play-white', 'pause-white',
  'previous', 'loop', 'replay', 'volume', 'settings', 'next', 'help', 'dj',
  'heart', 'lyrics', 'search', 'playlist', 'trophy', 'clock', 'autoplay'];
// Every card uses this neutral colour, except song cards, which use the colour of their artwork (track.accent).
const CARD_ACCENT = 0x393a41;
const TITLE_MAX = 150;
const LOOP_LABEL = { off: 'off', current: 'one', all: 'all' };
const text = (content) => new TextDisplayBuilder().setContent(content);
const cut = (s, n) => String(s ?? '').slice(0, n).replace(/[\ud800-\udbff]$/, ''); // never half an emoji

// Escape Markdown and the characters that could forge a link, a mention or an emoji.
export const esc = (s, max = 300) => cut(s, max).replace(/[\\*_~`|>[\]()<#@]/g, '\\$&');
// Returns the normalised https URL, or null. new URL keeps %XX as is and encodes raw non-ASCII once.
const httpsUrl = (u) => {
  if (typeof u !== 'string') return null;
  try { const x = new URL(u); return x.protocol === 'https:' ? x.href : null; } catch { return null; }
};
const safeHref = (u) => u.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\[/g, '%5B').replace(/\]/g, '%5D');
const link = (title, page) => (httpsUrl(page) ? `[${esc(cut(title, TITLE_MAX))}](${safeHref(httpsUrl(page))})` : esc(cut(title, TITLE_MAX)));
const ic = (icons, key) => (icons[key] ? `<:mb_${key.replace(/-/g, '_')}:${icons[key]}> ` : '');
export const fmt = (sec) => {
  if (sec == null) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const payload = (components, { ephemeral = false } = {}) => ({
  components,
  flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0),
});
const container = (track = null) => new ContainerBuilder().setAccentColor(track?.accent ?? CARD_ACCENT);

// Shared layout: icon + status line, bold title, then a small subtext line. Artwork goes in a section if present.
function trackBlock(c, track, status, details) {
  const texts = [text(status), text(`### ${link(track.title, track.page)}`)];
  if (details.length) texts.push(text(`-# ${details.join(' · ')}`));
  const art = httpsUrl(track.artwork);
  if (art) {
    c.addSectionComponents(new SectionBuilder().addTextDisplayComponents(...texts)
      .setThumbnailAccessory(new ThumbnailBuilder({ media: { url: art }, description: `Artwork for ${cut(track.title, 100)}` })));
  } else {
    c.addTextDisplayComponents(...texts);
  }
  return c;
}

const button = (icons, key, label, customId, style) => {
  const b = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
  if (icons[key]) b.setEmoji({ id: icons[key] });
  return b;
};

// The live card: now playing or paused. Row 1: pause, skip, stop, shuffle, queue. Row 2: previous, loop, replay, like, lyrics.
// settings: short labels for what is changed (effects, volume, loop). Elapsed time is never shown here.
export function nowPlayingCard({ track, paused = false, requestedBy, upcoming = [], icons = {}, loop = 'off', settings = [], loading = false }) {
  const status = `${ic(icons, paused ? 'pause' : loading ? 'clock' : 'play')}**${paused ? 'Paused' : loading ? 'Loading' : 'Now playing'}**`;
  const c = container(track);
  trackBlock(c, track, status, [track.artist && esc(track.artist), fmt(track.duration), `requested by ${esc(requestedBy)}`].filter(Boolean));
  if (settings.length) c.addTextDisplayComponents(text(`-# ${settings.map((s) => esc(s)).join(' · ')}`));
  if (upcoming.length) {
    c.addSeparatorComponents(new SeparatorBuilder());
    c.addTextDisplayComponents(text(`${ic(icons, 'queue')}**Up next:** ${link(upcoming[0].title, upcoming[0].page)}${upcoming.length > 1 ? ` · ${upcoming.length - 1} more in queue` : ''}`));
  }
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    button(icons, paused ? 'play-white' : 'pause-white', paused ? 'Resume' : 'Pause', 'mb:toggle', ButtonStyle.Primary),
    button(icons, 'skip', 'Skip', 'mb:skip', ButtonStyle.Secondary),
    button(icons, 'stop', 'Stop', 'mb:stop', ButtonStyle.Secondary),
    button(icons, 'shuffle', 'Shuffle', 'mb:shuffle', ButtonStyle.Secondary),
    button(icons, 'queue', 'Queue', 'mb:queue', ButtonStyle.Secondary),
  ));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    button(icons, 'previous', 'Previous', 'mb:previous', ButtonStyle.Secondary),
    button(icons, 'loop', `Loop: ${LOOP_LABEL[loop] ?? 'off'}`, 'mb:loop', ButtonStyle.Secondary),
    button(icons, 'replay', 'Replay', 'mb:replay', ButtonStyle.Secondary),
    button(icons, 'heart', 'Like', 'mb:like', ButtonStyle.Secondary),
    button(icons, 'lyrics', 'Lyrics', 'mb:lyrics', ButtonStyle.Secondary),
  ));
  return payload([c]);
}

// Sent when a track ends or the queue is stopped. No buttons.
export function finishedCard({ track, stopped = false, icons = {} }) {
  const c = container(track);
  const status = `${ic(icons, 'check')}**${stopped ? 'Stopped' : 'Finished'}**`;
  if (track) trackBlock(c, track, status, [track.artist && esc(track.artist), fmt(track.duration)].filter(Boolean));
  else c.addTextDisplayComponents(text(status));
  return payload([c]);
}

// Reply after /play or a link. One track gets a full block; a playlist gets a count.
// wrong: id of the stored request, for the button that offers other versions.
export function addedCard({ tracks, position, truncated = false, wrong = null, icons = {} }) {
  const first = tracks[0];
  const c = container(tracks.length === 1 ? first : null);
  if (tracks.length === 1) {
    trackBlock(c, first, `${ic(icons, 'music')}**Added to queue**`, [first.artist && esc(first.artist), fmt(first.duration), `position ${position}`].filter(Boolean));
    if (wrong) c.addActionRowComponents(new ActionRowBuilder().addComponents(button(icons, 'search', 'Wrong song? Pick another', `mb:wrong:${wrong}`, ButtonStyle.Secondary)));
  } else {
    const lines = [`${ic(icons, 'queue')}**${tracks.length} tracks added**`, `-# starting at position ${position}${truncated ? ` · capped at ${tracks.length}, the rest was skipped` : ''}`, `First: ${link(first.title, first.page)}`];
    c.addTextDisplayComponents(text(lines.join('\n')));
  }
  return payload([c], { ephemeral: true });
}

export const PAGE = 10;
export const pageCount = (n) => Math.max(1, Math.ceil(n / PAGE));
export const clampPage = (p, n) => Math.min(Math.max(1, Math.trunc(Number(p)) || 1), pageCount(n));

// Ephemeral queue view: now playing, one page of 10 with absolute numbers, time left, and Previous/Next page buttons.
// Each button id names the page it leads to. The handler clamps it, so the buttons keep working as the queue changes.
export function queueCard({ current, upcoming = [], page = 1, left = '0:00', icons = {} }) {
  const pages = pageCount(upcoming.length);
  const p = clampPage(page, upcoming.length);
  const c = container();
  const lines = [`### ${ic(icons, 'queue')}Queue`];
  if (current) lines.push(`${ic(icons, 'play')}**Now playing:** ${esc(cut(current.title, 80))} · ${fmt(current.duration)}`);
  if (upcoming.length) {
    lines.push(`-# ${upcoming.length} in queue · ${left} left · page ${p} of ${pages}`);
    upcoming.slice((p - 1) * PAGE, p * PAGE).forEach((t, i) => lines.push(`${(p - 1) * PAGE + i + 1}. ${esc(cut(t.title, 80))} · ${fmt(t.duration)}`));
  } else {
    lines.push('Nothing else in the queue.');
  }
  c.addTextDisplayComponents(text(lines.join('\n')));
  if (pages > 1) c.addActionRowComponents(new ActionRowBuilder().addComponents(
    button(icons, 'previous', 'Previous page', `mb:q:${p - 1}`, ButtonStyle.Secondary).setDisabled(p <= 1),
    button(icons, 'next', 'Next page', `mb:q:${p + 1}`, ButtonStyle.Secondary).setDisabled(p >= pages),
  ));
  return payload([c], { ephemeral: true });
}

// Pick one of several versions. The select's values are positions in the stored list named by id.
export function pickCard({ query, tracks, id, icons = {} }) {
  const c = container().addTextDisplayComponents(text(`### ${ic(icons, 'search')}Pick the version you want\n-# Results for ${esc(cut(query, 150))}`));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId(`mb:pick:${id}`).setPlaceholder('Choose a version')
      .addOptions(tracks.slice(0, 25).map((t, i) => ({ label: cut(t.title, 100) || 'Untitled', description: cut([t.artist, fmt(t.duration)].filter(Boolean).join(' · '), 100), value: String(i) }))),
  ));
  return payload([c], { ephemeral: true });
}

// A titled list: playlists, top songs, history, one playlist. buttons: [{ icon, label, id, disabled }].
// Lines are Markdown built by songLine() or escaped by the caller.
export const songLine = (t, n, extra = null) => `${n}. ${esc(cut(t.title, 80))} · ${extra ?? fmt(t.duration)}`;
export function listCard({ icon, title, note = null, lines = [], buttons = [], ephemeral = true, icons = {} }) {
  // Discord allows 4000 characters in a message: whole lines are left out beyond that.
  let room = 3300;
  const fit = lines.filter((l) => (room -= l.length + 1) > 0);
  if (fit.length < lines.length) fit.push(`-# and ${lines.length - fit.length} more`);
  const c = container().addTextDisplayComponents(text([`### ${ic(icons, icon)}${esc(cut(title, 150))}`, note && `-# ${esc(note)}`, ...fit].filter(Boolean).join('\n')));
  if (buttons.length) {
    c.addActionRowComponents(new ActionRowBuilder().addComponents(
      buttons.map((b) => button(icons, b.icon, b.label, b.id, ButtonStyle.Secondary).setDisabled(b.disabled === true))));
  }
  return payload([c], { ephemeral });
}

export function lyricsCard({ title, artist, pages, page = 1, id, icons = {} }) {
  const p = Math.min(Math.max(1, page), pages.length);
  const c = container().addTextDisplayComponents(text(`### ${ic(icons, 'lyrics')}${esc(cut(title, 150))}\n-# ${esc(cut(artist, 100))}`), text(esc(pages[p - 1], 2000)),
    text(`-# ${pages.length > 1 ? `page ${p} of ${pages.length} · ` : ''}lyrics from LRCLIB`));
  if (pages.length > 1) {
    c.addActionRowComponents(new ActionRowBuilder().addComponents(
      button(icons, 'previous', 'Previous page', `mb:ly:${id}:${p - 1}`, ButtonStyle.Secondary).setDisabled(p <= 1),
      button(icons, 'next', 'Next page', `mb:ly:${id}:${p + 1}`, ButtonStyle.Secondary).setDisabled(p >= pages.length),
    ));
  }
  return payload([c], { ephemeral: true });
}

export function errorCard({ message, icons = {} }) {
  const c = container().addTextDisplayComponents(text(`${ic(icons, 'error')}**Something went wrong**\n-# ${esc(cut(message, 300))}`));
  return payload([c], { ephemeral: true });
}

// A small status card for acknowledgements (Paused, Skipped, Left...): icon + bold line, optional subtext.
export function noticeCard({ icon, title, detail = null, icons = {}, ephemeral = true }) {
  const lines = [`${ic(icons, icon)}**${esc(cut(title, 150))}**`];
  if (detail) lines.push(`-# ${esc(cut(detail, 300))}`);
  return payload([container().addTextDisplayComponents(text(lines.join('\n')))], { ephemeral });
}

// A refusal (wrong channel, nothing playing, bad link): the message itself is the bold line, no heading.
export function refusalCard({ message, icons = {} }) {
  const c = container().addTextDisplayComponents(text(`${ic(icons, 'error')}**${esc(cut(message, 300))}**`));
  return payload([c], { ephemeral: true });
}

// Help categories in page order: name -> icon and one line about it.
const HELP = {
  Play: ['play', 'Find a song and play it'],
  Queue: ['queue', 'See and change what comes next'],
  Library: ['playlist', 'Playlists, top songs and history'],
  Controls: ['skip', 'Pause, skip, seek and loop'],
  Effects: ['volume', 'Volume, bass, speed and more'],
  Settings: ['settings', '24/7, autoplay and DJ roles'],
  Other: ['help', 'Help and troubleshooting'],
};
export const HELP_GROUPS = Object.keys(HELP);
// A command people can click to use, once Discord has given it an id. Plain text before that.
const mention = (ids, name) => (ids[name.split(' ')[0]] ? `</${name}:${ids[name.split(' ')[0]]}>` : `**/${name}**`);
const isSub = (o) => o.type === 1;

// Three views of the command table, so help never goes stale: home, one category (page), one command (name).
// ids: command name -> Discord command id. banner: the bot's profile banner, or null.
export function helpCard({ specs, page = null, name = null, ids = {}, banner = null, icons = {} }) {
  const c = container();
  const spec = name ? specs.find((x) => x.name === name) : null;
  const group = spec?.group ?? (HELP_GROUPS.includes(page) ? page : null);
  const inGroup = (g) => specs.filter((s) => s.group === g);
  if (spec) {
    const opts = spec.options ?? [];
    c.addTextDisplayComponents(text(`### ${ic(icons, HELP[group][0])}${ids[spec.name] && !opts.some(isSub) ? mention(ids, spec.name) : `/${spec.name}`}\n${spec.description}`));
    if (opts.length) c.addSeparatorComponents(new SeparatorBuilder());
    const lines = opts.map((o) => (isSub(o) ? `${mention(ids, `${spec.name} ${o.name}`)} · ${o.description}`
      : `**${o.name}** · ${o.required ? 'required' : 'optional'}\n-# ${o.description}`));
    if (lines.length) c.addTextDisplayComponents(text(lines.join('\n')));
  } else if (group) {
    c.addTextDisplayComponents(text(`### ${ic(icons, HELP[group][0])}${group}\n${HELP[group][1]}`));
    c.addSeparatorComponents(new SeparatorBuilder());
    c.addTextDisplayComponents(text(inGroup(group).flatMap((s) => {
      const subs = (s.options ?? []).filter(isSub);
      return subs.length ? subs.map((o) => `${mention(ids, `${s.name} ${o.name}`)} · ${o.description}`) : [`${mention(ids, s.name)} · ${s.description}`];
    }).join('\n')));
    c.addTextDisplayComponents(text('-# Click a command to use it. For its options: /help command'));
  } else {
    if (httpsUrl(banner)) c.addMediaGalleryComponents(new MediaGalleryBuilder().addItems({ media: { url: banner }, description: 'Echo banner: a sleepy black cat with headphones' }));
    c.addTextDisplayComponents(text(`### ${ic(icons, 'music')}Echo help\nJoin a voice channel, then start with one of these.`));
    c.addTextDisplayComponents(text([['play', 'a song name or a link'], ['search', 'pick the exact version'], ['playlist play', 'one of your playlists']]
      .map(([n, what]) => `${mention(ids, n)} · ${what}`).join('\n')));
    c.addSeparatorComponents(new SeparatorBuilder());
    c.addTextDisplayComponents(text(HELP_GROUPS.map((g) => `${ic(icons, HELP[g][0])}**${g}** · ${HELP[g][1]}`).join('\n')));
  }
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('mb:help').setPlaceholder('Choose a category').addOptions(HELP_GROUPS.map((g) => ({
      label: g, value: g, description: `${HELP[g][1]} · ${inGroup(g).length} command${inGroup(g).length === 1 ? '' : 's'}`,
      default: g === group && !spec, ...(icons[HELP[g][0]] && { emoji: { id: icons[HELP[g][0]] } }) }))),
  ));
  if (group) c.addActionRowComponents(new ActionRowBuilder().addComponents(button(icons, 'previous', 'Help home', 'mb:help:home', ButtonStyle.Secondary)));
  return payload([c], { ephemeral: true });
}

export const VOLUME_STEPS = [25, 50, 75, 100, 125, 150, 200];
// The settings card. Values are written out as text, so the buttons' colour is not the only signal.
export function configCard({ alwaysOn, voiceName = null, autoplay = false, voiceStatus, defaultVolume, djRoles = [], icons = {} }) {
  const roles = djRoles.map((r) => esc(r.name)).join(', ');
  const c = container().addTextDisplayComponents(text([
    `### ${ic(icons, 'settings')}Settings`,
    `24/7 mode: **${alwaysOn ? `on in ${esc(voiceName ?? 'a voice channel')}` : 'off'}**`,
    `Autoplay similar songs: **${autoplay ? 'on' : 'off'}**`,
    `Voice channel status: **${voiceStatus ? 'on' : 'off'}**`,
    `Default volume: **${defaultVolume}%**`,
    `DJ roles: ${roles ? `**${roles}**` : '**none**. Manage Messages, Kick Members or Ban Members decide who is a DJ.'}`,
    '-# Only members with Manage Server can change these.',
  ].join('\n')));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mb:cfg:247').setLabel(`24/7: ${alwaysOn ? 'on' : 'off'}`).setStyle(alwaysOn ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:cfg:autoplay').setLabel(`Autoplay: ${autoplay ? 'on' : 'off'}`).setStyle(autoplay ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:cfg:status').setLabel(`Voice status: ${voiceStatus ? 'on' : 'off'}`).setStyle(voiceStatus ? ButtonStyle.Success : ButtonStyle.Secondary),
  ));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder().setCustomId('mb:cfg:volume').setPlaceholder('Default volume')
      .addOptions(VOLUME_STEPS.map((v) => ({ label: `${v}%`, value: String(v), default: v === defaultVolume }))),
  ));
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new RoleSelectMenuBuilder().setCustomId('mb:cfg:roles').setPlaceholder('DJ roles (up to 10)')
      .setMinValues(0).setMaxValues(10).setDefaultRoles(djRoles.map((r) => r.id)),
  ));
  return payload([c], { ephemeral: true });
}

// Ephemeral /debug view. The caller builds the lines and keeps tokens, paths and user data out of them.
export function debugCard({ lines }) {
  return payload([container().addTextDisplayComponents(text(['**Debug**', ...lines].join('\n')))], { ephemeral: true });
}
