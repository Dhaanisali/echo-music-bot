// yt-dlp + ffmpeg pipeline. No Discord imports, so it can be tested alone.
// A source runs yt-dlp once and keeps the bytes. An encoder is one ffmpeg fed from the first byte, so a seek or
// an effect change restarts ffmpeg on the same bytes and does not ask YouTube again.
import { spawnSync } from 'node:child_process';
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnOff } from './proc.js';

export const YTDLP = path.join(import.meta.dirname, 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const COMMON = ['--ignore-config', '--js-runtimes', `node:${process.execPath}`, '--no-playlist'];
export const CAP_BYTES = 150 * 1024 * 1024; // about 150 minutes of audio
const READY_BYTES = 4096; // ffmpeg writes the Ogg headers first, so a few bytes are not audio yet
const WORK_PREFIX = 'musicbot-';
const live = new Set();   // children we spawned and have not seen close
const killing = new WeakSet();
const workDirs = new Set();

// Async: runs while audio plays in every other guild. The sync version is only for the exit hook.
function killTree(child) {
  if (killing.has(child) || child.exitCode !== null || child.signalCode !== null) return;
  killing.add(child);
  const kill = () => {
    if (process.platform === 'win32') spawnOff('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  };
  if (child.pid) kill(); else child.once('spawn', kill); // still starting
}

// yt-dlp is a PyInstaller onefile: killing only the parent can orphan the python child. Each child on Linux leads its
// own process group (proc.js), so the negative pid kills the whole group. taskkill /T walks the tree on Windows.
process.on('exit', () => {
  for (const c of live) {
    if (!c.pid || c.exitCode !== null || c.signalCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else try { process.kill(-c.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  for (const dir of workDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort at exit */ } }
});

export function spawnTracked(cmd, args, opts) {
  const child = spawnOff(cmd, args, opts);
  live.add(child);
  child.on('close', () => live.delete(child));
  return child;
}

// Each yt-dlp audio run gets its own directory, so the --FragN files it leaves behind are ours to delete.
async function removeWorkDir(dir) {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  workDirs.delete(dir);
}

// yt-dlp needs about 2 s to start before it does anything, so the running bot keeps one of each kind started and waiting
// for its link on stdin. Tests and short scripts do not call keepWarm() and start each one on demand.
const LOOKUP = ['--flat-playlist', '--dump-single-json', '-I', '1:101'];
// Opus in WebM first: it plays without ffmpeg.
const AUDIO = ['-f', 'bestaudio[acodec=opus][ext=webm]/bestaudio/best', '--print-to-file', 'before_dl:MBINFO %(extractor_key)s %(id)s %(title)s', 'info.txt', '-o', '-'];
const KINDS = {
  lookup: LOOKUP,
  mix: ['--yes-playlist', ...LOOKUP],
  audio: AUDIO,
  // Starts in about 3 s instead of 9, but YouTube refuses it for about half of the songs. Only used next to 'audio'.
  fast: [...AUDIO, '--extractor-args', 'youtube:player_client=visionos'],
};
const waiting = new Map(); // kind -> run that has no link yet
let warm = false;
function startYtdlp(kind, target = null) {
  // yt-dlp unpacks its bundle (29 MB on Windows) into its temp folder and leaves it there when stopped early, so it gets a folder we delete.
  const dir = mkdtempSync(path.join(os.tmpdir(), WORK_PREFIX));
  workDirs.add(dir);
  const child = spawnTracked(YTDLP, [...COMMON, ...KINDS[kind], ...(target ? ['--', target] : ['-a', '-'])], { cwd: dir, tmp: dir });
  const run = { child, dir, err: '', closed: new Promise((resolve) => child.once('close', resolve)) };
  child.on('error', () => {}); // 'close' follows
  child.stderr.on('data', (d) => { run.err = (run.err + d).slice(-2000); });
  run.closed.then(() => removeWorkDir(dir));
  return run;
}
function refill(kind) {
  if (warm && !waiting.has(kind)) waiting.set(kind, startYtdlp(kind));
}
// Pure: yt-dlp reads stdin in the Windows code page and cuts a line at " #", so only plain text can go that way.
export const plainLine = (s) => /^[\x20-\x7e]+$/.test(s) && !/\s#/.test(s);
function ytdlp(kind, target) {
  const spare = plainLine(target) ? waiting.get(kind) : null;
  if (!spare) return startYtdlp(kind, target);
  waiting.delete(kind);
  setTimeout(() => refill(kind), 3_000).unref();
  if (spare.child.exitCode !== null) return startYtdlp(kind, target);
  spare.child.stdin.end(`${target}\n`);
  return spare;
}
export function keepWarm() {
  warm = true;
  for (const kind of ['lookup', 'audio', 'fast']) refill(kind);
}

// At startup: remove musicbot-* directories older than a day (left by killed runs). Never anything else.
export async function sweepWorkDirs(maxAgeMs = 24 * 3600_000) {
  const tmp = os.tmpdir();
  for (const name of await readdir(tmp).catch(() => [])) {
    if (!name.startsWith(WORK_PREFIX)) continue;
    const dir = path.join(tmp, name);
    const st = await stat(dir).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.mtimeMs > maxAgeMs) await removeWorkDir(dir);
  }
}

// Version line of a tool for /debug. Never throws: a missing tool reads as 'not found'.
export function toolVersion(cmd, args) {
  return new Promise((resolve) => {
    const p = spawnTracked(cmd, args);
    let out = '';
    const timer = setTimeout(() => killTree(p), 15_000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => {});
    p.on('close', () => { clearTimeout(timer); resolve(out.split('\n')[0].trim() || 'not found'); });
  });
}

// Metadata lookup: a video, playlist, set or search result as yt-dlp's JSON.
// mix: a YouTube mix link names a video and a list, and here the list is wanted.
export function ytdlpJson(target, { mix = false } = {}) {
  return new Promise((resolve, reject) => {
    const yt = ytdlp(mix ? 'mix' : 'lookup', target).child;
    const out = [];
    let err = '';
    yt.stdout.on('data', (d) => out.push(d));
    yt.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => { killTree(yt); reject(new Error('lookup timed out')); }, 60_000);
    yt.on('error', (e) => { clearTimeout(timer); reject(e); });
    yt.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `yt-dlp exited ${code}`));
      try { resolve(JSON.parse(Buffer.concat(out).toString('utf8'))); } catch { reject(new Error('yt-dlp returned bad JSON')); }
    });
  });
}

