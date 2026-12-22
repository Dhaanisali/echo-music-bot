// Slash commands, buttons and menus. Adding a command is one entry in SPECS.
import * as cards from './cards.js';
import { Discord, EPHEMERAL } from './discord.js';
import { classify } from './sources.js';
import { pagesOf, PERIODS, LIKED } from './library.js';
import { canManage } from './rules.js';

const PONG = 1, MESSAGE = 4, DEFER = 5, DEFER_UPDATE = 6, UPDATE = 7, CHOICES = 8, LAUNCH = 12;
const UPLOAD_MAX = 50 * 1024 * 1024;
const answer = (type, data) => Response.json(data ? { type, data: type === CHOICES ? data : { ...data, allowed_mentions: { parse: [] } } } : { type });

// "1:28", "1:02:03", "1m 28s", "1h" or "88" to seconds, or null.
export function parseTime(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  if (/^\d+(:[0-5]?\d){1,2}$/.test(s)) return s.split(':').reduce((n, p) => n * 60 + Number(p), 0);
  const m = s.match(/^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/);
  return m && (m[1] || m[2] || m[3]) ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) : null;
}

// What a handler works with. Replies are made once; slow work runs after a "thinking" answer.
class Ask {
  constructor(inter, env, ctx) {
    Object.assign(this, { inter, env, ctx });
    const user = inter.member?.user ?? inter.user;
    this.who = { id: user.id, name: inter.member?.nick ?? user.global_name ?? user.username, roleIds: inter.member?.roles ?? [], perms: inter.member?.permissions ?? '0' };
    this.discord = new Discord(env);
    this.icons = this.discord.icons;
    this.room = env.ROOM.get(env.ROOM.idFromName(inter.guild_id ?? `dm-${inter.channel_id ?? inter.channel?.id}`));
    this.library = env.LIBRARY.get(env.LIBRARY.idFromName(user.id));
    const sub = inter.data?.options?.[0]?.type === 1 ? inter.data.options[0] : null;
    this.sub = sub?.name ?? null;
    this.options = Object.fromEntries((sub?.options ?? inter.data?.options ?? []).map((o) => [o.name, o.value]));
  }
  reply(card) { return answer(MESSAGE, card); }
  no(message) { return this.reply(cards.error(message, this.icons)); }
  async act(action, args) { return this.reply(cards.outcome(await this.room.act(this.who, action, args), this.icons)); }
  // Slow work: Discord shows "thinking" until the card is ready.
  later(work) {
    this.ctx.waitUntil((async () => {
      let card;
      try { card = await work(); } catch (e) { console.error('command failed:', e.message); card = cards.error('That did not work. Please try again.', this.icons); }
      const { flags, ...rest } = card;
      await this.discord.editReply(this.inter, { ...rest, flags: flags & ~EPHEMERAL }).catch((e) => console.error('reply failed:', e.message));
    })());
    return answer(DEFER, { flags: EPHEMERAL });
  }
  // Queues songs. Someone who is not listening yet gets the player opened, and the result as a second message.
  async enqueue(args) {
    const listening = await this.room.isListening(this.who.id);
    const work = async () => {
      const res = await this.room.add(this.who, { ...args, channelId: this.inter.channel_id });
      return res.error ? cards.error(res.error, this.icons) : cards.added({ ...res, icons: this.icons });
    };
    if (listening) return this.later(work);
    this.ctx.waitUntil((async () => {
      let card;
      try { card = await work(); } catch (e) { console.error('add failed:', e.message); card = cards.error('That did not work. Please try again.', this.icons); }
      await this.discord.followUp(this.inter, card).catch((e) => console.error('follow-up failed:', e.message));
    })());
    return answer(LAUNCH);
  }
}

