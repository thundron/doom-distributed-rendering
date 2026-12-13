import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFrame, KEY, PIXELS } from './protocol.mjs';

// Browser behaviour tests: a small DOM/WebSocket stand-in drives the production
// viewer.mjs module. Each load() imports a fresh module instance (distinct query).

const manifest = {
  defaultId: 'local',
  presets: [
    { id: 'local', label: 'Local · zero RTT', mode: 'local' },
    { id: 'building-full', label: 'Building · whole', mode: 'full' },
    { id: 'region-split', label: 'Region · split', mode: 'split' },
    { id: 'cross-recovery', label: 'Cross · recovery', mode: 'recovery' },
  ],
};

function frame(seq, source = 'split') {
  const palette = Buffer.alloc(768);
  palette.set([25, 30, 200], 3 * 255);
  const timing = source === 'split' || source === 'spare'
    ? { source, leftMs: 2, rightMs: 6 }
    : { source };
  return encodeFrame({ seq, indices: Buffer.alloc(PIXELS, 255), palette, timing }, seq, 7.5).buffer;
}

class Stub extends EventTarget {
  constructor(tagName = 'div') {
    super();
    this.tagName = tagName.toUpperCase();
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.open = false;
    this.attributes = new Map();
    this.focusCount = 0;
  }
  focus() { this.focusCount++; }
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
let loads = 0;

async function load({ manifest: value, manifestStatus = 200, fetchError, lock = 'grant' } = {}) {
  const elements = new Map();
  const doc = new EventTarget();
  const win = new EventTarget();
  const h = { doc, win, sockets: [], painted: [], fetches: [], lockCalls: 0, exitCalls: 0, raf: undefined };
  const el = (id) => {
    if (!elements.has(id)) elements.set(id, new Stub());
    return elements.get(id);
  };
  h.el = el;
  doc.getElementById = el;
  doc.createElement = (tag) => new Stub(tag);
  doc.pointerLockElement = null;
  doc.hidden = false;

  const canvas = el('game');
  canvas.getContext = () => ({
    createImageData: (w, rows) => ({ data: new Uint8ClampedArray(w * rows * 4) }),
    putImageData: ({ data }) => h.painted.push(data.slice()),
  });
  if (lock !== 'none') {
    canvas.requestPointerLock = () => {
      h.lockCalls++;
      return lock === 'deny' ? Promise.reject(new Error('denied')) : Promise.resolve();
    };
    // Like a browser: the lock is released and pointerlockchange follows asynchronously.
    doc.exitPointerLock = () => {
      h.exitCalls++;
      doc.pointerLockElement = null;
      queueMicrotask(() => emit(doc, 'pointerlockchange'));
    };
  }
  // The browser grants or releases the pointer; tests drive those transitions.
  h.grant = () => { doc.pointerLockElement = canvas; emit(doc, 'pointerlockchange'); };
  h.release = () => { doc.pointerLockElement = null; emit(doc, 'pointerlockchange'); };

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
    // Browsers report CLOSING first and fire close later; the test completes it.
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      this.closeArgs = [code, reason];
    }
  }
  // The viewer opens the replacement socket in a microtask after the old close event.
  h.finish = async (ws, code = 1000, reason = '') => {
    ws.readyState = 3;
    emit(ws, 'close', { code, reason });
    await tick();
  };
  h.say = (ws, msg) => emit(ws, 'message', { data: JSON.stringify(msg) });
  h.frame = (now) => h.raf(now);

  Object.assign(globalThis, {
    document: doc,
    window: win,
    WebSocket: FakeSocket,
    location: { host: 'localhost:8080' },
    requestAnimationFrame: (fn) => { h.raf = fn; },
    fetch: async (url) => {
      h.fetches.push(url);
      if (fetchError) throw new TypeError(fetchError);
      if (manifestStatus !== 200) return { ok: manifestStatus < 300, status: manifestStatus };
      return { ok: true, status: 200, json: async () => structuredClone(value) };
    },
  });
  h.module = await import(`./viewer.mjs?case=${++loads}`);
  return h;
}

