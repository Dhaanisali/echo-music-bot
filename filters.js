// Effects -> ffmpeg -af chain, and the tempo factor used for the playback position. Pure: no I/O, no Discord.
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const RATE = 48000;

// Clamps every value in code. Unset or invalid = null (absent). Percent values use 100 as "normal".
export function clean(e = {}) {
  const pct = (v, lo, hi) => (finite(v) == null ? null : clamp(Math.round(v), lo, hi));
  const wave = (o) => (finite(o?.frequency) != null && finite(o?.depth) != null
    ? { frequency: clamp(o.frequency, 0.1, 20), depth: clamp(o.depth, 0, 1) } : null);
  const nightcore = e.nightcore === true;
  return {
    volume: pct(e.volume, 1, 200),
    bassboost: pct(e.bassboost, 1, 500),
    trebleboost: pct(e.trebleboost, 1, 500),
    vocalboost: pct(e.vocalboost, 1, 500),
    speed: pct(e.speed, 25, 400),
    pitch: pct(e.pitch, 25, 400),
    nightcore,
    demon: e.demon === true && !nightcore, // exclusive with nightcore
    eightD: finite(e.eightD) == null ? null : clamp(e.eightD, 0.1, 10),
    tremolo: wave(e.tremolo),
    vibrato: wave(e.vibrato),
  };
}

// Percent of gain to dB, capped at 20 dB either way.
const db = (pct) => clamp(20 * Math.log10(pct / 100), -20, 20);

// atempo only takes 0.5 to 2 per instance, so chain it for 0.25 to 4.
export function atempoChain(factor) {
  const out = [];
  let f = factor;
  while (f > 2 + 1e-9) { out.push('atempo=2'); f /= 2; }
  while (f < 0.5 - 1e-9) { out.push('atempo=0.5'); f /= 0.5; }
  if (Math.abs(f - 1) > 1e-6) out.push(`atempo=${+f.toFixed(6)}`);
  return out;
}

// Song seconds per output second. Speed and the nightcore/demon rates change the tempo; pitch does not.
export function tempoOf(effects) {
  const e = clean(effects);
  const base = (e.speed ?? 100) / 100;
  if (e.nightcore) return base * 1.25;
  if (e.demon) return base * 0.8;
  return base;
}

// Order is fixed: volume, bass, treble, vocal, speed, pitch, nightcore/demon, 8D, tremolo, vibrato, limiter.
// Empty string means no -af at all.
export function filterChain(effects) {
  const e = clean(effects);
  const f = [];
  let raised = false;
  if (e.volume != null && e.volume !== 100) { f.push(`volume=${(e.volume / 100).toFixed(3)}`); raised ||= e.volume > 100; }
  for (const [pct, part] of [[e.bassboost, (g) => `bass=g=${g}`], [e.trebleboost, (g) => `treble=g=${g}`],
    [e.vocalboost, (g) => `equalizer=f=2000:width_type=h:width=2000:g=${g}`]]) {
    if (pct == null || pct === 100) continue;
    const gain = db(pct);
    f.push(part(gain.toFixed(2)));
    raised ||= gain > 0;
  }
  if (e.speed != null && e.speed !== 100) f.push(...atempoChain(e.speed / 100));
  if (e.pitch != null && e.pitch !== 100) f.push(`rubberband=pitch=${(e.pitch / 100).toFixed(4)}`);
  // Changing the sample rate tag needs a resample before and after, or 44.1 kHz input gets the wrong tempo.
  if (e.nightcore) f.push(`aresample=${RATE},asetrate=${RATE * 1.25},aresample=${RATE}`);
  if (e.demon) f.push(`aresample=${RATE},asetrate=${RATE * 0.8},aresample=${RATE}`);
  if (e.eightD != null) f.push(`aformat=channel_layouts=stereo,apulsator=hz=${e.eightD.toFixed(2)}`);
  if (e.tremolo) f.push(`tremolo=f=${e.tremolo.frequency.toFixed(2)}:d=${e.tremolo.depth.toFixed(2)}`);
  if (e.vibrato) f.push(`vibrato=f=${e.vibrato.frequency.toFixed(2)}:d=${e.vibrato.depth.toFixed(2)}`);
  if (raised) f.push('alimiter=level=disabled'); // a raised gain must not clip
  return f.join(',');
}

// Short labels for the card's small line. Empty when nothing is changed.
export function describeEffects(effects) {
  const e = clean(effects);
  const out = [];
  if (e.volume != null && e.volume !== 100) out.push(`volume ${e.volume}%`);
  if (e.nightcore) out.push('nightcore');
  if (e.demon) out.push('demon');
  if (e.speed != null && e.speed !== 100) out.push(`speed ${e.speed}%`);
  if (e.pitch != null && e.pitch !== 100) out.push(`pitch ${e.pitch}%`);
  if (e.bassboost != null && e.bassboost !== 100) out.push(`bass ${e.bassboost}%`);
  if (e.trebleboost != null && e.trebleboost !== 100) out.push(`treble ${e.trebleboost}%`);
  if (e.vocalboost != null && e.vocalboost !== 100) out.push(`vocal ${e.vocalboost}%`);
  if (e.eightD != null) out.push(`8D ${e.eightD} Hz`);
  if (e.tremolo) out.push('tremolo');
  if (e.vibrato) out.push('vibrato');
  return out;
}
