import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { TIC_MS } from './controller.mjs';
import {
  clampLook, command, decodeFrame, KEY, LOOK_LIMIT, LOOK_SCALE, PIXELS, parseClientMessage, validLook,
} from './protocol.mjs';
import { createViewerServer } from './server.mjs';

const options = { timeout: 5000 };
const config = { host: '127.0.0.1', onError: () => {} };

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

function makeFrame(seq) {
  return { seq, indices: Buffer.alloc(PIXELS, seq % 256), palette: Buffer.alloc(768),
    timing: { source: 'local', elapsedMs: 6, leftMs: null, rightMs: null } };
}

function busy(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end);
}

async function until(get, msg = 'condition did not become true') {
  for (let i = 0; i < 400; i++) {
    const value = get();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(msg);
}

async function start(t, opts) {
  const app = createViewerServer({ ...config, ...opts });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  return `http://127.0.0.1:${app.server.address().port}`;
}

// Acknowledges every binary frame like the browser, so flow control never times out.
function connect(url) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/play', { origin: url });
  const messages = [];
  ws.binaryType = 'arraybuffer';
  ws.on('message', (data, binary) => {
    if (binary) {
      const frame = decodeFrame(data);
      messages.push(frame);
      ws.send(JSON.stringify({ type: 'painted', seq: frame.seq }));
    } else {
      messages.push(JSON.parse(data));
    }
  });
  const closed = once(ws, 'close').then(([code, reason]) => ({ code, reason: reason.toString() }));
  return { ws, messages, closed, send: (msg) => ws.send(JSON.stringify(msg)) };
}

async function roundTrip(ws) {
  ws.ping();
  await once(ws, 'pong');
}

// Queues client messages while the session is still opening, so every message is
// processed before the first tic. Returns the commands the fake session received.
async function run(t, { before, count, busyFirstMs = 0 }) {
  const gate = deferred();
  const tics = [];
  t.after(() => gate.resolve());
  const url = await start(t, { mode: 'local', openSession: async () => {
    await gate.promise;
    return { step(cmd) {
      tics.push({ cmd: { ...cmd }, at: performance.now() });
      if (busyFirstMs && tics.length === 1) busy(busyFirstMs);
      return Promise.resolve(makeFrame(cmd.seq));
    }, close: async () => {} };
  } });
  const c = connect(url);
  await once(c.ws, 'open');
  await until(() => c.messages.length, 'controller never reported status');
  before(c);
  await roundTrip(c.ws);
  gate.resolve();
  await until(() => tics.length >= count, `expected ${count} tics, got ${tics.length}`);
  c.ws.close();
  await c.closed;
  const commands = tics.map((tic) => tic.cmd);
  commands.times = tics.map((tic) => tic.at); // issue timestamps, parallel to commands
  return commands;
}

test('look is validated and clamped in the protocol', () => {
  for (const dx of [-LOOK_LIMIT, -1, 0, 1, LOOK_LIMIT]) assert.equal(validLook(dx), true, `dx ${dx}`);
  for (const dx of [-513, 513, 1.5, NaN, Infinity, '5', null, undefined, true]) {
    assert.equal(validLook(dx), false, `dx ${String(dx)}`);
  }
  assert.equal(clampLook(1000), 512);
  assert.equal(clampLook(-1000), -512);
  assert.equal(clampLook(12), 12);
  assert.throws(() => command(1, 0, 513), /Invalid look delta/);
});

test('keyboard-only commands are unchanged and look defaults to zero', () => {
  assert.deepEqual(command(7, KEY.forward | KEY.left | KEY.fire),
    { seq: 7, forward: 50, side: 0, turn: 640, buttons: 1 });
  assert.deepEqual(command(1, 0), { seq: 1, forward: 0, side: 0, turn: 0, buttons: 0 });
});

test('positive look dx turns right, negative turns left, and combines with keyboard turn', () => {
  assert.equal(LOOK_SCALE, 24);
  assert.equal(command(1, 0, 10).turn, -240);
  assert.equal(command(1, 0, -10).turn, 240);
  assert.equal(command(1, KEY.left, 100).turn, 640 - 2400);
  assert.equal(command(1, KEY.right, -100).turn, -640 + 2400);
  // Extremes stay inside signed int16 range.
  assert.equal(command(1, KEY.right, LOOK_LIMIT).turn, -640 - LOOK_LIMIT * LOOK_SCALE);
  assert.equal(command(1, KEY.left, -LOOK_LIMIT).turn, 640 + LOOK_LIMIT * LOOK_SCALE);
  assert.ok(Math.abs(command(1, KEY.left, -LOOK_LIMIT).turn) <= 32767);
});

test('parseClientMessage accepts the wire shapes and rejects invalid ones', () => {
  const text = (value) => Buffer.from(value);
  assert.deepEqual(parseClientMessage(text('{"type":"input","keys":255}')), { type: 'input', keys: 255 });
  assert.deepEqual(parseClientMessage(text('{"type":"look","dx":-512}')), { type: 'look', dx: -512 });
  assert.deepEqual(parseClientMessage(text('{"type":"look","dx":512}')), { type: 'look', dx: 512 });
  assert.deepEqual(parseClientMessage(text('{"type":"release"}')), { type: 'release' });
  const invalid = [
    '{"type":"look","dx":513}', '{"type":"look","dx":-513}', '{"type":"look","dx":1.5}',
    '{"type":"look","dx":"5"}', '{"type":"look"}', '{"type":"look","dx":null}',
    '{"type":"input","keys":256}', '{"type":"input","keys":-1}', '{"type":"input","keys":"1"}',
    '{"type":"input"}', '{"type":"unknown"}', '{}', '[]', 'null', '42', 'not json', '',
  ];
  for (const raw of invalid) assert.equal(parseClientMessage(text(raw)), null, raw);
  assert.equal(parseClientMessage(text('{"type":"look","dx":1}'), true), null, 'binary frames are invalid');
});