function ready(h, ws, mode = 'local') {
  h.say(ws, { type: 'ready', mode, text: 'Playing' });
}

function looks(ws) {
  return ws.sent.filter((msg) => msg.type === 'look').map((msg) => msg.dx);
}

test('manifest validation, play URL shape and look packet clamping', async () => {
  const h = await load({ manifest });
  const { parseSetups, playUrl, takeLookPacket, LOOK_LIMIT } = h.module;
  assert.equal(parseSetups(manifest).defaultId, 'local');
  const with_ = (presets, defaultId = 'local') => ({ defaultId, presets });
  const preset = (id = 'local', extra = {}) => ({ id, label: 'x', mode: 'local', ...extra });
  const bad = [
    null,
    { defaultId: 'local', presets: [] },
    with_([preset('Local')]),
    with_([preset('1local')]),
    with_([preset('a'.repeat(41))]),
    with_([preset('local'), preset('local')]),
    with_([preset('local', { mode: 'remote' })]),
    with_([preset('local', { label: '   ' })]),
    with_([preset('local', { label: 'x'.repeat(121) })]),
    with_([preset('local')], 'missing'),
    { defaultId: 'local', presets: Array.from({ length: 33 }, (_, i) => preset(`s${i}`)) },
  ];
  for (const value of bad) assert.throws(() => parseSetups(value));
  assert.equal(playUrl('localhost:8080'), 'ws://localhost:8080/play');
  assert.equal(playUrl('localhost:8080', 'region-split'), 'ws://localhost:8080/play?setup=region-split');
  assert.equal(LOOK_LIMIT, 512);
  assert.deepEqual(takeLookPacket(700), { dx: 512, rest: 188 });
  assert.deepEqual(takeLookPacket(-600), { dx: -512, rest: -88 });
  assert.equal(takeLookPacket(3.5).dx, 3);
  assert.deepEqual(takeLookPacket(NaN), { dx: 0, rest: 0 });
});

test('no manifest keeps legacy /play, hides the menu, and keeps keyboard control', async () => {
  const h = await load({ fetchError: 'offline', lock: 'none' });
  assert.equal(h.sockets.length, 1);
  const [ws] = h.sockets;
  assert.equal(ws.url, 'ws://localhost:8080/play');
  assert.equal(h.el('setup-menu').hidden, true);
  assert.match(h.el('notice').textContent, /Setup list unavailable/);
  assert.equal(h.el('look').disabled, true);
  assert.match(h.el('input-mode').textContent, /unavailable/);
  ready(h, ws);
  assert.equal(h.el('status').textContent, 'Playing · local');
  assert.equal(emit(h.win, 'keydown', { code: 'KeyW' }).defaultPrevented, true);
  assert.deepEqual(ws.sent, [{ type: 'input', keys: KEY.forward }]);
});

test('a 404 manifest is the legacy server: silent single setup', async () => {
  const h = await load({ manifestStatus: 404 });
  assert.equal(h.sockets[0].url, 'ws://localhost:8080/play');
  assert.equal(h.el('setup-menu').hidden, true);
  assert.equal(h.el('notice').hidden, true);
});

