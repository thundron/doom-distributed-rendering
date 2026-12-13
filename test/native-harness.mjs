import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const LOG_LIMIT = 16 * 1024;
const liveGroups = new Set();
function killGroups() {
  for (const signalGroup of liveGroups) {
    try { signalGroup('SIGKILL'); } catch { /* best effort on process exit */ }
  }
}
const interrupt = () => process.exit(130);
const terminate = () => process.exit(143);

function ownGroup(signalGroup) {
  if (liveGroups.size === 0) {
    process.on('exit', killGroups);
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
  }
  liveGroups.add(signalGroup);
}

function releaseGroup(signalGroup) {
  liveGroups.delete(signalGroup);
  if (liveGroups.size === 0) {
    process.off('exit', killGroups);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function tail(stream) {
  let buffer = Buffer.alloc(0);
  stream.on('data', chunk => {
    buffer = chunk.length >= LOG_LIMIT
      ? Buffer.from(chunk.subarray(-LOG_LIMIT))
      : Buffer.concat([buffer.subarray(Math.max(0, buffer.length + chunk.length - LOG_LIMIT)), chunk]);
  });
  return () => buffer.toString('utf8');
}

// Our children can spawn renderers of their own. Keep each CLI (and the session
// runner) in a separate POSIX process group so failure cleanup reaps descendants.
export function launch(label, args, options) {
  const child = spawn(process.execPath, args, {
    ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = tail(child.stdout);
  const stderr = tail(child.stderr);
  let outcome;
  const exited = new Promise(resolve => {
    const finish = result => { outcome = result; resolve(result); };
    child.once('error', error => finish({ error: error.message }));
    child.once('exit', (code, signal) => finish({ code, signal }));
  });
  function signalGroup(signal) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH' || (error.code === 'EPERM' && outcome)) return false;
      throw error;
    }
  }
  ownGroup(signalGroup);
  let stopping;
  return {
    label,
    pid: child.pid,
    exited,
    assertRunning() {
      if (outcome) throw new Error(`${label} exited unexpectedly: ${JSON.stringify(outcome)}`);
    },
    diagnostics: () => `${label} (pid ${child.pid ?? 'none'}, ${JSON.stringify(outcome) ?? 'running'})`
      + `\n  stdout (tail):\n${stdout()}\n  stderr (tail):\n${stderr()}`,
    stop() {
      return stopping ??= (async () => {
        // A recovery assertion may have suspended one worker.
        signalGroup('SIGCONT');
        if (signalGroup('SIGTERM')) {
          const until = performance.now() + 750;
          while (signalGroup(0) && performance.now() < until) await sleep(25);
          signalGroup('SIGKILL');
        }
        await within(exited, 2000, `${label} shutdown`);
        releaseGroup(signalGroup);
      })();
    },
  };
}

export async function within(promise, ms, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description} (${ms} ms)`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitFor(description, probe, { ms = 30_000, children = [] } = {}) {
  const until = performance.now() + ms;
  do {
    for (const child of children) child.assertRunning();
    const value = await probe();
    if (value) return value;
    await sleep(25);
  } while (performance.now() < until);
  throw new Error(`Timed out waiting for ${description} (${ms} ms)`);
}

async function tryUdpBind(port) {
  const socket = createSocket('udp4');
  try {
    return await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, '0.0.0.0', () => resolve(socket.address().port));
    });
  } finally {
    await new Promise(resolve => socket.close(resolve));
  }
}

// The bootstrap CLI accepts a port but has no port announcement protocol.
// Let the OS choose, then release immediately before launching the CLI. This
// brief bind handoff is not atomic; process/worker readiness catches collisions.
export const ephemeralUdpPort = () => tryUdpBind(0);

export async function udpPortIsBound(port) {
  try {
    await tryUdpBind(port);
    return false;
  } catch (error) {
    if (error.code === 'EADDRINUSE') return true;
    throw error;
  }
}

export async function workerKey(path) {
  let key;
  try {
    key = (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!/^[\da-f]{64}$/i.test(key)) throw new Error(`Invalid worker public key in ${path}`);
  return key.toLowerCase();
}
