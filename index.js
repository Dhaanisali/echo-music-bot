// Discord side: slash commands, the live player card, settings, and one playback loop per guild.
import { Client, GatewayIntentBits, PermissionFlagsBits, PermissionsBitField, MessageFlags, ApplicationCommandOptionType, InteractionContextType } from 'discord.js';
import {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState, AudioPlayerStatus,
  VoiceConnectionStatus, StreamType, NoSubscriberBehavior,
} from '@discordjs/voice';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createSource, createEncoder, keepWarm, sweepWorkDirs, toolVersion, inspectUpload, UPLOAD_MAX, YTDLP } from './audio.js';
import { artAccent } from './color.js';
import { resolveInput, classify, searchTracks, mixTracks } from './sources.js';
import { clean, filterChain, tempoOf, describeEffects } from './filters.js';
import { openStore, MAX_PLAYLISTS, MAX_SAVED } from './store.js';
import { LIKED, savable, pack, keyOf, sameSong, findLyrics, pagesOf, pickSimilar, PERIODS } from './library.js';
import { refusal, skipRule, voteCount } from './rules.js';
import {
  ICON_KEYS, esc, nowPlayingCard, finishedCard, addedCard, queueCard, errorCard, refusalCard, noticeCard, helpCard,
  configCard, debugCard, fmt, clampPage, VOLUME_STEPS, pickCard, listCard, songLine, lyricsCard, PAGE, pageCount,
} from './ui.js';

const { DISCORD_TOKEN } = process.env;
const IDLE_LEAVE_MS = 3 * 60_000;
const READY_TIMEOUT_MS = 20_000;
const HISTORY_MAX = 50;
const MAX_FAILS = 5;
const STATUS_DELAY_MS = 1_500;     // voice status changes within this window become one request
const STATUS_CLEAR_CAP_MS = 1_000; // a voice status clear may hold up a disconnect this long, no longer
const STATUS_MAX = 500;
const REJOIN_DELAY_MS = 10_000;
const REJOIN_MAX_MS = 5 * 60_000; // each failed try doubles the wait, up to this
const ICON_DIR = path.join(import.meta.dirname, 'icons');
const FX_KEYS = ['volume', 'bassboost', 'trebleboost', 'vocalboost', 'speed', 'pitch', 'nightcore', 'demon', 'eightD', 'tremolo', 'vibrato'];
const CLEAR_FX = Object.fromEntries(FX_KEYS.map((k) => [k, null]));
const GONE_CODES = [10003, 10004, 50001]; // Unknown Channel, Unknown Guild, Missing Access: the bot cannot get there any more
export const guilds = new Map(); // guildId -> state, one entry per guild with a live connection
const pendingStatusClear = new Map(); // guildId -> promise, so a new connection waits for the old one to clear its status and leave
// Results behind a button or a menu (versions to pick, lyrics pages). Bounded; an old one just answers "expired".
const kept = new Map();
let keptId = Date.now(); // not from 0: after a restart, an old button must not reach a new entry
const keep = (value) => {
  const id = String(++keptId);
  kept.set(id, value);
  if (kept.size > 300) kept.delete(kept.keys().next().value);
  return id;
};
let commandIds = {};             // command name -> id, for clickable commands on the help page
let banner = null;               // the bot's profile banner URL
let icons = {};                  // icon key -> app emoji id
let store = openStore(':memory:'); // the real file is opened in the main block below

export const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  allowedMentions: { parse: [] },
});

// Components V2 messages in a channel must not carry the ephemeral flag.
const publicPayload = (p) => ({ components: p.components, flags: MessageFlags.IsComponentsV2 });
const say = (g, payload) => g.textChannel.send(publicPayload(payload)).catch((e) => console.error('send failed:', e.message));
// Edits a deferred reply. The defer is ephemeral already, so this only sets the V2 flag.
const editV2 = (inter, p) => inter.editReply({ components: p.components, flags: MessageFlags.IsComponentsV2 });
const updateV2 = (inter, p) => inter.update({ components: p.components, flags: MessageFlags.IsComponentsV2 });

// User ids of the humans in a voice channel (the bot itself is never counted).
export const listenerIds = (guild, channelId) => new Set([...(guild?.voiceStates.cache.values() ?? [])]
  .filter((v) => v.channelId === channelId && v.id !== client.user?.id && !v.member?.user.bot).map((v) => v.id));
export const humansIn = (guild, channelId) => listenerIds(guild, channelId).size;

// Plain state for one guild. Tests build fakes from this too. openSource/openEncoder/setStatus can be replaced by fakes.
export function guildState({ guildId, guild = null, channelId, textChannel, connection, player }) {
  return {
    guildId, guild, channelId, textChannel, connection, player,
    queue: [], current: null, paused: false, pausedBy: null, card: null, abort: null, looping: false,
    idleTimer: null, cardTimer: null, lastError: null, lastFault: null, destroyed: false,
    src: null,          // source (yt-dlp bytes) of the current track
    enc: null,          // playing encoder: { kill, start, tempo, resource }
    loading: null,      // encoder being prepared, so a skip can stop it
    effects: {},        // committed effects; persist across tracks
    loop: 'off',        // off | current | all
    history: [], fails: 0,
    want: null,         // the next audio change, merged while another is in progress (latest wins)
    applying: null,     // the change being prepared right now (taken out of want)
    syncing: false,
    skipReason: null,   // why the current track was stopped early: skipped | previous | interrupted | stopped
    next: null,         // { track, src } the next song, already downloading while this one plays
    reuse: null,        // { track, src } kept for loop current, so the next loop does not ask YouTube again
    changing: false,    // a skip or previous has started and the next track has not begun yet
    vote: null,         // { track, voters: Map<userId, {goal, drop}>, target } for the current song
    fill: null,         // { track, done } autoplay lookup for the song that is playing
    similar: mixTracks, search: searchTracks,
    alwaysOn: false,    // 24/7: stay in the channel with nobody listening
    statusTimer: null, statusSent: null, statusWarned: false,
    setStatus: (channelId, status) => client.rest.put(`/channels/${channelId}/voice-status`, { body: { status } }),
    openSource: createSource,
    openEncoder: createEncoder,
  };
}

// Pure: what happens to the queue, history and failure count when a track leaves the player.
// reason: ended | skipped | previous | interrupted | failed | stopped. "previous" puts the current track back itself.
export function afterTrack({ fails, loop }, reason, track) {
  const failed = reason === 'failed';
  const finished = reason === 'ended' || reason === 'skipped';
  return {
    fails: failed ? fails + 1 : 0,
    history: finished && !(reason === 'ended' && loop === 'current'), // a repeat is not a previous song
    front: reason === 'ended' && loop === 'current' ? track : null,
    tail: finished && loop === 'all' ? track : null,
    stop: failed && fails + 1 >= MAX_FAILS,
  };
}

// Pure: "1:28", "1:02:03", "1m 28s", "1h", "88". Returns seconds, or null when the text is not a time.
export function parseTime(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (/^\d+$/.test(s)) return Number(s);
  let m = s.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
  m = s.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (m) return Number(m[2]) < 60 && Number(m[3]) < 60 ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
  m = s.match(/^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/);
  if (m && (m[1] || m[2] || m[3])) return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return null;
}

// Song seconds into the track: where the encoder started, plus what the player has played at the tempo it runs at.
export function positionOf(g) {
  const e = g.enc;
  if (!e) return 0;
  return e.start + (e.resource.playbackDuration / 1000) * e.tempo;
}

// Time left: the rest of the current song plus the queue. "at least" when a length is unknown.
export function timeLeftText(g) {
  let total = 0, unknown = false;
  if (g?.current) {
    if (g.current.duration == null) unknown = true; else total += Math.max(0, g.current.duration - positionOf(g));
  }
  for (const t of g?.queue ?? []) {
    if (t.duration == null) unknown = true; else total += t.duration;
  }
  return `${unknown ? 'at least ' : ''}${fmt(total)}`;
}

function createGuildState(guild, channelId, textChannel) {
  const connection = joinVoiceChannel({ channelId, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true });
  const player = createAudioPlayer({ behaviors: { maxMissedFrames: 250, noSubscriber: NoSubscriberBehavior.Pause } });
  connection.subscribe(player);
  const g = guildState({ guildId: guild.id, guild, channelId, textChannel, connection, player });
  const saved = store.get(guild.id);
  g.effects = { volume: saved.defaultVolume };
  g.alwaysOn = saved.alwaysOn && saved.voiceChannelId === channelId; // a /play can come before the 24/7 rejoin
  guilds.set(guild.id, g);
  wirePlayer(g);
  connection.on('error', (err) => console.error('voice error:', err.message));
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([entersState(connection, VoiceConnectionStatus.Signalling, 5_000), entersState(connection, VoiceConnectionStatus.Connecting, 5_000)]);
    } catch {
      destroyGuild(g, 'Disconnected from voice');
      if (g.alwaysOn) rejoinSoon(g.guildId);
    }
  });
  connection.on(VoiceConnectionStatus.Destroyed, () => destroyGuild(g));
  return g;
}

// Pause and resume are driven by g.paused. A pause that lands while the player is not playing yet
// (loading) is applied by the stateChange hook once playback starts.
export function wirePlayer(g) {
  g.player.on('error', (err) => { g.lastError = err; g.lastFault = err.message; console.error('player error:', err.message); });
  g.player.on('stateChange', (_old, now) => {
    if (now.status === AudioPlayerStatus.Playing && g.paused) g.player.pause();
  });
}

// Stops the current track's audio. The pump sees the abort and moves on (or the caller decides, for previous).
function skip(g, reason = 'skipped') {
  g.skipReason = reason;
  if (g.current) g.changing = true;
  g.abort?.abort();
  g.loading?.kill();
  g.enc?.kill();
  g.player.stop(true);
}

// Finish the card (no buttons). Used by every exit path.
export async function finishCard(g, stopped) {
  const card = g.card;
  g.card = null;
  if (card) await card.edit(publicPayload(finishedCard({ track: g.current, stopped, icons }))).catch((e) => console.error('card edit failed:', e.message));
}