test('setup menu switches over ?setup=, restarts the level, drops stale frames and resets seq', async () => {
  const h = await load({ manifest });
  const [first] = h.sockets;
  assert.equal(first.url, 'ws://localhost:8080/play?setup=local');
  assert.equal(h.el('setup-menu').hidden, false);
  assert.equal(h.el('setup-current').textContent, 'Local · zero RTT');
  ready(h, first, 'local');
  assert.equal(h.el('status').textContent, 'Playing · Local · zero RTT · local');
  emit(first, 'message', { data: frame(5, 'local') });
  h.frame(0);
  assert.equal(h.painted.length, 1);
  assert.equal(h.el('source').textContent, 'local / 5');

  const details = h.el('setup-menu');
  const select = h.el('setup-select');
  details.open = true;
  emit(details, 'toggle');
  select.value = 'region-split';
  emit(select, 'change');
  assert.match(h.el('setup-hint').textContent, /restarts the level at map start/);
  assert.equal(h.el('setup-apply').disabled, false);

  // Keys are ignored while the menu is open, and the stale frame never paints.
  const sentBefore = first.sent.length;
  assert.equal(emit(h.win, 'keydown', { code: 'KeyW' }).defaultPrevented, false);
  assert.equal(first.sent.length, sentBefore);

  emit(h.el('setup-apply'), 'click');
  assert.equal(first.readyState, 2);
  assert.equal(h.sockets.length, 1, 'new socket waits for the old one to close');
  assert.match(h.el('status').textContent, /Restarting with Region · split at map start/);
  assert.equal(h.painted.length, 1, 'last painted image is kept during the switch');
  assert.equal(h.el('setup-apply').disabled, true);

  emit(first, 'message', { data: frame(6, 'local') });
  h.frame(1000);
  assert.equal(h.painted.length, 1, 'stale old-socket frame must not paint');
  assert.ok(!first.sent.some((msg) => msg.type === 'painted' && msg.seq === 6));

  await h.finish(first, 1000, 'Setup changed');
  assert.match(h.el('status').textContent, /Restarting with Region · split/, 'old close does not overwrite status');
  assert.equal(h.sockets.length, 2);
  const [, second] = h.sockets;
  assert.equal(second.url, 'ws://localhost:8080/play?setup=region-split');

  ready(h, second, 'split');
  assert.equal(h.el('status').textContent, 'Playing · Region · split · split');
  emit(second, 'message', { data: frame(1) });
  h.frame(2000);
  assert.equal(h.painted.length, 2, 'sequence restarts at 1 on the new connection');
  assert.equal(h.el('source').textContent, 'split / 1');
  assert.deepEqual(second.sent.at(-1), { type: 'painted', seq: 1 });
  assert.equal(h.el('spare').hidden, true);
});

test('a rejected setup reports the failure, and Reconnect uses the applied setup', async () => {
  const h = await load({ manifest });
  const [first] = h.sockets;
  ready(h, first, 'local');
  const select = h.el('setup-select');
  select.value = 'cross-recovery';
  emit(select, 'change');
  emit(h.el('setup-apply'), 'click');
  await h.finish(first, 1000, 'Setup changed');
  const [, rejected] = h.sockets;
  await h.finish(rejected, 1008, 'Unknown setup');
  assert.match(h.el('status').textContent, /Setup did not start: Unknown setup/);
  assert.equal(h.el('connect').disabled, false);
  assert.equal(h.el('setup-current').textContent, 'Cross · recovery');

  emit(h.el('connect'), 'click');
  const retry = h.sockets.at(-1);
  assert.equal(retry.url, 'ws://localhost:8080/play?setup=cross-recovery');
});

test('recovery keeps warm spare and notices, and both clear when the setup changes', async () => {
  const h = await load({ manifest });
  const [first] = h.sockets;
  const select = h.el('setup-select');
  select.value = 'cross-recovery';
  emit(select, 'change');
  emit(h.el('setup-apply'), 'click');
  await h.finish(first, 1000, 'Setup changed');
  const [, second] = h.sockets;
  ready(h, second, 'recovery');
  assert.equal(h.el('spare').hidden, false);
  assert.equal(h.el('spare').disabled, false);
  h.say(second, { type: 'notice', text: 'Shadow not validated' });
  assert.equal(h.el('notice').textContent, 'Shadow not validated');
  assert.equal(h.el('notice').hidden, false);
  emit(h.el('spare'), 'click');
  assert.deepEqual(second.sent.at(-1), { type: 'spare' });

  select.value = 'local';
  emit(select, 'change');
  emit(h.el('setup-apply'), 'click');
  await h.finish(second, 1000, 'Setup changed');
  const third = h.sockets.at(-1);
  assert.equal(h.el('notice').hidden, true);
  ready(h, third, 'local');
  assert.equal(h.el('spare').hidden, true);
});

