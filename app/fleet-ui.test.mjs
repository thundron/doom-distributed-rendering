import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFrame, PIXELS } from './protocol.mjs';

// Fleet HUD behaviour: the same DOM/WebSocket stand-in as browser-menu.test.mjs,
// driving the production viewer.mjs. Fleet stats are display-only and never touch paint.

const manifest = {
  defaultId: 'local',
  presets: [
    { id: 'local', label: 'Local · zero RTT', mode: 'local', matrix: { placement: 'local', strategy: 'full', kind: 'local' } },
    { id: 'container-tiles', label: 'Container · tiles', mode: 'fleet', matrix: { placement: 'container', strategy: 'tiles', kind: 'real' } },
  ],
};

function frame(seq) {
  const palette = Buffer.alloc(768);
  palette.set([25, 30, 200], 3 * 255);
  return encodeFrame({ seq, indices: Buffer.alloc(PIXELS, 255), palette, timing: { source: 'full' } }, seq, 7.5).buffer;
}

class Stub extends EventTarget {
  constructor(tagName = 'div') {
    super();
    this.tagName = tagName.toUpperCase();
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.children = [];
    this.open = false;
    this.attributes = new Map();
  }
  // Like the DOM: setting text replaces every child node, so textContent = '' empties the element.
  get textContent() { return this.text; }
  set textContent(value) {
    this.text = String(value);
    this.children = [];
  }
  focus() {}
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  replaceChildren(...nodes) { this.children = nodes; }
}

function emit(target, type, fields = {}) {
  const event = new Event(type, { cancelable: true });
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
  return event;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let loads = 0;

async function load() {
  const elements = new Map();
  const doc = new EventTarget();
  const win = new EventTarget();
  const h = { doc, win, sockets: [], painted: [] };
  h.el = (id) => {
    if (!elements.has(id)) elements.set(id, new Stub());
    return elements.get(id);
  };
  doc.getElementById = h.el;
  doc.createElement = (tag) => new Stub(tag);
  doc.hidden = false;
  doc.pointerLockElement = null;
  h.el('game').getContext = () => ({
    createImageData: (w, rows) => ({ data: new Uint8ClampedArray(w * rows * 4) }),
    putImageData: ({ data }) => h.painted.push(data.slice()),
  });

  class FakeSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    binaryType = '';
    sent = [];
    constructor(url) {
      super();
      this.url = url;
      h.sockets.push(this);
    }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this.closeArgs = [code, reason];
    }
  }
  h.finish = async (ws, code = 1000, reason = '') => {
    ws.readyState = 3;
    emit(ws, 'close', { code, reason });
    await tick();
  };
  h.say = (ws, msg) => emit(ws, 'message', { data: JSON.stringify(msg) });
  h.raw = (ws, data) => emit(ws, 'message', { data });
  h.frame = (now) => h.raf(now);

  Object.assign(globalThis, {
    document: doc,
    window: win,
    WebSocket: FakeSocket,
    location: { host: 'localhost:8080' },
    requestAnimationFrame: (fn) => { h.raf = fn; },
    fetch: async () => ({ ok: true, status: 200, json: async () => structuredClone(manifest) }),
  });
  h.module = await import(`./viewer.mjs?fleet=${++loads}`);
  return h;
}

function ready(h, ws) {
  h.say(ws, { type: 'ready', mode: 'fleet', text: 'Playing' });
}

// Mirrors app/controller.mjs fleetStats(): every renamed pair is emitted together with equal values.
const peer = (id, extra = {}) => ({
  id, label: `Peer ${id}`, location: 'lan', slot: 0, active: true, retired: false,
  sent: 4, received: 3, painted: 2, failures: 0,
  frameBytesReceived: 1048576, frameBytes: 1048576, paintedBytes: 524288,
  latestLatencyMs: 12.5, latencyMs: 12.5, meanLatencyMs: 12.5, rttMs: null, ...extra,
});

// Mirrors fleetContributors(): {id, slot, x0, x1, arrivedMs}, half-open [x0, x1).
const contributor = (id, slot = 0, x0 = 0, x1 = 320) => ({ id, slot, x0, x1, arrivedMs: 5 });

const fleet = (seq, used = [], peers = [peer('a'), peer('b', { slot: 1 })]) => ({
  type: 'fleet', seq, used, stats: { paintedFrames: seq, lastPaintedSeq: seq, peers },
});

function rowCells(h) {
  return h.el('fleet-rows').children.map((row) => row.children.map((cell) => cell.textContent));
}

