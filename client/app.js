// The player's screen. The room decides everything; this shows it and sends what people press.
import { DiscordSDK } from '@discord/embedded-app-sdk';
import { Sound } from './sound.js';
import { accentOf } from './accent.js';
import { clean, describeEffects } from '../src/effects.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const fmt = (sec) => { if (sec == null) return '–:––'; const s = Math.max(0, Math.floor(sec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };
const long = (t) => (t.live ? 'live' : t.duration == null ? null : fmt(t.duration)); // unknown lengths are left out
const picture = (u) => (u ? `/api/art?u=${encodeURIComponent(u)}` : null);

let sdk = null, ws = null, me = null, state = null, queue = [], session = null, retry = 0, dragging = false, view = 'queue';
let toldOf = null; // the song this person was told about, once
const waiting = new Map(); // message number -> resolve
let number = 0;

// ---- messages
const speak = (text) => { if (document.ariaNotify) document.ariaNotify(text); else $('live').textContent = text; }; // for screen readers
// One at a time: a newer message replaces the older. action: a button beside it, { label, go }.
function say(text, action = null) {
  const box = $('toasts');
  if (!box.matches(':popover-open')) box.showPopover();
  const close = () => { t.remove(); if (!box.children.length && box.matches(':popover-open')) box.hidePopover(); };
  const x = small('Close', 'remove', close);
  const t = el('div', { className: 'toast' }, el('span', { textContent: text }), ...(action ? [el('button', { type: 'button', textContent: action.label, onclick: () => { close(); action.go(); } })] : []), x);
  box.replaceChildren(t);
  speak(text);
  const later = () => setTimeout(() => (t.matches(':hover, :focus-within') ? later() : t.isConnected && close()), action ? 12_000 : 5_000);
  later();
}
const status = () => (document.querySelector('dialog[open] .status'));
const tell = (text) => { const s = status(); if (s) s.textContent = text; else say(text); }; // a toast cannot be reached behind an open dialog
function gate(text, { go = null, label = 'Start listening' } = {}) {
  $('gate').hidden = text == null;
  if (text == null) return;
  $('gate-text').textContent = text;
  $('gate-go').hidden = !go;
  $('gate-go').textContent = label;
  $('gate-go').onclick = go;
}

