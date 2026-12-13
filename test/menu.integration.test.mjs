// Real-menu acceptance test (see lab/README.md, "Setup menu").
//
// Opt-in only. Point it at an already-launched `python3 lab/run.py view --menu`
// (or any server exposing the same /setups.json menu):
//
//   DOOM_MENU_URL=http://127.0.0.1:<port> node --test test/menu.integration.test.mjs
//
// Optional:
//   DOOM_MENU_SETUPS=local,cross-recovery   subset of preset ids (in manifest order)
//   DOOM_MENU_READY_MS=90000                per-session readiness deadline
//
// Without DOOM_MENU_URL every test is reported as skipped and nothing is
// imported from the network stack, so `npm test` stays clean.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

const PRESETS = new Map([
  ['local', { mode: 'local', far: false }],
  ['building-full', { mode: 'full', far: false }],
  ['region-full', { mode: 'full', far: false }],
  ['region-split', { mode: 'split', far: false }],
  ['cross-split', { mode: 'split', far: true }],
  ['cross-recovery', { mode: 'recovery', far: true }],
]);
const PRESET_IDS = [...PRESETS.keys()];
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const OPEN_STATE = 1; // WebSocket.OPEN
const FRAMES_QUICK = 12;
const FRAMES_TIMING = 40;
const FRAME_WAIT_MS = 30_000;
const SOURCE_FOR_MODE = new Map([['local', 'local'], ['full', 'full'], ['split', 'split'], ['recovery', 'split']]);

const menuUrl = process.env.DOOM_MENU_URL;
const optIn = Boolean(menuUrl);
const skip = optIn ? false : 'set DOOM_MENU_URL=http://127.0.0.1:<port> to run against an already-launched view --menu';

function parseBase(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname) || url.username || url.password ||
      url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(`DOOM_MENU_URL must be http://127.0.0.1:<port> (loopback, no path): ${value}`);
  }
  return url;
}

const base = optIn ? parseBase(menuUrl) : undefined;
const readyMs = Number(process.env.DOOM_MENU_READY_MS ?? 90_000);
const selected = process.env.DOOM_MENU_SETUPS?.split(',').map(s => s.trim()).filter(Boolean);
if (selected) {
  for (const id of selected) assert.ok(PRESETS.has(id), `DOOM_MENU_SETUPS contains unknown id ${id}`);
}
// Manifest order, then a return to local.
const chosen = selected ? PRESET_IDS.filter(id => selected.includes(id)) : PRESET_IDS;
const sequence = chosen.includes('local') ? [...chosen, 'local'] : chosen;

// Protocol and ws are loaded lazily so a default run needs no dependencies.
let protocol;
let WebSocketCtor;
async function load() {
  protocol ??= await import('../app/protocol.mjs');
  WebSocketCtor ??= (await import('ws')).WebSocket;
  return { protocol, WebSocket: WebSocketCtor };
}

// `origin: undefined` in options means "send no Origin header"; the default
// is the menu's own origin.
function openSocket(path, options = {}) {
  const origin = 'origin' in options ? options.origin : base.origin;
  return load().then(({ WebSocket }) => new Promise(resolve => {
    const ws = new WebSocket(`ws://${base.host}${path}`, {
      origin, handshakeTimeout: 10_000, perMessageDeflate: false,
    });
    ws.on('error', () => {});
    ws.once('open', () => resolve({ opened: true, ws }));
    ws.once('unexpected-response', (req, res) => {
      res.resume();
      resolve({ opened: false, status: res.statusCode });
    });
  }));
}

// One controller socket. Browser behaviour: acknowledge every painted frame
// immediately, keep the frame copies for image comparison, and record every
// protocol anomaly instead of throwing inside the event handler.
class Capture {
  frames = [];
  status = [];
  problems = [];
  lastSeq = 0;
  closed;

  constructor(ws, protocol) {
    this.ws = ws;
    this.protocol = protocol;
    ws.on('message', (data, isBinary) => this.#receive(data, isBinary));
    ws.on('close', (code, reason) => { this.closed = { code, reason: reason.toString() }; });
  }

  #receive(data, isBinary) {
    try {
      if (!isBinary) {
        const message = JSON.parse(data.toString());
        if (!['ready', 'status', 'notice'].includes(message.type) || typeof message.text !== 'string') {
          this.problems.push(`unexpected text message ${data.toString()}`);
        }
        this.status.push(message);
        return;
      }
      const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      const frame = this.protocol.decodeFrame(buffer, this.lastSeq);
      if (!frame) {
        this.problems.push(`frame sequence did not increase after ${this.lastSeq}`);
        return;
      }
      this.lastSeq = frame.seq;
      const rgba = new Uint8Array(this.protocol.PIXELS * 4);
      this.protocol.toRGBA(frame, rgba);
      this.frames.push({
        seq: frame.seq, source: frame.source, elapsedMs: frame.elapsedMs,
        leftMs: frame.leftMs, rightMs: frame.rightMs, rgba,
      });
      if (this.ws.readyState === OPEN_STATE) {
        this.ws.send(JSON.stringify({ type: 'painted', seq: frame.seq }));
      }
    } catch (error) {
      this.problems.push(error.message);
      this.ws.terminate();
    }
  }

