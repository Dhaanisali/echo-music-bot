// The shared sound settings: limits, labels and tempo. The sound itself is made in each player (client/sound.js).
// Values and limits are Echo's (MIT). Percent values use 100 as "normal"; null means off.
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const FX_KEYS = ['volume', 'bassboost', 'trebleboost', 'vocalboost', 'speed', 'pitch', 'nightcore', 'demon', 'eightD', 'tremolo', 'vibrato'];
export const NO_FX = Object.fromEntries(FX_KEYS.map((k) => [k, null]));

export function clean(e = {}) {
  const pct = (v, lo, hi) => (number(v) == null ? null : clamp(Math.round(v), lo, hi));
  const wave = (o) => (number(o?.frequency) != null && number(o?.depth) != null ? { frequency: clamp(o.frequency, 0.1, 20), depth: clamp(o.depth, 0, 1) } : null);
  const nightcore = e.nightcore === true;
  return {
    volume: pct(e.volume, 1, 200), bassboost: pct(e.bassboost, 1, 500), trebleboost: pct(e.trebleboost, 1, 500), vocalboost: pct(e.vocalboost, 1, 500),
    speed: pct(e.speed, 25, 400), pitch: pct(e.pitch, 25, 400), nightcore, demon: e.demon === true && !nightcore,
    eightD: number(e.eightD) == null ? null : clamp(e.eightD, 0.1, 10), tremolo: wave(e.tremolo), vibrato: wave(e.vibrato),
  };
}
// Percent of gain to dB, at most 20 dB either way.
export const gainDb = (pct) => (pct == null ? 0 : clamp(20 * Math.log10(pct / 100), -20, 20));
const both = (e) => (e.nightcore ? 1.25 : e.demon ? 0.8 : 1); // changes tempo and pitch together
// Song seconds per real second. Pitch does not change it.
export const tempoOf = (effects) => { const e = clean(effects); return ((e.speed ?? 100) / 100) * both(e); };
export const pitchOf = (effects) => { const e = clean(effects); return ((e.pitch ?? 100) / 100) * both(e); };

export function describeEffects(effects) {
  const e = clean(effects);
  const out = [];
  for (const [key, name] of [['volume', 'volume'], ['speed', 'speed'], ['pitch', 'pitch'], ['bassboost', 'bass'], ['trebleboost', 'treble'], ['vocalboost', 'vocal']]) {
    if (e[key] != null && e[key] !== 100) out.push(`${name} ${e[key]}%`);
  }
  if (e.nightcore) out.push('nightcore');
  if (e.demon) out.push('demon');
  if (e.eightD != null) out.push(`8D ${e.eightD} Hz`);
  if (e.tremolo) out.push('tremolo');
  if (e.vibrato) out.push('vibrato');
  return out;
}