// Uploaded files. Only real audio containers are opened: playlist formats could point ffmpeg at other files or hosts.
export const UPLOAD_MAX = 50 * 1024 * 1024;
const SAFE_INPUT = ['-format_whitelist', 'mp3,mov,ogg,wav,flac,matroska,aac,aiff,asf,caf', '-protocol_whitelist', 'file'];
async function download(url, file) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error('that upload is no longer available');
  let n = 0;
  await pipeline(res.body, async function* cap(chunks) {
    for await (const c of chunks) { n += c.length; if (n > UPLOAD_MAX) throw new Error('the file is too big'); yield c; }
  }, createWriteStream(file));
}
// Checks an upload and reads its tags: { duration, title, artist }. Throws when it is not playable audio.
export async function inspectUpload(url) {
  const dir = mkdtempSync(path.join(os.tmpdir(), WORK_PREFIX));
  workDirs.add(dir);
  try {
    const file = path.join(dir, 'upload');
    await download(url, file);
    const out = await new Promise((resolve, reject) => {
      const p = spawnTracked('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'a:0', '-show_entries', 'stream=codec_type:format=duration:format_tags=title,artist', '-of', 'json', file]);
      let s = '';
      const timer = setTimeout(() => killTree(p), 20_000);
      p.stdout.on('data', (d) => { s += d; });
      p.on('error', reject);
      p.on('close', () => { clearTimeout(timer); resolve(s); });
    });
    const j = JSON.parse(out || '{}');
    if (!j.streams?.length) throw new Error('that file has no audio I can play');
    const tag = (k) => Object.entries(j.format?.tags ?? {}).find(([n]) => n.toLowerCase() === k)?.[1] || null;
    return { duration: Math.round(Number(j.format?.duration)) || null, title: tag('title'), artist: tag('artist') };
  } finally {
    await removeWorkDir(dir);
  }
}

// One yt-dlp run for a track. Bytes are kept up to capBytes so encoders can start anywhere. With no known duration,
// or past the cap, the source is not seekable: it keeps only unread bytes and the producer waits for the reader.
// onVideoId gets the YouTube id that yt-dlp actually picked (matters for search targets), onTitle its title. No extra yt-dlp call.
// fast: someone is waiting. Runs both ways of asking YouTube and plays the one that answers first.
// upload: target is a Discord attachment link. It is downloaded and remuxed by ffmpeg instead, so any container streams.
export function createSource(target, { durationSec = null, capBytes = CAP_BYTES, onVideoId = () => {}, onTitle = () => {}, upload = false, fast = false } = {}) {
  const youtube = /^ytsearch1:|^https:\/\/((www|m|music)\.)?(youtube\.com|youtu\.be)\//.test(target);
  const runs = upload ? [] : (fast && youtube ? ['fast', 'audio'] : ['audio']).map((k) => ytdlp(k, target));

  const src = {
    target, durationSec, get pid() { return runs.at(-1)?.child.pid; }, get pids() { return runs.map((r) => r.child.pid).filter(Boolean); }, seekable: durationSec != null, error: null, ended: false, killed: false,
    chunks: [], buffered: 0, readers: new Set(),
    kill() {
      if (src.killed) return;
      src.killed = true; src.ended = true;
      for (const r of runs) killTree(r.child);
      src.chunks = []; src.buffered = 0;
      wake();
    },
    open,
    // The first n bytes, or everything when the source is shorter.
    async head(n) {
      while (!src.ended && src.buffered < n) await changed();
      return Buffer.concat(src.chunks.filter(Boolean)).subarray(0, n);
    },
  };
  // Waiters are woken on every new chunk, on end, and when a reader frees memory.
  let waiters = [];
  const wake = () => { const w = waiters; waiters = []; for (const r of w) r(); };
  const changed = () => new Promise((r) => waiters.push(r));

  // Once not seekable, drop the chunks the reader has consumed.
  function free() {
    if (src.seekable) return;
    let floor = src.readers.size ? Infinity : 0; // no reader yet: keep everything for the first one
    for (const r of src.readers) floor = Math.min(floor, r.i);
    floor = Math.min(floor, src.chunks.length);
    for (let k = src.freed ?? 0; k < floor; k++) {
      if (src.chunks[k]) { src.buffered -= src.chunks[k].length; src.chunks[k] = null; }
    }
    src.freed = Math.max(src.freed ?? 0, floor);
    wake();
  }

  async function* open() {
    const r = { i: 0 };
    src.readers.add(r);
    try {
      for (;;) {
        if (r.i < src.chunks.length) {
          const c = src.chunks[r.i++];
          if (!c) throw new Error('audio was freed before it was read');
          yield c;
          free();
        } else if (src.ended) {
          return;
        } else {
          await changed();
        }
      }
    } finally {
      src.readers.delete(r);
      free();
    }
  }

  (async () => {
    let win = null;
    try {
      if (upload) {
        const dir = mkdtempSync(path.join(os.tmpdir(), WORK_PREFIX));
        workDirs.add(dir);
        try { await download(target, path.join(dir, 'upload')); } catch (e) { await removeWorkDir(dir); throw e; }
        if (src.killed) return void removeWorkDir(dir);
        const child = spawnTracked('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...SAFE_INPUT, '-i', 'upload', '-map', '0:a:0', '-c:a', 'libopus', '-b:a', '160k', '-f', 'webm', 'pipe:1'], { cwd: dir });
        const r = { child, dir: null, err: '', closed: new Promise((resolve) => child.once('close', resolve)) };
        child.on('error', () => {});
        child.stderr.on('data', (d) => { r.err = (r.err + d).slice(-2000); });
        r.closed.then(() => removeWorkDir(dir));
        runs.push(r);
      }
      const started = await Promise.any(runs.map(firstBytes)).catch(() => null);
      win = started?.run ?? runs.at(-1); // all failed: report the ordinary run
      for (const r of runs) if (r !== win) killTree(r.child);
      if (started?.run.dir) readInfo(started.run.dir);
      for await (const chunk of started ? rest(started) : []) {
        if (src.killed) break;
        if (src.seekable && src.buffered + chunk.length > capBytes) src.seekable = false;
        src.chunks.push(chunk);
        src.buffered += chunk.length;
        wake();
        while (!src.seekable && src.buffered > capBytes && !src.killed) await changed();
      }
    } catch (e) {
      if (!src.killed) src.error = e.message;
    }
    const code = await win?.closed;
    if (!src.killed && win && code !== 0) src.error = win.err.trim().split('\n').pop() || `yt-dlp exited ${code}`;
    src.ended = true;
    wake();
  })();

  async function readInfo(dir) {
    const txt = await readFile(path.join(dir, 'info.txt'), 'utf8').catch(() => '');
    const m = txt.match(/MBINFO (\S+) (\S+) (.*)/);
    if (m && m[1].toLowerCase() === 'youtube') onVideoId(m[2]);
    if (m?.[3] && m[3] !== 'NA') onTitle(m[3]);
  }
  return src;
}

async function firstBytes(run) {
  const it = run.child.stdout[Symbol.asyncIterator]();
  const { value, done } = await it.next();
  if (done) throw new Error('no bytes');
  return { run, it, value };
}
async function* rest({ it, value }) {
  yield value;
  yield* { [Symbol.asyncIterator]: () => it };
}

// Pure: stereo Opus in WebM, which Discord can take as it is.
export function isOpusWebm(head) {
  const at = head.indexOf('OpusHead');
  return head.length > 4 && head.readUInt32BE(0) === 0x1a45dfa3 && at > 0 && head[at + 9] === 2;
}

// One ffmpeg from `startSec` (input side: measured to work on piped webm and m4a). `ready` resolves once a few
// bytes of Opus exist, so a seek past the end (headers only) does not count as audio.
// The ffmpeg arguments for one encoder. Only the pipe may be opened: a crafted playlist or media file cannot make
// ffmpeg read files or URLs (the whitelist comes before -i, where it applies to the input).
export function encoderArgs({ startSec = 0, af = '' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (startSec > 0) args.push('-ss', String(startSec));
  args.push('-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-vn');
  if (af) args.push('-af', af);
  args.push('-c:a', 'libopus', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-f', 'ogg', 'pipe:1');
  return args;
}

// From the start with no effects, Opus from YouTube is passed through untouched: no ffmpeg start, no second encoding.
// `type` (a @discordjs/voice StreamType) is final once `ready` resolves.
export function createEncoder(src, { startSec = 0, af = '', readyTimeoutMs = 45_000 } = {}) {
  const out = new PassThrough({ highWaterMark: 256 * 1024 });
  let ff = null, errTail = '', bytes = 0, phase = 'loading';
  let settle;
  const ready = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const enc = { stream: out, ready, kill, type: 'ogg/opus', get pid() { return ff?.pid; } };
  const timer = setTimeout(() => fail('timed out before audio started'), readyTimeoutMs);
  function fail(msg) {
    if (phase === 'loading') { phase = 'failed'; clearTimeout(timer); settle.reject(new Error(msg)); }
    kill();
  }
  function playing() { if (phase === 'loading') { phase = 'playing'; clearTimeout(timer); settle.resolve(); } }

  if (startSec > 0 || af || !src.head) encode();
  else {
    src.head(32 * 1024).then((head) => { // about 2 s of audio
      if (phase !== 'loading') return;
      if (!head.length) return fail(src.error ?? 'no audio produced');
      if (!isOpusWebm(head)) return encode();
      enc.type = 'webm/opus';
      pipeline(src.open(), out).catch(() => {});
      playing();
    }, (e) => fail(e.message));
  }

  function encode() {
    ff = spawnTracked('ffmpeg', encoderArgs({ startSec, af }));
    ff.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    ff.stdout.on('data', (d) => { bytes += d.length; if (bytes >= READY_BYTES) playing(); });
    ff.stdout.pipe(out); // out ends when ffmpeg finishes, so the last seconds play out
    ff.on('error', (e) => fail(e.message));
    ff.on('close', () => {
      if (phase === 'loading') fail(src.error ?? (errTail.trim().split('\n').pop() || 'no audio produced'));
      clearTimeout(timer);
    });
    // Feed from the first byte, then the live remainder, with backpressure. An EPIPE on kill is expected.
    pipeline(src.open(), ff.stdin).catch(() => {});
  }

  let killed = false;
  function kill() {
    if (killed) return;
    killed = true;
    if (phase === 'loading') { phase = 'failed'; settle.reject(new Error('stopped')); }
    clearTimeout(timer);
    if (ff) killTree(ff);
    out.destroy();
  }
  return enc;
}
