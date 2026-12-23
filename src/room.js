// One of these per server: what plays, the queue, votes, settings and history. Everyone's player follows it.
// It sleeps between events (WebSocket hibernation), so everything it must remember is written to storage.
import { DurableObject } from 'cloudflare:workers';
import { resolveInput, mixTracks, soundcloudSearch } from './sources.js';
import { searchSongs, bestMatch, linkedVideo, linkedPlaylist, sameElsewhere } from './search.js';
import { isRefusal } from './youtube.js';
import { clean, tempoOf, describeEffects, NO_FX } from './effects.js';
import { refusal, skipRule, voteCount, canManage, isDJ } from './rules.js';
import { savable, pack, cleanTrack, songName, keyOf, findLyrics, pickSimilar, PERIODS } from './library.js';
import { seal } from './sign.js';
import { source, audio, isRefused } from './stream.js';
import { Discord } from './discord.js';
import * as cards from './cards.js';

const LEAD_MS = 1_200;          // players get this long to load a song before it starts
const IDLE_MS = 3 * 60_000;
const HISTORY_MAX = 50, QUEUE_MAX = 1000, MAX_FAILS = 5, MAX_REFUSED = 2, KEPT_MAX = 300;
const AUDIO_TTL = 24 * 3600_000;
const SESSION_GAP = 30 * 60_000, KEEP_PLAYS = 366 * 24 * 3600_000, KEEP_FOUND = 30 * 24 * 3600_000;
export const DEFAULTS = { alwaysOn: false, autoplay: false, voiceStatus: true, defaultVolume: 100, djRoleIds: [] };
const FRESH = { queue: [], current: null, history: [], pos: 0, at: 0, paused: false, pausedBy: null, effects: {}, loop: 'off', vote: null, idleAt: null, fails: 0, card: null, channelId: null, voiceChannelId: null, lastFault: null, loading: false };
const NOTHING = 'Nothing is playing right now.';
const uid = () => crypto.randomUUID().slice(0, 8);

