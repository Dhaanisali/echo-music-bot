// Plays the room's song on this device: loads it, keeps it in step with everyone, and makes the effects.
import { clean, gainDb, tempoOf, pitchOf } from '../src/effects.js';

const OPUS = new Audio().canPlayType('audio/webm; codecs="opus"') !== '';
const SEEK_AT = 0.6, NUDGE_AT = 0.08, SEEK_EVERY = 4_000, TRY_AGAIN = 15_000, TOO_LONG = 25_000;

export class Sound {
  constructor({ onBlocked, onFault, onMeta, onWaiting }) {
    Object.assign(this, { onBlocked, onFault, onMeta, onWaiting });
    this.decks = new Map(); // song key -> { audio, node, hls }: the one playing and the one after it
    this.state = null;
    this.silent = null;     // key of the song this device could not play
    this.swap = null;       // { k, stream }: another copy of that song, for this device only
    this.offset = 0;        // server clock minus ours
    this.mine = 1;
    setInterval(() => this.follow(), 1_000);
  }
  now() { return Date.now() + this.offset; }
  position() {
    const s = this.state;
    if (!s?.current) return 0;
    if (s.current.live) return this.decks.get(s.current.k)?.audio.currentTime ?? 0;
    return s.paused ? s.pos : s.pos + (Math.max(0, this.now() - s.at) / 1000) * s.tempo;
  }