  get ready() { return this.status.find(m => m.type === 'ready'); }
  get lastFrame() { return this.frames.at(-1); }
  get notices() { return this.status.filter(m => m.type === 'notice'); }

  send(message) {
    if (this.ws.readyState === OPEN_STATE) this.ws.send(JSON.stringify(message));
  }

  describe() {
    return `closed=${JSON.stringify(this.closed)} status=${JSON.stringify(this.status)} problems=${JSON.stringify(this.problems)}`;
  }

  async waitFor(predicate, ms, description) {
    const until = performance.now() + ms;
    for (;;) {
      if (predicate()) return;
      if (this.closed) throw new Error(`${description}: socket closed early; ${this.describe()}`);
      if (performance.now() >= until) throw new Error(`Timed out waiting for ${description} (${ms} ms); ${this.describe()}`);
      await sleep(10);
    }
  }

  waitFrames(count, ms = FRAME_WAIT_MS) {
    return this.waitFor(() => this.frames.length >= count, ms, `${count} frames`);
  }

  async close() {
    if (this.closed) return;
    this.ws.close(1000, 'test done');
    await this.waitFor(() => this.closed, 5000, 'client close acknowledgement');
  }

  terminate() { this.ws.terminate(); }
}

// Opens one preset, retrying only while the server is still cleaning up the
// previous controller (a bounded cleanup race). Any other early
// close or a missed readiness deadline fails immediately.
async function openPreset(id, { retryBusy = true } = {}) {
  const { protocol } = await load();
  const until = performance.now() + readyMs;
  let busyRetries = 0;
  for (;;) {
    const socket = await openSocket(`/play?setup=${encodeURIComponent(id)}`);
    assert.ok(socket.opened, `/play?setup=${id} should upgrade, got HTTP ${socket.status}`);
    const session = new Capture(socket.ws, protocol);
    try {
      await session.waitFor(() => session.ready || session.closed,
        Math.max(1, until - performance.now()), `${id} readiness`);
      if (session.ready) {
        const expected = PRESETS.get(id);
        assert.equal(session.ready.mode, expected.mode, `${id} ready mode`);
        session.busyRetries = busyRetries;
        return session;
      }
      const busy = session.closed.code === 1008 && /cleaning up|already connected/i.test(session.closed.reason);
      if (retryBusy && busy && performance.now() < until) {
        busyRetries++;
        await sleep(100);
        continue;
      }
      throw new Error(`${id} closed before ready: ${session.describe()}`);
    } catch (error) {
      session.terminate();
      throw error;
    }
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Tile arrival times from the controller. The far (right) tile must be later
// than the near (left) tile for cross presets. No absolute threshold is used.
function assertFarRight(frames, label) {
  const pairs = frames.filter(frame => frame.leftMs !== null && frame.rightMs !== null);
  assert.ok(pairs.length >= 10, `${label}: need split tile timing on at least 10 frames, got ${pairs.length}`);
  const near = median(pairs.map(frame => frame.leftMs));
  const far = median(pairs.map(frame => frame.rightMs));
  const farShare = pairs.filter(frame => frame.rightMs > frame.leftMs).length / pairs.length;
  assert.ok(far > near, `${label}: far right median ${far.toFixed(2)} ms should exceed near left ${near.toFixed(2)} ms`);
  assert.ok(farShare >= 0.6, `${label}: far right should lead on most frames, share ${farShare.toFixed(2)}`);
}

function assertSplitTimingAbsent(frames, label) {
  for (const frame of frames) {
    assert.equal(frame.leftMs, null, `${label}: non-split frame ${frame.seq} must not carry left tile timing`);
    assert.equal(frame.rightMs, null, `${label}: non-split frame ${frame.seq} must not carry right tile timing`);
  }
}

function luminance(rgba) {
  const out = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = (rgba[4 * i] + rgba[4 * i + 1] + rgba[4 * i + 2]) / 3;
  }
  return out;
}

// Horizontal image shift that best explains `next` from `prev` over the view
// area (status bar excluded). Convention: next[x] ~ prev[x - shift]. A camera
// turning right moves scene content left, so shift < 0 for dx > 0.
function bestShift(prev, next, { maxShift = 48, width, height, viewRows } = {}) {
  const score = (s) => {
    let total = 0;
    let count = 0;
    for (let y = 0; y < viewRows; y++) {
      const row = y * width;
      for (let x = Math.max(0, s); x < Math.min(width, width + s); x++) {
        total += Math.abs(next[row + x] - prev[row + x - s]);
        count++;
      }
    }
    return total / count;
  };
  let best = 0;
  let bestScore = Infinity;
  for (let s = -maxShift; s <= maxShift; s++) {
    const value = score(s);
    if (value < bestScore) { bestScore = value; best = s; }
  }
  return { shift: best, score: bestScore, zeroShiftScore: score(0) };
}

function changedPixels(a, b) {
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) changed++;
  return changed;
}

