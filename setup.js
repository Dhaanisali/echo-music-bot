// First-time setup: checks the tools, installs the packages, downloads yt-dlp and saves the bot token.
// Run setup.cmd on Windows, or `node setup.js`. Safe to run again: what is already there is kept.
import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';

const ROOT = import.meta.dirname;
const WIN = process.platform === 'win32';
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
// View Channels, Send Messages, Connect, Speak, Set Voice Channel Status
const PERMISSIONS = '281474979859456';
const stop = (msg) => { console.error(`\n${msg}`); process.exit(1); };

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function downloadYtdlp() {
  const file = path.join(ROOT, 'bin', WIN ? 'yt-dlp.exe' : 'yt-dlp');
  if (existsSync(file)) return console.log('yt-dlp is already here.');
  if (!WIN && process.platform !== 'linux') stop('Setup can download yt-dlp only on Windows and Linux. Put it in the bin folder yourself, then run this again.');
  const name = WIN ? 'yt-dlp.exe' : process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  console.log('Downloading yt-dlp...');
  const [data, sums] = await Promise.all([get(RELEASE + name), get(`${RELEASE}SHA2-256SUMS`)]);
  const want = sums.toString().split('\n').map((l) => l.trim().split(/\s+/)).find(([, n]) => n === name)?.[0];
  if (!want || createHash('sha256').update(data).digest('hex') !== want) throw new Error('the file does not match its checksum');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, data, { mode: 0o755 });
  renameSync(`${file}.part`, file); // a stopped download never looks finished
}

// Asks without showing what is typed: a token on screen ends up in screenshots.
function askHidden(question) {
  process.stdout.write(question);
  const rl = readline.createInterface({ input: process.stdin, output: new Writable({ write(_c, _e, cb) { cb(); } }), terminal: process.stdin.isTTY === true });
  return new Promise((resolve) => {
    let answer = null;
    rl.once('line', (line) => { answer = line.trim(); rl.close(); });
    rl.once('close', () => { process.stdout.write('\n'); resolve(answer); });
  });
}

async function saveToken() {
  const file = path.join(ROOT, '.env');
  if (existsSync(file)) return console.log('.env is already here, so the token was not changed.');
  console.log('\nYour bot token: open https://discord.com/developers/applications, choose your app, then Bot > Reset Token.');
  const token = await askHidden('Paste it here (it stays hidden) and press Enter: ');
  if (!token) stop('No token entered. Run setup again when you have it.');
  if (!/^[\w.-]+$/.test(token)) stop('That is not a bot token. Copy it again and run setup again.');
  const res = await fetch('https://discord.com/api/v10/users/@me', { headers: { authorization: `Bot ${token}` }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 401) stop('Discord does not accept that token. Copy it again and run setup again.');
  if (!res.ok) stop(`Discord could not check the token (HTTP ${res.status}). Try again later.`);
  const bot = await res.json();
  writeFileSync(file, `DISCORD_TOKEN=${token}\n`, { mode: 0o600 });
  console.log(`Saved. Your bot is ${bot.username}.\n\nAdd it to your server with this link:\nhttps://discord.com/oauth2/authorize?client_id=${bot.id}&scope=bot+applications.commands&permissions=${PERMISSIONS}`);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 2)) stop(`Node.js 24.2 or newer is needed. This is ${process.version}. Get it from https://nodejs.org`);
for (const tool of ['ffmpeg', 'ffprobe']) {
  if (spawnSync(tool, ['-version'], { stdio: 'ignore', windowsHide: true }).error) {
    stop(`${tool} was not found. Install ffmpeg, open a new window and run setup again:\n  ${WIN ? 'winget install --id Gyan.FFmpeg --exact' : 'sudo apt install ffmpeg'}`);
  }
}
try {
  console.log('Installing the packages...');
  execSync('npm ci --omit=dev --no-fund --no-audit', { cwd: ROOT, stdio: 'inherit' });
  await downloadYtdlp();
  await saveToken();
} catch (err) {
  stop(`Setup stopped: ${err.message}`);
}
console.log(`\nDone. Start the bot with ${WIN ? 'start.cmd' : 'npm start'}.`);