  async #graph() {
    if (this.ctx) return;
    const ctx = this.ctx = new AudioContext({ latencyHint: 'playback' });
    const filter = (type, frequency, Q = 0.7) => new BiquadFilterNode(ctx, { type, frequency, Q });
    this.input = new GainNode(ctx);
    this.bass = filter('lowshelf', 100); this.treble = filter('highshelf', 3000); this.vocal = filter('peaking', 2000, 1);
    this.pan = new StereoPannerNode(ctx); this.trem = new GainNode(ctx); this.vib = new DelayNode(ctx, { maxDelayTime: 0.05 });
    this.shared = new GainNode(ctx);
    this.limit = new DynamicsCompressorNode(ctx, { threshold: -1, knee: 0, ratio: 20, attack: 0.002, release: 0.08 });
    this.own = new GainNode(ctx, { gain: this.mine });
    this.meter = new AnalyserNode(ctx, { fftSize: 256, smoothingTimeConstant: 0.75 });
    // Slow waves that move the panner, the volume and the delay.
    const wave = (target) => { const osc = new OscillatorNode(ctx, { frequency: 1 }), depth = new GainNode(ctx, { gain: 0 }); osc.connect(depth).connect(target); osc.start(); return { osc, depth }; };
    this.panWave = wave(this.pan.pan); this.tremWave = wave(this.trem.gain); this.vibWave = wave(this.vib.delayTime);
    let head = this.input;
    this.ready = ctx.audioWorklet.addModule('/js/pitch.js').then(() => { this.pitch = new AudioWorkletNode(ctx, 'pitch', { outputChannelCount: [2] }); }, () => { this.pitch = null; });
    await this.ready;
    for (const n of [this.pitch, this.bass, this.treble, this.vocal, this.pan, this.trem, this.vib, this.shared, this.limit, this.own, this.meter, ctx.destination].filter(Boolean)) { head.connect(n); head = n; }
    this.#effects();
  }
  // Must run from a click when the browser blocks sound until then. Returns whether sound is allowed.
  async unlock() {
    await (this.starting ??= this.#graph());
    if (this.ctx.state !== 'running') await Promise.race([this.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 400))]);
    const ok = this.ctx.state === 'running';
    this.onBlocked(!ok);
    if (ok) { this.ran = true; this.follow(); }
    return ok;
  }
  setMine(v) { this.mine = v; if (this.own) this.own.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  level() { // 0 to 1, from the low end of the song
    if (!this.meter) return 0;
    this.bins ??= new Uint8Array(this.meter.frequencyBinCount);
    this.meter.getByteFrequencyData(this.bins);
    return (this.bins[1] + this.bins[2] + this.bins[3]) / 765;
  }

  #effects() {
    if (!this.ctx || !this.state) return;
    const e = clean(this.state.effects), t = this.ctx.currentTime;
    const set = (param, v) => param.setTargetAtTime(v, t, 0.03);
    set(this.bass.gain, gainDb(e.bassboost)); set(this.treble.gain, gainDb(e.trebleboost)); set(this.vocal.gain, gainDb(e.vocalboost));
    set(this.shared.gain, (e.volume ?? 100) / 100);
    if (e.eightD != null) set(this.panWave.osc.frequency, e.eightD);
    set(this.panWave.depth.gain, e.eightD == null ? 0 : 0.9);
    if (e.tremolo) set(this.tremWave.osc.frequency, e.tremolo.frequency);
    set(this.trem.gain, e.tremolo ? 1 - e.tremolo.depth / 2 : 1); set(this.tremWave.depth.gain, e.tremolo ? e.tremolo.depth / 2 : 0);
    if (e.vibrato) set(this.vibWave.osc.frequency, e.vibrato.frequency);
    set(this.vib.delayTime, e.vibrato ? 0.005 : 0); set(this.vibWave.depth.gain, e.vibrato ? e.vibrato.depth * 0.004 : 0);
    // The browser can keep the pitch itself or let it follow the speed. Only what is left goes through the pitch node.
    const rate = tempoOf(e), pitch = pitchOf(e);
    this.keepPitch = Math.abs(pitch - 1) < 1e-6 && rate !== 1;
    const left = this.keepPitch ? 1 : pitch / rate;
    if (this.pitch) this.pitch.parameters.get('ratio').value = Math.abs(left - 1) < 1e-6 ? 1 : left;
  }

  #drop(k) {
    const d = this.decks.get(k);
    if (!d) return;
    this.decks.delete(k);
    d.gone = true;
    d.hls?.destroy(); d.audio.pause(); d.node?.disconnect(); d.audio.removeAttribute('src'); d.audio.load();
  }
  // The song will not play on this device. The others may hear it fine, so say so and keep trying while it lasts.
  #fail(k, message) {
    this.silent = k;
    if (this.swap?.k === k) { this.swap = null; this.noSwap = k; } // that copy does not play either
    this.onFault(k, message);
    clearTimeout(this.again);
    this.again = setTimeout(() => { if (this.state?.current?.k === k && !this.state.loading) this.#load(this.state.current, 2); }, TRY_AGAIN);
  }
  // The room found another copy of the song for this device. No stream: there is none.
  instead({ k, stream }) {
    if (!stream || this.noSwap === k || this.state?.current?.k !== k || this.decks.get(k)?.loaded) return;
    this.#drop(k);
    this.swap = { k, stream };
    this.#load(this.swap);
  }
  async #load({ k, stream }, tries = 0) {
    if (this.swap?.k === k) stream = this.swap.stream;
    if (this.decks.has(k) || !stream) return;
    const audio = new Audio();
    audio.preload = 'auto';
    const deck = { audio, loaded: false, swapped: this.swap?.k === k };
    this.decks.set(k, deck);
    const broken = (message, final = false) => {
      if (deck.gone || deck.failed) return;
      if (this.state?.current?.k !== k) { deck.failed = true; return; } // the next song: it gets a fresh try when it is its turn, not one every second
      this.#drop(k);
      if (tries < 2 && !final) return setTimeout(() => { if ([this.state?.current?.k, this.state?.next?.k].includes(k)) this.#load({ k, stream }, tries + 1); }, 800 * (tries + 1));
      if (this.state?.current?.k === k) this.#fail(k, message);
    };
    try {
      const res = await fetch(`/api/source/${stream}?f=${OPUS ? 'opus' : 'aac'}`, { signal: AbortSignal.timeout(TOO_LONG) });
      const where = await res.json();
      if (!res.ok) return broken(where.error, where.refused);
      deck.live = where.live;
      if (deck.gone) return;
      audio.addEventListener('error', () => broken('the audio stopped loading'));
      audio.addEventListener('loadedmetadata', () => { deck.loaded = true; if (Number.isFinite(audio.duration)) deck.duration = audio.duration; this.#meta(k); this.follow(); });
      audio.addEventListener('waiting', () => { if (this.state?.current?.k === k) this.onWaiting(true); });
      audio.addEventListener('playing', () => { if (this.state?.current?.k === k) { this.silent = null; this.onWaiting(false); } });
      await (this.starting ??= this.#graph());
      deck.node = new MediaElementAudioSourceNode(this.ctx, { mediaElement: audio });
      deck.node.connect(this.input);
      if (where.kind === 'file' || (!globalThis.MediaSource && !globalThis.ManagedMediaSource)) { audio.src = where.url; return; }
      const { default: Hls } = await import('hls.js/light');
      if (deck.gone) return;
      deck.hls = new Hls({ enableWorker: false, liveSyncDurationCount: 2 });
      deck.hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal) broken('the stream stopped'); });
      deck.hls.loadSource(where.url);
      deck.hls.attachMedia(audio);
    } catch (e) { broken(e.message); }
  }
  #meta(k) {
    const d = this.decks.get(k);
    if (d?.swapped) return; // its length is not the song's
    if (d?.live && !this.state?.current?.live && this.state?.current?.k === k && !d.told) { d.told = true; return this.onMeta(k, null, true); }
    if (d?.duration && this.state?.current?.k === k && !d.told) { d.told = true; this.onMeta(k, d.duration); }
  }

  set(state) {
    this.state = state;
    if (this.swap && this.swap.k !== state.current?.k) this.swap = null;
    const keep = [state.current?.k, state.next?.k];
    for (const k of [...this.decks.keys()]) if (!keep.includes(k)) this.#drop(k);
    if (this.decks.get(state.current?.k)?.failed) this.#drop(state.current.k);
    if (state.current?.stream && !state.loading) this.#load(state.current);
    this.#effects();
    if (state.current) this.#meta(state.current.k);
    this.follow();
  }
  // Brings this device in step: small gaps are closed by playing a touch faster or slower, big ones by a jump.
  follow() {
    const s = this.state, k = s?.current?.k;
    for (const [key, d] of this.decks) if (key !== k && !d.audio.paused) d.audio.pause();
    const d = this.decks.get(k);
    if (!d?.loaded || !this.ctx) return;
    if (d.live && !s.current.live) return; // the room is about to say so too
    const { audio } = d;
    audio.preservesPitch = this.keepPitch === true;
    if (s.paused || this.ctx.state !== 'running') {
      if (!s.paused && this.ran) this.unlock(); // the device took the sound away, for a call or in the background: get it back, or ask for a click
      if (!audio.paused) audio.pause();
      if (!s.current.live && Math.abs(audio.currentTime - s.pos) > 0.3 && s.paused) audio.currentTime = s.pos;
      return;
    }
    const wait = s.at - this.now();
    if (wait > 20) { // everyone starts at the same moment
      if (!s.current.live && Math.abs(audio.currentTime - s.pos) > 0.05) audio.currentTime = s.pos;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.follow(), wait);
      return;
    }
    const want = this.position();
    let rate = s.tempo;
    if (!s.current.live) {
      if (d.duration && want >= d.duration - 0.05) return; // over: the room moves on by itself
      const gap = want - audio.currentTime;
      if (Math.abs(gap) > SEEK_AT && Date.now() - (d.jumped ?? 0) > SEEK_EVERY) { audio.currentTime = want; d.jumped = Date.now(); }
      else if (Math.abs(gap) > NUDGE_AT) rate *= 1 + Math.max(-0.02, Math.min(0.02, gap / 5));
    }
    rate = Math.min(16, Math.max(0.0625, rate));
    if (Math.abs(audio.playbackRate - rate) > 1e-4) audio.playbackRate = rate;
    if (audio.paused) audio.play().catch((e) => { if (e.name === 'NotAllowedError') this.onBlocked(true); });
    // The next song loads once this one is safely ahead.
    if (s.next?.stream && !this.decks.has(s.next.k) && audio.readyState >= 3) this.#load(s.next);
  }
  // For tests and /debug: what this device is really doing.
  report() { const d = this.decks.get(this.state?.current?.k); return { ctx: this.ctx?.state, loaded: d?.loaded, paused: d?.audio.paused, time: d?.audio.currentTime, want: this.position(), rate: d?.audio.playbackRate, ratio: this.pitch?.parameters.get('ratio').value, keepPitch: d?.audio.preservesPitch, decks: this.decks.size, level: this.level(), error: d?.audio.error?.message }; }
}