// ---- the room
const sound = new Sound({
  onBlocked: (blocked) => { if (blocked && state) gate('Your browser needs one click before it can play sound.', { go: () => sound.unlock() }); else if (!blocked && ws?.readyState === 1) gate(null); },
  onFault: (k, message) => { send({ t: 'fault', k, message }); about(); },
  onMeta: (k, duration, live) => send({ t: 'meta', k, duration, live }),
  onWaiting: (on) => { $('extra').dataset.waiting = on ? '1' : ''; about(); },
});
const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
function ask(a, args = {}) {
  if (ws?.readyState !== 1) return Promise.resolve({ error: 'Not connected. One moment…' });
  const n = ++number;
  return new Promise((resolve) => { waiting.set(n, resolve); send({ t: 'do', a, args, n }); setTimeout(() => { if (waiting.delete(n)) resolve({ error: 'No answer. Please try again.' }); }, 40_000); });
}
const SEEN = new Set(['toggle', 'seek', 'loop', 'like', 'replay', 'previous', 'stop', 'skip']); // the player itself shows these
async function act(a, args) {
  const res = await ask(a, args);
  if (res.error) tell(res.error); else if (SEEN.has(a) && !res.vote) speak(res.ok); else if (res.ok) tell(res.detail ? `${res.ok}: ${res.detail}` : res.ok);
  return res;
}
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws?s=${session}`);
  const mine = ws;
  let best = Infinity, heard = Date.now();
  const beat = setInterval(() => {
    if (mine.readyState !== 1) return;
    if (Date.now() - heard > 100_000) return mine.close(); // the line is dead without saying so: connect again
    mine.send('ping');
  }, 30_000);
  const clock = () => send({ t: 'clock', sent: Date.now() });
  const clocks = setInterval(clock, 5 * 60_000);
  mine.onopen = () => { retry = 0; clock(); setTimeout(clock, 300); setTimeout(clock, 900); sound.unlock(); };
  mine.onmessage = ({ data }) => {
    heard = Date.now();
    if (data === 'pong') return;
    const m = JSON.parse(data);
    if (m.t === 'hello') { me = m.you; $('manage').hidden = !me.manage; }
    else if (m.t === 'clock') { const trip = Date.now() - m.sent; if (trip <= best + 20) { best = Math.min(best, trip); sound.offset = m.now + trip / 2 - Date.now(); } }
    else if (m.t === 'state') { if (best === Infinity) sound.offset = m.now - Date.now(); if (m.queue) queue = m.queue; show(m); }
    else if (m.t === 'note') say(m.text);
    else if (m.t === 'instead') { sound.instead(m); if (m.k === state?.current?.k && toldOf !== m.k) { toldOf = m.k; say(m.stream ? 'This song would not load for you, so you hear the SoundCloud version.' : 'This song will not load for you right now, and SoundCloud does not have it. The others may still hear it.'); } }
    else if (m.t === 'done') { waiting.get(m.n)?.(m); waiting.delete(m.n); }
  };
  mine.onclose = () => {
    clearInterval(beat); clearInterval(clocks);
    if (retry >= 6) return gate('The connection was lost.', { label: 'Reconnect', go: () => location.reload() });
    setTimeout(connect, Math.min(1000 * 2 ** retry++, 15_000));
  };
}

// ---- drawing
let shownArt = null, shownKey = null;
function about() {
  const c = state?.current;
  const extra = [];
  if (c) {
    if (state.held) extra.push('On hold. Press play to try again'); else if (sound.silent === c.k) extra.push('No sound for you yet, trying again…'); else if ($('extra').dataset.waiting) extra.push('Buffering…'); else if (state.loading) extra.push('Finding this song…');
    else extra.push(c.requestedBy === 'autoplay' ? 'Picked by autoplay' : `Requested by ${c.requestedBy}`);
    extra.push(...describeEffects(state.effects));
    if (state.vote) extra.push(`Skip vote ${state.vote.counted} of ${state.vote.needed}`);
  }
  $('extra').textContent = extra.join(' · ');
}
function show(s) {
  state = s;
  const c = s.current;
  app.classList.toggle('paused', !c || s.paused);
  app.classList.toggle('empty-room', !c);
  $('toggle').setAttribute('aria-label', !c || s.paused ? 'Play' : 'Pause');
  $('like').disabled = !c;
  if (c?.page) $('title').replaceChildren(el('a', { href: c.page, target: '_blank', rel: 'noopener', textContent: c.title })); else $('title').textContent = c?.title ?? 'Nothing playing';
  $('artist').textContent = c ? c.artist ?? '' : 'Add a song to start listening together.';
  about();
  for (const b of document.querySelectorAll('.stage [data-do]')) b.disabled = !c;
  document.querySelector('.transport [data-do=previous]').disabled = !s.canGoBack;
  $('again').disabled = false; $('again').hidden = Boolean(c) || !s.canGoBack;
  document.querySelector('[data-do=shuffle]').disabled = s.total < 2;
  $('seek').disabled = !c || c.live || !c.duration;
  $('seek').max = Math.floor(c?.duration ?? 100);
  if (!c) { $('seek').value = 0; $('now').textContent = '0:00'; fill($('seek')); }
  $('length').textContent = c ? (c.live ? 'Live' : fmt(c.duration)) : '0:00';
  const loop = { off: 'off', current: 'one song', all: 'all songs' }[s.loop];
  $('loop').setAttribute('aria-label', `Loop: ${loop}`); $('loop').title = `Loop: ${loop}`;
  $('loop').classList.toggle('on', s.loop !== 'off'); $('loop-one').hidden = s.loop !== 'current';
  drawArt(c);
  drawPeople(s.people);
  drawQueue();
  drawSound(s.effects);
  for (const b of document.querySelectorAll('[data-set]')) b.checked = s.settings[b.dataset.set];
  if (shownKey !== c?.k) { if (shownKey && c && !s.paused) blink(); shownKey = c?.k; $('extra').dataset.waiting = ''; liked(); about(); if (view === 'lyrics') loadLyrics(); }
  sound.set(s);
}
const barred = (u) => (/ytimg\.com\/.*\/(hqdefault|sddefault|0)\./.test(u ?? '') ? 'bars' : '');
const sharp = (u) => u?.replace(/(ytimg\.com\/.*\/)hqdefault\./, '$1hq720.'); // the same picture, larger and without bars; some old videos lack it
function drawArt(c) {
  const src = picture(sharp(c?.artwork));
  if (src === shownArt) return;
  shownArt = src;
  const img = $('art');
  img.hidden = !src; $('no-art').hidden = Boolean(src);
  if (!src) return img.removeAttribute('src');
  img.onload = () => { const accent = accentOf(img); if (accent != null && state.current?.accent == null) send({ t: 'meta', k: state.current?.k, accent }); };
  img.onerror = () => {
    const plain = picture(c.artwork);
    if (img.getAttribute('src') !== plain) { img.className = barred(c.artwork); img.src = plain; } else { img.hidden = true; $('no-art').hidden = false; }
  };
  img.className = barred(sharp(c.artwork));
  img.src = src;
}
const initial = (name) => el('span', { ariaLabel: name, textContent: name.slice(0, 1).toUpperCase() });
function drawPeople(people) {
  const room = innerWidth < 480 ? 3 : 6;
  $('people').replaceChildren(...people.slice(0, room).map((p) => el('li', { title: p.name }, p.avatar ? el('img', { src: p.avatar, alt: p.name, onerror() { this.replaceWith(initial(p.name)); } }) : initial(p.name))), ...(people.length > room ? [el('li', { title: people.slice(room).map((p) => p.name).join(', ') }, el('span', { textContent: `+${people.length - room}` }))] : []));
}
// The heart shows whether this song is in your Liked songs.
async function liked() {
  const k = state.current?.k;
  $('like').setAttribute('aria-pressed', 'false');
  if (!k) return;
  const res = await ask('liked');
  if (state.current?.k === k) $('like').setAttribute('aria-pressed', String(res.liked === true));
}
const thumb = (t) => (t.artwork ? el('img', { src: picture(t.artwork), alt: '', loading: 'lazy', className: barred(t.artwork) }) : el('span', { className: 'blank' }, icon('note')));
const icon = (name) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), u = document.createElementNS(s.namespaceURI, 'use'); u.setAttribute('href', `#i-${name}`); s.append(u); return s; };
const small = (label, name, onclick) => el('button', { type: 'button', className: 'icon', ariaLabel: label, title: { play: 'Play', up: 'Move to the top', remove: label === 'Close' ? 'Close' : 'Remove', use: 'Use this one', add: 'Add this one' }[name], onclick }, icon(name));
let drawn = null;
function drawQueue() {
  $('count').textContent = state.total || '';
  $('queue-empty').hidden = queue.length > 0;
  if (drawn === queue) return;
  drawn = queue;
  $('queue').replaceChildren(...queue.map((t, i) => el('li', { className: 'row' }, thumb(t),
    el('div', {}, el('p', { textContent: t.title, title: t.title }), el('p', { textContent: [t.artist, long(t), t.auto ? 'autoplay' : t.requestedBy].filter(Boolean).join(' · ') })),
    el('div', { className: 'acts' }, small(`Play ${t.title} now`, 'play', () => act('skip', { k: t.k })), ...(i ? [small(`Move ${t.title} to the top`, 'up', () => act('move', { k: t.k, to: 1 }))] : []), small(`Remove ${t.title}`, 'remove', () => act('remove', { k: t.k }))))),
    ...(state.total > queue.length ? [el('li', { className: 'empty', textContent: `and ${state.total - queue.length} more` })] : []));
}