test('mouse look is opt-in, coalesces per paint, and sends only while locked and ready', async () => {
  const h = await load({ manifest });
  const [ws] = h.sockets;
  ready(h, ws, 'local');

  emit(h.doc, 'mousemove', { movementX: 30 });
  h.frame(0);
  assert.deepEqual(looks(ws), [], 'no look without the opt-in');

  emit(h.el('look'), 'click');
  assert.equal(h.lockCalls, 1);
  assert.equal(h.el('look').ariaPressed, 'true');
  assert.match(h.el('input-mode').textContent, /requested/);
  emit(h.doc, 'mousemove', { movementX: 40 });
  h.frame(5);
  assert.deepEqual(looks(ws), [], 'unlocked pointer sends nothing');

  h.grant();
  assert.match(h.el('input-mode').textContent, /pointer captured · Esc releases/);
  emit(h.doc, 'mousemove', { movementX: 10 });
  emit(h.doc, 'mousemove', { movementX: 5 });
  h.frame(10);
  h.frame(20);
  assert.deepEqual(looks(ws), [15], 'one coalesced packet per paint');

  emit(h.doc, 'mousemove', { movementX: 700 });
  h.frame(30);
  h.frame(40);
  h.frame(50);
  emit(h.doc, 'mousemove', { movementX: -40 });
  h.frame(60);
  assert.deepEqual(looks(ws), [15, 512, 188, -40], 'clamped to ±512 with the remainder carried');
});

test('blur, Escape and visibility release look and clear controls, without re-grabbing', async () => {
  const h = await load({ manifest });
  const [ws] = h.sockets;
  ready(h, ws, 'local');
  emit(h.el('look'), 'click');
  h.grant();
  emit(h.doc, 'mousemove', { movementX: 20 });
  h.frame(10);
  assert.deepEqual(looks(ws), [20]);

  emit(h.win, 'blur');
  assert.deepEqual(ws.sent.at(-1), { type: 'release' });
  emit(h.doc, 'mousemove', { movementX: 50 });
  h.frame(20);
  assert.deepEqual(looks(ws), [20], 'blurred window sends no look');
  emit(h.win, 'focus');

  emit(h.doc, 'mousemove', { movementX: 7 });
  h.frame(30);
  assert.deepEqual(looks(ws), [20, 7], 'focus restores look without a new click');

  h.release();
  assert.equal(h.el('look').ariaPressed, 'false');
  assert.match(h.el('input-mode').textContent, /Released \(Esc or browser\)/);
  emit(h.doc, 'mousemove', { movementX: 9 });
  h.frame(40);
  assert.deepEqual(looks(ws), [20, 7], 'released pointer sends nothing');
  assert.equal(h.lockCalls, 1, 'no automatic re-grab');

  emit(h.el('look'), 'click');
  h.grant();
  h.doc.hidden = true;
  emit(h.doc, 'visibilitychange');
  assert.deepEqual(ws.sent.at(-1), { type: 'release' });
  emit(h.doc, 'mousemove', { movementX: 9 });
  h.doc.hidden = false;
  h.frame(50);
  assert.deepEqual(looks(ws), [20, 7]);
});

test('opening the setup menu releases pointer lock and clears game controls', async () => {
  const h = await load({ manifest });
  const [ws] = h.sockets;
  ready(h, ws, 'local');
  emit(h.el('look'), 'click');
  h.grant();
  emit(h.doc, 'mousemove', { movementX: 10 });
  h.frame(10);
  emit(h.win, 'keydown', { code: 'KeyW' });
  assert.deepEqual(ws.sent.at(-1), { type: 'input', keys: KEY.forward });

  const details = h.el('setup-menu');
  details.open = true;
  emit(details, 'toggle');
  assert.equal(h.exitCalls, 1);
  assert.equal(h.el('look').ariaPressed, 'false');
  assert.match(h.el('input-mode').textContent, /Setup menu open/);
  assert.deepEqual(ws.sent.at(-1), { type: 'release' }, 'release clears the server keys and look delta');

  emit(h.doc, 'mousemove', { movementX: 99 });
  h.frame(20);
  assert.deepEqual(looks(ws), [10]);
  assert.equal(emit(h.win, 'keydown', { code: 'KeyW' }).defaultPrevented, false);

  details.open = false;
  emit(details, 'toggle');
  assert.equal(h.lockCalls, 1, 'closing the menu does not re-request the pointer');
  assert.match(h.el('input-mode').textContent, /Mouse look off/);
});

