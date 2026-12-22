// Starts programs from a worker thread. On Windows the start itself can block for seconds while the antivirus scans
// the .exe, and on the main thread that would stop the music. One short-lived worker per program.
// Returns what audio.js needs from a ChildProcess: pid, exitCode, stdin, stdout, stderr, 'spawn', 'error', 'close'.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { Worker, parentPort, workerData } from 'node:worker_threads';

const LOCK = new Int32Array(new SharedArrayBuffer(4));
const BUFFER = 512 * 1024; // about 30 s of audio, so a busy moment elsewhere is not heard

if (workerData?.proc) {
  const { cmd, args, cwd, tmp, lock } = workerData.proc;
  // One start at a time. Two at once on Windows inherit each other's pipes, and then neither output ever ends.
  while (Atomics.compareExchange(lock, 0, 0, 1) !== 0) Atomics.wait(lock, 0, 1);
  let child;
  try {
    // detached on Linux: the child leads its own process group, so audio.js can kill the whole tree with one signal.
    child = spawn(cmd, args, { cwd, windowsHide: true, stdio: 'pipe', detached: process.platform !== 'win32', ...(tmp && { env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp } }) });
  } finally {
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  }
  const post = (m, data) => {
    const copy = data && new Uint8Array(data);
    parentPort.postMessage(copy ? { ...m, data: copy } : m, copy ? [copy.buffer] : []);
  };
  child.on('spawn', () => post({ pid: child.pid }));
  child.on('error', (e) => { post({ error: e.message, code: e.code }); if (!child.pid) parentPort.close(); });
  child.stdout.on('data', (d) => post({ from: 'stdout' }, d));
  child.stderr.on('data', (d) => post({ from: 'stderr' }, d));
  child.stdin.on('error', () => {}); // the program ended first; the write callback reports it
  child.on('close', (exit, signal) => { post({ closed: true, exit, signal }); parentPort.close(); });
  parentPort.on('message', (m) => {
    if (m.write) child.stdin.write(m.write, (e) => post({ wrote: true, failed: Boolean(e) }));
    else if (m.end) child.stdin.end();
    else if (m.pause) child.stdout.pause();
    else if (m.resume) child.stdout.resume();
  });
}

// tmp: the program's own temporary folder.
export function spawnOff(cmd, args, { cwd, tmp } = {}) {
  const child = new EventEmitter();
  const worker = new Worker(new URL(import.meta.url), { workerData: { proc: { cmd, args, cwd, tmp, lock: LOCK } } });
  let paused = false, wrote = null;
  const settleWrite = (err) => { const cb = wrote; wrote = null; cb?.(err); };
  child.pid = undefined; child.exitCode = null; child.signalCode = null;
  child.stdout = new Readable({ highWaterMark: BUFFER, read() { if (paused) { paused = false; worker.postMessage({ resume: true }); } } });
  child.stderr = new Readable({ read() {} });
  child.stdin = new Writable({
    write(chunk, _enc, cb) { wrote = cb; const c = new Uint8Array(chunk); worker.postMessage({ write: c }, [c.buffer]); },
    final(cb) { worker.postMessage({ end: true }); cb(); },
    destroy(err, cb) { worker.postMessage({ end: true }); cb(err); },
  });
  child.stdin.on('error', () => {}); // a program that ends early is normal (skip, stop)
  let over = false;
  const finish = (code, signal) => {
    if (over) return;
    over = true;
    child.exitCode = code; child.signalCode = signal;
    if (!child.stdout.destroyed) child.stdout.push(null);
    child.stderr.push(null);
    settleWrite(new Error('the program ended'));
    child.stdin.destroy();
    setImmediate(() => child.emit('close', code, signal));
  };
  const fail = (err) => { if (child.listenerCount('error')) child.emit('error', err); finish(-1, null); };
  worker.on('message', (m) => {
    if (m.pid) { child.pid = m.pid; child.emit('spawn'); }
    else if (m.from === 'stdout') {
      if (!child.stdout.destroyed && !child.stdout.push(Buffer.from(m.data.buffer)) && !paused) { paused = true; worker.postMessage({ pause: true }); }
    } else if (m.from === 'stderr') child.stderr.push(Buffer.from(m.data.buffer));
    else if (m.wrote) settleWrite(m.failed ? new Error('the program ended') : null);
    else if (m.error) fail(Object.assign(new Error(m.error), { code: m.code }));
    else if (m.closed) finish(m.exit, m.signal);
  });
  worker.on('error', fail);
  worker.on('exit', () => finish(-1, null));
  return child;
}