// Voice channel status: what is playing, shown on the channel. Only when the setting is on and the bot may set it.
const statusText = (t) => {
  const s = t.artist ? `${t.title} by ${t.artist}` : t.title;
  return s.length > STATUS_MAX ? `${s.slice(0, STATUS_MAX - 1)}…` : s;
};
function canSetStatus(g) {
  const ch = g.guild?.channels.cache.get(g.channelId);
  if (!ch) return true; // not cached: let Discord decide
  return ch.permissionsFor(g.guild.members.me)?.has(PermissionFlagsBits.SetVoiceChannelStatus) ?? true;
}
// Rapid changes (skips) are coalesced into one request, sent after a short quiet time.
function statusSoon(g) {
  clearTimeout(g.statusTimer);
  g.statusTimer = setTimeout(() => sendStatus(g), STATUS_DELAY_MS);
}
async function sendStatus(g) {
  g.statusTimer = null;
  const want = !g.destroyed && g.current && !g.paused && store.get(g.guildId).voiceStatus ? statusText(g.current) : null;
  if (want === g.statusSent) return;
  if (want && !canSetStatus(g)) {
    if (!g.statusWarned) console.error(`Voice channel status not set in guild ${g.guildId}: the bot lacks Set Voice Channel Status.`);
    g.statusWarned = true;
    return;
  }
  g.statusSent = want;
  await g.setStatus(g.channelId, want).catch((err) => {
    g.statusSent = null;
    if (!g.statusWarned) console.error(`Voice channel status not set: ${err.message}`);
    g.statusWarned = true;
  });
}
// Clears the status this bot set, if any. Returns the request, or null when nothing was set.
function clearStatus(g) {
  clearTimeout(g.statusTimer);
  if (!g.statusSent) return null;
  g.statusSent = null;
  return g.setStatus(g.channelId, null).catch(() => {});
}

// Idempotent cleanup: stops audio and yt-dlp/ffmpeg, drops the queue, finishes the card, leaves the channel.
export function destroyGuild(g, reason) {
  if (g.destroyed) return;
  g.destroyed = true;
  clearTimeout(g.idleTimer);
  clearTimeout(g.cardTimer);
  g.queue = [];
  skip(g, 'stopped');
  g.src?.kill();
  g.reuse?.src.kill();
  g.next?.src.kill();
  const finish = () => { if (g.connection.state.status !== VoiceConnectionStatus.Destroyed) g.connection.destroy(); };
  const clearing = clearStatus(g);
  if (clearing) {
    // The bot may need to clear the status before it leaves, so the disconnect waits for it, but never longer than the cap.
    const done = Promise.race([clearing, new Promise((r) => setTimeout(r, STATUS_CLEAR_CAP_MS).unref())]);
    pendingStatusClear.set(g.guildId, done);
    done.then(() => { if (pendingStatusClear.get(g.guildId) === done) pendingStatusClear.delete(g.guildId); finish(); });
  } else {
    finish();
  }
  guilds.delete(g.guildId);
  finishCard(g, true);
  if (reason) g.textChannel.send(noticeCard({ icon: 'queue', title: reason, icons, ephemeral: false })).catch(() => {});
}

// 24/7 is switched off for a guild that lost its channel or was removed from it. The bot leaves at once.
function turnOffAlwaysOn(g, why) {
  console.error(`24/7 turned off for guild ${g.guildId}: ${why}`);
  store.set(g.guildId, { alwaysOn: false, voiceChannelId: null, textChannelId: null });
  g.alwaysOn = false;
  destroyGuild(g, `24/7 is off: ${why}`);
}

const cardSettings = (g) => {
  const s = describeEffects(g.effects);
  if (g.loop !== 'off') s.push(`loop ${g.loop === 'current' ? 'one' : 'all'}`);
  return s;
};
const nowPlaying = (g) => nowPlayingCard({ track: g.current, paused: g.paused, requestedBy: g.current.requestedBy, upcoming: g.queue, icons, loop: g.loop, settings: cardSettings(g), loading: !g.enc });

// A new track started: send a new card and delete the old one so the card stays at the bottom.
async function postCard(g) {
  const old = g.card;
  g.card = null;
  try {
    g.card = await g.textChannel.send(publicPayload(nowPlaying(g)));
  } catch (e) {
    console.error('card send failed:', e.message);
  }
  old?.delete().catch(() => {});
}

// State changed (pause, queue, loop, effects): edit the card, coalescing bursts into one edit per second.
function scheduleCardEdit(g) {
  if (g.cardTimer) return;
  g.cardTimer = setTimeout(() => {
    g.cardTimer = null;
    preload(g); // the queue may have a new first song
    if (!g.card || !g.current || g.destroyed) return;
    g.card.edit(publicPayload(nowPlaying(g))).catch((e) => console.error('card edit failed:', e.message));
  }, 1_000);
}

// Every change to what plays (start, seek, replay, effects) goes through here. Requests merge into g.want, so the
// newest one wins and effects and seeks compose. The result resolves once the change is applied or refused.
export function requestAudio(g, { seek, effects, start = false } = {}) {
  const fresh = !g.want || g.want.track !== g.current;
  if (fresh && g.want) for (const r of g.want.waiters) r({ ok: false, error: 'Playback changed.' });
  const w = fresh ? { track: g.current, start: undefined, effects: {}, isStart: false, waiters: [] } : g.want;
  if (effects) w.effects = { ...w.effects, ...effects };
  if (seek !== undefined) w.start = seek;
  if (start) w.isStart = true;
  g.want = w;
  const done = new Promise((resolve) => w.waiters.push(resolve));
  if (!g.syncing) { g.syncing = true; runAudio(g); }
  return done;
}

// The effects once every waiting change is applied. A request holds only what it changes, so none undoes another.
export const pendingEffects = (g) => ({ ...g.effects, ...g.applying?.effects, ...g.want?.effects });

async function runAudio(g) {
  while (g.want) {
    const w = g.want;
    g.want = null;
    g.applying = w;
    const res = g.destroyed ? { ok: false, error: 'Stopped.' } : await applyWant(g, w);
    g.applying = null;
    for (const r of w.waiters) r(res);
  }
  g.syncing = false;
}

// Prepares a new encoder, then swaps it in. The old audio keeps playing until the new one has bytes, and the player
// goes from one resource to the next without ever reporting Idle, so the pump does not skip.
async function applyWant(g, w) {
  const track = w.track;
  const src = g.src;
  if (g.current !== track || !src || src.killed) return { ok: false, error: 'Playback changed.' };
  if (g.abort?.signal.aborted) return { ok: false, error: 'Playback changed.', aborted: true };
  if (!w.isStart) {
    if (!src.seekable) return { ok: false, error: 'This track cannot be changed: it is a livestream or too long to buffer.' };
    if (w.start !== undefined && track.duration != null && w.start >= track.duration) return { ok: false, error: 'That is past the end of the track.' };
    if (g.player.state.status === AudioPlayerStatus.Idle) return { ok: false, error: 'That track has already ended.' };
  }
  const start = w.start ?? (w.isStart ? 0 : positionOf(g));
  const effects = { ...g.effects, ...w.effects };
  let enc;
  try {
    enc = g.openEncoder(src, { startSec: start, af: filterChain(effects) });
    g.loading = enc;
    await enc.ready;
  } catch (err) {
    enc?.kill();
    return { ok: false, error: err.message, aborted: g.abort?.signal.aborted === true };
  } finally {
    if (g.loading === enc) g.loading = null;
  }
  if (g.destroyed || g.current !== track || g.abort?.signal.aborted) {
    enc.kill();
    return { ok: false, error: 'Playback changed.', aborted: g.abort?.signal.aborted === true };
  }
  if (!w.isStart && g.player.state.status === AudioPlayerStatus.Idle) {
    enc.kill();
    return { ok: false, error: 'That track has already ended.' };
  }
  const resource = createAudioResource(enc.stream, { inputType: enc.type ?? StreamType.OggOpus });
  const old = g.enc;
  try {
    g.player.play(resource);
  } catch (err) {
    enc.kill();
    return { ok: false, error: err.message };
  }
  g.enc = { kill: enc.kill, start, tempo: tempoOf(effects), resource };
  g.effects = effects;
  old?.kill();
  scheduleCardEdit(g);
  return { ok: true };
}

const openTrack = (g, track, fast) => g.openSource(track.target, { durationSec: track.duration, onVideoId: (id) => { track.videoId = id; },
  // SoundCloud sets list most songs without a title, so the link stood in for it.
  onTitle: (title) => { if (track.title === track.target) { track.title = title; scheduleCardEdit(g); if (g.current === track) statusSoon(g); } }, upload: track.upload === true, fast });

// Keeps the first queued song downloading, so the next song starts at once. Follows queue changes.
export function preload(g) {
  const track = g.queue[0];
  if (g.next && (g.next.track !== track || g.destroyed)) { g.next.src.kill(); g.next = null; }
  // Long mixes and streams are left alone: they would hold a lot of memory for nothing.
  if (!track || g.next || g.destroyed || !g.current || g.reuse?.track === track || !track.duration || track.duration > 900) return;
  g.next = { track, src: openTrack(g, track, false) };
}

// Starts one track and waits until it ends, is skipped, or fails. Returns the reason for afterTrack().
async function playTrack(g, track, reuse) {
  const abort = new AbortController();
  g.abort = abort;
  g.current = track;
  g.changing = false;
  g.vote = null;                                      // votes reset on every new song
  if (g.pausedBy !== 'alone') { g.paused = false; g.pausedBy = null; } // nobody listening keeps the pause
  g.lastError = null;
  g.skipReason = null;
  g.src = reuse ?? openTrack(g, track, true);
  if (track.artwork) {
    artAccent(track.artwork).then((c) => {
      if (c == null) return;
      track.accent = c;
      if (g.current === track) scheduleCardEdit(g);
    });
  }
  await postCard(g);
  statusSoon(g);
  let reason;
  const res = await requestAudio(g, { seek: 0, start: true });
  if (abort.signal.aborted) {
    reason = g.skipReason ?? 'skipped';
  } else if (!res.ok) {
    reason = 'failed';
    g.lastFault = `${track.title}: ${res.error}`;
    await say(g, errorCard({ message: `Could not play ${track.title}: ${res.error}. Moving on.`, icons }));
  } else {
    // History is a nicety: a database error must not stop the music.
    try { if (savable(track)) store.recordPlay(g.guildId, keyOf(track), pack(track)); } catch (err) { console.error('history not saved:', err.message); }
    preload(g);
    if (!g.queue.length) fillAutoplay(g, track);
    try {
      await entersState(g.player, AudioPlayerStatus.Idle, abort.signal);
      reason = 'ended';
      if (g.lastError) {
        reason = 'failed';
        await say(g, errorCard({ message: `Could not play ${track.title}. Moving on.`, icons }));
      }
    } catch {
      reason = g.skipReason ?? 'skipped';
    }
  }
  g.enc?.kill();
  g.enc = null;
  g.abort = null;
  return reason;
}

// Autoplay: when the last song starts, queue a few similar ones. One lookup per song. People's own requests replace them.
export function fillAutoplay(g, track) {
  if (g.fill?.track === track) return g.fill.done;
  if (!store.get(g.guildId).autoplay || g.loop !== 'off') return null;
  if (g.guild && listenerIds(g.guild, g.channelId).size === 0) return null;
  const fill = { track };
  g.fill = fill;
  fill.done = (async () => {
    try {
      const id = track.videoId ?? (await g.search([track.artist, track.title].filter(Boolean).join(' '), 1))[0]?.videoId;
      if (!id) return;
      const found = pickSimilar(await g.similar(id), [...g.history, track]);
      // Stopped, switched off, another song started, or someone queued one during the lookup.
      if (g.fill !== fill || g.current !== track || g.destroyed || g.queue.length || !store.get(g.guildId).autoplay) return;
      g.queue.push(...found.map((t) => ({ ...t, requestedBy: 'autoplay', requesterId: null, auto: true })));
      scheduleCardEdit(g);
    } catch (err) {
      console.error('autoplay lookup failed:', err.message);
    }
  })();
  return fill.done;
}

