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
function say(text) {
  const box = $('toasts');
  if (!box.matches(':popover-open')) box.showPopover();
  while (box.children.length > 2) box.firstChild.remove();
  const close = () => { t.remove(); if (!box.children.length && box.matches(':popover-open')) box.hidePopover(); };
  const t = el('div', { className: 'toast' }, el('span', { textContent: text }), el('button', { type: 'button', textContent: 'Close', onclick: close }));
  box.append(t);
  if (document.ariaNotify) document.ariaNotify(text); else $('live').textContent = text;
  const later = () => setTimeout(() => (t.contains(document.activeElement) ? later() : close()), 5_000);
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
async function act(a, args) {
  const res = await ask(a, args);
  if (res.error) tell(res.error); else if (res.ok) tell(res.detail ? `${res.ok}: ${res.detail}` : res.ok);
  return res;
}
function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws?s=${session}`);
  const mine = ws;
  const beat = setInterval(() => { if (mine.readyState === 1) mine.send('ping'); }, 30_000);
  let best = Infinity;
  const clock = () => send({ t: 'clock', sent: Date.now() });
  const clocks = setInterval(clock, 5 * 60_000);
  mine.onopen = () => { retry = 0; clock(); setTimeout(clock, 300); setTimeout(clock, 900); sound.unlock(); };
  mine.onmessage = ({ data }) => {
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
    if (sound.silent === c.k) extra.push('No sound for you yet, trying again…'); else if ($('extra').dataset.waiting) extra.push('Buffering…'); else if (state.loading) extra.push('Finding this song…');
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
  document.querySelector('[data-do=previous]').disabled = !s.canGoBack;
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
  if (shownKey !== c?.k) { shownKey = c?.k; $('extra').dataset.waiting = ''; liked(); about(); if (view === 'lyrics') loadLyrics(); }
  sound.set(s);
}
const barred = (u) => (/ytimg\.com\/.*\/(hq|sd|0)/.test(u ?? '') ? 'bars' : '');
function drawArt(c) {
  const src = picture(c?.artwork);
  if (src === shownArt) return;
  shownArt = src;
  const img = $('art');
  img.hidden = !src; $('no-art').hidden = Boolean(src);
  if (!src) return img.removeAttribute('src');
  img.onload = () => { const accent = accentOf(img); if (accent != null && state.current?.accent == null) send({ t: 'meta', k: state.current?.k, accent }); };
  img.onerror = () => { img.hidden = true; $('no-art').hidden = false; };
  img.className = barred(c.artwork);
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
const small = (label, name, onclick) => el('button', { type: 'button', className: 'icon', ariaLabel: label, title: { play: 'Play', up: 'Move to the top', remove: 'Remove', add: 'Add' }[name], onclick }, icon(name));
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
  const res = await act('add', args);
  if (!res.wrong) return res;
  $('toasts').lastElementChild?.insertBefore(el('button', { type: 'button', textContent: 'Wrong song?', onclick: () => versions([res.first.artist, res.first.title].filter(Boolean).join(' ')) }), $('toasts').lastElementChild.lastElementChild);
  return res;
}
async function versions(query) {
  open('search');
  $('results').replaceChildren(el('li', { className: 'empty', textContent: 'Searching…' }));
  const res = await ask('search', { query });
  if (res.error || !res.tracks?.length) return $('results').replaceChildren(el('li', { className: 'empty', textContent: res.error ?? 'No results found.' }));
  $('results').replaceChildren(...res.tracks.map((t) => el('li', { className: 'row' }, thumb(t), el('div', {}, el('p', { textContent: t.title, title: t.title }), el('p', { textContent: [t.artist, long(t)].filter(Boolean).join(' · ') })), el('div', { className: 'acts' }, small(`Add ${t.title}`, 'add', () => act('add', { tracks: [t] }))))));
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
  else if (b.dataset.do === 'like') act('like').then((res) => { if (res.ok) b.setAttribute('aria-pressed', String(res.liked)); });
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
$('add').onsubmit = async (ev) => {
  ev.preventDefault();
  const query = $('query').value.trim();
  if (!query) return $('query').focus();
  const go = ev.submitter ?? $('add').querySelector('button');
  go.disabled = true; go.textContent = 'Adding…';
  const res = await add({ query });
  go.disabled = false; go.textContent = 'Add';
  if (!res.error) { $('query').value = ''; if (view !== 'queue') open('queue'); }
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

let tick = 0;
(function draw() {
  requestAnimationFrame(draw);
  if (tick++ % 12 || !state?.current) return;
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