test('parseFleet accepts the controller shape and rejects anything unexpected', async () => {
  const h = await load();
  const { parseFleet } = h.module;
  const left = contributor('a', 0, 0, 160);
  const good = parseFleet(fleet(4, [left]));
  assert.equal(good.seq, 4);
  assert.deepEqual(good.used, [left]);
  assert.equal(good.peers.length, 2);
  assert.equal(good.peers[0].frameBytes - good.peers[0].paintedBytes, 524288);
  const bad = [
    { ...fleet(-1) },
    { ...fleet(1.5) },
    { ...fleet(1), used: 'a' },
    { ...fleet(1), used: ['a'] },
    { ...fleet(1), used: [{ ...left, id: '../etc/passwd' }] },
    { ...fleet(1), used: [{ ...left, slot: 16 }] },
    { ...fleet(1), used: [{ ...left, x0: 160, x1: 160 }] },
    { ...fleet(1), used: [{ ...left, x1: 321 }] },
    { ...fleet(1), used: [{ ...left, arrivedMs: -1 }] },
    { ...fleet(1), used: Array.from({ length: 65 }, (_, i) => contributor(`p${i}`)) },
    { ...fleet(1), stats: { paintedFrames: -1, lastPaintedSeq: null, peers: [] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: Array.from({ length: 65 }, (_, i) => peer(`p${i}`)) } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { slot: 64 })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { latencyMs: -2, latestLatencyMs: -2 })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { latestLatencyMs: 3 })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { frameBytesReceived: 1 })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [{ ...peer('a'), wins: 3, used: 2, bytes: 1 }].map(({ frameBytesReceived, frameBytes, ...rest }) => rest) } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { rttMs: Number.NaN })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { active: 'yes' })] } },
    { ...fleet(1), stats: { paintedFrames: 1, lastPaintedSeq: 1, peers: [peer('a', { label: 'x'.repeat(121) })] } },
  ];
  for (const value of bad) assert.throws(() => parseFleet(value));
});

test('fleet HUD shows contributors and per-peer counters, and paint continues', async () => {
  const h = await load();
  const [ws] = h.sockets;
  ready(h, ws);
  emit(h.win, 'keydown', { code: 'KeyW' });
  h.say(ws, fleet(1, [contributor('b', 1)]));
  assert.equal(h.el('fleet-hud').hidden, false);
  assert.equal(h.el('fleet-summary').textContent, '1 contributing · 1 painted');
  assert.equal(h.el('fleet-used').textContent, 'Latest painted contributors: Peer b [0, 320)');
  assert.equal(h.el('fleet-totals').textContent, 'Painted frames 1 · last painted seq 1');
  // Peer, Location, Slot, Sent, Received, Painted, Frame bytes, Unused bytes, Latency, RTT, State
  assert.deepEqual(rowCells(h)[0], ['Peer a', 'lan', '0', '4', '3', '2', '1.00 MB', '0.50 MB', '12.5 ms', '—', 'active']);
  assert.deepEqual(rowCells(h)[1], ['Peer b', 'lan', '1', '4', '3', '2', '1.00 MB', '0.50 MB', '12.5 ms', '—', 'painting · active']);

  emit(ws, 'message', { data: frame(1) });
  h.frame(0);
  assert.equal(h.painted.length, 1, 'fleet stats do not block the canvas');
  assert.equal(ws.sent.at(-1).type, 'painted');
});

test('stale or reordered fleet sequences are ignored', async () => {
  const h = await load();
  const [ws] = h.sockets;
  ready(h, ws);
  h.say(ws, fleet(5, [contributor('a')]));
  h.say(ws, fleet(3, []));
  assert.equal(h.el('fleet-used').textContent, 'Latest painted contributors: Peer a [0, 320)');
  assert.equal(h.el('fleet-totals').textContent, 'Painted frames 5 · last painted seq 5');
});

test('bursts render at most every 200 ms, and the latest message is what lands', async () => {
  const h = await load();
  const [ws] = h.sockets;
  ready(h, ws);
  h.say(ws, fleet(1, [contributor('a')]));
  h.say(ws, fleet(2, [contributor('b')]));
  h.say(ws, fleet(3, [contributor('a', 0, 0, 160), contributor('b', 1, 160, 320)]));
  assert.equal(h.el('fleet-used').textContent, 'Latest painted contributors: Peer a [0, 320)', 'first render is immediate; the rest wait');
  await wait(260);
  assert.equal(h.el('fleet-used').textContent, 'Latest painted contributors: Peer a [0, 160), Peer b [160, 320)');
  assert.equal(h.el('fleet-totals').textContent, 'Painted frames 3 · last painted seq 3');
});

test('a setup switch clears the HUD; the new connection starts fresh at seq 0', async () => {
  const h = await load();
  const [ws] = h.sockets;
  ready(h, ws);
  h.say(ws, fleet(9, [contributor('a')]));
  assert.equal(h.el('fleet-hud').hidden, false);
  const select = h.el('setup-select');
  select.value = 'container-tiles';
  emit(select, 'change');
  emit(h.el('setup-apply'), 'click');
  assert.equal(h.el('fleet-hud').hidden, true, 'cleared on switch');
  assert.deepEqual(h.el('fleet-rows').children, []);
  await h.finish(ws, 1000, 'Setup changed');
  const next = h.sockets.at(-1);
  ready(h, next);
  h.say(next, fleet(0, []));
  assert.equal(h.el('fleet-hud').hidden, false, 'seq 0 accepted after reset');
});

test('an invalid fleet message is a protocol error like any other bad message', async () => {
  const h = await load();
  const [ws] = h.sockets;
  ready(h, ws);
  h.say(ws, { type: 'fleet', seq: 1, used: 'nope', stats: {} });
  assert.deepEqual(ws.closeArgs, [4002, 'Invalid viewer message']);
  assert.equal(h.el('fleet-hud').hidden, true);
});