// 24/7 stays. Otherwise leave now when nobody is listening, or after the idle timeout when nothing plays and the queue is empty.
function settleIdle(g) {
  if (g.destroyed || g.alwaysOn) return;
  if (g.guild && listenerIds(g.guild, g.channelId).size === 0) return destroyGuild(g, 'Left the voice channel: nobody is listening');
  if (g.current || g.queue.length || g.looping) return;
  clearTimeout(g.idleTimer);
  g.idleTimer = setTimeout(() => destroyGuild(g, 'Left the voice channel after 3 minutes with an empty queue'), IDLE_LEAVE_MS);
}

// One loop per guild: play tracks in order until the queue is empty, applying loop mode and failure rules.
export async function pump(g) {
  if (g.looping) return;
  g.looping = true;
  let stopped = false;
  try {
    while (!g.destroyed && g.queue.length) {
      const track = g.queue.shift();
      let reuse = g.reuse?.track === track ? g.reuse.src : null;
      g.reuse = null;
      if (!reuse && g.next?.track === track) {
        if (g.next.src.error) g.next.src.kill(); else reuse = g.next.src; // a failed download gets a fresh try
        g.next = null;
      }
      const reason = await playTrack(g, track, reuse);
      stopped = reason === 'stopped';
      const src = g.src;
      const next = afterTrack({ fails: g.fails, loop: g.loop }, reason, track);
      g.fails = next.fails;
      if (next.history) { g.history.push(track); if (g.history.length > HISTORY_MAX) g.history.shift(); }
      if (next.tail) g.queue.push(track);
      if (next.stop) {
        g.queue = [];
        g.fails = 0;
        await say(g, errorCard({ message: `Stopped: ${MAX_FAILS} tracks in a row could not be played.`, icons }));
        if (!g.alwaysOn) { destroyGuild(g); return; }
      }
      if (next.front) g.queue.unshift(track);
      if (next.front && src.seekable && !src.error && !src.killed) g.reuse = { track, src }; else src.kill();
      if (!g.queue.length && (reason === 'ended' || reason === 'skipped')) await fillAutoplay(g, track);
    }
  } finally {
    g.looping = false;
    preload(g); // nothing queued any more: drops a download that is not needed
  }
  if (g.destroyed) return finishCard(g, true); // the card may have been on its way when playback stopped
  await finishCard(g, stopped);
  if (g.looping || g.queue.length) return; // a /play started a newer loop during the await
  g.current = null;
  g.src = null;
  statusSoon(g);
  settleIdle(g);
}

// Control rule shared by slash commands and buttons. Returns an error message, or null when allowed.
export function connectedProblem(member, g) {
  if (!g || g.destroyed) return 'Nothing is playing right now.';
  if (member.voice.channelId !== g.channelId) return 'Join my voice channel to control playback.';
  return null;
}
export function controlProblem(member, g) {
  if (!g || g.destroyed || !g.current) return 'Nothing is playing right now.';
  return connectedProblem(member, g);
}

// Who is asking, in the shape rules.js wants. Roles and permissions come with the interaction (no GuildMembers intent).
const who = (inter) => ({
  id: inter.user.id,
  roleIds: [...(inter.member?.roles?.cache?.keys() ?? [])],
  perms: inter.memberPermissions ?? new PermissionsBitField(),
});
const djRoleIdsOf = (guildId) => store.get(guildId).djRoleIds;
export const settingsOf = (guildId) => store.get(guildId); // read by the tests and /debug
const canManage = (inter) => inter.memberPermissions?.has(PermissionFlagsBits.ManageGuild) === true;
const MANAGE_REFUSAL = 'Only members with Manage Server can change these settings.';

// The DJ and control rules for one action. Returns the refusal text, or null when allowed.
function gate(inter, g, level, queuedBy = null) {
  return refusal(level, {
    member: who(inter), djRoleIds: djRoleIdsOf(inter.guildId), requesterId: g?.current?.requesterId ?? null,
    listeners: g?.guild ? listenerIds(g.guild, g.channelId).size : 0, queuedBy,
  });
}

// Shared actions: slash commands and buttons both call these.
export function setPaused(g, paused, by = 'user') {
  g.paused = paused;
  g.pausedBy = paused ? by : null;
  // A false return means the player is not playing yet; the stateChange hook applies the pause later.
  if (paused) g.player.pause(); else g.player.unpause();
  scheduleCardEdit(g);
  statusSoon(g);
}
// Stops the current track without a vote or a rule check. Used by the tests and by applySkip.
export const skipTrack = (g) => skip(g);
// Stop: clears the queue and leaves. With 24/7 the bot stays in the channel, idle.
export function stopPlayback(g) {
  g.queue = [];
  g.fill = null;
  if (!g.alwaysOn) { destroyGuild(g); return; }
  g.paused = false;
  g.pausedBy = null;
  g.fails = 0;
  skip(g, 'stopped');
}
export function shufflePlayback(g) {
  for (let i = g.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [g.queue[i], g.queue[j]] = [g.queue[j], g.queue[i]]; }
  scheduleCardEdit(g);
}

// Skips, optionally to a queued song. The songs passed over go to the end, or are dropped (forceskip).
// The target is the song, not its position: the queue can change while people vote. A song that is gone is a plain skip.
function applySkip(g, { goal = null, drop = false } = {}) {
  const at = goal ? g.queue.indexOf(goal) : -1;
  if (at > 0) g.queue = [...g.queue.slice(at), ...(drop ? [] : g.queue.slice(0, at))];
  skip(g);
}

// One skip request. Applied at once, refused, or recorded as a vote. Returns { done } | { refuse } | { vote }.
export function askSkip(g, inter, { to = null, drop = false, button = false, force = false }) {
  if (!g.current) return { refuse: 'Nothing is playing right now.' };
  if (g.changing) return { refuse: 'Already skipping that track.' };
  if (to != null && (to < 1 || to > g.queue.length)) return { refuse: `There is no song at position ${to} in the queue.` };
  const goal = to == null ? null : g.queue[to - 1];
  const member = who(inter);
  const listeners = listenerIds(g.guild, g.channelId);
  const rule = skipRule({ member, djRoleIds: djRoleIdsOf(g.guildId), requesterId: g.current.requesterId ?? null, listeners: listeners.size, button, force });
  if (rule === 'refuse') return { refuse: 'Only DJs can do that. Set DJ roles with /config.' };
  if (rule === 'now') { applySkip(g, { goal, drop }); return { done: true }; }
  if (!g.vote || g.vote.track !== g.current) g.vote = { track: g.current, voters: new Map(), target: null };
  g.vote.voters.set(member.id, { goal, drop });
  g.vote.target = { goal, drop };
  const v = voteCount({ voters: g.vote.voters.keys(), listenerIds: listeners });
  if (v.passed) { applySkip(g, g.vote.target); return { done: true }; }
  return { vote: v };
}

// The reply for one skip request: a refusal, a notice, or the public vote count.
const skipReply = (res) => {
  if (res.refuse) return refusalCard({ message: res.refuse, icons });
  if (res.done) return noticeCard({ icon: 'skip', title: 'Skipped', icons });
  const { counted, total, needed } = res.vote;
  return noticeCard({ icon: 'skip', title: `Skip vote: ${counted} of ${total}`, detail: `${needed} needed to skip`, icons, ephemeral: false });
};

// Someone left the channel: the votes still standing may now be enough.
function recheckVote(g) {
  if (!g.vote || !g.current || g.changing || g.vote.track !== g.current) return;
  const v = voteCount({ voters: g.vote.voters.keys(), listenerIds: listenerIds(g.guild, g.channelId) });
  if (!v.passed) return;
  applySkip(g, g.vote.target);
  say(g, noticeCard({ icon: 'skip', title: 'Skipped by vote', icons, ephemeral: false }));
}

// Returns an error message, or null after going back. The current track goes to the front of the queue.
export function previousTrack(g) {
  if (!g.history.length) return 'No previous track.';
  if (g.changing) return 'Already changing track.';
  const prev = g.history.pop();
  g.queue = g.queue.filter((t) => t !== prev); // loop all has put it at the end already
  if (g.current && g.looping) {
    if (g.current !== prev) g.queue.unshift(g.current);
    g.queue.unshift(prev);
    skip(g, 'previous');
  } else {
    // Between tracks (the pump is finishing its card): start the pump again with the previous track first.
    g.queue.unshift(prev);
    clearTimeout(g.idleTimer);
    pump(g);
  }
  return null;
}