test('an unrelated pointer-lock event does not drop held keyboard keys', async () => {
  const h = await load({ manifest });
  const [ws] = h.sockets;
  ready(h, ws, 'local');
  emit(h.win, 'keydown', { code: 'KeyW' });
  const sent = ws.sent.length;
  h.doc.pointerLockElement = null;
  emit(h.doc, 'pointerlockchange');
  assert.equal(ws.sent.length, sent, 'no release or input-0 without a held lock');
  emit(h.win, 'keyup', { code: 'KeyW' });
  assert.deepEqual(ws.sent.at(-1), { type: 'input', keys: 0 });
});

test('form controls own their keys; game keys never leak into them', async () => {
  const h = await load({ manifest });
  const [ws] = h.sockets;
  ready(h, ws, 'local');
  for (const tagName of ['SELECT', 'INPUT', 'TEXTAREA', 'BUTTON', 'SUMMARY']) {
    const target = new Stub(tagName);
    assert.equal(emit(h.win, 'keydown', { code: 'ArrowUp', target }).defaultPrevented, false, tagName);
  }
  assert.deepEqual(ws.sent, []);
  assert.equal(emit(h.win, 'keydown', { code: 'ArrowUp', target: new Stub('CANVAS') }).defaultPrevented, true);
  assert.deepEqual(ws.sent, [{ type: 'input', keys: KEY.forward }]);
});

test('denied or failed pointer lock shows state and keeps keyboard control', async () => {
  const h = await load({ manifest, lock: 'deny' });
  const [ws] = h.sockets;
  ready(h, ws, 'local');
  emit(h.el('look'), 'click');
  await tick();
  assert.equal(h.el('look').ariaPressed, 'false');
  assert.match(h.el('input-mode').textContent, /Pointer lock denied · keyboard turning still works/);
  emit(h.win, 'keydown', { code: 'ArrowLeft' });
  assert.deepEqual(ws.sent.at(-1), { type: 'input', keys: KEY.left });
  emit(h.doc, 'pointerlockerror');
  assert.match(h.el('input-mode').textContent, /Pointer lock failed|denied|keyboard/);
});

test('the setup switch is clean when a previous socket is still closing', async () => {
  const h = await load({ manifest });
  const [first] = h.sockets;
  ready(h, first, 'local');
  emit(h.doc, 'mousemove', { movementX: 3 });
  const select = h.el('setup-select');
  select.value = 'building-full';
  emit(select, 'change');
  emit(h.el('setup-apply'), 'click');
  assert.equal(h.sockets.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.sockets.length, 1, 'still waiting for the close event');
  await h.finish(first, 1000, 'Setup changed');
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sockets[1].url, 'ws://localhost:8080/play?setup=building-full');
});

const matrixManifest = {
  defaultId: 'local',
  presets: [
    { id: 'local', label: 'Local · zero RTT', mode: 'local', matrix: { placement: 'local', strategy: 'full', kind: 'local' } },
    { id: 'container-tiles-real', label: 'Container · tiles', mode: 'fleet', matrix: { placement: 'container', strategy: 'tiles', kind: 'real' } },
    { id: 'container-tiles-sim', label: 'Container · tiles (sim)', mode: 'fleet', matrix: { placement: 'container', strategy: 'tiles', kind: 'simulated' } },
    { id: 'mixed-adaptive', label: 'Mixed · adaptive', mode: 'fleet', matrix: { placement: 'mixed', strategy: 'adaptive', kind: 'simulated' } },
    { id: 'region-split', label: 'Region · split', mode: 'split' },
  ],
};

// Flattens the stand-in tree so tests can find cells, buttons and their accessible names.
function walk(node, out = []) {
  out.push(node);
  for (const child of node.children ?? []) walk(child, out);
  return out;
}

function mapNodes(h) {
  return walk(h.el('setup-map'));
}

