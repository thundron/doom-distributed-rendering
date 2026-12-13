import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { MAX_PENDING_TICS, TIC_MS, ticsDue } from './controller.mjs';
import { decodeFrame, KEY, PIXELS } from './protocol.mjs';
import { createViewerServer } from './server.mjs';

const options = { timeout: 5000 };
const config = { host: '127.0.0.1', onError: () => {} };

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

function makeFrame(seq, source = 'local') {
  return { seq, indices: Buffer.alloc(PIXELS, seq % 256), palette: Buffer.alloc(768),
    timing: { source, elapsedMs: 6, leftMs: source === 'local' ? null : 2, rightMs: source === 'local' ? null : 6 } };
}

async function start(t, opts) {
  const app = createViewerServer({ ...config, ...opts });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  return `http://127.0.0.1:${app.server.address().port}`;
}

function client(url, origin = url) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/play', { origin });
  const messages = [];
  ws.binaryType = 'arraybuffer';
  ws.on('message', (data, binary) => messages.push(binary ? decodeFrame(data) : JSON.parse(data)));
  return { ws, messages, send: (msg) => ws.send(JSON.stringify(msg)),
    frames: () => messages.filter((msg) => msg.seq),
    closed: once(ws, 'close').then(([code, reason]) => ({ code, reason: reason.toString() })) };
}

async function until(get, msg = 'condition did not become true') {
  for (let i = 0; i < 400; i++) {
    const value = get();
    if (value) return value;
    await setTimeout(5);
  }
  assert.fail(msg);
}

test('absolute 35 Hz deadline arithmetic', () => {
  assert.equal(ticsDue(0, TIC_MS - 0.1, 0), 0);
  assert.equal(ticsDue(0, TIC_MS, 0), 1);
  assert.equal(ticsDue(0, 1000, 32), 3);
  assert.equal(ticsDue(0, 1000, 35), 0);
});

test('serves the static browser UI, requires same origin and reserves one controller while opening', options, async (t) => {
  let opens = 0;
  let closes = 0;
  const gate = deferred();
  t.after(() => gate.resolve());
  const url = await start(t, { mode: 'local', openSession: async () => {
    opens++;
    await gate.promise;
    return { close: async () => { closes++; } };
  } });
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<canvas[^>]*width="320"[^>]*height="200"/);
  assert.equal((await fetch(`${url}/viewer.mjs`)).headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal((await fetch(`${url}/server.mjs`)).status, 404);

  const alien = new WebSocket(url.replace('http:', 'ws:') + '/play', { origin: 'http://example.test' });
  assert.match((await once(alien, 'error'))[0].message, /403/);
  const one = client(url);
  await until(() => one.messages.find((msg) => msg.type === 'status'));
  const two = client(url);
  assert.match((await two.closed).reason, /already connected/);
  one.ws.close();
  await one.closed;
  assert.equal(opens, 1);
  // Reconnect after the old socket closed queues behind its cleanup; no overlap.
  const three = client(url);
  await until(() => three.messages.find((msg) => msg.text === 'Waiting for previous session to close…'));
  assert.equal(opens, 1);
  gate.resolve();
  await until(() => three.messages.find((msg) => msg.type === 'ready'));
  assert.equal(opens, 2);
  assert.equal(closes, 1);
  three.ws.close();
  await three.closed;
  await until(() => closes === 2);
});

test('orders commands, requests warm spare and sends only the newest complete queued frame', options, async (t) => {
  const gate = deferred();
  const commands = [];
  const steps = new Map();
  let source = 'split';
  t.after(() => gate.resolve());
  const url = await start(t, { mode: 'recovery', bootstrap: 'test:49737', stateDir: '/tmp/test',
    openSession: async (opts) => {
      assert.equal(opts.mode, 'recovery');
      assert.equal(opts.bootstrap, 'test:49737');
      assert.equal(opts.stateDir, '/tmp/test');
      await gate.promise;
      return { step(cmd) {
        commands.push(cmd);
        const { promise, resolve } = deferred();
        const current = source;
        steps.set(cmd.seq, () => resolve(makeFrame(cmd.seq, current)));
        return promise;
      }, useSpare() { source = 'spare'; }, close: async () => {} };
    },
  });
  const c = client(url);
  await until(() => c.messages.length);
  c.send({ type: 'input', keys: KEY.forward | KEY.right | KEY.fire | KEY.use });
  c.send({ type: 'input', keys: KEY.forward | KEY.right });
  c.ws.ping();
  await once(c.ws, 'pong'); // input reached the process before the first tic
  gate.resolve();

  await until(() => steps.has(2));
  steps.get(2)();
  await until(() => c.frames().length === 1);
  assert.deepEqual(commands[0], { seq: 1, forward: 50, side: 0, turn: -640, buttons: 3 });
  assert.deepEqual(commands[1], { seq: 2, forward: 50, side: 0, turn: -640, buttons: 0 });
  assert.equal(c.frames()[0].seq, 2);
  c.send({ type: 'input', keys: 0 });
  await until(() => steps.has(4));
  steps.get(3)();
  steps.get(4)();
  await setImmediate();
  assert.deepEqual(c.frames().map((f) => f.seq), [2]);
  c.send({ type: 'painted', seq: 2 });
  await until(() => c.frames().length === 2);
  assert.deepEqual(c.frames().map((f) => f.seq), [2, 4]);
  assert.equal(c.frames()[1].rightMs, 6);

  steps.get(1)(); // late old output cannot replace a newer complete frame
  c.send({ type: 'painted', seq: 4 });
  c.send({ type: 'spare' });
  await until(() => c.messages.find((msg) => msg.type === 'notice'));
  const spareTic = commands.length + 1;
  await until(() => steps.has(spareTic));
  steps.get(spareTic)();
  await until(() => c.frames().length >= 3);
  assert.equal(c.frames()[2].seq, spareTic);
  assert.equal(c.frames()[2].source, 'spare');
  assert.deepEqual(commands.at(-1), { seq: commands.length, forward: 0, side: 0, turn: 0, buttons: 0 });
  assert.deepEqual(commands.map((cmd) => cmd.seq), commands.map((_, i) => i + 1));
});

test('disconnects on excess simulation backlog without issuing or skipping past the bound', options, async (t) => {
  const seqs = [];
  const url = await start(t, { mode: 'local', openSession: async () => ({
    step({ seq }) { seqs.push(seq); return new Promise(() => {}); }, close: async () => {},
  }) });
  const c = client(url);
  const { code, reason } = await c.closed;
  assert.equal(code, 1013);
  assert.match(reason, /Simulation overloaded/);
  assert.ok(seqs.length > 0 && seqs.length <= MAX_PENDING_TICS);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
});

test('disconnects if the only transmitted frame is not painted in time', options, async (t) => {
  const url = await start(t, { mode: 'local', openSession: async () => ({
    step: async ({ seq }) => makeFrame(seq), close: async () => {},
  }) });
  const c = client(url);
  const { code, reason } = await c.closed;
  assert.equal(code, 1013);
  assert.match(reason, /Presentation overloaded/);
  assert.deepEqual(c.frames().map((f) => f.seq), [1]);
});

test('rejects mismatched tic instead of replacing the last complete frame', options, async (t) => {
  const url = await start(t, { mode: 'local', openSession: async () => ({
    step: async ({ seq }) => makeFrame(seq === 1 ? 1 : seq + 1), close: async () => {},
  }) });
  const c = client(url);
  const { code, reason } = await c.closed;
  assert.equal(code, 1011);
  assert.match(reason, /Simulation failed/);
  assert.deepEqual(c.frames().map((f) => f.seq), [1]);
});
