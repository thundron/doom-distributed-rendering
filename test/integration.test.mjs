import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ephemeralUdpPort, launch, udpPortIsBound, waitFor, within, workerKey } from './native-harness.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const posix = process.platform !== 'win32';
const optIn = process.env.DOOM_INTEGRATION === '1';
const nativeSkip = !optIn ? 'set DOOM_INTEGRATION=1 with native renderer assets' : !posix && 'requires POSIX process groups';

async function nativeAssets() {
  const binary = resolve(process.env.DOOM_ENGINE || join(root, 'build/doom-worker'));
  const wad = resolve(process.env.DOOM_WAD || join(root, 'build/freedoom1.wad'));
  await access(binary, constants.X_OK).catch(error => {
    throw new Error(`Native renderer not executable at ${binary}; build it or set DOOM_ENGINE`, { cause: error });
  });
  await access(wad, constants.R_OK).catch(error => {
    throw new Error(`IWAD not readable at ${wad}; build assets or set DOOM_WAD`, { cause: error });
  });
  return { DOOM_ENGINE: binary, DOOM_WAD: wad };
}

test('native harness helpers handle readiness, bounded logs, timeout and process cleanup', {
  skip: !posix && 'requires POSIX process groups',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'doom-harness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'test.key');
  const key = 'ed'.repeat(32);
  assert.equal(await workerKey(keyFile), null);
  const child = launch('stand-in', ['--input-type=module', '--eval', `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { rename, writeFile } from 'node:fs/promises';
    const [file, key] = process.argv.slice(1);
    process.stdout.write('x'.repeat(128 * 1024) + '<stdout end>');
    process.stderr.write('y'.repeat(128 * 1024) + '<stderr end>');
    const renderer = spawn(process.execPath, ['--eval', \`
      process.once('SIGTERM', () => process.stdout.write('<renderer stopped>', () => process.exit()));
      process.send('ready');
      setInterval(() => {}, 1000);
    \`], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const rendererExited = once(renderer, 'exit');
    process.once('SIGTERM', () => rendererExited.then(() => process.exit()));
    await once(renderer, 'message');
    await writeFile(file + '.tmp', key + '\\n');
    await rename(file + '.tmp', file);
    setInterval(() => {}, 1000);
  `, keyFile, key]);
  t.after(() => child.stop());
  assert.equal(await waitFor('stand-in key', () => workerKey(keyFile), { ms: 5000, children: [child] }), key);
  const diag = await waitFor('both log streams', () => {
    const logs = child.diagnostics();
    return logs.includes('<stdout end>') && logs.includes('<stderr end>') && logs;
  }, { ms: 5000, children: [child] });
  assert.ok(diag.length < 33_500, 'log tails should be bounded to ~32 KiB total');
  await writeFile(keyFile, 'not a key');
  await assert.rejects(workerKey(keyFile), /Invalid worker public key/);
  await assert.rejects(within(child.exited, 25, 'stand-in exit'), /Timed out waiting/);
  process.kill(child.pid, 'SIGSTOP');
  await child.stop();
  await waitFor('descendant SIGTERM log', () => child.diagnostics().includes('<renderer stopped>'), { ms: 1000 });
  assert.throws(() => child.assertRunning(), /exited unexpectedly/);
  await assert.rejects(waitFor('dead child', () => true, { children: [child] }), /exited unexpectedly/);

  const port = await ephemeralUdpPort();
  assert.ok(port > 0);
  const socket = createSocket('udp4');
  try {
    socket.bind(0, '0.0.0.0');
    await once(socket, 'listening');
    assert.equal(await udpPortIsBound(socket.address().port), true);
  } finally {
    await new Promise(resolve => socket.close(resolve));
  }
});

test('native Doom: local/full/split/recovery frame equivalence and warm cutover', {
  skip: nativeSkip,
}, async () => {
  const assets = await nativeAssets();

  const stateDir = await mkdtemp(join(tmpdir(), 'doom-integration-'));
  const children = [];
  const start = (label, script, env, ...args) => {
    const instance = launch(label, [join(root, script), ...args], { cwd: root, env });
    children.push(instance);
    return instance;
  };
  let failure;
  try {
    const port = await ephemeralUdpPort();
    const env = {
      ...process.env, ...assets,
      // Advertise the same loopback address peers bootstrap from (per transport/README.md);
      // an all-interface router advertising a LAN IPv4 causes HOLEPUNCH/PEER_NOT_FOUND.
      STATE_DIR: stateDir, DHT_HOST: '127.0.0.1', DHT_PORT: String(port), DHT_BOOTSTRAP: `127.0.0.1:${port}`,
    };
    const bootstrap = start('private bootstrap', 'transport/bootstrap.mjs', env);
    await waitFor(`private UDP bootstrap on ${env.DHT_BOOTSTRAP}`, () => udpPortIsBound(port), {
      children: [bootstrap],
    });
    const workers = Object.fromEntries(['full', 'left', 'right', 'spare'].map(name => {
      const readyFile = join(stateDir, `${name}.key`);
      return [name, {
        readyFile,
        child: start(name, 'transport/worker.mjs', {
          ...env, ROLE: name === 'spare' ? 'right' : name, READY_FILE: readyFile,
        }),
      }];
    }));
    const keys = await waitFor('all four worker keys', async () => {
      const values = await Promise.all(Object.values(workers).map(worker => workerKey(worker.readyFile)));
      return values.every(Boolean) && values;
    }, { children });
    assert.equal(new Set(keys).size, 4, 'each renderer must have a distinct DHT identity');

    const services = [...children];
    const scenario = start('session scenario', 'test/native-session-runner.mjs', {
      ...env, INTEGRATION_RIGHT_PID: String(workers.right.child.pid),
      INTEGRATION_SPARE_PID: String(workers.spare.child.pid),
    }, '--run-native-session');
    const result = await within(Promise.race([
      scenario.exited,
      ...services.map(async service => {
        await service.exited;
        service.assertRunning();
      }),
    ]), 90_000, 'native rendering scenarios');
    assert.equal(result.code, 0, `session scenario failed: ${JSON.stringify(result)}`);
    for (const service of services) service.assertRunning();
  } catch (error) {
    failure = error;
  } finally {
    // Stop the scenario before its peers so it cannot issue new work during teardown.
    const cleanupErrors = [];
    for (const child of children.toReversed()) {
      try { await child.stop(); } catch (error) { cleanupErrors.push(error); }
    }
    try { await rm(stateDir, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(error); }
    if (failure || cleanupErrors.length) {
      const errors = [...(failure ? [failure] : []), ...cleanupErrors];
      throw new AggregateError(errors, [
        ...errors.map(error => error.stack ?? String(error)),
        ...children.map(child => child.diagnostics()),
      ].join('\n\n'));
    }
  }
});

test('native Doom viewer: WebSocket keydown, keyup, latency and paint acknowledgements', {
  skip: nativeSkip,
}, async t => {
  const assets = await nativeAssets();
  const child = launch('viewer scenario', [join(root, 'test/native-viewer-runner.mjs'), '--run-native-viewer'], {
    cwd: root, env: { ...process.env, ...assets },
  });
  t.after(() => child.stop());
  try {
    const result = await within(child.exited, 30_000, 'viewer WebSocket scenario');
    assert.equal(result.code, 0, `viewer scenario failed: ${JSON.stringify(result)}`);
  } catch (error) {
    throw new Error(`${error.message}\n\n${child.diagnostics()}`, { cause: error });
  }
});