async function lookBurst(session, dx, count) {
  for (let i = 0; i < count; i++) {
    session.send({ type: 'look', dx });
    await sleep(30);
  }
}

async function settleAfter(session, extraTics) {
  const target = session.lastFrame.seq + extraTics;
  await session.waitFor(() => session.lastFrame.seq >= target, FRAME_WAIT_MS, `frames to ${target}`);
}

// ---------------------------------------------------------------------------

test('manifest: same-origin /setups.json lists six fixed ids with no server paths', { skip, timeout: 60_000 }, async () => {
  const response = await fetch(new URL('/setups.json', base), { redirect: 'manual' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
  assert.notEqual(response.headers.get('access-control-allow-origin'), '*', 'manifest must not be cross-origin readable');
  const text = await response.text();
  assert.doesNotMatch(text, /stateDir|STATE_DIR|\/state\/|\.key\b|\/tmp\/|\/home\/|\/private\//);
  const manifest = JSON.parse(text);
  assert.deepEqual(Object.keys(manifest).sort(), ['defaultId', 'presets']);
  assert.equal(manifest.defaultId, 'local', 'defaultId should be local unless an explicit menu default is documented');
  assert.ok(Array.isArray(manifest.presets));
  assert.deepEqual(manifest.presets.map(preset => preset.id).sort(), [...PRESET_IDS].sort());
  for (const preset of manifest.presets) {
    assert.deepEqual(Object.keys(preset).sort(), ['id', 'label', 'mode'], `${preset.id}: only id/label/mode are public`);
    assert.match(preset.id, /^[a-z][a-z0-9-]{0,39}$/);
    assert.equal(preset.mode, PRESETS.get(preset.id).mode, `${preset.id} mode`);
    assert.ok(preset.label.trim().length > 0 && preset.label.length <= 120, `${preset.id} label`);
  }
});

test('CSP and document: same-origin manifest allowed, external connect still denied, canvas kept', { skip, timeout: 60_000 }, async () => {
  const response = await fetch(base, { redirect: 'manual' });
  assert.equal(response.status, 200);
  const csp = response.headers.get('content-security-policy') ?? '';
  const directives = new Map(csp.split(';').map(part => part.trim().split(/\s+/)).filter(p => p[0]).map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives.get('default-src'), ["'none'"]);
  assert.deepEqual(directives.get('script-src'), ["'self'"]);
  const connect = directives.get('connect-src') ?? [];
  assert.ok(connect.includes("'self'") || connect.includes(base.origin), `connect-src must allow the same-origin manifest: ${csp}`);
  for (const source of connect) {
    const sameHostWs = source === `ws://${base.host}`;
    assert.ok(source === "'self'" || source === base.origin || sameHostWs, `connect-src must not broaden to ${source}`);
  }
  assert.doesNotMatch(csp, /\*|(?:https?|wss?):\/\/(?!127\.0\.0\.1|localhost|\[::1\])/, 'no wildcard or external origin');
  assert.match(await response.text(), /<canvas\b/i);
});

test('WS /play query and origin validation: bad selections never open a session', { skip, timeout: 120_000 }, async () => {
  const bad = [
    '/play?setup=nope',
    '/play?setup=LOCAL',
    '/play?setup=',
    '/play?setup=local&setup=local',
    '/play?setup=local&extra=1',
    '/play?extra=1',
    '/play?setup=-local',
    `/play?setup=${'a'.repeat(41)}`,
  ];
  for (const path of bad) {
    const socket = await openSocket(path);
    if (!socket.opened) continue;
    const session = new Capture(socket.ws, (await load()).protocol);
    try {
      await session.waitFor(() => session.ready || session.closed, 5000, `${path} rejection`).catch(() => {});
      assert.equal(session.ready, undefined, `${path} must not open a session`);
    } finally {
      session.terminate();
    }
  }
  for (const origin of [undefined, 'http://evil.example']) {
    const socket = await openSocket('/play?setup=local', { origin });
    if (socket.opened) socket.ws.terminate();
    assert.equal(socket.opened, false, `origin ${origin} must be refused`);
  }
  // No leaked session: a valid selection still gets the one controller slot.
  const valid = await openPreset('local', { retryBusy: false });
  await valid.waitFrames(FRAMES_QUICK);
  await valid.close();
});

test('presets: sequential immediate close/reopen with acks, expected sources and sequence reset', { skip, timeout: 30 * 60_000 }, async () => {
  let previousLast = 0;
  const summary = [];
  for (const [index, id] of sequence.entries()) {
    const preset = PRESETS.get(id);
    const session = await openPreset(id);
    try {
      const count = preset.far ? FRAMES_TIMING : FRAMES_QUICK;
      await session.waitFrames(count);
      assert.deepEqual(session.problems, [], `${id}: protocol problems`);
      const frames = session.frames;
      // Recovery holds the primary (split) until the spare is requested; the
      // spare path is covered by its own test.
      const expectedSource = SOURCE_FOR_MODE.get(preset.mode);
      for (const frame of frames) {
        assert.equal(frame.source, expectedSource, `${id}: frame ${frame.seq} source`);
      }
      if (preset.mode === 'split' || preset.mode === 'recovery') {
        assert.ok(frames.every(f => f.leftMs !== null && f.rightMs !== null), `${id}: split frames carry tile timing`);
      } else {
        assertSplitTimingAbsent(frames, id);
      }
      if (preset.far) assertFarRight(frames, id);
      const first = frames[0].seq;
      assert.ok(first <= 4, `${id}: a new connection restarts the frame sequence near 1 (first ${first})`);
      if (index > 0) {
        assert.ok(first < previousLast, `${id}: sequence must reset on the new connection (first ${first}, previous last ${previousLast})`);
      }
      previousLast = session.lastSeq;
      summary.push(`${id}:${expectedSource}:${frames.length}:busyRetries=${session.busyRetries}`);
    } finally {
      await session.close();
    }
  }
  console.log(`menu sequence ok: ${summary.join(' ')}`);
});

test('one controller: a second connection is refused while the first is OPEN, the first keeps painting', { skip, timeout: 120_000 }, async () => {
  const first = await openPreset('local', { retryBusy: false });
  try {
    await first.waitFrames(FRAMES_QUICK);
    const socket = await openSocket('/play?setup=local');
    const second = socket.opened ? new Capture(socket.ws, (await load()).protocol) : undefined;
    try {
      if (second) {
        await second.waitFor(() => second.ready || second.closed, 5000, 'second connection refusal').catch(() => {});
        assert.equal(second.ready, undefined, 'second controller must not become ready while first is OPEN');
      }
    } finally {
      second?.terminate();
    }
    const before = first.lastFrame.seq;
    await first.waitFor(() => first.lastFrame.seq >= before + 4, FRAME_WAIT_MS, 'first controller keeps painting');
    assert.deepEqual(first.problems, []);
  } finally {
    await first.close();
  }
});

test('control messages: look validation, release and input accepted, spare only in recovery', { skip, timeout: 240_000 }, async () => {
  for (const message of [
    { type: 'look', dx: 513 }, { type: 'look', dx: -513 }, { type: 'look', dx: 1.5 },
    { type: 'look', dx: '8' }, { type: 'look' },
  ]) {
    const session = await openPreset('local', { retryBusy: true });
    try {
      session.send(message);
      await session.waitFor(() => session.closed, 5000, `invalid ${JSON.stringify(message)} closes the socket`);
      assert.equal(session.closed.code, 1008, `invalid ${JSON.stringify(message)} should close with 1008`);
    } finally {
      session.terminate();
    }
  }
  const session = await openPreset('local');
  try {
    await session.waitFrames(FRAMES_QUICK);
    session.send({ type: 'input', keys: 0 });
    session.send({ type: 'release' });
    const before = session.lastFrame.seq;
    await session.waitFor(() => session.lastFrame.seq >= before + 4, FRAME_WAIT_MS, 'frames after release');
    assert.equal(session.closed, undefined, 'input and release must not close the controller');
    session.send({ type: 'spare' });
    await session.waitFor(() => session.closed, 5000, 'spare outside recovery closes the socket');
    assert.equal(session.closed.code, 1008, 'spare outside recovery should close with 1008');
  } finally {
    session.terminate();
  }
});

test('cross-recovery: warm spare continues the sequence and serves the right tile on its near link', { skip, timeout: 10 * 60_000 }, async () => {
  const session = await openPreset('cross-recovery');
  try {
    await session.waitFrames(FRAMES_TIMING);
    const primary = session.frames.slice();
    assert.ok(primary.every(f => f.source === 'split'), 'recovery starts on the primary split path');
    assertFarRight(primary, 'cross-recovery primary');
    const lastPrimary = session.lastSeq;

    session.send({ type: 'spare' });
    await session.waitFor(() => session.notices.some(m => /spare/i.test(m.text)), 10_000, 'spare notice');
    await session.waitFor(() => session.frames.some(f => f.source === 'spare'), FRAME_WAIT_MS, 'first spare frame');
    await session.waitFor(() => session.frames.filter(f => f.source === 'spare').length >= FRAMES_TIMING,
      FRAME_WAIT_MS, `${FRAMES_TIMING} spare frames`);

    const frames = session.frames;
    const firstSpare = frames.findIndex(f => f.source === 'spare');
    assert.ok(frames[firstSpare].seq > lastPrimary, 'spare frames continue the same sequence without reset');
    for (const frame of frames.slice(firstSpare)) {
      assert.equal(frame.source, 'spare', `no primary frame may follow the spare cutover (seq ${frame.seq})`);
    }
    // The warm spare is provisioned on the near (+2 ms RTT) link, not the far
    // one (lab leg_delay: recovery non-right workers and the spare use the
    // near delay). After cutover the right tile must therefore arrive faster
    // than the primary's far right tile did; it must not keep the far lead.
    const primaryRight = primary.filter(f => f.rightMs !== null).map(f => f.rightMs);
    const spareRight = frames.slice(firstSpare).filter(f => f.rightMs !== null).map(f => f.rightMs);
    assert.ok(spareRight.length >= 10, `cross-recovery spare: need right tile timing on at least 10 spare frames, got ${spareRight.length}`);
    const primaryFar = median(primaryRight);
    const spareNear = median(spareRight);
    console.log(`cross-recovery right tile: primary far median ${primaryFar.toFixed(2)} ms, spare median ${spareNear.toFixed(2)} ms`);
    assert.ok(spareNear < primaryFar, `cross-recovery spare: right tile median ${spareNear.toFixed(2)} ms should be below primary far ${primaryFar.toFixed(2)} ms`);
    assert.deepEqual(session.problems, [], 'no protocol problems through the spare switch');
  } finally {
    await session.close();
  }
});

test('signed look: positive dx turns right, negative dx turns left, image changes', { skip, timeout: 5 * 60_000 }, async () => {
  const session = await openPreset('local');
  try {
    await session.waitFrames(FRAMES_QUICK);
    await sleep(200);
    const before = session.lastFrame;
    await lookBurst(session, 8, 10);
    await settleAfter(session, 4);
    const right = session.lastFrame;
    await lookBurst(session, -8, 10);
    await settleAfter(session, 4);
    const back = session.lastFrame;
    assert.deepEqual(session.problems, []);

    const { protocol } = await load();
    const dims = { width: protocol.WIDTH, height: protocol.HEIGHT, viewRows: protocol.HEIGHT - 32 };
    const a = luminance(before.rgba);
    const b = luminance(right.rgba);
    const c = luminance(back.rgba);
    assert.ok(changedPixels(a, b) > 0, 'a right look burst must update the painted image');
    assert.ok(changedPixels(b, c) > 0, 'a left look burst must update the painted image');

    const ab = bestShift(a, b, dims);
    const bc = bestShift(b, c, dims);
    const ac = bestShift(a, c, dims);
    console.log(`look shifts: right=${ab.shift} left=${bc.shift} residual=${ac.shift}`);
    assert.notEqual(ab.shift, 0, 'right look should shift the view');
    assert.ok(ab.shift < 0, `positive dx (right) moves scene content left; got shift ${ab.shift}`);
    assert.ok(bc.shift > 0, `negative dx (left) moves scene content right; got shift ${bc.shift}`);
    assert.ok(Math.abs(ac.shift) < Math.abs(ab.shift), 'equal and opposite looks return toward the start view');
  } finally {
    await session.close();
  }
});
