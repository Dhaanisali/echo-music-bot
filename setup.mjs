// Sets everything up: deploys the Worker, gives it its secrets, uploads the icons and registers the commands.
// Safe to run again, for example after an update. The secrets go straight to Cloudflare and are never saved here.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMANDS } from './src/commands.js';

const API = 'https://discord.com/api/v10';
const HERE = import.meta.dirname;
const EMBEDDED = 1 << 17;
// View channels, send messages (also in threads), embed links, read history, set the voice channel status.
const PERMISSIONS = (1n << 10n) | (1n << 11n) | (1n << 14n) | (1n << 16n) | (1n << 38n) | (1n << 48n);
const step = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); };
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
  });
}
// Some terminals cannot paste into a hidden prompt: just Enter takes what was copied. Windows only.
async function askKey(question, shape = /^[\x21-\x7e]+$/, none = 'There is no key on your clipboard. Copy it and press Enter.') {
  const typed = await ask(question, { hidden: true });
  if (typed || process.platform !== 'win32') return typed;
  const copied = (spawnSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' }).stdout ?? '').trim();
  const usable = shape.test(copied);
  console.log(usable ? `Took ${copied.length} characters from your clipboard.` : none);
  return usable ? copied : '';
}
function wrangler(args, { input = null, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(HERE, 'node_modules/wrangler/bin/wrangler.js'), ...args], { cwd: HERE, stdio: [input == null ? 'inherit' : 'pipe', 'inherit', 'inherit'], env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', ...env } });
    p.on('error', reject);
    p.on('close', (code) => (code ? reject(new Error(`Wrangler stopped with code ${code}. Its message is above.`)) : resolve()));
    if (input != null) p.stdin.end(input);
  });
}
async function discord(token, method, path, body) {
  for (;;) {
    const res = await fetch(API + path, { method, signal: AbortSignal.timeout(20_000), headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (echo-plus, 1.0)', ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    if (res.status === 429) { await sleep((Number(res.headers.get('retry-after')) || 1) * 1000 + 100); continue; }
    const j = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(res.status === 401 ? 'Discord does not know that bot token.' : `Discord said: ${j?.message ?? res.status}${j?.errors ? ` ${JSON.stringify(j.errors)}` : ''}`), { status: res.status });
    return j;
  }
}

async function main() {
  console.log('\nEcho setup\nYou need a Discord app first. README.md shows how to make one in two minutes.\nWhat you paste stays invisible.');
  let token, app, secret;
  while (!app) {
    token = await askKey('\nBot token (Bot page, "Reset Token"). Copy it, then just press Enter here: ');
    if (!token) continue;
    try { app = await discord(token, 'GET', '/applications/@me'); } catch (e) {
      if (e.status !== 401) throw e;
      console.log(token.split('.').length === 3 ? 'Discord does not know that token. Reset it and paste the new one.' : 'That is not a bot token. It has two dots in it, and comes from the Bot page, not the OAuth2 page.');
    }
  }
  console.log(`Found your app: ${app.name}`);
  for (;;) {
    secret = await askKey('Client secret (OAuth2 page, "Reset Secret"). Copy it, then just press Enter here: ');
    if (!secret) continue;
    const check = await fetch(`${API}/oauth2/token`, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${app.id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials&scope=identify' });
    await check.body?.cancel();
    if (check.ok) break;
    if (![400, 401].includes(check.status)) throw new Error(`Discord answered ${check.status}. Try again in a few minutes.`);
    console.log('That secret does not belong to this app. Copy it from the OAuth2 page.');
  }
  const youtube = await askKey('YouTube API key, for searching by name. Copy it, then just press Enter here (without a copied key, Enter skips): ', /^(AIza|AQ\.)[\w.-]{20,}$/, 'No YouTube key on your clipboard, so this is skipped. One you gave before is kept.');
  if (youtube) {
    const res = await fetch('https://www.googleapis.com/youtube/v3/videos?part=id&id=dQw4w9WgXcQ', { headers: { 'x-goog-api-key': youtube } });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Google did not accept that key: ${j?.error?.message ?? res.status}`);
  }

  step('1 of 4  Putting the Worker on Cloudflare');
  const dir = mkdtempSync(join(tmpdir(), 'echo-plus-'));
  let host;
  try {
    await wrangler(['deploy'], { env: { WRANGLER_OUTPUT_FILE_PATH: join(dir, 'out.ndjson') } });
    const done = readFileSync(join(dir, 'out.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'deploy');
    host = done?.targets?.map((t) => t.replace(/^https?:\/\//, '')).find((t) => t.endsWith('.workers.dev')) ?? done?.targets?.[0]?.replace(/^https?:\/\//, '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (!host) throw new Error('The Worker is deployed but has no address. Turn on its workers.dev address in the Cloudflare dashboard, then run setup again.');

  step('2 of 4  Turning on Activities');
  let flags = app.flags ?? 0;
  while (!(flags & EMBEDDED)) {
    await ask(`Open https://discord.com/developers/applications/${app.id}/embedded/settings and switch on "Enable Activities". Then press Enter here. `);
    flags = (await discord(token, 'GET', '/applications/@me')).flags ?? 0;
    if (!(flags & EMBEDDED)) console.log('Discord says it is still off.');
  }

  step('3 of 4  Icons and commands');
  const icons = {};
  const there = new Map((await discord(token, 'GET', `/applications/${app.id}/emojis`)).items.map((e) => [e.name, e.id]));
  for (const file of readdirSync(join(HERE, 'icons')).filter((f) => f.endsWith('.png'))) {
    const key = file.slice(0, -4), name = `mb_${key.replace(/-/g, '_')}`;
    icons[key] = there.get(name) ?? (await discord(token, 'POST', `/applications/${app.id}/emojis`, { name, image: `data:image/png;base64,${readFileSync(join(HERE, 'icons', file)).toString('base64')}` })).id;
  }
  // The "launch" command belongs to the Activity. Discord refuses a list without it.
  const old = (await discord(token, 'GET', `/applications/${app.id}/commands`)).find((c) => c.type === 4);
  const launch = old ? { id: old.id, name: old.name, description: old.description, type: 4, handler: old.handler, contexts: old.contexts, integration_types: old.integration_types } : { name: 'launch', description: 'Open the player', type: 4, handler: 2, contexts: [0], integration_types: [0] };
  const registered = await discord(token, 'PUT', `/applications/${app.id}/commands`, [...COMMANDS, launch]);
  console.log(`${registered.length} commands registered.`);
  const commands = Object.fromEntries(registered.filter((c) => c.type === 1).map((c) => [c.name, c.id]));
  await wrangler(['secret', 'bulk'], { input: JSON.stringify({ DISCORD_TOKEN: token, DISCORD_CLIENT_SECRET: secret, DISCORD_APP_ID: app.id, DISCORD_PUBLIC_KEY: app.verify_key, META: JSON.stringify({ icons, commands }), ...(youtube && { YOUTUBE_KEY: youtube }) }) });

  step('4 of 4  Connecting Discord to the Worker');
  for (let tries = 1; ; tries++) { // a new Worker needs a moment before its address works everywhere
    try {
      const endpoint = `https://${host}/interactions`;
      await discord(token, 'PATCH', '/applications/@me', { interactions_endpoint_url: endpoint });
      const saved = (await discord(token, 'GET', '/applications/@me')).interactions_endpoint_url; // ask again: only what Discord kept counts
      if (saved !== endpoint) throw new Error(`Discord kept "${saved ?? 'nothing'}" as the address for commands. Open https://discord.com/developers/applications/${app.id}/information and set Interactions Endpoint URL to ${endpoint}`);
      break;
    } catch (e) {
      if (e.status === 401 || tries >= 12) throw new Error(`${e.message}\nThe Worker did not answer Discord in time. Wait a minute and run setup again.`);
      process.stdout.write('.'); await sleep(5_000);
    }
  }
  console.log(`Connected.

\x1b[1mTwo clicks are left. Only you can do them:\x1b[0m
(Reload any Developer Portal page you still have open first. Saving an old one can undo what setup just did.)

  1. https://discord.com/developers/applications/${app.id}/embedded/url-mappings
     Prefix  /     Target  ${host}
  2. https://discord.com/developers/applications/${app.id}/oauth2
     Add the redirect  https://127.0.0.1  and save

Then add it to your server:
  https://discord.com/oauth2/authorize?client_id=${app.id}&scope=bot+applications.commands&permissions=${PERMISSIONS}

Join a voice channel and type /play.`);
}
main().catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