test('setup map: NxN grid, unavailable cells are labelled text, real and sim share a cell', async () => {
  const h = await load({ manifest: matrixManifest });
  const all = mapNodes(h);
  const rowHeads = all.filter((n) => n.tagName === 'TH' && n.getAttribute('scope') === 'row');
  const colHeads = all.filter((n) => n.tagName === 'TH' && n.getAttribute('scope') === 'col');
  const cells = all.filter((n) => n.tagName === 'TD');
  assert.equal(rowHeads.length, 6, 'six placement rows');
  assert.equal(colHeads.length, 7, 'corner plus six strategy columns');
  assert.equal(cells.length, 36, 'six by six cells');
  assert.deepEqual(rowHeads.map((n) => n.textContent), ['Local', 'Container', 'Building', 'Region', 'Remote region', 'Mixed']);
  assert.deepEqual(colHeads.slice(1).map((n) => n.textContent), ['Full', 'Split', 'Tiles', 'Race full', 'Race tiles', 'Adaptive']);
  const buttons = all.filter((n) => n.tagName === 'BUTTON');
  assert.equal(buttons.length, 4, 'one button per tagged preset; the container cell has two');
  const names = buttons.map((n) => n.getAttribute('aria-label'));
  assert.ok(names.includes('Container · Tiles · Real line: Container · tiles'));
  assert.ok(names.includes('Container · Tiles · Sim line: Container · tiles (sim)'));
  assert.ok(names.includes('Mixed · Adaptive · Sim line: Mixed · adaptive'));
  const texts = cells.map((n) => walk(n).filter((x) => x.getAttribute('class') === 'na').map((x) => x.textContent));
  assert.equal(texts.flat().filter((t) => t === 'Not applicable').length, 5, 'local row only has Full');
  assert.equal(texts.flat().filter((t) => t === 'Not configured').length, 28, 'empty cells are text, not just color');
  assert.equal(buttons.every((n) => n.getAttribute('type') === 'button'), true);
});

test('setup map: the dropdown names each tagged choice with its line kind', async () => {
  const h = await load({ manifest: matrixManifest });
  assert.equal(h.el('setup-current').textContent, 'Local · zero RTT · Local line');
  const options = h.el('setup-select').children.map((o) => o.textContent);
  assert.deepEqual(options, [
    'Local · zero RTT · Local line',
    'Container · tiles · Real line',
    'Container · tiles (sim) · Sim line',
    'Mixed · adaptive · Sim line',
    'Region · split',
  ]);
});

test('setup map: selecting a cell is the same as the dropdown, and Apply restarts with it', async () => {
  const h = await load({ manifest: matrixManifest });
  const [first] = h.sockets;
  ready(h, first, 'local');
  const sim = mapNodes(h).find((n) => n.getAttribute('aria-label') === 'Container · Tiles · Sim line: Container · tiles (sim)');
  emit(sim, 'click');
  assert.equal(h.el('setup-select').value, 'container-tiles-sim');
  assert.equal(sim.getAttribute('aria-pressed'), 'true');
  assert.equal(mapNodes(h).find((n) => n.getAttribute('aria-label') === 'Mixed · Adaptive · Sim line: Mixed · adaptive').getAttribute('aria-pressed'), 'false');
  assert.equal(h.el('setup-choice').textContent, 'Selected: Container · Tiles · Sim line');
  assert.equal(h.el('setup-apply').disabled, false);
  // Keyboard users get the same path: native buttons, no custom key handling.
  emit(h.el('setup-apply'), 'click');
  await h.finish(first, 1000, 'Setup changed');
  assert.equal(h.sockets.at(-1).url, 'ws://localhost:8080/play?setup=container-tiles-sim');
});

test('setup map: an untagged preset is still selectable from the dropdown', async () => {
  const h = await load({ manifest: matrixManifest });
  const select = h.el('setup-select');
  select.value = 'region-split';
  emit(select, 'change');
  assert.equal(h.el('setup-choice').textContent, 'Selected: Region · split · not on the setup map');
  assert.equal(h.el('setup-apply').disabled, false);
});