// /247 and the 24/7 button. Returns { message } or { error }. Enabling joins the caller's channel.
async function setAlwaysOn(inter, enable) {
  const guild = inter.guild;
  await pendingStatusClear.get(guild.id); // at most a second
  const g = guilds.get(guild.id);
  if (!enable) {
    store.set(guild.id, { alwaysOn: false, voiceChannelId: null, textChannelId: null });
    if (g && !g.destroyed) { g.alwaysOn = false; settleIdle(g); }
    return { message: '24/7 is off. The bot leaves when playback ends and nobody is listening.' };
  }
  const vc = inter.member?.voice?.channel;
  if (!vc) return { error: 'Join a voice channel first, then turn on 24/7 there.' };
  if (!vc.permissionsFor(guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    return { error: 'I need View Channel, Connect and Speak in that voice channel.' };
  }
  if (g && !g.destroyed && g.channelId !== vc.id) return { error: 'I am already playing in another voice channel.' };
  const state = g && !g.destroyed ? g : createGuildState(guild, vc.id, inter.channel);
  state.alwaysOn = true;
  state.textChannel = inter.channel;
  clearTimeout(state.idleTimer);
  store.set(guild.id, { alwaysOn: true, voiceChannelId: vc.id, textChannelId: inter.channelId });
  return { message: `24/7 is on in ${vc.name}. The bot stays there, even with nobody listening.` };
}

// After a restart (or a dropped connection): join the saved 24/7 channel. 24/7 is switched off only when the
// channel or server is really gone or unreachable, not on a passing network error.
export async function rejoin(guildId) {
  const s = store.get(guildId);
  if (!s.alwaysOn || guilds.has(guildId)) return;
  const gone = (e) => GONE_CODES.includes(e.code);
  const off = (why) => {
    console.error(`24/7 turned off for guild ${guildId}: ${why}`);
    store.set(guildId, { alwaysOn: false, voiceChannelId: null, textChannelId: null });
  };
  let guild;
  try { guild = await client.guilds.fetch(guildId); } catch (e) { if (gone(e)) return off('the bot is not in that server'); throw e; }
  const fetchChannel = async (id) => {
    try { return await guild.channels.fetch(id); } catch (e) { if (gone(e)) return null; throw e; }
  };
  const vc = s.voiceChannelId ? await fetchChannel(s.voiceChannelId) : null;
  const tc = s.textChannelId ? await fetchChannel(s.textChannelId) : null;
  if (!vc?.isVoiceBased() || !tc) return off('the saved channel is gone');
  if (!vc.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.Connect)) return off('the bot lacks Connect there');
  await pendingStatusClear.get(guildId);
  if (guilds.has(guildId) || !store.get(guildId).alwaysOn) return; // someone was faster during the lookups
  const g = createGuildState(guild, vc.id, tc);
  g.alwaysOn = true;
  try {
    // With no link to Discord the join is refused at once, before anything could listen for it.
    if (g.connection.state.status === VoiceConnectionStatus.Disconnected) throw new Error('not connected to Discord');
    await entersState(g.connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
  } catch (err) {
    if (g.destroyed) return; // whatever ended it has decided what comes next
    destroyGuild(g);
    throw err;
  }
}

// Rejoins, and keeps trying while 24/7 is on. One timer per guild.
const rejoinTimers = new Map();
export async function keepJoined(guildId, tries = 0) {
  try {
    await rejoin(guildId);
  } catch (err) {
    console.error(`24/7 rejoin failed, trying again: ${err.message}`);
    rejoinSoon(guildId, tries);
  }
}
function rejoinSoon(guildId, tries = 0) {
  clearTimeout(rejoinTimers.get(guildId));
  const timer = setTimeout(() => { rejoinTimers.delete(guildId); keepJoined(guildId, tries + 1); }, Math.min(REJOIN_DELAY_MS * 2 ** tries, REJOIN_MAX_MS));
  timer.unref?.();
  rejoinTimers.set(guildId, timer);
}

// Alone in a 24/7 channel: pause. The first listener back resumes, unless someone paused it themselves.
function listenersChanged(g) {
  const n = listenerIds(g.guild, g.channelId).size;
  if (n === 0 && g.current && !g.paused) setPaused(g, true, 'alone');
  else if (n > 0 && g.pausedBy === 'alone') setPaused(g, false);
}

// Defers, checks the caller and the channel, then runs find() for the tracks and queues them.
// mode: end (/play), next (/playnext, DJs), now (/playnow, DJs: interrupts, and the interrupted song is not kept).
async function addFrom(inter, find, { mode = 'end', replace = null } = {}) {
  if (!inter.deferred && !inter.replied) await inter.deferReply({ flags: MessageFlags.Ephemeral });
  // The defer is ephemeral already, so the single edit only sets the V2 flag.
  const reply = (p) => editV2(inter, p);
  const vc = inter.member.voice.channel;
  if (!vc) return reply(refusalCard({ message: 'Join a voice channel first.', icons }));
  if (!vc.permissionsFor(inter.guild.members.me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    return reply(refusalCard({ message: 'I need View Channel, Connect and Speak in that voice channel.', icons }));
  }
  if (mode !== 'end') {
    const why = refusal('dj', { member: who(inter), djRoleIds: djRoleIdsOf(inter.guildId) });
    if (why) return reply(refusalCard({ message: why, icons }));
  }
  const busy = guilds.get(inter.guildId);
  if (busy && !busy.destroyed && busy.channelId !== vc.id) return reply(refusalCard({ message: 'I am already playing in another voice channel.', icons }));
  let result;
  try {
    result = await find();
  } catch (err) {
    return reply(errorCard({ message: `Could not look that up: ${err.message}`, icons }));
  }
  if (!result.tracks.length) return reply(refusalCard({ message: 'No tracks found.', icons }));
  // A channel that is still being torn down must finish first, or its status clear could land after ours.
  await pendingStatusClear.get(inter.guildId);
  // Lookups are done; re-check voice state and touch the queue with no await in between.
  if (inter.member.voice.channelId !== vc.id) return reply(refusalCard({ message: 'You left the voice channel before I could add that.', icons }));
  let g = guilds.get(inter.guildId);
  if (g && g.channelId !== vc.id) return reply(refusalCard({ message: 'I am already playing in another voice channel.', icons }));
  if (!g) g = createGuildState(inter.guild, vc.id, inter.channel);
  g.textChannel = inter.channel;
  clearTimeout(g.idleTimer);
  const requestedBy = inter.member.displayName;
  const queued = result.tracks.map((t) => ({ ...t, requestedBy, requesterId: inter.user.id }));
  g.queue = g.queue.filter((t) => !t.auto); // a real request replaces autoplay's suggestions
  // Picking another version swaps the wrong one where it is: playing now, or still in the queue.
  const at = replace ? g.queue.indexOf(replace) : -1;
  if (at >= 0) g.queue.splice(at, 1, ...queued);
  else if (mode === 'end' && !(replace && g.current === replace)) g.queue.push(...queued);
  else g.queue.unshift(...queued);
  const position = g.queue.indexOf(queued[0]) + 1;
  if (g.current && !g.changing && (mode === 'now' || (replace && g.current === replace))) skip(g, 'interrupted');
  scheduleCardEdit(g);
  // Nothing is playing: fetch the audio while the bot is still joining.
  if (!g.looping && !g.next) g.next = { track: g.queue[0], src: openTrack(g, g.queue[0], true) };
  try {
    await entersState(g.connection, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
  } catch {
    destroyGuild(g);
    if (g.alwaysOn) rejoinSoon(g.guildId);
    return reply(errorCard({ message: 'Could not join the voice channel in time. Try again.', icons }));
  }
  pump(g);
  const request = { track: queued[0], userId: inter.user.id };
  const wrong = queued.length === 1 && !queued[0].upload && result.pickable !== false ? keep(request) : null;
  const added = () => addedCard({ tracks: queued, position, truncated: result.truncated, wrong, icons });
  // The art colour can arrive after the reply: edit the reply then, not before.
  if (queued.length === 1 && queued[0].artwork) {
    artAccent(queued[0].artwork).then((c) => { if (c == null) return; queued[0].accent = c; if (!request.picking) editV2(inter, added()).catch(() => {}); });
  }
  return reply(added());
}

function play(inter, mode = 'end') {
  const query = inter.options.getString('query');
  try { classify(query); } catch (err) { return inter.reply(refusalCard({ message: err.message, icons })); }
  return addFrom(inter, () => resolveInput(query), { mode });
}
async function playFile(inter) {
  const a = inter.options.getAttachment('file');
  const u = URL.canParse(a.url) ? new URL(a.url) : null;
  if (u?.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(u.hostname)) return inter.reply(refusalCard({ message: 'That is not a Discord upload.', icons }));
  if (a.size > UPLOAD_MAX) return inter.reply(refusalCard({ message: `The file is too big. The limit is ${UPLOAD_MAX / 1024 / 1024} MB.`, icons }));
  return addFrom(inter, async () => {
    const info = await inspectUpload(a.url);
    return { tracks: [{ title: info.title ?? a.name, artist: info.artist, duration: info.duration, target: a.url, page: null, artwork: null, upload: true }], truncated: false };
  });
}

// Versions of a song: /search, and the "Wrong song?" button (replace = the track to swap out).
async function offerVersions(inter, query, replace = null) {
  let tracks;
  try { tracks = await searchTracks(query); } catch (err) { return editV2(inter, errorCard({ message: `Could not search: ${err.message}`, icons })); }
  if (!tracks.length) return editV2(inter, refusalCard({ message: 'No results found.', icons }));
  return editV2(inter, pickCard({ query, tracks, id: keep({ tracks, replace }), icons }));
}
async function searchCommand(inter) {
  await inter.deferReply({ flags: MessageFlags.Ephemeral });
  return offerVersions(inter, inter.options.getString('query'));
}
const expired = (inter) => inter.reply(refusalCard({ message: 'That list has expired. Run the command again.', icons }));
async function wrongSong(inter, id) {
  const r = kept.get(id);
  if (!r?.track) return expired(inter);
  r.picking = true;
  await inter.deferUpdate();
  return offerVersions(inter, [r.track.artist, r.track.title].filter(Boolean).join(' '), r.track);
}
async function pickVersion(inter, id) {
  const r = kept.get(id);
  const t = r?.tracks?.[Number(inter.values[0])];
  if (!t) return expired(inter);
  kept.delete(id);
  await inter.deferUpdate();
  return addFrom(inter, async () => ({ tracks: [t], truncated: false }), { replace: r.replace });
}

// Lyrics for the current song, or for typed text. Only the person who asked sees them.
async function lyrics(inter, query = null) {
  const g = guilds.get(inter.guildId);
  if (!query && !g?.current) return inter.reply(refusalCard({ message: 'Nothing is playing. Type a song name to find its lyrics.', icons }));
  const song = query ? { query } : g.current;
  await inter.deferReply({ flags: MessageFlags.Ephemeral });
  let found;
  try { found = await findLyrics(song); } catch (err) { return editV2(inter, errorCard({ message: `Could not get lyrics: ${err.message}`, icons })); }
  if (!found) return editV2(inter, refusalCard({ message: `No lyrics found for ${query ?? song.title}.`, icons }));
  const l = { title: found.title, artist: found.artist, pages: pagesOf(found.text) };
  if (!l.pages.length) return editV2(inter, refusalCard({ message: `No lyrics found for ${query ?? song.title}.`, icons }));
  l.id = keep(l);
  return editV2(inter, lyricsCard({ ...l, icons }));
}

// Playlists belong to a person and work in every server the bot is in.
const cleanName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
const tellNo = (inter, message) => (inter.deferred ? editV2(inter, refusalCard({ message, icons })) : inter.reply(refusalCard({ message, icons })));
const tellYes = (inter, title, detail = null, icon = 'playlist') => (inter.deferred ? editV2(inter, noticeCard({ icon, title, detail, icons })) : inter.reply(noticeCard({ icon, title, detail, icons })));
const songs = (n) => `${n} song${n === 1 ? '' : 's'}`;
// Saves within the limits. Returns an error message or null.
function saveList(userId, name, tracks) {
  if (!name) return 'Give the playlist a name.';
  if (!tracks.length) return 'There are no songs to save.';
  if (tracks.length > MAX_SAVED) return `A playlist can hold ${MAX_SAVED} songs.`;
  if (!store.playlist(userId, name) && store.playlists(userId).length >= MAX_PLAYLISTS) return `You can have ${MAX_PLAYLISTS} playlists.`;
  store.savePlaylist(userId, name, tracks);
  return null;
}
// Like or unlike. Returns the reply text.
function toggleLike(userId, track) {
  const list = store.playlist(userId, LIKED)?.tracks ?? [];
  const at = list.findIndex((t) => sameSong(t, track));
  if (at >= 0) { store.savePlaylist(userId, LIKED, list.filter((_, i) => i !== at)); return { title: 'Removed from Liked songs' }; }
  const err = saveList(userId, LIKED, [...list, pack(track)]);
  return err ? { error: err } : { title: 'Added to Liked songs' };
}
function playlistView(id, userId, page) {
  const p = store.playlistById(id);
  if (!p || p.userId !== userId) return null;
  const n = clampPage(page, p.tracks.length);
  return listCard({ icon: 'playlist', title: p.name, note: `${songs(p.tracks.length)} · page ${n} of ${pageCount(p.tracks.length)}`,
    lines: p.tracks.slice((n - 1) * PAGE, n * PAGE).map((t, i) => songLine(t, (n - 1) * PAGE + i + 1)),
    buttons: pageCount(p.tracks.length) === 1 ? [] : [{ icon: 'previous', label: 'Previous page', id: `mb:pv:${id}:${n - 1}`, disabled: n <= 1 }, { icon: 'next', label: 'Next page', id: `mb:pv:${id}:${n + 1}`, disabled: n >= pageCount(p.tracks.length) }], icons });
}
const saved = (tracks) => async () => ({ tracks: tracks.slice(0, 100).map((t) => ({ ...t })), truncated: tracks.length > 100, pickable: false });
async function playlistCommand(inter) {
  const sub = inter.options.getSubcommand();
  const me = inter.user.id;
  const g = guilds.get(inter.guildId);
  if (sub === 'list') {
    const all = store.playlists(me);
    return inter.reply(listCard({ icon: 'playlist', title: 'Your playlists', note: all.length ? null : 'None yet. Save the queue with /playlist save, or press Like on a song.',
      lines: all.map((p) => `${esc(p.name)} · ${songs(p.tracks.length)}`), icons }));
  }
  if (sub === 'save') {
    const name = cleanName(inter.options.getString('name'));
    if (name.toLowerCase() === LIKED.toLowerCase()) return tellNo(inter, 'That name is taken by your liked songs.');
    if (store.playlist(me, name)) return tellNo(inter, `You already have a playlist called ${name}.`);
    const tracks = [g?.current, ...(g?.queue ?? [])].filter((t) => savable(t) && !t.auto).map(pack);
    const err = saveList(me, name, tracks);
    return err ? tellNo(inter, err) : tellYes(inter, `Saved ${name}`, songs(tracks.length));
  }
  if (sub === 'import') {
    const link = inter.options.getString('link');
    let kind;
    try { kind = classify(link).kind; } catch (err) { return tellNo(inter, err.message); }
    if (kind === 'search') return tellNo(inter, 'Paste a link to a playlist or album.');
    const name = cleanName(inter.options.getString('name'));
    if (name.toLowerCase() === LIKED.toLowerCase() || store.playlist(me, name)) return tellNo(inter, `You already have a playlist called ${name}.`);
    await inter.deferReply({ flags: MessageFlags.Ephemeral });
    let result;
    try { result = await resolveInput(link); } catch (err) { return editV2(inter, errorCard({ message: `Could not read that link: ${err.message}`, icons })); }
    const err = saveList(me, name, result.tracks.map(pack));
    return err ? tellNo(inter, err) : tellYes(inter, `Imported ${name}`, `${songs(result.tracks.length)}${result.truncated ? '. Only the first 100 were read.' : ''}`);
  }
  const p = store.playlist(me, cleanName(inter.options.getString('playlist')));
  if (!p) return tellNo(inter, 'You have no playlist with that name.');
  const liked = p.name === LIKED;
  if (sub === 'play') return p.tracks.length ? addFrom(inter, saved(p.tracks)) : tellNo(inter, 'That playlist is empty.');
  if (sub === 'view') return inter.reply(playlistView(p.id, me, 1));
  if (sub === 'remove') {
    const n = inter.options.getInteger('track');
    if (n > p.tracks.length) return tellNo(inter, `There is no song at position ${n}.`);
    const [t] = p.tracks.splice(n - 1, 1);
    store.savePlaylist(me, p.name, p.tracks);
    return tellYes(inter, `Removed from ${p.name}`, t.title);
  }
  if (sub === 'rename') {
    const name = cleanName(inter.options.getString('name'));
    if (liked) return tellNo(inter, 'Liked songs cannot be renamed.');
    if (!name) return tellNo(inter, 'Give the playlist a name.');
    const other = store.playlist(me, name);
    if (name.toLowerCase() === LIKED.toLowerCase() || (other && other.id !== p.id)) return tellNo(inter, `You already have a playlist called ${name}.`);
    store.renamePlaylist(p.id, name);
    return tellYes(inter, `Renamed to ${name}`);
  }
  if (sub === 'delete') {
    return inter.reply(listCard({ icon: 'error', title: `Delete ${p.name}?`, note: `${songs(p.tracks.length)}. This cannot be undone.`,
      buttons: [{ icon: 'error', label: 'Delete playlist', id: `mb:pd:${p.id}` }], icons }));
  }
  if (sub === 'share') {
    if (!p.tracks.length) return tellNo(inter, 'That playlist is empty.');
    return inter.reply(listCard({ icon: 'playlist', title: p.name, note: `${songs(p.tracks.length)} · shared by ${inter.member.displayName}`,
      lines: p.tracks.slice(0, 5).map((t, i) => songLine(t, i + 1)).concat(p.tracks.length > 5 ? [`-# and ${p.tracks.length - 5} more`] : []),
      buttons: [{ icon: 'heart', label: 'Save a copy', id: `mb:pc:${p.id}` }], ephemeral: false, icons }));
  }
  // add: the song that is playing, or a typed song or link.
  const query = inter.options.getString('query');
  let add;
  if (query) {
    try { classify(query); } catch (err) { return tellNo(inter, err.message); }
    await inter.deferReply({ flags: MessageFlags.Ephemeral });
    try { add = (await resolveInput(query)).tracks; } catch (err) { return editV2(inter, errorCard({ message: `Could not look that up: ${err.message}`, icons })); }
  } else {
    if (!g?.current) return tellNo(inter, 'Nothing is playing. Type a song or a link to add.');
    if (!savable(g.current)) return tellNo(inter, 'Uploaded files cannot be saved: their links expire.');
    add = [g.current];
  }
  // Read again: the list may have changed during the lookup.
  const now = store.playlistById(p.id);
  if (!now) return tellNo(inter, 'That playlist was deleted.');
  const err = saveList(me, now.name, [...now.tracks, ...add.map(pack)]);
  return err ? tellNo(inter, err) : tellYes(inter, `Added to ${now.name}`, add.length === 1 ? add[0].title : songs(add.length));
}
function copyPlaylist(inter, id) {
  const p = store.playlistById(id);
  if (!p) return tellNo(inter, 'That playlist no longer exists.');
  if (p.userId === inter.user.id) return tellNo(inter, 'This is your own playlist.');
  let name = p.name === LIKED ? 'Liked songs copy' : p.name;
  for (let i = 2; store.playlist(inter.user.id, name); i++) name = `${p.name.slice(0, 50)} (${i})`;
  const err = saveList(inter.user.id, name, p.tracks);
  return err ? tellNo(inter, err) : tellYes(inter, `Saved ${name}`, songs(p.tracks.length));
}

function topCommand(inter) {
  const period = inter.options.getString('period');
  const since = Date.now() - PERIODS[period] * 24 * 3600_000;
  const top = store.topSongs(inter.guildId, since, inter.options.getBoolean('play') ? 25 : 10);
  if (!top.length) return tellNo(inter, 'Nothing has been played in that time.');
  if (inter.options.getBoolean('play')) return addFrom(inter, saved(top.map((r) => r.track)));
  const artists = store.topArtists(inter.guildId, since);
  return inter.reply(listCard({ icon: 'trophy', title: `Top songs, ${{ today: 'last 24 hours', week: 'last 7 days', month: 'last 30 days', year: 'last year' }[period]}`,
    lines: [...top.map((r, i) => songLine(r.track, i + 1, `${r.n} play${r.n === 1 ? '' : 's'}`)), ...(artists.length ? ['**Top artists**', artists.map((a) => `${esc(a.artist.slice(0, 60))} (${a.n})`).join(' · ')] : [])], icons }));
}
function historyCommand(inter) {
  const list = store.sessions(inter.guildId);
  if (!list.length) return tellNo(inter, 'Nothing has been played here yet.');
  if (inter.options.getSubcommand() === 'play') {
    const s = list[inter.options.getInteger('number') - 1];
    return s ? addFrom(inter, saved(store.sessionTracks(inter.guildId, s.id))) : tellNo(inter, `There are ${list.length} sessions. Pick one of those.`);
  }
  return inter.reply(listCard({ icon: 'clock', title: 'Recent listening sessions', note: 'Play one again with /history play',
    lines: list.map((s, i) => `${i + 1}. <t:${Math.floor(s.at / 1000)}:f> · ${songs(s.n)} · starts with ${esc(store.sessionTracks(inter.guildId, s.id)[0].title.slice(0, 60))}`), icons }));
}
function setAutoplay(guildId, on) {
  store.set(guildId, { autoplay: on });
  const g = guilds.get(guildId);
  if (!g || g.destroyed) return;
  if (!on) { g.fill = null; g.queue = g.queue.filter((t) => !t.auto); scheduleCardEdit(g); }
  else if (g.current && !g.queue.length) { g.fill = null; fillAutoplay(g, g.current); }
}

// Applies a seek or an effect change to the playing track, then replies. Defers first: a swap can take a few seconds.
async function change(inter, { seek, effects, ok }) {
  const g = guilds.get(inter.guildId);
  const problem = controlProblem(inter.member, g) ?? gate(inter, g, 'control');
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  await inter.deferReply({ flags: MessageFlags.Ephemeral });
  const res = await requestAudio(g, { seek, effects });
  if (!res.ok) return editV2(inter, refusalCard({ message: res.error, icons }));
  return editV2(inter, noticeCard({ ...ok(g), icons }));
}

// Value effects: empty turns them off (absent), a number sets it. Clamping happens in filters.js.
// fallback gives the value when none is typed (volume returns to the server's default).
const valueFx = (key, label, def, fallback = () => null) => (inter) => {
  const v = inter.options.get('value')?.value ?? fallback(inter.guildId);
  return change(inter, {
    effects: { [key]: v },
    ok: (g) => {
      const val = clean(g.effects)[key];
      const on = val != null && val !== def;
      return { icon: 'volume', title: on ? `${label} set to ${val}${key === 'eightD' ? ' Hz' : '%'}` : `${label} off` };
    },
  });
};
const toggleFx = (key, label) => (inter) => {
  const next = !pendingEffects(guilds.get(inter.guildId) ?? { effects: {} })[key];
  const patch = { [key]: next };
  if (next && key === 'nightcore') patch.demon = false;
  if (next && key === 'demon') patch.nightcore = false;
  return change(inter, { effects: patch, ok: () => ({ icon: 'volume', title: `${label} ${next ? 'on' : 'off'}` }) });
};
const waveFx = (key, label) => (inter) => {
  const frequency = inter.options.getNumber('frequency');
  const depth = inter.options.getNumber('depth');
  return change(inter, { effects: { [key]: { frequency, depth } }, ok: () => ({ icon: 'volume', title: `${label} on`, detail: `${frequency} Hz, depth ${depth}` }) });
};

// The queue page, ephemeral. page is clamped, so stale buttons still land on a real page.
const queueView = (g, page) => queueCard({ current: g?.current, upcoming: g?.queue ?? [], page, left: timeLeftText(g), icons });

// Skip command (/skip, /forceskip) and the Skip button. Skipping a song is never done silently: a vote is public.
function skipCommand(inter, force) {
  const g = guilds.get(inter.guildId);
  const problem = controlProblem(inter.member, g);
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  const to = inter.options.getInteger('to');
  return inter.reply(skipReply(askSkip(g, inter, { to, drop: force, force })));
}
async function skipButton(inter, g) {
  const res = askSkip(g, inter, { button: true });
  if (res.refuse) return inter.reply(refusalCard({ message: res.refuse, icons }));
  await inter.deferUpdate();
  if (!res.done) await say(g, skipReply(res));
}

// Queue edits (/move, /remove, /duplicates) share the control rules. Every one ends by refreshing the card.
function queueEditProblem(inter, g, level, queuedBy = null) {
  return controlProblem(inter.member, g) ?? gate(inter, g, level, queuedBy);
}
function moveCommand(inter) {
  const g = guilds.get(inter.guildId);
  const problem = queueEditProblem(inter, g, 'control');
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  const from = inter.options.getInteger('track');
  const to = inter.options.getInteger('to');
  if (from > g.queue.length || to > g.queue.length) return inter.reply(refusalCard({ message: `The queue has ${g.queue.length} songs.`, icons }));
  const [t] = g.queue.splice(from - 1, 1);
  g.queue.splice(to - 1, 0, t);
  scheduleCardEdit(g);
  return inter.reply(noticeCard({ icon: 'queue', title: `Moved to position ${to}`, detail: t.title, icons }));
}
function removeCommand(inter) {
  const g = guilds.get(inter.guildId);
  const problem = controlProblem(inter.member, g);
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  const pos = inter.options.getInteger('track');
  if (pos > g.queue.length) return inter.reply(refusalCard({ message: `There is no song at position ${pos}.`, icons }));
  const [t] = g.queue.slice(pos - 1, pos);
  const denied = gate(inter, g, 'queued', t.requesterId);
  if (denied) return inter.reply(refusalCard({ message: denied, icons }));
  g.queue.splice(pos - 1, 1);
  scheduleCardEdit(g);
  return inter.reply(noticeCard({ icon: 'queue', title: 'Removed from the queue', detail: t.title, icons }));
}
function duplicatesCommand(inter) {
  const g = guilds.get(inter.guildId);
  const problem = queueEditProblem(inter, g, 'control');
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  const seen = new Set();
  const before = g.queue.length;
  g.queue = g.queue.filter((t) => { const key = t.videoId ?? t.target; if (seen.has(key)) return false; seen.add(key); return true; });
  const removed = before - g.queue.length;
  if (removed) scheduleCardEdit(g);
  return inter.reply(removed ? noticeCard({ icon: 'queue', title: `Removed ${removed} duplicate${removed === 1 ? '' : 's'}`, icons })
    : noticeCard({ icon: 'queue', title: 'No duplicates in the queue', icons }));
}

// Scrubs paths and links out of text that /debug shows.
// Links first: the Windows rule would otherwise eat the "s:/" of https://. Unix paths need two segments, so 1/2 and n/a stay.
const scrub = (s) => String(s).replace(/https?:\/\/\S+/g, '[link]').replace(/[A-Za-z]:[\\/][^\s'"]*/g, '[path]')
  .replace(/(?<![\w.])\/[\w.-]+\/[^\s'"]*/g, '[path]').slice(0, 200);
const VOICE_PERMS = [['View Channel', PermissionFlagsBits.ViewChannel], ['Connect', PermissionFlagsBits.Connect],
  ['Speak', PermissionFlagsBits.Speak], ['Set Voice Channel Status', PermissionFlagsBits.SetVoiceChannelStatus]];
const TEXT_PERMS = [['View Channel', PermissionFlagsBits.ViewChannel], ['Send Messages', PermissionFlagsBits.SendMessages]];
async function debugCommand(inter) {
  await inter.deferReply({ flags: MessageFlags.Ephemeral });
  const g = guilds.get(inter.guildId);
  const guild = inter.guild;
  const me = guild.members.me;
  const missing = (ch, perms) => {
    const p = ch && me ? ch.permissionsFor(me) : null;
    return p ? perms.filter(([, f]) => !p.has(f)).map(([n]) => n).join(', ') || 'none' : 'not checked';
  };
  const vc = guild.channels.cache.get(g?.channelId ?? inter.member.voice.channelId ?? '');
  const [ytdlp, ffmpeg] = await Promise.all([toolVersion(YTDLP, ['--version']), toolVersion('ffmpeg', ['-version'])]);
  const lines = [
    `Voice connection: ${g ? g.connection.state.status : 'not connected'}`,
    `24/7: ${store.get(inter.guildId).alwaysOn ? 'on' : 'off'}`,
    `Playing: ${g?.current ? 'yes' : 'no'}, queue: ${g?.queue.length ?? 0}`,
    `Missing in the voice channel: ${missing(vc, VOICE_PERMS)}`,
    `Missing in this text channel: ${missing(inter.channel, TEXT_PERMS)}`,
    `Last error: ${g?.lastFault ? scrub(g.lastFault) : 'none'}`,
    `Versions: yt-dlp ${scrub(ytdlp)}, ffmpeg ${scrub(ffmpeg)}, node ${process.version}`,
  ];
  return editV2(inter, debugCard({ lines }));
}

// Settings card, and its components. Only members with Manage Server can change anything, checked on every component.
function configView(inter) {
  const s = store.get(inter.guildId);
  const guild = inter.guild;
  return configCard({
    alwaysOn: s.alwaysOn,
    voiceName: s.voiceChannelId ? guild?.channels.cache.get(s.voiceChannelId)?.name ?? null : null,
    autoplay: s.autoplay,
    voiceStatus: s.voiceStatus,
    defaultVolume: s.defaultVolume,
    djRoles: s.djRoleIds.map((id) => ({ id, name: guild?.roles.cache.get(id)?.name ?? 'deleted role' })),
    icons,
  });
}
async function onConfig(inter, what) {
  if (!canManage(inter)) return inter.reply(refusalCard({ message: MANAGE_REFUSAL, icons }));
  const guildId = inter.guildId;
  if (what === '247') {
    const res = await setAlwaysOn(inter, !store.get(guildId).alwaysOn);
    if (res.error) return inter.reply(refusalCard({ message: res.error, icons }));
  } else if (what === 'autoplay') {
    setAutoplay(guildId, !store.get(guildId).autoplay);
  } else if (what === 'status') {
    const on = !store.get(guildId).voiceStatus;
    store.set(guildId, { voiceStatus: on });
    const g = guilds.get(guildId);
    if (g && !g.destroyed) { if (on) statusSoon(g); else clearStatus(g); }
  } else if (what === 'volume') {
    const v = Number(inter.values?.[0]);
    if (!VOLUME_STEPS.includes(v)) return inter.reply(refusalCard({ message: 'Pick a volume from the list.', icons }));
    store.set(guildId, { defaultVolume: v });
  } else if (what === 'roles') {
    store.set(guildId, { djRoleIds: (inter.values ?? []).filter((id) => /^\d{5,25}$/.test(id)).slice(0, 10) });
  } else {
    return inter.reply(refusalCard({ message: 'Unknown setting.', icons }));
  }
  return updateV2(inter, configView(inter));
}

// Commands. Adding one is one entry here: name, description, group, options, handler (inter) => reply.
const str = (name, description, choices) => ({ name, description, type: ApplicationCommandOptionType.String, required: true, ...(choices && { choices }) });
const num = (name, description, min, max, required = false) => ({ name, description, type: ApplicationCommandOptionType.Number, required, min_value: min, max_value: max });
const int = (name, description, min, max, required = false) => ({ name, description, type: ApplicationCommandOptionType.Integer, required, min_value: min, max_value: max });
const bool = (name, description) => ({ name, description, type: ApplicationCommandOptionType.Boolean, required: true });
const sub = (name, description, options = []) => ({ name, description, type: ApplicationCommandOptionType.Subcommand, options });
const opt = (o) => ({ ...o, required: false });
const mine = { ...str('playlist', 'One of your playlists'), autocomplete: true };
const named = { ...str('name', 'A name for the playlist'), max_length: 60 };
const VALUE_HELP = 'Leave empty to turn off';
export const SPECS = [
  { name: 'play', group: 'Play', description: 'Play a song, a link, or a search', options: [str('query', 'Search text or a link')], handler: play },
  { name: 'playnext', group: 'Play', description: 'Play a song next, DJs only', options: [str('query', 'Search text or a link')], handler: (inter) => play(inter, 'next') },
  { name: 'playnow', group: 'Play', description: 'Play a song now, interrupting the current one. DJs only', options: [str('query', 'Search text or a link')], handler: (inter) => play(inter, 'now') },
  { name: 'search', group: 'Play', description: 'Search and pick the exact version', options: [str('query', 'Song name')], handler: searchCommand },
  { name: 'playfile', group: 'Play', description: 'Play an audio file you upload, up to 50 MB',
    options: [{ name: 'file', description: 'The audio file', type: ApplicationCommandOptionType.Attachment, required: true }], handler: playFile },
  { name: 'lyrics', group: 'Play', description: 'Lyrics of the current song, or of any song', options: [opt(str('song', 'Song name, and artist if you know it'))],
    handler: (inter) => lyrics(inter, inter.options.getString('song')) },
  { name: 'playlist', group: 'Library', description: 'Save, play and share your playlists', options: [
    sub('play', 'Add a playlist to the queue', [mine]), sub('save', 'Save the current song and the queue', [named]),
    sub('add', 'Add the current song, or a typed song or link', [mine, opt(str('query', 'Song name or link'))]),
    sub('remove', 'Remove a song from a playlist', [mine, int('track', 'Position in the playlist', 1, undefined, true)]),
    sub('list', 'Your playlists'), sub('view', 'Songs in a playlist', [mine]), sub('rename', 'Rename a playlist', [mine, named]),
    sub('delete', 'Delete a playlist', [mine]), sub('share', 'Post a playlist others can copy', [mine]),
    sub('import', 'Save a playlist or album from a link', [str('link', 'Spotify, Apple Music, YouTube, Deezer or SoundCloud link'), named])], handler: playlistCommand },
  { name: 'top', group: 'Library', description: 'Most played songs and artists here', options: [
    str('period', 'How far back', Object.keys(PERIODS).map((p) => ({ name: p, value: p }))), opt(bool('play', 'Add them to the queue'))], handler: topCommand },
  { name: 'history', group: 'Library', description: 'Recent listening sessions here', options: [
    sub('list', 'The last 10 sessions'), sub('play', 'Play a session again', [int('number', 'Session number from the list', 1, 10, true)])], handler: historyCommand },
  { name: 'queue', group: 'Queue', description: 'Show the queue, 10 songs a page',
    handler: (inter) => inter.reply(queueView(guilds.get(inter.guildId), 1)) },
  { name: 'np', group: 'Queue', description: 'Show what is playing and how far in it is',
    handler: (inter) => {
      const g = guilds.get(inter.guildId);
      if (!g?.current) return inter.reply(refusalCard({ message: 'Nothing is playing right now.', icons }));
      return inter.reply(noticeCard({ icon: 'music', title: `Now playing: ${g.current.title}`, detail: `${fmt(positionOf(g))} / ${fmt(g.current.duration)}`, icons }));
    } },
  { name: 'move', group: 'Queue', description: 'Move a queued song to another position', options: [int('track', 'Queue position of the song', 1, undefined, true), int('to', 'New position', 1, undefined, true)], handler: moveCommand },
  { name: 'remove', group: 'Queue', description: 'Remove a song from the queue', options: [int('track', 'Queue position of the song', 1, undefined, true)], handler: removeCommand },
  { name: 'duplicates', group: 'Queue', description: 'Remove songs that are already in the queue', handler: duplicatesCommand },
  { name: 'clear', group: 'Queue', description: 'Clear the queue, or reset every filter and the volume', options: [str('what', 'What to clear', [
    { name: 'queue', value: 'queue' }, { name: 'filters', value: 'filters' }])], handler: (inter) => {
    if (inter.options.getString('what') === 'queue') {
      const g = guilds.get(inter.guildId);
      const problem = controlProblem(inter.member, g) ?? gate(inter, g, 'control');
      if (problem) return inter.reply(refusalCard({ message: problem, icons }));
      g.queue = [];
      scheduleCardEdit(g);
      return inter.reply(noticeCard({ icon: 'queue', title: 'Queue cleared', icons }));
    }
    return change(inter, { effects: { ...CLEAR_FX, volume: store.get(inter.guildId).defaultVolume }, ok: () => ({ icon: 'volume', title: 'Filters and volume reset' }) });
  } },
  { name: 'pause', group: 'Controls', description: 'Pause playback', handler: control },
  { name: 'resume', group: 'Controls', description: 'Resume playback', handler: control },
  { name: 'skip', group: 'Controls', description: 'Skip the song, or vote to skip it. Optional: skip to a position',
    options: [int('to', 'Queue position to skip to', 1, undefined)], handler: (inter) => skipCommand(inter, false) },
  { name: 'forceskip', group: 'Controls', description: 'Skip now, DJs only. Drops the songs passed over', options: [int('to', 'Queue position to skip to', 1, undefined)], handler: (inter) => skipCommand(inter, true) },
  { name: 'stop', group: 'Controls', description: 'Stop, clear the queue and leave', handler: control },
  { name: 'previous', group: 'Controls', description: 'Play the track before this one', handler: (inter) => {
    const g = guilds.get(inter.guildId);
    const problem = controlProblem(inter.member, g) ?? gate(inter, g, 'control');
    if (problem) return inter.reply(refusalCard({ message: problem, icons }));
    const err = previousTrack(g);
    if (err) return inter.reply(refusalCard({ message: err, icons }));
    return inter.reply(noticeCard({ icon: 'previous', title: 'Playing the previous track', icons }));
  } },
  { name: 'replay', group: 'Controls', description: 'Start the current track again', handler: (inter) => change(inter, { seek: 0, ok: () => ({ icon: 'replay', title: 'Replaying' }) }) },
  { name: 'seek', group: 'Controls', description: 'Jump to a time, like 1:28, 1:02:03, 1m 28s or 88', options: [str('time', 'Where to jump to')], handler: (inter) => {
    const sec = parseTime(inter.options.getString('time'));
    if (sec == null) return inter.reply(refusalCard({ message: 'Use a time like 1:28, 1:02:03, 1m 28s or 88.', icons }));
    return change(inter, { seek: sec, ok: () => ({ icon: 'skip', title: `Jumped to ${fmt(sec)}` }) });
  } },
  { name: 'loop', group: 'Controls', description: 'Loop the current track, the whole queue, or nothing', options: [str('mode', 'Loop mode', [
    { name: 'disable', value: 'off' }, { name: 'current', value: 'current' }, { name: 'all', value: 'all' }])], handler: (inter) => {
    const g = guilds.get(inter.guildId);
    const problem = controlProblem(inter.member, g) ?? gate(inter, g, 'control');
    if (problem) return inter.reply(refusalCard({ message: problem, icons }));
    g.loop = inter.options.getString('mode');
    scheduleCardEdit(g);
    return inter.reply(noticeCard({ icon: 'loop', title: `Loop ${g.loop === 'off' ? 'off' : g.loop === 'current' ? 'one track' : 'all tracks'}`, icons }));
  } },
  { name: 'volume', group: 'Effects', description: `Volume, 100 is normal (1 to 200). Empty returns to the default`,
    options: [int('value', 'Percent', 1, 200)], handler: valueFx('volume', 'Volume', null, (gid) => store.get(gid).defaultVolume) },
  { name: 'bassboost', group: 'Effects', description: `Bass boost, 100 is off (1 to 500). ${VALUE_HELP}`, options: [int('value', 'Percent', 1, 500)], handler: valueFx('bassboost', 'Bass boost', 100) },
  { name: 'trebleboost', group: 'Effects', description: `Treble boost, 100 is off (1 to 500). ${VALUE_HELP}`, options: [int('value', 'Percent', 1, 500)], handler: valueFx('trebleboost', 'Treble boost', 100) },
  { name: 'vocalboost', group: 'Effects', description: `Vocal boost, 100 is off (1 to 500). ${VALUE_HELP}`, options: [int('value', 'Percent', 1, 500)], handler: valueFx('vocalboost', 'Vocal boost', 100) },
  { name: 'speed', group: 'Effects', description: `Speed, pitch kept. 100 is normal (25 to 400). ${VALUE_HELP}`, options: [int('value', 'Percent', 25, 400)], handler: valueFx('speed', 'Speed', 100) },
  { name: 'pitch', group: 'Effects', description: `Pitch, speed kept. 100 is normal (25 to 400). ${VALUE_HELP}`, options: [int('value', 'Percent', 25, 400)], handler: valueFx('pitch', 'Pitch', 100) },
  { name: 'nightcore', group: 'Effects', description: 'Toggle nightcore (faster and higher). Turns demon off', handler: toggleFx('nightcore', 'Nightcore') },
  { name: 'demon', group: 'Effects', description: 'Toggle demon (slower and deeper). Turns nightcore off', handler: toggleFx('demon', 'Demon') },
  { name: '8d', group: 'Effects', description: `8D panning speed in Hz (0.1 to 10). ${VALUE_HELP}`, options: [num('value', 'Hz', 0.1, 10)], handler: valueFx('eightD', '8D', null) },
  { name: 'tremolo', group: 'Effects', description: 'Tremolo: wobble the volume', options: [num('frequency', 'Hz, 0.1 to 20', 0.1, 20, true), num('depth', '0 to 1', 0, 1, true)], handler: waveFx('tremolo', 'Tremolo') },
  { name: 'vibrato', group: 'Effects', description: 'Vibrato: wobble the pitch', options: [num('frequency', 'Hz, 0.1 to 20', 0.1, 20, true), num('depth', '0 to 1', 0, 1, true)], handler: waveFx('vibrato', 'Vibrato') },
  { name: '247', group: 'Settings', description: 'Stay in the voice channel with nobody listening. Manage Server', manage: true,
    options: [bool('enable', 'Turn 24/7 on or off')], handler: async (inter) => {
      if (!canManage(inter)) return inter.reply(refusalCard({ message: MANAGE_REFUSAL, icons }));
      const res = await setAlwaysOn(inter, inter.options.getBoolean('enable'));
      return inter.reply(res.error ? refusalCard({ message: res.error, icons }) : noticeCard({ icon: 'check', title: res.message, icons }));
    } },
  { name: 'autoplay', group: 'Settings', description: 'Keep playing similar songs when the queue ends. DJs only', options: [bool('enable', 'Turn autoplay on or off')], handler: (inter) => {
    const why = gate(inter, guilds.get(inter.guildId), 'dj');
    if (why) return tellNo(inter, why);
    const on = inter.options.getBoolean('enable');
    setAutoplay(inter.guildId, on);
    return tellYes(inter, `Autoplay ${on ? 'on' : 'off'}`, null, 'autoplay');
  } },
  { name: 'config', group: 'Settings', description: 'Show and change the settings. Manage Server', manage: true,
    handler: (inter) => (canManage(inter) ? inter.reply(configView(inter)) : inter.reply(refusalCard({ message: MANAGE_REFUSAL, icons }))) },
  { name: 'help', group: 'Other', description: 'List the commands, or explain one',
    options: [{ name: 'command', description: 'Command name', type: ApplicationCommandOptionType.String, required: false, autocomplete: true }],
    handler: (inter) => {
      const name = inter.options.getString('command');
      if (name && !SPECS.some((s) => s.name === name)) return inter.reply(refusalCard({ message: `No command called ${name}.`, icons }));
      return inter.reply(help({ name }));
    } },
  { name: 'ping', group: 'Other', description: 'Check the bot is responding', handler: (inter) => inter.reply(noticeCard({ icon: 'check', title: 'Pong', detail: `${client.ws.ping} ms`, icons })) },
  { name: 'debug', group: 'Other', description: 'Voice, permissions and tool versions, for troubleshooting', handler: debugCommand },
];
// Discord gets the name, description, options and default permissions. Our own fields stay here.
const help = (view) => helpCard({ specs: SPECS, ids: commandIds, banner, icons, ...view });
export const COMMANDS = SPECS.map(({ handler, group, manage, ...c }) => ({ ...c, contexts: [InteractionContextType.Guild], ...(manage && { default_member_permissions: String(PermissionFlagsBits.ManageGuild) }) }));
const COMMAND_HANDLERS = new Map(SPECS.map((s) => [s.name, s.handler]));

// Pause, resume and stop: the same rules as the buttons. Skip has its own path (askSkip).
async function control(inter) {
  const g = guilds.get(inter.guildId);
  const problem = controlProblem(inter.member, g) ?? gate(inter, g, 'control');
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  switch (inter.commandName) {
    case 'pause':
      if (g.paused) return inter.reply(refusalCard({ message: 'Already paused.', icons }));
      setPaused(g, true);
      return inter.reply(noticeCard({ icon: 'pause', title: 'Paused', icons }));
    case 'resume':
      if (!g.paused) return inter.reply(refusalCard({ message: 'Already playing.', icons }));
      setPaused(g, false);
      return inter.reply(noticeCard({ icon: 'play', title: 'Resumed', icons }));
    case 'stop':
      stopPlayback(g);
      return inter.reply(noticeCard({ icon: 'stop', title: 'Stopped', icons }));
    default:
      throw new Error(`unknown command ${inter.commandName}`);
  }
}

async function onCommand(inter) {
  const handler = COMMAND_HANDLERS.get(inter.commandName);
  if (!handler) throw new Error(`unknown command ${inter.commandName}`);
  return handler(inter);
}

async function onAutocomplete(inter) {
  const q = inter.options.getFocused().toLowerCase();
  if (inter.commandName === 'playlist') {
    return inter.respond(store.playlists(inter.user.id).filter((p) => p.name.toLowerCase().includes(q)).slice(0, 25).map((p) => ({ name: p.name, value: p.name })));
  }
  await inter.respond(SPECS.filter((s) => s.name.startsWith(q)).slice(0, 25).map((s) => ({ name: s.name, value: s.name })));
}

// Buttons: the same rules as the slash commands (controlProblem, and the card must be the live one).
const LOOP_NEXT = { off: 'current', current: 'all', all: 'off' };
async function onButton(inter) {
  const action = inter.customId.slice(3);
  const g = guilds.get(inter.guildId);
  if (action.startsWith('q:')) return updateV2(inter, queueView(g, clampPage(Number(action.slice(2)), g?.queue.length ?? 0)));
  if (action.startsWith('cfg:')) return onConfig(inter, action.slice(4));
  if (action === 'queue') return inter.reply(queueView(g, 1));
  if (action === 'help:home') return updateV2(inter, help());
  const [kind, id, page] = action.split(':');
  if (kind === 'wrong') return wrongSong(inter, id);
  if (kind === 'ly') { const l = kept.get(id); return l?.pages ? updateV2(inter, lyricsCard({ ...l, page: Number(page), icons })) : expired(inter); }
  if (kind === 'pv') { const v = playlistView(Number(id), inter.user.id, Number(page)); return v ? updateV2(inter, v) : tellNo(inter, 'That playlist no longer exists.'); }
  if (kind === 'pc') return copyPlaylist(inter, Number(id));
  if (kind === 'pd') {
    const p = store.playlistById(Number(id));
    if (!p || p.userId !== inter.user.id) return tellNo(inter, 'That playlist no longer exists.');
    store.deletePlaylist(p.id);
    return updateV2(inter, noticeCard({ icon: 'check', title: `Deleted ${p.name}`, icons }));
  }
  if (!g || g.destroyed || !g.current) return inter.reply(refusalCard({ message: 'Nothing is playing right now.', icons }));
  if (!g.card || inter.message.id !== g.card.id) return inter.reply(refusalCard({ message: 'This card is out of date. Use the newest card at the bottom of the chat.', icons }));
  // Liking a song and reading its lyrics change nothing for others, so anyone may.
  if (action === 'like') {
    if (!savable(g.current)) return tellNo(inter, 'Uploaded files cannot be saved: their links expire.');
    const r = toggleLike(inter.user.id, g.current);
    return r.error ? tellNo(inter, r.error) : tellYes(inter, r.title, g.current.title, 'heart');
  }
  if (action === 'lyrics') return lyrics(inter);
  const problem = controlProblem(inter.member, g);
  if (problem) return inter.reply(refusalCard({ message: problem, icons }));
  if (action === 'skip') return skipButton(inter, g);
  // With no DJ roles set, anyone in the channel may press Stop.
  const open = action === 'stop' && !djRoleIdsOf(g.guildId).length;
  const denied = open ? null : gate(inter, g, 'control');
  if (denied) return inter.reply(refusalCard({ message: denied, icons }));
  if (action === 'shuffle') {
    shufflePlayback(g);
    return inter.reply(noticeCard({ icon: 'shuffle', title: 'Shuffled', icons }));
  }
  if (action === 'previous') {
    const err = previousTrack(g);
    if (err) return inter.reply(refusalCard({ message: err, icons }));
    return inter.deferUpdate();
  }
  // The button is acknowledged before the slower work below.
  await inter.deferUpdate();
  if (action === 'toggle') return setPaused(g, !g.paused);
  if (action === 'stop') return stopPlayback(g);
  if (action === 'loop') { g.loop = LOOP_NEXT[g.loop]; return scheduleCardEdit(g); }
  if (action === 'replay') {
    const res = await requestAudio(g, { seek: 0 });
    if (!res.ok) await say(g, refusalCard({ message: res.error, icons }));
  }
}

async function onSelect(inter) {
  if (inter.customId.startsWith('mb:cfg:')) return onConfig(inter, inter.customId.slice(7));
  if (inter.customId === 'mb:help') return updateV2(inter, help({ page: inter.values[0] }));
  if (inter.customId.startsWith('mb:pick:')) return pickVersion(inter, inter.customId.slice(8));
  return inter.reply(refusalCard({ message: 'Unknown control.', icons }));
}

// Icons are uploaded once as application emojis named mb_<key>; only the missing ones are uploaded.
async function ensureEmojis() {
  const out = {};
  let existing;
  try {
    existing = await client.application.emojis.fetch();
  } catch (err) {
    console.error(`Emoji setup skipped, using text buttons: ${err.message}`);
    return out;
  }
  const failed = [];
  for (const key of ICON_KEYS) {
    const name = `mb_${key.replace(/-/g, '_')}`;
    const found = existing.find((e) => e.name === name);
    if (found) { out[key] = found.id; continue; }
    try {
      const made = await client.application.emojis.create({ name, attachment: readFileSync(path.join(ICON_DIR, `${key}.png`)) });
      out[key] = made.id;
    } catch (err) {
      failed.push(`${name}: ${err.message}`);
    }
  }
  if (failed.length) console.error(`Some icons could not be uploaded (${failed.length}), using text buttons for them.`);
  return out;
}

// The bot itself moved, was removed, or the channel changed. Anyone else leaving or joining: follow the listeners.
export function onVoiceStateUpdate(_old, now) {
  const g = guilds.get(now.guild.id);
  if (!g || g.destroyed) return;
  if (now.id === client.user?.id) {
    if (now.channelId) {
      if (now.channelId === g.channelId) return;
      clearStatus(g); // on the old channel
      g.channelId = now.channelId;
      statusSoon(g);
      if (g.alwaysOn) { store.set(g.guildId, { voiceChannelId: now.channelId }); listenersChanged(g); }
      return;
    }
    // Still joining: this is the goodbye of the connection before this one.
    if (g.connection.state.status === VoiceConnectionStatus.Signalling) return;
    if (g.alwaysOn) return turnOffAlwaysOn(g, 'I was removed from the voice channel');
    return destroyGuild(g, 'Disconnected: I was removed from the voice channel');
  }
  if (g.alwaysOn) {
    listenersChanged(g);
  } else if (listenerIds(now.guild, g.channelId).size === 0) {
    return destroyGuild(g, 'Left the voice channel: nobody is listening');
  }
  recheckVote(g);
}

// A 24/7 channel or its text channel deleted: switch 24/7 off for it.
function onChannelDelete(ch) {
  for (const g of [...guilds.values()]) {
    if (g.alwaysOn && (g.channelId === ch.id || g.textChannel?.id === ch.id)) turnOffAlwaysOn(g, 'its channel was deleted');
  }
}

client.on('interactionCreate', async (inter) => {
  try {
    if (inter.isChatInputCommand()) await onCommand(inter);
    else if (inter.isAutocomplete()) await onAutocomplete(inter);
    else if (inter.isButton() && inter.customId.startsWith('mb:')) await onButton(inter);
    else if ((inter.isStringSelectMenu() || inter.isRoleSelectMenu()) && inter.customId.startsWith('mb:')) await onSelect(inter);
  } catch (err) {
    console.error('interaction failed:', err.message);
    // Say so, or Discord only shows "didn't respond in time".
    if (inter.isAutocomplete() || inter.replied) return;
    const card = errorCard({ message: 'That did not work. Please try again.', icons });
    // A deferred button would edit the card it sits on, so it gets a new message instead.
    await (!inter.deferred ? inter.reply(card) : inter.isChatInputCommand() ? editV2(inter, card) : inter.followUp(card)).catch(() => {});
  }
});
// Without a listener here, one failed event handler would end the program.
client.on('error', (err) => console.error('discord error:', err.message));
client.on('voiceStateUpdate', onVoiceStateUpdate);
client.on('channelDelete', onChannelDelete);

if (import.meta.main) {
  if (!DISCORD_TOKEN) {
    console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and fill it in.');
    process.exit(1);
  }
  try {
    store = openStore();
  } catch (err) {
    console.error(`Could not open data/bot.db: ${err.message}. Fix the file or its folder and start again.`);
    process.exit(1);
  }
  // The voice library checks for ffmpeg once, with a call that blocks for seconds and can hang while other programs
  // start. Done here, before anything plays or runs, so it never happens during a song.
  createAudioResource(Readable.from([]), { inputType: StreamType.OggOpus });
  sweepWorkDirs().catch(() => {});
  keepWarm();
  client.once('clientReady', async () => {
    console.log(`Logged in as ${client.user.tag}`);
    icons = await ensureEmojis();
    // One set for every server, so a command has the same id everywhere (the bio links to them by id).
    commandIds = Object.fromEntries((await client.application.commands.set(COMMANDS)).map((c) => [c.name, c.id]));
    // Older versions registered them per server, which would now show each command twice.
    for (const guild of client.guilds.cache.values()) await guild.commands.set([]).catch((e) => console.error(`Old commands not removed in ${guild.id}: ${e.message}`));
    banner = await client.user.fetch(true).then((u) => u.bannerURL({ size: 1024 }) ?? null, () => null); // help works without it
    console.log(`Slash commands registered. Servers: ${client.guilds.cache.size}.`);
    for (const id of store.alwaysOnGuildIds()) await keepJoined(id);
  });
  process.on('unhandledRejection', (err) => console.error('unhandled:', err?.message ?? err));
  const shutdown = async () => {
    for (const g of [...guilds.values()]) destroyGuild(g);
    await Promise.all([...pendingStatusClear.values()]);
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, shutdown);
  client.login(DISCORD_TOKEN).catch((err) => {
    console.error(`Login failed: ${err.code ?? err.message}`);
    process.exit(1);
  });
}