test('bounds the pending look to 512 at accumulation time, not after summing', options, async (t) => {
  // Saturates at +512, then -512 brings it back to 0; an unbounded sum would give +512.
  const tics = await run(t, { count: 1, before: (c) => {
    c.send({ type: 'look', dx: 512 });
    c.send({ type: 'look', dx: 512 });
    c.send({ type: 'look', dx: -512 });
  } });
  assert.deepEqual(tics[0], { seq: 1, forward: 0, side: 0, turn: 0, buttons: 0 });
});

test('consumes a saturated look once: first tic takes the bounded value', options, async (t) => {
  const tics = await run(t, { count: 1, before: (c) => {
    c.send({ type: 'look', dx: 400 });
    c.send({ type: 'look', dx: 400 });
  } });
  assert.deepEqual(tics[0], { seq: 1, forward: 0, side: 0, turn: -LOOK_LIMIT * LOOK_SCALE, buttons: 0 });
});

test('signed relative look reaches the native command with the correct sign', options, async (t) => {
  const right = await run(t, { count: 1, before: (c) => c.send({ type: 'look', dx: 100 }) });
  assert.equal(right[0].turn, -2400, 'positive dx turns right');
  const left = await run(t, { count: 1, before: (c) => c.send({ type: 'look', dx: -100 }) });
  assert.equal(left[0].turn, 2400, 'negative dx turns left');
});

test('combines look with held keyboard turn and does not repeat look on following tics', options, async (t) => {
  const tics = await run(t, { count: 3, before: (c) => {
    c.send({ type: 'input', keys: KEY.left });
    c.send({ type: 'look', dx: 100 });
  } });
  assert.equal(tics[0].turn, 640 - 2400, 'first tic has keyboard + look');
  assert.equal(tics[1].turn, 640, 'second tic keeps only the held key');
  assert.equal(tics[2].turn, 640, 'third tic does not repeat the look');
});

test('catch-up tics after a stall do not duplicate the pending look', options, async (t) => {
  const tics = await run(t, { count: 4, busyFirstMs: 4 * TIC_MS, before: (c) => {
    c.send({ type: 'look', dx: 100 });
  } });
  assert.equal(tics[0].turn, -2400, 'first tic consumes the look');
  for (const tic of tics.slice(1)) assert.equal(tic.turn, 0, `tic ${tic.seq} must not repeat the look`);
  // The stall must have produced a catch-up batch: tics 2 and 3 were issued back to back.
  assert.ok(tics.times[2] - tics.times[1] < TIC_MS / 2, 'expected catch-up tics issued in one batch');
});

test('release clears held keys, tapped presses and pending look before the next tic', options, async (t) => {
  const tics = await run(t, { count: 1, before: (c) => {
    c.send({ type: 'input', keys: KEY.fire });
    c.send({ type: 'input', keys: KEY.forward | KEY.left });
    c.send({ type: 'look', dx: 300 });
    c.send({ type: 'release' });
  } });
  assert.deepEqual(tics[0], { seq: 1, forward: 0, side: 0, turn: 0, buttons: 0 });
});

test('input sent after release is accepted again', options, async (t) => {
  const tics = await run(t, { count: 1, before: (c) => {
    c.send({ type: 'input', keys: KEY.fire });
    c.send({ type: 'release' });
    c.send({ type: 'input', keys: KEY.forward });
  } });
  assert.deepEqual(tics[0], { seq: 1, forward: 50, side: 0, turn: 0, buttons: 0 });
});

test('rejects invalid pointer and input messages over the real socket', options, async (t) => {
  const cases = [
    ['{"type":"look","dx":513}'], ['{"type":"look","dx":-513}'], ['{"type":"look","dx":1.5}'],
    ['{"type":"look","dx":"5"}'], ['{"type":"look"}'], ['{"type":"input","keys":256}'],
    ['{"type":"input","keys":-1}'], ['{"type":"unknown"}'], ['not json'], ['[]'], ['null'],
    [Buffer.from([1, 2, 3])],
  ];
  for (const [raw] of cases) {
    // The session stays unopened until the case finishes, so only protocol validation can close the socket.
    const gate = deferred();
    const url = await start(t, { mode: 'local', openSession: () => gate.promise });
    const c = connect(url);
    await once(c.ws, 'open');
    await until(() => c.messages.length, 'controller never reported status');
    c.ws.send(raw);
    const closed = await c.closed;
    // Let the pending open settle so the server can close without waiting on it.
    gate.resolve({ step() { throw new Error('no tic expected'); }, close: async () => {} });
    assert.equal(closed.code, 1008, `${String(raw)} must close with 1008`);
    assert.equal(closed.reason, 'Invalid controller message', String(raw));
  }
});