// Pure: what happens to a song when it leaves the player. reason: ended | skipped | previous | interrupted | failed | stopped
// played: it was really heard, so failures before it are not "in a row" with later ones. refused: YouTube said no, which is seldom about the song.
// hold: stop trying songs, and wait on this one with the queue kept.
export function afterTrack({ fails, loop }, reason, { played = false, refused = false } = {}) {
  const before = played || reason === 'ended' ? 0 : fails;
  const finished = reason === 'ended' || reason === 'skipped';
  const again = reason === 'ended' && loop === 'current';
  return { fails: reason === 'failed' ? before + 1 : before, history: finished && !again, front: again, tail: finished && loop === 'all', hold: reason === 'failed' && before + 1 >= (refused ? MAX_REFUSED : MAX_FAILS) };
}
// Pure: song seconds at a moment. Before the start time it waits at the start position.
export const positionAt = (s, now) => (s.paused || !s.current ? s.pos : s.pos + (Math.max(0, now - s.at) / 1000) * tempoOf(s.effects));

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS plays (at INTEGER NOT NULL, session INTEGER NOT NULL, song TEXT NOT NULL, artist TEXT, track TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS plays_at ON plays (at);
      CREATE TABLE IF NOT EXISTS kept (id TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS found (query TEXT PRIMARY KEY, at INTEGER NOT NULL, tracks TEXT NOT NULL);`);
    this.s = { ...structuredClone(FRESH), ...ctx.storage.kv.get('state') };
    this.settings = { ...DEFAULTS, ...ctx.storage.kv.get('settings') };
    this.fill = null;       // the song an autoplay lookup is running for
    this.turn = 0;          // counts song changes, so a slow lookup cannot start an old song
    this.faults = new Map(); // song -> people whose player could not play it
    this.discord = new Discord(env);
    if (this.s.loading) ctx.waitUntil(ctx.storage.setAlarm(Date.now() + 1_000));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // ---- people
  #people() {
    const all = new Map();
    for (const ws of this.ctx.getWebSockets()) { const who = ws.deserializeAttachment()?.who; if (who && ws.readyState === 1) all.set(who.id, who); }
    return all;
  }
  #listeners() { return new Set(this.#people().keys()); }
  isListening(userId) { return this.#listeners().has(userId); }

  async fetch(req) {
    const url = new URL(req.url), [, , name, token] = url.pathname.split('/');
    if (name === 'source') return source(this.env, token, url);
    if (name === 'audio') return audio(req, this.env, token, url);
    if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a websocket', { status: 426 });
    const who = JSON.parse(decodeURIComponent(req.headers.get('x-who')));
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ who });
    if (who.voiceChannelId) this.s.voiceChannelId = who.voiceChannelId;
    server.send(JSON.stringify({ t: 'hello', you: { id: who.id, name: who.name, dj: isDJ(who, this.settings.djRoleIds), manage: canManage(who) } }));
    await this.#listenersChanged();
    this.#send(server, await this.#view(true));
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 8_000) return ws.close(1009, 'too big');
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const who = ws.deserializeAttachment()?.who;
    if (!who) return;
    if (m.t === 'clock') return this.#send(ws, { t: 'clock', sent: m.sent, now: Date.now() });
    if (m.t === 'meta') return this.#learned(m);
    if (m.t === 'fault') return this.#fault(who, m);
    if (m.t !== 'do') return;
    let res;
    try {
      const args = m.args && typeof m.args === 'object' ? m.args : {};
      // A player may only ask for songs. The text channel, for one, comes from Discord alone.
      const { query, playlist, tracks, pick } = args;
      const songs = Array.isArray(tracks) ? tracks.slice(0, 100).map(cleanTrack).filter(Boolean) : null;
      res = m.a === 'add' ? await this.add(who, songs ? { tracks: songs } : pick ? { pick: { id: String(pick.id), n: Number(pick.n) } } : playlist ? { playlist: String(playlist) } : { query: String(query ?? '').slice(0, 400) }) : await this.act(who, String(m.a), args);
    }
    catch (e) { console.error('action failed:', m.a, e.message); res = { error: 'That did not work. Please try again.' }; }
    this.#send(ws, { t: 'done', n: m.n, ...res });
  }
  async webSocketClose() { await this.#left(); }
  async webSocketError() { await this.#left(); }
  async #left() {
    await this.#listenersChanged();
    const v = this.s.vote && voteCount(this.s.vote.voters, this.#listeners());
    if (v?.passed) await this.#applySkip(this.s.vote);
  }
  // Nobody listening: hold the song. The first listener back starts it again, unless someone paused it themselves.
  async #listenersChanged() {
    const n = this.#listeners().size;
    const s = this.s;
    if (n) { s.idleAt = null; if (s.pausedBy === 'alone') this.#setPaused(false); }
    else {
      if (s.current && !s.paused) this.#setPaused(true, 'alone');
      s.idleAt = s.current || s.queue.length ? (this.settings.alwaysOn ? null : Date.now() + IDLE_MS) : null;
    }
    await this.#changed();
  }

  // ---- telling everyone
  #send(ws, m) { try { ws.send(JSON.stringify(m)); } catch { /* already closing */ } }
  async #view(withQueue) {
    const s = this.s;
    const player = async (t) => t && { ...t, stream: t.src === 'find' ? null : `${await seal(this.env, 'audio', { src: t.src, id: t.id, ...(t.src === 'yt' && { r: this.ctx.id.toString() }) }, AUDIO_TTL)}` };
    const row = ({ k, title, artist, duration, requestedBy, requesterId, artwork, auto, page, live }) => ({ k, title, artist, duration, requestedBy, requesterId, artwork, auto, page, live });
    if (Date.now() - (this.sealedAt ?? 0) > AUDIO_TTL / 2) { this.streamFor = this.nextFor = null; this.sealedAt = Date.now(); }
    if (this.streamFor !== s.current?.k + s.current?.id) { this.stream = await player(s.current); this.streamFor = s.current?.k + s.current?.id; }
    const next = s.queue[0];
    if (this.nextFor !== next?.k + next?.id) { this.nextStream = (await player(next))?.stream ?? null; this.nextFor = next?.k + next?.id; }
    return {
      t: 'state', now: Date.now(), current: s.current && { ...s.current, stream: s.pausedBy === 'trouble' ? null : this.stream?.stream ?? null }, held: s.pausedBy === 'trouble', pos: s.pos, at: s.at, paused: s.paused, loading: s.loading,
      effects: clean(s.effects), tempo: tempoOf(s.effects), loop: s.loop, total: s.queue.length, canGoBack: s.history.length > 0,
      next: next ? { k: next.k, stream: this.nextStream } : null,
      vote: s.vote && voteCount(s.vote.voters, this.#listeners()), people: [...this.#people().values()].map(({ id, name, avatar }) => ({ id, name, avatar })), settings: this.settings,
      ...(withQueue && { queue: s.queue.slice(0, 200).map(row) }),
    };
  }
  // Saves, sets the next alarm, and sends the new state. The queue is sent only when it is different.
  async #changed({ card = false } = {}) {
    const s = this.s;
    this.#status();
    this.ctx.storage.kv.put('state', s);
    const end = s.current && !s.paused && !s.loading && s.current.duration ? s.at + ((s.current.duration - s.pos) / tempoOf(s.effects)) * 1000 + 300 : null;
    const wake = Math.min(...[end, s.idleAt].filter(Boolean));
    if (Number.isFinite(wake)) await this.ctx.storage.setAlarm(Math.max(wake, Date.now() + 50)); else await this.ctx.storage.deleteAlarm();
    const sockets = this.ctx.getWebSockets();
    if (sockets.length) {
      const queueIs = s.queue.map((t) => t.k + t.id + (t.duration ?? '')).join();
      const view = await this.#view(queueIs !== this.queueWas);
      this.queueWas = queueIs;
      for (const ws of sockets) this.#send(ws, view);
    }
    if (card) this.#cardSoon();
  }
  #tell(text) { for (const ws of this.ctx.getWebSockets()) this.#send(ws, { t: 'note', text }); }

  // ---- the player card in the text channel
  #post(work) { this.ctx.waitUntil((this.posting = (this.posting ?? Promise.resolve()).then(work).catch((e) => { this.s.lastFault = `card: ${e.message}`; }))); }
  #cardPayload() { return cards.nowPlaying({ track: this.s.current, paused: this.s.paused, loading: this.s.loading, upcoming: this.s.queue, loop: this.s.loop, settings: this.#labels(), icons: this.discord.icons }); }
  #labels() { return [...describeEffects(this.s.effects), ...(this.s.loop === 'off' ? [] : [`loop ${this.s.loop === 'current' ? 'one' : 'all'}`])]; }
  // A new song gets a new card at the bottom of the chat, and the old one goes.
  #newCard() {
    if (!this.s.channelId) return;
    this.#post(async () => {
      const old = this.s.card;
      if (!this.s.current) return;
      const sent = await this.discord.post(this.s.channelId, this.#cardPayload());
      this.s.card = { channelId: this.s.channelId, id: sent.id };
      this.ctx.storage.kv.put('state', this.s);
      if (old) await this.discord.remove(old.channelId, old.id).catch(() => {});
    });
  }
  #cardSoon() {
    if (this.cardTimer || !this.s.card) return;
    this.cardTimer = setTimeout(() => {
      this.cardTimer = null;
      this.#post(async () => { if (this.s.card && this.s.current) await this.discord.edit(this.s.card.channelId, this.s.card.id, this.#cardPayload()); });
    }, 1_000);
  }
  #finishCard(track, stopped) {
    const card = this.s.card;
    this.s.card = null;
    if (card) this.#post(() => this.discord.edit(card.channelId, card.id, cards.finished({ track, stopped, icons: this.discord.icons })));
  }
  #say(payload) { if (this.s.channelId) this.#post(() => this.discord.post(this.s.channelId, payload)); }
  // The line under the voice channel's name. Discord may refuse it; then it is left alone until the setting is switched again.
  #status() {
    const { current, paused, voiceChannelId } = this.s;
    if (!voiceChannelId || this.statusOff) return;
    const want = this.settings.voiceStatus && current && !paused ? [current.title, current.artist].filter(Boolean).join(' by ').slice(0, 480) : null;
    if (want === (this.s.statusIs ?? null)) return;
    this.s.statusIs = want; // stored: after a sleep it must still know there is a line to clear
    this.ctx.waitUntil(this.discord.voiceStatus(voiceChannelId, want).catch((e) => { this.statusOff = true; this.s.lastFault = `voice status: ${e.message}`; }));
  }

  // ---- playing
  #setPaused(paused, by = 'user') {
    const now = Date.now();
    this.s.pos = positionAt(this.s, now);
    this.s.at = now + (paused ? 0 : 300);
    this.s.paused = paused;
    this.s.pausedBy = paused ? by : null;
  }
  // Starts the first queued song, or settles when there is none.
  async #next() {
    const s = this.s;
    const turn = ++this.turn;
    s.vote = null; s.pos = 0; s.loading = false;
    this.faults.clear();
    const last = s.current;
    const track = s.queue.shift();
    if (!track) {
      s.current = null; s.paused = false; s.pausedBy = null; s.fails = 0; // the next songs are a new start
      this.#finishCard(last, false);
      await this.#changed();
      if (last && this.settings.autoplay && s.loop === 'off') { await this.#autoplay(last); if (turn === this.turn && s.queue.length) return this.#next(); }
      return;
    }
    s.current = track;
    const alone = !this.#listeners().size;
    s.paused = alone; s.pausedBy = alone ? 'alone' : null;
    if (track.src === 'find') {
      s.loading = true;
      await this.#changed();
      try { await this.#find(track); } catch (e) { if (turn === this.turn) return this.#failed(e.message); return; }
      if (turn !== this.turn) return;
      s.loading = false;
    }
    s.at = Date.now() + LEAD_MS;
    if (alone && !this.settings.alwaysOn) s.idleAt = Date.now() + IDLE_MS;
    if (savable(track)) this.#recordPlay(track);
    this.#newCard();
    await this.#changed();
    this.ctx.waitUntil(this.#ahead(track));
  }
  #ask = { search: (q) => this.#search(q), video: (id) => linkedVideo(id, this.env.YOUTUBE_KEY), playlist: (id, max) => linkedPlaylist(id, max, this.env.YOUTUBE_KEY) };
  #search(query) {
    const { sql, ctx } = this;
    return searchSongs(query, { key: this.env.YOUTUBE_KEY || null, memory: {
      get: (q) => { const r = sql.exec('SELECT tracks FROM found WHERE query = ? AND at > ?', q, Date.now() - KEEP_FOUND).toArray()[0]; return r && JSON.parse(r.tracks); },
      set: (q, tracks) => { sql.exec('DELETE FROM found WHERE at < ?', Date.now() - KEEP_FOUND); sql.exec('INSERT OR REPLACE INTO found (query, at, tracks) VALUES (?, ?, ?)', q, Date.now(), JSON.stringify(tracks)); },
      rest: (until) => (until ? ctx.storage.kv.put('youtubeRest', until) : ctx.storage.kv.get('youtubeRest') ?? 0),
    } });
  }
  // Finds a version that can be played of a song that is known by name only.
  async #find(t) {
    if (t.src !== 'find') return;
    const hit = bestMatch(await this.#search(t.id), t.duration);
    if (!hit) throw new Error('no version of it was found');
    Object.assign(t, { src: hit.src, id: hit.id, duration: hit.duration ?? t.duration, artwork: t.artwork ?? hit.artwork });
  }
  // While a song plays: get the next one ready, or look for similar ones when it is the last.
  async #ahead(track) {
    const next = this.s.queue[0];
    if (next?.src === 'find') { try { await this.#find(next); await this.#changed(); } catch { /* it gets another try when it is its turn */ } }
    if (!this.s.queue.length && this.settings.autoplay && this.s.loop === 'off') await this.#autoplay(track);
  }
  async #autoplay(track) {
    if (this.fill?.k === track.k) return this.fill.done;
    const fill = this.fill = { k: track.k };
    fill.done = (async () => {
      try {
        const seed = ['yt', 'sc'].includes(track.src) ? track : bestMatch(await this.#search([track.artist, track.title].filter(Boolean).join(' ')));
        if (!seed) return;
        const found = pickSimilar(await mixTracks(seed), [...this.s.history, track]);
        if (this.fill !== fill || this.s.queue.length || !this.settings.autoplay) return; // someone was faster
        this.s.queue.push(...found.map((t) => ({ ...t, k: uid(), requestedBy: 'autoplay', requesterId: null, auto: true })));
        await this.#changed({ card: true });
      } catch (e) { this.s.lastFault = `autoplay: ${e.message}`; }
    })();
    return fill.done;
  }
  // YouTube often gives out a song it refused a few minutes before, so it gets one more turn after the next song.
  #later(refused) { return refused && !this.s.current.again && this.s.queue.length > 0; }
  #played() { return this.s.heard === this.s.current?.k && positionAt(this.s, Date.now()) > 5; }
  // The current song is over, for whatever reason.
  async #over(reason, refused = false) {
    const s = this.s;
    const track = s.current;
    if (!track) return this.#next();
    const then = afterTrack(s, reason, { played: this.#played(), refused });
    s.fails = then.fails;
    const kept = then.tail ? { ...track, k: uid() } : track; // history and queue share the key, so Previous can take the queued copy back
    if (then.history) { s.history.push(kept); if (s.history.length > HISTORY_MAX) s.history.shift(); }
    if (then.front) s.queue.unshift(track);
    if (then.tail) s.queue.push(kept);
    if (this.#later(refused)) s.queue.splice(1, 0, { ...track, k: uid(), again: true });
    return this.#next();
  }
  async #failed(why, refused = false) {
    const s = this.s;
    const title = s.current?.title ?? 'that song';
    s.lastFault = `${title}: ${why}`;
    const { hold } = afterTrack(s, 'failed', { played: this.#played(), refused });
    const text = !hold ? `Could not play ${title}: ${why.replace(/\.$/, '')}. ${this.#later(refused) ? 'It gets one more try after the next song.' : 'Moving on.'}`
      : refused ? 'YouTube is refusing songs right now, so the music is on hold. The queue is kept. Press play in a few minutes to try again.'
        : `${MAX_FAILS} songs in a row could not be played, so the music is on hold. The queue is kept. Press play to try again, or skip.`;
    this.#say(cards.error(text, this.discord.icons));
    this.#tell(text);
    if (!hold) return this.#over('failed', refused);
    this.turn++; this.faults.clear();
    Object.assign(s, { fails: 0, vote: null, loading: false, pos: 0, paused: true, pausedBy: 'trouble' });
    await this.#changed({ card: true });
  }
  // One broken player must not skip the song for everyone: more than half of the listeners have to report it.
  async #fault(who, { k, message }) {
    if (!this.s.current || k !== this.s.current.k || this.moving === k || this.s.pausedBy === 'trouble') return;
    if (this.s.current.src === 'yt' && isRefused(this.s.current.id)) return this.#elsewhere('YouTube refused it'); // seen here too, so it is true for everyone
    if (!this.faults.has(k)) this.faults.set(k, new Set());
    this.faults.get(k).add(who.id);
    const v = voteCount(this.faults.get(k), this.#listeners());
    const why = String(message ?? 'no audio').slice(0, 150);
    if (v.counted * 2 <= v.total) return this.s.current.src === 'yt' ? this.#instead(who, why) : undefined;
    if (this.s.current.src === 'yt' && isRefusal(why)) return this.#elsewhere(why);
    await this.#failed(why);
  }
  // The same song on SoundCloud, or null. Looked up once per song.
  #twin(t) {
    if (this.twin?.k !== t.k) {
      const { title, artist, more } = songName(t); // with credits in the title, the channel is a label, not the artist
      this.twin = { k: t.k, hit: soundcloudSearch((more.length ? [title, more[0]] : [artist, title]).filter(Boolean).join(' ')).then((r) => sameElsewhere(r, { title, duration: t.duration, more })).catch((e) => { console.warn(e.message); return null; }) };
    }
    return this.twin.hit;
  }
  // Only this person's player cannot get the song: they hear it from SoundCloud, and nothing changes for the others.
  async #instead(who, why) {
    const t = this.s.current, k = t.k;
    const hit = await this.#twin(t);
    if (this.s.current?.k !== k) return;
    this.s.lastFault = `${t.title}: ${why}, for one listener. ${hit ? 'They hear it from SoundCloud' : 'SoundCloud does not have it'}`;
    const stream = hit && await seal(this.env, 'audio', { src: hit.src, id: hit.id }, AUDIO_TTL);
    for (const ws of this.ctx.getWebSockets()) if (ws.deserializeAttachment()?.who?.id === who.id) this.#send(ws, { t: 'instead', k, stream });
  }
  // YouTube will not give this song out here: play the same song from SoundCloud, when it is there.
  async #elsewhere(why) {
    const t = this.s.current, turn = this.turn;
    this.moving = t.k;
    this.faults.clear();
    const { title } = songName(t);
    const hit = await this.#twin(t);
    if (turn !== this.turn || this.s.current !== t) return;
    if (!hit) return this.#failed('YouTube refused it, and SoundCloud does not have it', true);
    this.s.lastFault = `${t.title}: ${why}. Playing it from SoundCloud`;
    const from = this.#played() ? Math.min(positionAt(this.s, Date.now()), (hit.duration ?? Infinity) - 5) : 0; // it goes on where it broke off
    Object.assign(t, { k: uid(), src: 'sc', id: hit.id, duration: hit.duration, measured: false });
    this.s.pos = from; this.s.at = Date.now() + LEAD_MS;
    this.#tell(`YouTube refused ${title} here, so this is the SoundCloud version.`);
    await this.#changed({ card: true });
  }
  // A player tells what it learned from the file: the real length, and the colour of the artwork.
  async #learned({ k, duration, accent, live }) {
    const t = this.s.current;
    if (!t || t.k !== k) return;
    this.s.heard = k;
    let news = false;
    if (live === true && t.src === 'yt' && t.duration == null && !t.live) { t.live = true; news = true; }
    if (Number.isFinite(duration) && duration > 0 && duration < 86_400 * 2 && !t.live && !t.measured && (t.duration == null || Math.abs(t.duration - duration) < 5)) { t.duration = duration; t.measured = true; news = true; }
    if (Number.isInteger(accent) && accent >= 0 && accent <= 0xffffff && t.accent == null) { t.accent = accent; news = true; }
    if (news) await this.#changed({ card: true });
  }
  async alarm() {
    const now = Date.now();
    const s = this.s;
    if (s.loading && !this.turn) { s.queue.unshift(s.current); s.current = null; return this.#next(); } // it was restarted halfway through finding a song
    if (s.idleAt && now >= s.idleAt - 50 && !this.#listeners().size && !this.settings.alwaysOn) return this.#stop('Stopped: nobody was listening.');
    if (s.current && !s.paused && !s.loading && s.current.duration && positionAt(s, now) >= s.current.duration - 0.05) return this.#over('ended');
    return this.#changed(); // woken early: set the alarm again
  }
  async #stop(why = null) {
    const s = this.s;
    s.queue = []; s.fails = 0; s.idleAt = null; s.loop = 'off'; this.fill = null;
    s.effects = { volume: this.settings.defaultVolume };
    const track = s.current;
    s.current = null; s.paused = false; s.pausedBy = null; s.vote = null; s.loading = false; s.pos = 0;
    this.turn++;
    this.#finishCard(track, true);
    if (why) this.#say(cards.notice({ icon: 'stop', title: why, icons: this.discord.icons }));
    await this.#changed();
  }
  async #applySkip({ k = null, drop = false } = {}) {
    const at = k ? this.s.queue.findIndex((t) => t.k === k) : -1;
    if (at > 0) this.s.queue = [...this.s.queue.slice(at), ...(drop ? [] : this.s.queue.slice(0, at))];
    return this.#over('skipped');
  }

  // ---- what people can do. Commands, card buttons and the player all come through here, so the rules are the same.
  async act(who, action, args = {}) {
    const s = this.s;
    const no = (error) => ({ error });
    const djRoleIds = this.settings.djRoleIds;
    const listeners = this.#listeners();
    const gate = (level, queuedBy = null) => refusal(level, { who, djRoleIds, requesterId: s.current?.requesterId ?? null, listeners: listeners.size, queuedBy });
    const here = () => (!s.current ? NOTHING : !listeners.has(who.id) ? 'Open the player first, then you can control the music.' : null);
    const control = () => here() ?? gate('control');
    const at = (n) => (Number.isInteger(n) && n >= 1 && n <= s.queue.length ? n - 1 : args.k ? s.queue.findIndex((t) => t.k === args.k) : -1);
    let why;
    switch (action) {
      case 'add': return this.add(who, args);
      case 'pause': case 'resume': case 'toggle': {
        if ((why = control())) return no(why);
        const paused = action === 'toggle' ? !s.paused : action === 'pause';
        if (paused === s.paused) return no(paused ? 'Already paused.' : 'Already playing.');
        if (s.pausedBy === 'trouble') { // a fresh start for the song it waited on
          s.queue.unshift({ ...s.current, k: uid() });
          s.current = null;
          await this.#next();
          return { ok: 'Trying again', icon: 'play' };
        }
        this.#setPaused(paused);
        await this.#changed({ card: true });
        return { ok: paused ? 'Paused' : 'Resumed', icon: paused ? 'pause' : 'play' };
      }
      case 'stop':
        if ((why = control())) return no(why);
        await this.#stop();
        return { ok: 'Stopped', icon: 'stop' };
      case 'skip': {
        if ((why = here())) return no(why);
        const target = args.to != null || args.k ? s.queue[at(args.to)] : null;
        if ((args.to != null || args.k) && !target) return no('There is no song at that position in the queue.');
        const wish = { k: target?.k ?? null, drop: args.force === true };
        const rule = skipRule({ who, djRoleIds, requesterId: s.current.requesterId, listeners: listeners.size, force: args.force === true });
        if (rule === 'refuse') return no(gate('dj'));
        if (rule === 'now') { await this.#applySkip(wish); return { ok: 'Skipped', icon: 'skip' }; }
        const voters = new Set(s.vote?.voters ?? []).add(who.id);
        s.vote = { ...wish, voters: [...voters] };
        const v = voteCount(voters, listeners);
        if (v.passed) { await this.#applySkip(wish); return { ok: 'Skipped by vote', icon: 'skip' }; }
        await this.#changed();
        return { ok: `Skip vote: ${v.counted} of ${v.total}`, detail: `${v.needed} needed to skip`, icon: 'skip', vote: v };
      }
      case 'previous': {
        if (!s.current && s.history.length && listeners.has(who.id)) why = gate('control'); else why = control();
        if (why) return no(why);
        if (!s.history.length) return no('No previous song.');
        const prev = s.history.pop();
        s.queue = s.queue.filter((t) => t.k !== prev.k);
        if (s.current) s.queue.unshift(s.current);
        s.queue.unshift({ ...prev, k: uid() });
        await this.#over('previous');
        return { ok: 'Playing the previous song', icon: 'previous' };
      }
      case 'replay': case 'seek': {
        if ((why = control())) return no(why);
        const to = action === 'replay' ? 0 : Number(args.sec);
        if (s.current.live) return no('A live stream cannot be rewound.');
        if (!Number.isFinite(to) || to < 0) return no('Use a time like 1:28, 1:02:03, 1m 28s or 88.');
        if (s.current.duration && to >= s.current.duration) return no('That is past the end of the song.');
        s.pos = to; s.at = Date.now() + 400;
        await this.#changed();
        return { ok: action === 'replay' ? 'Replaying' : `Jumped to ${cards.fmt(to)}`, icon: 'replay' };
      }
      case 'loop': {
        if ((why = control())) return no(why);
        s.loop = ['off', 'current', 'all'].includes(args.mode) ? args.mode : { off: 'current', current: 'all', all: 'off' }[s.loop];
        await this.#changed({ card: true });
        return { ok: `Loop ${{ off: 'off', current: 'one song', all: 'all songs' }[s.loop]}`, icon: 'loop' };
      }
      case 'effects': {
        if ((why = control())) return no(why);
        const now = Date.now();
        const pos = positionAt(s, now);
        const patch = args.reset ? { ...NO_FX, volume: this.settings.defaultVolume } : { ...args.patch };
        if ('volume' in patch && patch.volume == null) patch.volume = this.settings.defaultVolume;
        if (args.toggle === 'nightcore' || args.toggle === 'demon') { patch.nightcore = args.toggle === 'nightcore' && !s.effects.nightcore; patch.demon = args.toggle === 'demon' && !s.effects.demon; }
        s.effects = clean({ ...s.effects, ...patch });
        if (now >= s.at) { s.pos = pos; s.at = now; }
        await this.#changed({ card: true });
        return { ok: args.reset ? 'Filters and volume reset' : `Sound: ${describeEffects(s.effects).join(', ') || 'normal'}`, icon: 'volume' };
      }
      case 'shuffle':
        if ((why = control())) return no(why);
        for (let i = s.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [s.queue[i], s.queue[j]] = [s.queue[j], s.queue[i]]; }
        await this.#queueChanged();
        return { ok: 'Shuffled', icon: 'shuffle' };
      case 'move': {
        if ((why = control())) return no(why);
        const from = at(args.track);
        if (from < 0 || !(args.to >= 1 && args.to <= s.queue.length)) return no(`The queue has ${s.queue.length} songs.`);
        const [t] = s.queue.splice(from, 1);
        s.queue.splice(args.to - 1, 0, t);
        await this.#queueChanged();
        return { ok: `Moved to position ${args.to}`, detail: t.title, icon: 'queue' };
      }
      case 'remove': {
        if ((why = here())) return no(why);
        const i = at(args.track);
        if (i < 0) return no('There is no song at that position.');
        if ((why = gate('queued', s.queue[i].requesterId))) return no(why);
        const [t] = s.queue.splice(i, 1);
        await this.#queueChanged();
        return { ok: 'Removed from the queue', detail: t.title, icon: 'queue' };
      }
      case 'duplicates': {
        if ((why = control())) return no(why);
        const seen = new Set(), before = s.queue.length;
        s.queue = s.queue.filter((t) => !seen.has(keyOf(t)) && seen.add(keyOf(t)));
        const n = before - s.queue.length;
        if (n) await this.#queueChanged();
        return { ok: n ? `Removed ${n} duplicate${n === 1 ? '' : 's'}` : 'No duplicates in the queue', icon: 'queue' };
      }
      case 'clear':
        if ((why = control())) return no(why);
        s.queue = [];
        await this.#queueChanged();
        return { ok: 'Queue cleared', icon: 'queue' };
      case 'autoplay':
        if ((why = gate('dj'))) return no(why);
        return this.#set({ autoplay: args.on === true });
      case 'settings':
        if (!canManage(who)) return no('Only members with Manage Server can change these settings.');
        return this.#set(args);
      case 'like': {
        if (!s.current) return no(NOTHING);
        if (!savable(s.current)) return no('Uploaded files cannot be saved: their links expire.');
        return { icon: 'heart', ...await this.#library(who).like(pack(s.current)) };
      }
      case 'liked': return { ok: '', liked: savable(s.current) && await this.#library(who).likes(s.current) };
      case 'search': try { return { ok: '', tracks: (await this.#search(String(args.query ?? ''))).slice(0, 10) }; } catch (e) { return no(`Could not search: ${e.message}`); }
      case 'versions': { // other versions of a song that was just added; picking one replaces it
        const w = this.recall(args.id);
        if (!w?.k) return no('That list has expired. Add the song again.');
        try { return { ok: '', ...await this.offer(w.query, w.k) }; } catch (e) { return no(`Could not search: ${e.message}`); }
      }
      case 'lyrics': return this.lyrics(args.query);
      case 'playlists': return { ok: '', lists: await this.#library(who).list() };
      case 'save': {
        const tracks = this.savedQueue();
        return this.#library(who).create(args.name, tracks);
      }
      default: return no('Unknown action.');
    }
  }
  async #queueChanged() { await this.#changed({ card: true }); this.ctx.waitUntil(this.#ahead(this.s.current)); }
  #library(who) { return this.env.LIBRARY.get(this.env.LIBRARY.idFromName(who.id)); }
  savedQueue() { return [this.s.current, ...this.s.queue].filter((t) => savable(t) && !t.auto).map(pack); }

  async #set(patch) {
    const c = this.settings;
    if (typeof patch.alwaysOn === 'boolean') c.alwaysOn = patch.alwaysOn;
    if (typeof patch.voiceStatus === 'boolean') { c.voiceStatus = patch.voiceStatus; this.statusOff = false; }
    if ([25, 50, 75, 100, 125, 150, 200].includes(patch.defaultVolume)) { c.defaultVolume = patch.defaultVolume; if (!this.s.current) this.s.effects.volume = c.defaultVolume; }
    if (Array.isArray(patch.djRoleIds)) c.djRoleIds = patch.djRoleIds.filter((id) => /^\d{5,25}$/.test(id)).slice(0, 10);
    if (typeof patch.autoplay === 'boolean') {
      c.autoplay = patch.autoplay;
      this.fill = null;
      if (!c.autoplay) this.s.queue = this.s.queue.filter((t) => !t.auto);
      else if (this.s.current && !this.s.queue.length) this.ctx.waitUntil(this.#autoplay(this.s.current));
    }
    this.ctx.storage.kv.put('settings', c);
    await this.#listenersChanged();
    const [key] = Object.keys(patch);
    return { ok: key === 'autoplay' ? `Autoplay ${c.autoplay ? 'on' : 'off'}` : key === 'alwaysOn' ? (c.alwaysOn ? '24/7 is on. The queue and your place in it stay when everyone leaves.' : '24/7 is off. The queue is cleared 3 minutes after everyone leaves.') : 'Settings saved', icon: 'settings' };
  }

  // Queues songs. query: text or a link. tracks: ready ones. mode: end | next | now (DJs). replace: the queued song to swap out.
  async add(who, { query = null, tracks = null, pick = null, playlist = null, mode = 'end', channelId = null, replace = null } = {}) {
    const s = this.s;
    if (mode !== 'end') { const why = refusal('dj', { who, djRoleIds: this.settings.djRoleIds }); if (why) return { error: why }; }
    let truncated = false, swap = null;
    if (pick) { const list = this.recall(pick.id); const t = list?.tracks?.[pick.n]; if (!t) return { error: 'That list has expired. Search again.' }; tracks = [t]; replace = list.replace ?? null; swap = list; }
    else if (playlist) { const p = await this.#library(who).byId(playlist); if (!p) return { error: 'You have no playlist with that name.' }; tracks = p.tracks; }
    else if (query != null) {
      try { ({ tracks, truncated } = await resolveInput(query, this.#ask)); } catch (e) { return { error: `Could not look that up: ${e.message}` }; }
    }
    if (!tracks?.length) return { error: 'No songs found.' };
    if (tracks.length > 100) { tracks = tracks.slice(0, 100); truncated = true; }
    const wrongOne = replace == null ? null : s.current?.k === replace ? s.current : s.queue.find((t) => t.k === replace) ?? null;
    if (wrongOne) {
      const why = refusal(wrongOne === s.current ? 'control' : 'queued', { who, djRoleIds: this.settings.djRoleIds, requesterId: s.current?.requesterId ?? null, listeners: this.#listeners().size, queuedBy: wrongOne.requesterId });
      if (why) return { error: why };
    }
    if (s.queue.length + tracks.length - (wrongOne ? 1 : 0) > QUEUE_MAX) return { error: `The queue is full. It holds ${QUEUE_MAX} songs.` };
    if (channelId) s.channelId = channelId;
    const added = tracks.map((t) => ({ ...pack(t), k: uid(), requestedBy: who.name, requesterId: who.id }));
    s.queue = s.queue.filter((t) => !t.auto); // a real request replaces autoplay's suggestions
    const at = replace ? s.queue.findIndex((t) => t.k === replace) : -1;
    const swapsCurrent = replace != null && s.current?.k === replace;
    if (at >= 0) s.queue.splice(at, 1, ...added);
    else if (mode === 'end' && !swapsCurrent) s.queue.push(...added);
    else s.queue.unshift(...added);
    const position = s.queue.indexOf(added[0]) + 1;
    if (swap?.replace) this.sql.exec('UPDATE kept SET value = ? WHERE id = ?', JSON.stringify({ ...swap, replace: added[0].k }), pick.id); // another pick from this list replaces this one
    const first = pack(added[0]);
    const wrong = added.length === 1 && query != null && savable(first) ? this.keep({ k: added[0].k, query: [first.artist, first.title].filter(Boolean).join(' ') }) : null;
    if (!s.current || mode === 'now' || swapsCurrent) await this.#over('interrupted');
    else { if (channelId && !s.card) this.#newCard(); await this.#queueChanged(); }
    return { ok: wrongOne ? 'Replaced with' : added.length === 1 ? 'Added to queue' : `${added.length} songs added`, detail: added.length === 1 ? first.title : null, icon: 'music', first, count: added.length, position, truncated, wrong };
  }
  // Reading links is heavy work, so commands leave it to the room, where Cloudflare allows more time.
  async resolve(query) { try { return await resolveInput(query, this.#ask); } catch (e) { return { error: e.message }; } }
  async offer(query, replace = null) {
    const tracks = (await this.#search(query)).slice(0, 10);
    return { id: this.keep({ tracks, replace }), tracks };
  }
  async lyrics(query = null) {
    if (!query && !this.s.current) return { error: 'Nothing is playing. Type a song name to find its lyrics.' };
    const song = query ? { query: String(query).slice(0, 200) } : this.s.current;
    try {
      const l = await findLyrics(song);
      return l ? { ok: l.title, lyrics: l } : { error: `No lyrics found for ${query ?? song.title}.` };
    } catch (e) { return { error: `Could not get lyrics: ${e.message}` }; }
  }

  // ---- small things kept behind buttons and menus: search results, lyrics pages, shared playlists
  keep(value) {
    const id = crypto.randomUUID().slice(0, 13);
    this.sql.exec('INSERT INTO kept (id, at, value) VALUES (?, ?, ?)', id, Date.now(), JSON.stringify(value));
    this.sql.exec('DELETE FROM kept WHERE id IN (SELECT id FROM kept ORDER BY at DESC LIMIT -1 OFFSET ?)', KEPT_MAX);
    return id;
  }
  recall(id) { const r = this.sql.exec('SELECT value FROM kept WHERE id = ?', String(id)).toArray()[0]; return r ? JSON.parse(r.value) : null; }

  // ---- history
  #recordPlay(track) {
    const now = Date.now();
    const last = this.sql.exec('SELECT at, session FROM plays ORDER BY at DESC LIMIT 1').toArray()[0];
    const session = last && now - last.at < SESSION_GAP ? last.session : now;
    this.sql.exec('INSERT INTO plays (at, session, song, artist, track) VALUES (?, ?, ?, ?, ?)', now, session, keyOf(track), track.artist ?? null, JSON.stringify(pack(track)));
    this.sql.exec('DELETE FROM plays WHERE at < ?', now - KEEP_PLAYS);
  }
  top(period, n = 10) {
    const since = Date.now() - PERIODS[period] * 24 * 3600_000;
    return {
      songs: this.sql.exec('SELECT track, COUNT(*) AS n, MAX(at) FROM plays WHERE at >= ? GROUP BY song ORDER BY n DESC, MAX(at) DESC LIMIT ?', since, n).toArray().map((r) => ({ track: JSON.parse(r.track), n: r.n })),
      artists: this.sql.exec('SELECT artist, COUNT(*) AS n FROM plays WHERE at >= ? AND artist IS NOT NULL GROUP BY artist COLLATE NOCASE ORDER BY n DESC LIMIT 5', since).toArray(),
    };
  }
  sessions() {
    return this.sql.exec('SELECT session, MIN(at) AS at, COUNT(*) AS n FROM plays GROUP BY session ORDER BY session DESC LIMIT 10').toArray()
      .map((r) => ({ ...r, tracks: this.sql.exec('SELECT track FROM plays WHERE session = ? ORDER BY at LIMIT 100', r.session).toArray().map((x) => JSON.parse(x.track)) }));
  }
  // For commands that show something. A plain copy, so nothing outside can change the room.
  info() {
    const s = this.s;
    const pos = positionAt(s, Date.now());
    const lengths = s.queue.map((t) => t.duration);
    return structuredClone({ current: s.current, queue: s.queue, paused: s.paused, pos, loop: s.loop, card: s.card, settings: this.settings, labels: this.#labels(), listeners: this.#listeners().size, lastFault: s.lastFault, search: (this.ctx.storage.kv.get('youtubeRest') ?? 0) > Date.now() ? 'SoundCloud for now, YouTube said no' : this.env.YOUTUBE_KEY ? 'YouTube, with a key' : 'YouTube, without a key',
      left: Math.max(0, (s.current?.duration ?? pos) - pos) + lengths.reduce((n, d) => n + (d ?? 0), 0), unknown: s.current?.duration == null || lengths.includes(null) });
  }
}