const play = (mode) => (a) => {
  try { classify(a.options.query); } catch (e) { return a.no(e.message); }
  return a.enqueue({ query: a.options.query, mode });
};
function playFile(a) {
  const f = a.inter.data.resolved?.attachments?.[a.options.file];
  if (!f || !/^(audio|video)\//.test(f.content_type ?? '')) return a.no('That file is not audio I can play.');
  if (f.size > UPLOAD_MAX) return a.no('The file is too big. The limit is 50 MB.');
  return a.enqueue({ tracks: [{ title: f.title ?? f.filename, artist: null, duration: f.duration_secs ?? null, src: 'up', id: f.url }] });
}
const lyricsCard = async (a, query) => {
  const res = await a.room.lyrics(query);
  if (res.error) return cards.error(res.error, a.icons);
  const l = { title: res.lyrics.title, artist: res.lyrics.artist, parts: pagesOf(res.lyrics.text) };
  return cards.lyrics({ ...l, id: await a.room.keep(l), icons: a.icons });
};
const offer = async (a, query, replace) => { const { id, tracks } = await a.room.offer(query, replace); return tracks.length ? cards.pick({ query, tracks, id, icons: a.icons }) : cards.error('No results found.', a.icons); };

async function playlistCommand(a) {
  const { options: o, icons } = a;
  const songs = (n) => `${n} song${n === 1 ? '' : 's'}`;
  const out = (res) => a.reply(cards.outcome({ icon: 'playlist', ...res }, icons));
  if (a.sub === 'list') {
    const all = await a.library.list();
    return a.reply(cards.list({ icon: 'playlist', title: 'Your playlists', note: all.length ? null : 'None yet. Save the queue with /playlist save, or press Like on a song.', lines: all.map((p) => `${cards.esc(p.name)} · ${songs(p.n)}`), icons }));
  }
  if (a.sub === 'save') return out(await a.library.create(o.name, await a.room.savedQueue()));
  if (a.sub === 'import') {
    try { if (classify(o.link).kind === 'search') return a.no('Paste a link to a playlist or album.'); } catch (e) { return a.no(e.message); }
    return a.later(async () => {
      const found = await a.room.resolve(o.link);
      if (found.error) return cards.error(`Could not read that link: ${found.error}`, icons);
      const res = await a.library.create(o.name, found.tracks);
      return cards.outcome({ icon: 'playlist', ...res, ...(res.ok && found.truncated && { detail: `${res.detail}. Only the first 100 were read.` }) }, icons);
    });
  }
  if (a.sub === 'remove') return out(await a.library.removeSong(o.playlist, o.track));
  if (a.sub === 'rename') return out(await a.library.rename(o.playlist, o.name));
  const p = await a.library.get(o.playlist);
  if (!p) return a.no('You have no playlist with that name.');
  if (a.sub === 'play') return p.tracks.length ? a.enqueue({ playlist: p.id }) : a.no('That playlist is empty.');
  if (a.sub === 'view') return a.reply(cards.playlist({ p, icons }));
  if (a.sub === 'delete') return a.reply(cards.confirmDelete(p, icons));
  if (a.sub === 'share') {
    if (!p.tracks.length) return a.no('That playlist is empty.');
    const id = await a.room.keep({ name: p.name === LIKED ? 'Liked songs copy' : p.name, tracks: p.tracks }); // a copy as it is now: later changes stay private
    return a.reply(cards.list({ icon: 'playlist', title: p.name, note: `${songs(p.tracks.length)} · shared by ${a.who.name}`, lines: p.tracks.slice(0, 5).map((t, i) => cards.songLine(t, i + 1)).concat(p.tracks.length > 5 ? [`-# and ${p.tracks.length - 5} more`] : []), buttons: [cards.button(icons, 'heart', 'Save a copy', `e:copy:${id}`)], ephemeral: false, icons }));
  }
  // add: a typed song or link, or the song that is playing
  if (o.query) {
    try { classify(o.query); } catch (e) { return a.no(e.message); }
    return a.later(async () => {
      const found = await a.room.resolve(o.query);
      return found.error ? cards.error(`Could not look that up: ${found.error}`, icons) : cards.outcome({ icon: 'playlist', ...await a.library.add(p.id, found.tracks) }, icons);
    });
  }
  const { current } = await a.room.info();
  if (!current) return a.no('Nothing is playing. Type a song or a link to add.');
  if (current.src === 'up') return a.no('Uploaded files cannot be saved: their links expire.');
  return out(await a.library.add(p.id, [current]));
}
async function topCommand(a) {
  const { period, play: add } = a.options;
  const top = await a.room.top(period, add ? 25 : 10);
  if (!top.songs.length) return a.no('Nothing has been played in that time.');
  if (add) return a.enqueue({ tracks: top.songs.map((r) => r.track) });
  return a.reply(cards.list({ icon: 'trophy', title: `Top songs, ${{ today: 'last 24 hours', week: 'last 7 days', month: 'last 30 days', year: 'last year' }[period]}`, lines: [...top.songs.map((r, i) => cards.songLine(r.track, i + 1, `${r.n} play${r.n === 1 ? '' : 's'}`)), ...(top.artists.length ? ['**Top artists**', top.artists.map((x) => `${cards.esc(x.artist, 60)} (${x.n})`).join(' · ')] : [])], icons: a.icons }));
}
async function historyCommand(a) {
  const all = await a.room.sessions();
  if (!all.length) return a.no('Nothing has been played here yet.');
  if (a.sub === 'play') { const s = all[a.options.number - 1]; return s ? a.enqueue({ tracks: s.tracks }) : a.no(`There are ${all.length} sessions. Pick one of those.`); }
  return a.reply(cards.list({ icon: 'clock', title: 'Recent listening sessions', note: 'Play one again with /history play', lines: all.map((s, i) => `${i + 1}. <t:${Math.floor(s.at / 1000)}:f> · ${s.n} song${s.n === 1 ? '' : 's'} · starts with ${cards.esc(s.tracks[0].title, 60)}`), icons: a.icons }));
}
async function debugCommand(a) {
  const i = await a.room.info();
  const scrub = (s) => String(s).replace(/https?:\/\/\S+/g, '[link]').slice(0, 200);
  return a.reply(cards.plain(['**Debug**', `Players connected: ${i.listeners}`, `24/7: ${i.settings.alwaysOn ? 'on' : 'off'}`, `Playing: ${i.current ? 'yes' : 'no'}${i.paused ? ' (paused)' : ''}, queue: ${i.queue.length}`, `Player card: ${i.card ? 'posted' : 'none'}`, `Search: ${i.search}`, `Last problem: ${i.lastFault ? cards.esc(scrub(i.lastFault)) : 'none'}`, `Icons: ${Object.keys(a.icons).length ? 'installed' : 'missing, run setup again'}`]));
}

const opt = (type) => (name, description, extra = {}) => ({ type, name, description, required: true, ...extra });
const str = opt(3), int = opt(4), bool = opt(5), num = opt(10);
const maybe = { required: false };
const range = (min_value, max_value) => ({ min_value, ...(max_value && { max_value }) });
const sub = (name, description, options = []) => ({ type: 1, name, description, options });
const mine = str('playlist', 'One of your playlists', { autocomplete: true });
const named = str('name', 'A name for the playlist', { max_length: 60 });
const query = str('query', 'Search text or a link', { max_length: 400 });
const OFF = 'Leave empty to turn off';
const act = (action, args = () => ({})) => (a) => a.act(action, args(a.options));
const effect = (key) => act('effects', (o) => ({ patch: { [key]: o.value ?? null } }));
const percent = (name, key, label, lo, hi, tail = OFF) => ({ name, group: 'Effects', description: `${label} (${lo} to ${hi}). ${tail}`, options: [int('value', 'Percent', { ...maybe, ...range(lo, hi) })], run: effect(key) });
const wave = (name, what) => ({ name, group: 'Effects', description: what, options: [num('frequency', 'Hz, 0.1 to 20', range(0.1, 20)), num('depth', '0 to 1', { min_value: 0, max_value: 1 })], run: act('effects', (o) => ({ patch: { [name]: { frequency: o.frequency, depth: o.depth } } })) });

export const SPECS = [
  { name: 'play', group: 'Play', description: 'Play a song, a link, or a search', options: [query], run: play('end') },
  { name: 'playnext', group: 'Play', description: 'Play a song next, DJs only', options: [query], run: play('next') },
  { name: 'playnow', group: 'Play', description: 'Play a song now, interrupting the current one. DJs only', options: [query], run: play('now') },
  { name: 'search', group: 'Play', description: 'Search and pick the exact version', options: [str('query', 'Song name', { max_length: 200 })], run: (a) => a.later(() => offer(a, a.options.query)) },
  { name: 'playfile', group: 'Play', description: 'Play an audio file you upload, up to 50 MB', options: [opt(11)('file', 'The audio file')], run: playFile },
  { name: 'player', group: 'Play', description: 'Open the player and listen along', run: () => answer(LAUNCH) },
  { name: 'lyrics', group: 'Play', description: 'Lyrics of the current song, or of any song', options: [str('song', 'Song name, and artist if you know it', maybe)], run: (a) => a.later(() => lyricsCard(a, a.options.song)) },
  { name: 'playlist', group: 'Library', description: 'Save, play and share your playlists', run: playlistCommand, options: [
    sub('play', 'Add a playlist to the queue', [mine]), sub('save', 'Save the current song and the queue', [named]), sub('add', 'Add the current song, or a typed song or link', [mine, { ...query, ...maybe }]),
    sub('remove', 'Remove a song from a playlist', [mine, int('track', 'Position in the playlist', range(1))]), sub('list', 'Your playlists'), sub('view', 'Songs in a playlist', [mine]), sub('rename', 'Rename a playlist', [mine, named]),
    sub('delete', 'Delete a playlist', [mine]), sub('share', 'Post a playlist others can copy', [mine]), sub('import', 'Save a playlist or album from a link', [str('link', 'Spotify, Apple Music, YouTube, Deezer or SoundCloud link'), named])] },
  { name: 'top', group: 'Library', description: 'Most played songs and artists here', options: [str('period', 'How far back', { choices: Object.keys(PERIODS).map((p) => ({ name: p, value: p })) }), bool('play', 'Add them to the queue', maybe)], run: topCommand },
  { name: 'history', group: 'Library', description: 'Recent listening sessions here', options: [sub('list', 'The last 10 sessions'), sub('play', 'Play a session again', [int('number', 'Session number from the list', range(1, 10))])], run: historyCommand },
  { name: 'queue', group: 'Queue', description: 'Show the queue, 10 songs a page', run: async (a) => a.reply(cards.queue({ ...await a.room.info(), icons: a.icons })) },
  { name: 'np', group: 'Queue', description: 'Show what is playing and how far in it is', run: async (a) => { const i = await a.room.info(); return i.current ? a.reply(cards.notice({ icon: 'music', title: `Now playing: ${i.current.title}`, detail: `${cards.fmt(i.pos)} / ${i.current.live ? 'live' : cards.fmt(i.current.duration)}`, icons: a.icons })) : a.no('Nothing is playing right now.'); } },
  { name: 'move', group: 'Queue', description: 'Move a queued song to another position', options: [int('track', 'Queue position of the song', range(1)), int('to', 'New position', range(1))], run: act('move', (o) => o) },
  { name: 'remove', group: 'Queue', description: 'Remove a song from the queue', options: [int('track', 'Queue position of the song', range(1))], run: act('remove', (o) => o) },
  { name: 'shuffle', group: 'Queue', description: 'Shuffle the queue', run: act('shuffle') },
  { name: 'duplicates', group: 'Queue', description: 'Remove songs that are already in the queue', run: act('duplicates') },
  { name: 'clear', group: 'Queue', description: 'Clear the queue, or reset every filter and the volume', options: [str('what', 'What to clear', { choices: ['queue', 'filters'].map((v) => ({ name: v, value: v })) })], run: (a) => (a.options.what === 'queue' ? a.act('clear') : a.act('effects', { reset: true })) },
  { name: 'pause', group: 'Controls', description: 'Pause playback', run: act('pause') },
  { name: 'resume', group: 'Controls', description: 'Resume playback', run: act('resume') },
  { name: 'skip', group: 'Controls', description: 'Skip the song, or vote to skip it. Optional: skip to a position', options: [int('to', 'Queue position to skip to', { ...maybe, ...range(1) })], run: act('skip', (o) => ({ to: o.to })) },
  { name: 'forceskip', group: 'Controls', description: 'Skip now, DJs only. Drops the songs passed over', options: [int('to', 'Queue position to skip to', { ...maybe, ...range(1) })], run: act('skip', (o) => ({ to: o.to, force: true })) },
  { name: 'stop', group: 'Controls', description: 'Stop and clear the queue', run: act('stop') },
  { name: 'previous', group: 'Controls', description: 'Play the song before this one', run: act('previous') },
  { name: 'replay', group: 'Controls', description: 'Start the current song again', run: act('replay') },
  { name: 'seek', group: 'Controls', description: 'Jump to a time, like 1:28, 1:02:03, 1m 28s or 88', options: [str('time', 'Where to jump to')], run: (a) => { const sec = parseTime(a.options.time); return sec == null ? a.no('Use a time like 1:28, 1:02:03, 1m 28s or 88.') : a.act('seek', { sec }); } },
  { name: 'loop', group: 'Controls', description: 'Loop the current song, the whole queue, or nothing', options: [str('mode', 'Loop mode', { choices: [{ name: 'disable', value: 'off' }, { name: 'current', value: 'current' }, { name: 'all', value: 'all' }] })], run: act('loop', (o) => o) },
  percent('volume', 'volume', 'Volume for everyone, 100 is normal', 1, 200, 'Empty returns to the default'),
  percent('bassboost', 'bassboost', 'Bass boost, 100 is off', 1, 500), percent('trebleboost', 'trebleboost', 'Treble boost, 100 is off', 1, 500), percent('vocalboost', 'vocalboost', 'Vocal boost, 100 is off', 1, 500),
  percent('speed', 'speed', 'Speed, pitch kept. 100 is normal', 25, 400), percent('pitch', 'pitch', 'Pitch, speed kept. 100 is normal', 25, 400),
  { name: 'nightcore', group: 'Effects', description: 'Toggle nightcore (faster and higher). Turns demon off', run: act('effects', () => ({ toggle: 'nightcore' })) },
  { name: 'demon', group: 'Effects', description: 'Toggle demon (slower and deeper). Turns nightcore off', run: act('effects', () => ({ toggle: 'demon' })) },
  { name: '8d', group: 'Effects', description: `8D panning speed in Hz (0.1 to 10). ${OFF}`, options: [num('value', 'Hz', { ...maybe, ...range(0.1, 10) })], run: effect('eightD') },
  wave('tremolo', 'Tremolo: wobble the volume'), wave('vibrato', 'Vibrato: wobble the pitch'),
  { name: '247', group: 'Settings', manage: true, description: 'Keep the queue when everyone leaves. Manage Server', options: [bool('enable', 'Turn 24/7 on or off')], run: act('settings', (o) => ({ alwaysOn: o.enable })) },
  { name: 'autoplay', group: 'Settings', description: 'Keep playing similar songs when the queue ends. DJs only', options: [bool('enable', 'Turn autoplay on or off')], run: act('autoplay', (o) => ({ on: o.enable })) },
  { name: 'config', group: 'Settings', manage: true, description: 'Show and change the settings. Manage Server', run: async (a) => (canManage(a.who) ? a.reply(cards.config({ ...await a.room.info(), icons: a.icons })) : a.no('Only members with Manage Server can change these settings.')) },
  { name: 'help', group: 'Other', description: 'List the commands, or explain one', options: [str('command', 'Command name', { ...maybe, autocomplete: true })], run: (a) => (a.options.command && !SPECS.some((s) => s.name === a.options.command) ? a.no(`No command called ${a.options.command}.`) : a.reply(help(a, { name: a.options.command }))) },
  { name: 'ping', group: 'Other', description: 'Check the app is responding', run: (a) => a.reply(cards.notice({ title: 'Pong', detail: 'Running on Cloudflare', icons: a.icons })) },
  { name: 'debug', group: 'Other', description: 'What the app sees, for troubleshooting', run: debugCommand },
];
const help = (a, view) => cards.help({ specs: SPECS, commands: a.discord.commands, icons: a.icons, app: a.env.APP_NAME ?? 'Echo', ...view });
// What Discord is told. Our own fields stay here. Commands work in servers only.
export const COMMANDS = SPECS.map(({ run, group, manage, ...c }) => ({ type: 1, ...c, contexts: [0], integration_types: [0], ...(manage && { default_member_permissions: String(1 << 5) }) }));

async function onComponent(a) {
  const { inter, icons } = a;
  const [, kind, id, page] = inter.data.custom_id.split(':');
  const update = (card) => answer(UPDATE, card);
  switch (kind) {
    case 'open': return answer(LAUNCH);
    case 'queue': return a.reply(cards.queue({ ...await a.room.info(), icons }));
    case 'q': return update(cards.queue({ ...await a.room.info(), page: id, icons }));
    case 'help': return update(help(a, { group: id === 'home' ? null : inter.data.values?.[0] }));
    case 'lyrics': return a.later(() => lyricsCard(a));
    case 'ly': { const l = await a.room.recall(id); return l ? update(cards.lyrics({ ...l, id, page, icons })) : a.no('That list has expired. Run the command again.'); }
    case 'pv': { const p = await a.library.byId(id); return p ? update(cards.playlist({ p, page, icons })) : a.no('That playlist no longer exists.'); }
    case 'pd': return update(cards.outcome(await a.library.remove(id), icons));
    case 'copy': { const p = await a.room.recall(id); return p ? a.reply(cards.outcome({ icon: 'playlist', ...await a.library.create(p.name, p.tracks, { unique: true }) }, icons)) : a.no('That share has expired. Ask for a new one.'); }
    case 'wrong': { const w = await a.room.recall(id); return w ? a.later(() => offer(a, w.query, w.k)) : a.no('That list has expired. Run the command again.'); }
    case 'pick': return a.enqueue({ pick: { id, n: Number(inter.data.values[0]) } });
    case 'cfg': {
      const v = inter.data.values;
      const { settings } = await a.room.info();
      const patch = id === 'defaultVolume' ? Number(v[0]) : id === 'djRoleIds' ? v : ['alwaysOn', 'autoplay', 'voiceStatus'].includes(id) ? !settings[id] : null;
      const res = await a.room.act(a.who, 'settings', { [id]: patch });
      return res.error ? a.no(res.error) : update(cards.config({ ...await a.room.info(), icons }));
    }
    case 'like': return a.act('like');
    case 'toggle': case 'skip': case 'stop': case 'previous': case 'loop': case 'shuffle': {
      const { card } = await a.room.info();
      if (inter.message.id !== card?.id) return a.no('This card is out of date. Use the newest card at the bottom of the chat.');
      const res = await a.room.act(a.who, kind);
      return res.error || res.vote || kind === 'shuffle' ? a.reply(cards.outcome(res, icons)) : answer(DEFER_UPDATE); // the card itself shows the rest
    }
    default: return a.no('Unknown control.');
  }
}
async function onAutocomplete(a) {
  const all = (a.inter.data.options ?? []).flatMap((o) => o.options ?? [o]);
  const q = String(all.find((o) => o.focused)?.value ?? '').toLowerCase();
  const names = a.inter.data.name === 'playlist' ? (await a.library.list()).map((p) => p.name) : SPECS.map((s) => s.name);
  return answer(CHOICES, { choices: names.filter((n) => n.toLowerCase().includes(q)).slice(0, 25).map((n) => ({ name: n, value: n })) });
}

export async function onInteraction(inter, env, ctx) {
  if (inter.type === 1) return answer(PONG);
  const a = new Ask(inter, env, ctx);
  try {
    if (inter.type === 4) return await onAutocomplete(a);
    if (inter.type === 3) return await onComponent(a);
    const spec = SPECS.find((s) => s.name === inter.data.name);
    return spec ? await spec.run(a) : a.no('Unknown command.');
  } catch (e) {
    console.error('interaction failed:', e.message);
    return a.no('That did not work. Please try again.');
  }
}