// ---- lists and lyrics
function open(name) {
  view = name;
  for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-pressed', String(b.dataset.view === name));
  for (const p of document.querySelectorAll('.pane')) p.hidden = p.dataset.pane !== name;
  if (name === 'lyrics') loadLyrics();
  if (name === 'lists') loadLists();
}
let synced = [];
async function loadLyrics() {
  const box = $('lyrics'), k = state?.current?.k;
  synced = [];
  if (!k) return box.replaceChildren(el('p', { className: 'empty', textContent: 'Lyrics show up here while a song plays.' }));
  if (box.dataset.k === k) { synced = box.synced ?? []; return; }
  box.dataset.k = k; box.synced = [];
  box.replaceChildren(el('p', { textContent: 'Looking for lyrics…' }));
  const res = await ask('lyrics');
  if (box.dataset.k !== k) return;
  if (res.error) { delete box.dataset.k; return box.replaceChildren(el('p', { className: 'empty', textContent: res.error })); } // opening Lyrics again tries again
  const lines = [...(res.lyrics.synced ?? '').matchAll(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/gm)].map((m) => ({ at: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() }));
  if (!lines.length) return box.replaceChildren(el('div', { textContent: res.lyrics.text }), el('p', { className: 'hint', textContent: 'Lyrics from LRCLIB' }));
  box.synced = synced = lines.map((l) => ({ at: l.at, node: el('p', { textContent: l.text || '♪' }) }));
  box.replaceChildren(...synced.map((l) => l.node), el('p', { className: 'hint', textContent: 'Lyrics from LRCLIB' }));
}
function followLyrics(at) {
  if (view !== 'lyrics' || !synced.length) return;
  const i = synced.findLastIndex((l) => l.at <= at + 0.15);
  if (synced.on === i) return;
  synced[synced.on]?.node.classList.remove('on');
  synced.on = i;
  const node = synced[i]?.node;
  if (!node) return;
  node.classList.add('on');
  const pane = node.closest('.pane');
  if (pane.scrollHeight > pane.clientHeight) pane.scrollTo({ top: node.offsetTop - pane.offsetTop - pane.clientHeight / 2, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
async function loadLists() {
  const res = await ask('playlists');
  if (res.error) return tell(res.error);
  $('lists-empty').hidden = res.lists.length > 0;
  $('lists').replaceChildren(...res.lists.map((p) => el('li', { className: 'row' }, el('span', { className: 'blank' }, icon('note')), el('div', {}, el('p', { textContent: p.name }), el('p', { textContent: `${p.n} song${p.n === 1 ? '' : 's'}` })), el('div', { className: 'acts' }, small(`Play ${p.name}`, 'play', () => act('add', { playlist: p.id }).then((r) => r.ok && open('queue')))))));
}
async function add(args) {
  const res = await ask('add', args);
  if (res.error) tell(res.error); else say(res.detail ? `${res.ok}: ${res.detail}` : res.ok, res.wrong ? { label: 'Wrong song?', go: () => versions(res.wrong) } : null);
  return res;
}
let looking = null;
const versions = (id) => choose('Pick the right version', 'use', () => ask('versions', { id }));
// A list of songs to pick one from. find: asks the room for it. picked: runs after a song is added.
async function choose(title, sign, find, picked = null) {
  const id = looking = {};
  $('results-title').textContent = title;
  const note = (textContent) => $('results').replaceChildren(el('li', { className: 'empty', textContent }));
  open('search'); note('Searching…');
  const res = await find();
  if (looking !== id) return;
  if (res.error || !res.tracks?.length) return note(res.error ?? 'No results found.');
  let busy = false;
  const use = async (n) => {
    if (busy) return; // a double click adds the song once
    busy = true;
    const done = await act('add', { pick: { id: res.id, n } });
    busy = false;
    if (done.error || looking !== id) return;
    picked?.(); open('queue');
  };
  $('results').replaceChildren(...res.tracks.map((t, n) => el('li', { className: 'row', onclick: () => use(n) }, thumb(t), el('div', {}, el('p', { textContent: t.title, title: t.title }), el('p', { textContent: [t.artist, long(t)].filter(Boolean).join(' · ') })), el('div', { className: 'acts' }, small(`${sign === 'add' ? 'Add' : 'Use'} ${t.title}`, sign)))));
}

// ---- sound settings
const SLIDERS = [['volume', 'Volume', 1, 200], ['bassboost', 'Bass', 1, 500], ['trebleboost', 'Treble', 1, 500], ['vocalboost', 'Vocals', 1, 500], ['speed', 'Speed', 25, 400], ['pitch', 'Pitch', 25, 400]];
const STARTS = { eightD: 0.15, tremolo: { frequency: 5, depth: 0.6 }, vibrato: { frequency: 5, depth: 0.5 } };
const fill = (r) => r.style.setProperty('--value', `${((r.value - r.min) / (r.max - r.min || 1)) * 100}%`);
$('sliders').append(...SLIDERS.map(([key, label, min, max]) => {
  const out = el('output', { textContent: '100%' });
  const r = el('input', { type: 'range', min, max, value: 100, oninput: () => { out.textContent = `${r.value}%`; fill(r); r.busy = true; }, onchange: async () => { await act('effects', { patch: { [key]: Number(r.value) } }); r.busy = false; drawSound(state.effects); } });
  r.dataset.key = key; r.out = out;
  return el('label', {}, el('span', { textContent: label }), r, out);
}));
function drawSound(effects) {
  const e = clean(effects);
  for (const r of $('sliders').querySelectorAll('input')) { if (r.busy) continue; r.value = e[r.dataset.key] ?? 100; r.out.textContent = `${r.value}%`; fill(r); }
  $('style').value = e.nightcore ? 'nightcore' : e.demon ? 'demon' : '';
  for (const b of document.querySelectorAll('[data-fx]')) b.checked = e[b.dataset.fx] != null;
}

// ---- what people press
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button, a');
  if (!b) return;
  if (b.matches('h1 a') && sdk) { ev.preventDefault(); sdk.commands.openExternalLink({ url: b.href }).catch(() => {}); }
  else if (b.dataset.do === 'like') act('like').then((res) => { if (res.ok) { b.setAttribute('aria-pressed', String(res.liked)); if (res.liked) hearts(b); } });
  else if (b.dataset.do) act(b.dataset.do);
  else if (b.closest('nav')) open(b.dataset.view);
});
const effect = (patch) => act('effects', { patch }).then(() => drawSound(state?.effects)); // a refused change goes back to how it was
$('style').onchange = () => effect({ nightcore: $('style').value === 'nightcore', demon: $('style').value === 'demon' });
for (const b of document.querySelectorAll('[data-fx]')) b.onchange = () => effect({ [b.dataset.fx]: b.checked ? STARTS[b.dataset.fx] : null });
$('open-sound').onclick = () => { $('sound-status').textContent = ''; $('sound').showModal(); };
$('open-settings').onclick = () => { $('settings-status').textContent = ''; $('settings').showModal(); };
$('sound-reset').onclick = () => act('effects', { reset: true });
$('close-search').onclick = () => open('queue');
for (const b of document.querySelectorAll('[data-set]')) b.onchange = () => act('settings', { [b.dataset.set]: b.checked }).then((r) => { if (r.error) b.checked = !b.checked; });
const isLink = (text) => /^https?:\/\//i.test(text.trim());
const label = () => { $('go').textContent = isLink($('query').value) ? 'Add' : 'Search'; };
$('query').oninput = label;
$('add').onsubmit = async (ev) => {
  ev.preventDefault();
  const query = $('query').value.trim();
  if (!query) return $('query').focus();
  const go = $('go'), clear = () => { if ($('query').value.trim() === query) $('query').value = ''; label(); };
  go.disabled = true;
  // Many songs share a name, so a typed name shows what was found. A link is already one exact song.
  if (!isLink(query)) await choose('Pick a song', 'add', () => ask('search', { query }), clear);
  else {
    go.textContent = 'Adding…';
    const res = await add({ query });
    if (!res.error) { clear(); if (view !== 'queue') open('queue'); }
  }
  go.disabled = false; label();
};
$('save').onsubmit = async (ev) => { ev.preventDefault(); const res = await act('save', { name: $('save-name').value }); if (!res.error) { $('save-name').value = ''; loadLists(); } };
$('seek').oninput = () => { dragging = true; $('now').textContent = fmt(Number($('seek').value)); fill($('seek')); };
$('seek').onchange = async () => { await act('seek', { sec: Number($('seek').value) }); dragging = false; };
$('theme').value = document.documentElement.dataset.theme;
$('theme').onchange = () => { const t = document.documentElement.dataset.theme = $('theme').value; try { localStorage.setItem('theme', t); } catch { /* not allowed here */ } };
const loud = () => { const v = Number($('mine').value); fill($('mine')); sound.setMine((v / 100) ** 2); try { localStorage.setItem('volume', v); } catch { /* not allowed here */ } };
try { $('mine').value = localStorage.getItem('volume') ?? 80; } catch { /* not allowed here */ }
$('mine').oninput = loud; loud();
$('sound').addEventListener('close', () => { for (const r of $('sliders').querySelectorAll('input')) r.busy = false; });

// ---- the cat: ears and headphones move with the bass, the cable carries the sound up to the star
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const cat = $('cat'), cable = $('seek').parentElement;
const play = (node, name) => { node.classList.remove(name); void node.getBoundingClientRect(); node.classList.add(name); };
const blink = () => play(cat, 'blink');
cat.addEventListener('animationend', (ev) => { if (ev.animationName === 'blink') cat.classList.remove('blink'); if (ev.animationName === 'twitch') cat.classList.remove('pet'); });
function hearts(from) {
  if (calm.matches) return;
  const b = from.getBoundingClientRect();
  for (let i = 0; i < 6; i++) {
    const h = el('i', { className: 'heart', ariaHidden: 'true' }, icon('heart'));
    h.style.cssText = `left:${b.left + b.width / 2}px;top:${b.top + b.height / 3}px;--x:${(i - 2.5) * 16 + Math.random() * 10}px;--y:${-50 - Math.random() * 50}px;animation-delay:${i * 40}ms`;
    h.onanimationend = () => h.remove();
    document.body.append(h);
  }
}
for (const ear of cat.querySelectorAll('.ear')) {
  ear.onpointerenter = () => play(cat, 'pet');
  ear.onclick = () => { play(cat, 'pet'); hearts(ear); };
}
cat.querySelector('.art').onclick = () => { if (state?.current) act('toggle'); }; // a larger target for the Play button
addEventListener('pointermove', (ev) => { if (!calm.matches) cat.style.setProperty('--look', ((ev.clientX / innerWidth) * 2 - 1).toFixed(2)); }, { passive: true });
let beat = 0, swing = 0, average = 0;
function drawCat(now) {
  const playing = state?.current && !state.paused && !calm.matches;
  const level = playing ? sound.level() : 0;
  average += (level - average) * 0.02;
  const hit = Math.min(1, Math.max(0, level - average) * 5); // how far this moment stands out from the last seconds
  beat = Math.max(hit, beat * 0.88);
  swing += ((playing ? 2.5 + level * 3 + beat * 5 : calm.matches && !state?.paused ? 3 : 0) - swing) * 0.12;
  cat.style.setProperty('--beat', beat.toFixed(3));
  const w = cable.clientWidth, y = 38, from = 44, end = w - 11;
  if (w < 60) return;
  const seek = $('seek'), max = Number(seek.max) || 1;
  const at = dragging ? Number(seek.value) : state?.current ? Math.min(sound.position(), max) : 0;
  const x = seek.disabled ? end : from + (end - from) * (at / max);
  let d = `M13 0V20Q13 ${y} 31 ${y}H${from}`;
  for (let i = from + 3; i < x; i += 3) d += `L${i} ${(y + Math.sin(i / 8 - now / 160) * swing * Math.min(1, (i - from) / 40, (x - i) / 24)).toFixed(1)}`;
  $('cable-played').setAttribute('d', `${d}L${x.toFixed(1)} ${y}`);
  $('cable-rest').setAttribute('d', `M${x.toFixed(1)} ${y}H${w - 2}`);
  $('star').style.transform = `translate(${x - 12}px, ${y - 12}px) rotate(${(x * 2).toFixed(1)}deg)`;
}

let told = -1e9; // when the clock was last written
(function draw(now = 0) {
  requestAnimationFrame(draw);
  if (state?.current) drawCat(now);
  if (now - told < 200 || !state?.current) return;
  told = now;
  const at = Math.min(sound.position(), state.current.duration ?? Infinity);
  if (!dragging) { $('now').textContent = fmt(at); $('seek').value = at; $('seek').setAttribute('aria-valuetext', `${fmt(at)} of ${fmt(state.current.duration)}`); fill($('seek')); }
  followLyrics(at);
})();

// ---- start
async function start() {
  const config = await (await fetch('/api/config')).json();
  document.title = config.name;
  const params = new URLSearchParams(location.search);
  if (params.has('frame_id')) {
    sdk = new DiscordSDK(config.appId);
    await sdk.ready();
    const { code } = await sdk.commands.authorize({ client_id: config.appId, response_type: 'code', state: '', prompt: 'none', scope: ['identify'] });
    const res = await fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, instanceId: sdk.instanceId }) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    session = j.session;
    await sdk.commands.authenticate({ access_token: j.access_token });
  } else if (['localhost', '127.0.0.1'].includes(location.hostname)) {
    const j = await (await fetch(`/api/dev-session?${params}`)).json();
    if (j.error) throw new Error('Start it with "npm run try" to use the player outside Discord.');
    session = j.session;
    window.echo = { sound, act, get state() { return state; } }; // for trying things in the console
  } else return gate('This player lives inside Discord. Type /play in your server to open it.');
  connect();
}
start().catch((e) => gate(e.message || 'Could not connect.', { label: 'Try again', go: () => location.reload() }));
