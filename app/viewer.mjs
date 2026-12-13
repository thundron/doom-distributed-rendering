import { decodeFrame, HEIGHT, keyMask, KEY_CODES, toRGBA, WIDTH } from './protocol.mjs';

export const LOOK_LIMIT = 512;
const MAX_PENDING_LOOK = 4096;
const MANIFEST_TIMEOUT_MS = 3000;
const CLOSE_WAIT_MS = 1500;
const SETUP_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SETUP_MODES = new Set(['local', 'full', 'split', 'recovery', 'fleet']);
// Form controls own their keystrokes; game keys must not leak into them.
const FORM_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'SUMMARY']);
const CLOSED = 3;
// Fleet setup map: rows are placements, columns are architecture strategies (both fixed, ordered).
const PLACEMENTS = [
  ['local', 'Local'], ['container', 'Container'], ['building', 'Building'],
  ['region', 'Region'], ['remote-region', 'Remote region'], ['mixed', 'Mixed'],
];
const STRATEGIES = [
  ['full', 'Full'], ['split', 'Split'], ['tiles', 'Tiles'],
  ['race-full', 'Race full'], ['race-tiles', 'Race tiles'], ['adaptive', 'Adaptive'],
];
const PLACEMENT_LABEL = new Map(PLACEMENTS);
const STRATEGY_LABEL = new Map(STRATEGIES);
// Every active choice names its line kind in words; color is never the only signal.
const KIND_LONG = { real: 'Real line', simulated: 'Sim line', local: 'Local line' };
const KIND_ORDER = ['real', 'simulated', 'local'];
const FLEET_RENDER_MS = 200;
const FLEET_PEER_LIMIT = 64;
const FLEET_ID = /^[A-Za-z0-9._-]{1,64}$/;
const FLEET_SLOTS = 16;
const FLEET_WIDTH = 320;

const byId = (id) => document.getElementById(id);
const canvas = byId('game');
const ctx = canvas.getContext('2d', { alpha: false });
const image = ctx.createImageData(WIDTH, HEIGHT);
const status = byId('status');
const notice = byId('notice');
const connectButton = byId('connect');
const spareButton = byId('spare');
const lookButton = byId('look');
const inputMode = byId('input-mode');
const setupMenu = byId('setup-menu');
const setupSummary = byId('setup-summary');
const setupCurrent = byId('setup-current');
const setupSelect = byId('setup-select');
const setupHint = byId('setup-hint');
const setupApply = byId('setup-apply');
const setupMap = byId('setup-map');
const setupChoice = byId('setup-choice');
const source = byId('source');
const elapsed = byId('elapsed');
const tiles = byId('tiles');
const skew = byId('skew');
const fps = byId('fps');
const fleetHud = byId('fleet-hud');
const fleetSummary = byId('fleet-summary');
const fleetUsed = byId('fleet-used');
const fleetTotals = byId('fleet-totals');
const fleetRows = byId('fleet-rows');
const keys = new Set();
const ms = (value) => `${value.toFixed(1)} ms`;
const lookSupported = typeof canvas.requestPointerLock === 'function' && 'pointerLockElement' in document;

let socket;
let ready = false;
let sentKeys = 0;
let lastDrawn = 0;
let pendingFrame;
let protocolError;
let sampleStart;
let samplePaints = 0;
let setups;
let activeId;
let selectedId;
let generation = 0;
let menuOpen = false;
let blurred = false;
let lookWanted = false;
let lookError = '';
let lookSent = false;
let pendingLook = 0;
let fleetSeq = -1;
let fleetLatest;
let fleetShownAt = 0;
let fleetTimer;

// Validates the public manifest (`GET /setups.json`). Throws on any unexpected shape.
export function parseSetups(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.presets)) throw new Error('invalid setup list');
  if (value.presets.length < 1 || value.presets.length > 32) throw new Error('invalid setup count');
  const ids = new Set();
  const cells = new Set();
  const presets = value.presets.map((preset) => {
    if (!preset || typeof preset !== 'object' || typeof preset.id !== 'string' || !SETUP_ID.test(preset.id) ||
        typeof preset.label !== 'string' || !preset.label.trim() || preset.label.length > 120 ||
        !SETUP_MODES.has(preset.mode) || ids.has(preset.id)) {
      throw new Error('invalid setup entry');
    }
    ids.add(preset.id);
    const entry = { id: preset.id, label: preset.label.trim(), mode: preset.mode };
    if (preset.matrix !== undefined) {
      entry.matrix = parseMatrix(preset.matrix);
      const cell = `${entry.matrix.placement}|${entry.matrix.strategy}|${entry.matrix.kind}`;
      if (cells.has(cell)) throw new Error('duplicate setup matrix cell');
      cells.add(cell);
    }
    return entry;
  });
  if (typeof value.defaultId !== 'string' || !ids.has(value.defaultId)) throw new Error('invalid default setup');
  return { defaultId: value.defaultId, presets };
}

// A tagged preset names one map cell. Local is the only placement for Full; Local is the only local kind.
export function parseMatrix(value) {
  if (!value || typeof value !== 'object' || !PLACEMENT_LABEL.has(value.placement) ||
      !STRATEGY_LABEL.has(value.strategy) || !Object.hasOwn(KIND_LONG, value.kind)) {
    throw new Error('invalid setup matrix');
  }
  const local = value.placement === 'local';
  if (local !== (value.kind === 'local') || (local && value.strategy !== 'full')) throw new Error('invalid setup matrix');
  return { placement: value.placement, strategy: value.strategy, kind: value.kind };
}

// Without a manifest the viewer uses the legacy single-setup route.
export function playUrl(host, setupId) {
  const query = setupId === undefined ? '' : `?setup=${encodeURIComponent(setupId)}`;
  return `ws://${host}/play${query}`;
}

// Validates a {type:'fleet'} controller message; throws on any unexpected shape.
export function parseFleet(msg) {
  const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
  const isMs = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const isText = (v) => typeof v === 'string' && v.length <= 120;
  // used[] is the controller's contributor list: {id, slot, x0, x1, arrivedMs}, half-open [x0, x1) within the frame width.
  const isRange = (c) => Number.isSafeInteger(c.x0) && Number.isSafeInteger(c.x1) &&
    c.x0 >= 0 && c.x0 < c.x1 && c.x1 <= FLEET_WIDTH;
  const parseContributor = (c) => {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !FLEET_ID.test(c.id) ||
        !(Number.isSafeInteger(c.slot) && c.slot >= 0 && c.slot < FLEET_SLOTS) || !isRange(c) ||
        !(typeof c.arrivedMs === 'number' && Number.isFinite(c.arrivedMs) && c.arrivedMs >= 0)) {
      throw new Error('invalid fleet contributor');
    }
    return { id: c.id, slot: c.slot, x0: c.x0, x1: c.x1, arrivedMs: c.arrivedMs };
  };
  if (!isCount(msg.seq) || !Array.isArray(msg.used) || msg.used.length > FLEET_PEER_LIMIT) {
    throw new Error('invalid fleet message');
  }
  const used = msg.used.map(parseContributor);
  const stats = msg.stats;
  if (!stats || typeof stats !== 'object' || !isCount(stats.paintedFrames) ||
      !(stats.lastPaintedSeq === null || isCount(stats.lastPaintedSeq)) ||
      !Array.isArray(stats.peers) || stats.peers.length > FLEET_PEER_LIMIT) throw new Error('invalid fleet stats');
  const peers = stats.peers.map((peer) => {
    // The controller emits each renamed pair (frameBytes/frameBytesReceived, latencyMs/latestLatencyMs) together and equal.
    if (!peer || typeof peer !== 'object' || typeof peer.id !== 'string' || !FLEET_ID.test(peer.id) ||
        !isText(peer.label) || !isText(peer.location) ||
        !(peer.slot === null || (isCount(peer.slot) && peer.slot < 64))) {
      throw new Error('invalid fleet peer');
    }
    if (!isCount(peer.sent) || !isCount(peer.received) || !isCount(peer.painted) ||
        !isCount(peer.frameBytes) || peer.frameBytes !== peer.frameBytesReceived ||
        !isCount(peer.paintedBytes) || !isCount(peer.failures) ||
        !isMs(peer.latencyMs) || peer.latencyMs !== peer.latestLatencyMs ||
        !isMs(peer.meanLatencyMs) || !isMs(peer.rttMs) ||
        typeof peer.active !== 'boolean' || typeof peer.retired !== 'boolean') {
      throw new Error('invalid fleet peer');
    }
    return {
      id: peer.id, label: peer.label, location: peer.location, slot: peer.slot,
      active: peer.active, retired: peer.retired,
      sent: peer.sent, received: peer.received, painted: peer.painted, failures: peer.failures,
      frameBytes: peer.frameBytes, paintedBytes: peer.paintedBytes,
      latencyMs: peer.latencyMs, meanLatencyMs: peer.meanLatencyMs, rttMs: peer.rttMs,
    };
  });
  return { seq: msg.seq, used, paintedFrames: stats.paintedFrames, lastPaintedSeq: stats.lastPaintedSeq, peers };
}

// Splits accumulated horizontal pixels into one signed packet within the wire range.
export function takeLookPacket(pending) {
  const value = Number.isFinite(pending) ? pending : 0;
  const dx = Math.max(-LOOK_LIMIT, Math.min(LOOK_LIMIT, Math.trunc(value)));
  return { dx, rest: value - dx };
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function sendKeys() {
  const mask = keyMask(keys);
  if (!ready || mask === sentKeys) return;
  sentKeys = mask;
  send({ type: 'input', keys: mask });
}

function lookLocked() {
  return lookSupported && document.pointerLockElement === canvas;
}

function canSendLook() {
  return ready && !menuOpen && !blurred && !document.hidden && lookLocked();
}

// Drops every held key and pending look delta. A server release is sent only when look was live.
function releaseControls() {
  pendingLook = 0;
  keys.clear();
  if (lookSent) {
    lookSent = false;
    sentKeys = 0;
    send({ type: 'release' });
  }
  sendKeys();
}

function gameKey(event) {
  return ready && !menuOpen && !FORM_TAGS.has(event.target?.tagName) && Object.hasOwn(KEY_CODES, event.code) &&
    !event.altKey && !event.metaKey && !event.ctrlKey;
}

window.addEventListener('keydown', (event) => {
  if (!gameKey(event)) return;
  event.preventDefault();
  keys.add(event.code);
  sendKeys();
});
window.addEventListener('keyup', (event) => {
  if (!keys.delete(event.code)) return;
  event.preventDefault();
  sendKeys();
});
window.addEventListener('blur', () => {
  blurred = true;
  releaseControls();
});
window.addEventListener('focus', () => { blurred = false; });
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseControls(); });
window.addEventListener('pagehide', () => {
  releaseControls();
  socket?.close();
});

function flushLook() {
  if (!pendingLook) return;
  if (!canSendLook()) {
    pendingLook = 0;
    return;
  }
  const { dx, rest } = takeLookPacket(pendingLook);
  pendingLook = rest;
  if (dx !== 0) {
    lookSent = true;
    send({ type: 'look', dx });
  }
}

function paint(now) {
  if (sampleStart === undefined) sampleStart = now;
  flushLook();
  if (pendingFrame) {
    const frame = pendingFrame;
    pendingFrame = undefined;
    // Decode has validated the entire tick including its matching palette.
    toRGBA(frame, image.data);
    ctx.putImageData(image, 0, 0);
    lastDrawn = frame.seq;
    samplePaints++;
    source.textContent = `${frame.source} / ${frame.seq}`;
    elapsed.textContent = ms(frame.elapsedMs);
    tiles.textContent = frame.leftMs === null ? '—' : `${ms(frame.leftMs)} / ${ms(frame.rightMs)}`;
    skew.textContent = frame.leftMs === null ? '—' : ms(Math.abs(frame.leftMs - frame.rightMs));
    send({ type: 'painted', seq: frame.seq });
  }
  if (now - sampleStart >= 1000) {
    fps.textContent = `${(1000 * samplePaints / (now - sampleStart)).toFixed(1)} fps`;
    sampleStart = now;
    samplePaints = 0;
  }
  requestAnimationFrame(paint);
}
requestAnimationFrame(paint);

document.addEventListener('mousemove', (event) => {
  if (!canSendLook()) return;
  const dx = Number.isFinite(event.movementX) ? event.movementX : 0;
  pendingLook = Math.max(-MAX_PENDING_LOOK, Math.min(MAX_PENDING_LOOK, pendingLook + dx));
});

function modeText() {
  if (!lookSupported) return 'Mouse look unavailable in this browser · keyboard controls only';
  if (menuOpen) return 'Setup menu open · game input paused · cursor free';
  if (lookLocked()) return 'Mouse look on · pointer captured · Esc releases';
  if (lookWanted) return 'Mouse look requested · click the game view to capture';
  return lookError || 'Mouse look off · cursor free';
}

function renderLook() {
  lookButton.disabled = !lookSupported;
  lookButton.ariaPressed = String(lookWanted || lookLocked());
  inputMode.textContent = modeText();
}

function denyLook(text) {
  lookWanted = false;
  lookError = text;
  releaseControls();
  renderLook();
}

function requestLook() {
  if (!lookSupported || menuOpen || lookLocked()) return;
  lookWanted = true;
  lookError = '';
  renderLook();
  try {
    const request = canvas.requestPointerLock();
    request?.catch?.(() => denyLook('Pointer lock denied · keyboard turning still works'));
  } catch {
    denyLook('Pointer lock unavailable · keyboard turning still works');
  }
}

function stopLook(text = '') {
  lookWanted = false;
  lookError = text;
  releaseControls();
  if (lookLocked()) document.exitPointerLock?.();
  renderLook();
}

// Browser or Escape release: the switch must reflect reality and never re-grab on its own.
// Controls are released only when a held lock ends, so unrelated lock events keep keyboard input.
let lockHeld = false;
document.addEventListener('pointerlockchange', () => {
  const wasHeld = lockHeld;
  lockHeld = lookLocked();
  if (lockHeld) {
    lookError = '';
  } else if (wasHeld) {
    if (lookWanted) {
      lookWanted = false;
      lookError = 'Released (Esc or browser). Turn Mouse look on to capture again.';
    }
    releaseControls();
  }
  renderLook();
});
document.addEventListener('pointerlockerror', () => denyLook('Pointer lock failed in this browser'));

lookButton.addEventListener('click', () => {
  if (lookWanted || lookLocked()) stopLook('');
  else requestLook();
});
canvas.addEventListener('click', () => {
  if (lookWanted && !lookLocked()) requestLook();
});

function setupLabel(id) {
  return setups?.presets.find((preset) => preset.id === id)?.label;
}

function statusText(text, mode) {
  return [text, setupLabel(activeId), mode].filter(Boolean).join(' · ');
}

function renderSetup() {
  setupMenu.hidden = !setups;
  if (!setups) return;
  const running = presetTitle(activeId) ?? activeId;
  setupCurrent.textContent = running;
  setupSelect.value = selectedId;
  setupApply.disabled = selectedId === activeId;
  setupChoice.textContent = choiceText(selectedId);
  renderMap();
  setupHint.textContent = selectedId === activeId
    ? `Running ${running}. Choosing another setup restarts the level at map start.`
    : `Applying restarts the level at map start with ${presetTitle(selectedId)}. Current progress is lost; the network is not reconfigured live.`;
}

function setMenuOpen(open) {
  if (open === menuOpen) return;
  menuOpen = open;
  if (open) {
    stopLook('');
  } else {
    lookError = '';
    renderLook();
  }
}

setupMenu.addEventListener('toggle', () => setMenuOpen(setupMenu.open));
setupMenu.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  setupMenu.open = false;
  setMenuOpen(false);
  setupSummary.focus({ preventScroll: true });
});
setupSelect.addEventListener('change', () => {
  if (!setupLabel(setupSelect.value)) return;
  selectedId = setupSelect.value;
  renderSetup();
});
setupApply.addEventListener('click', () => {
  if (!setups || selectedId === activeId || !setupLabel(selectedId)) return;
  setupMenu.open = false;
  setMenuOpen(false);
  setupSummary.focus({ preventScroll: true });
  switchTo(selectedId);
});

function node(tag, text, attrs = {}) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  return element;
}

function presetFor(id) {
  return setups?.presets.find((preset) => preset.id === id);
}

// Tagged presets carry their line kind so the dropdown and summary never hide real vs sim.
function presetTitle(id) {
  const preset = presetFor(id);
  if (!preset) return undefined;
  return preset.matrix ? `${preset.label} · ${KIND_LONG[preset.matrix.kind]}` : preset.label;
}

function choiceText(id) {
  const preset = presetFor(id);
  if (!preset) return '';
  if (!preset.matrix) return `Selected: ${preset.label} · not on the setup map`;
  const { placement, strategy, kind } = preset.matrix;
  return `Selected: ${PLACEMENT_LABEL.get(placement)} · ${STRATEGY_LABEL.get(strategy)} · ${KIND_LONG[kind]}`;
}

let mapChoices = [];

function chooseSetup(id) {
  if (!setupLabel(id)) return;
  selectedId = id;
  renderSetup();
}

// Unavailable cells are text, not just color: "Not configured" or "Not applicable" for local rows.
function mapCell(placement, strategy, presets) {
  if (placement === 'local' && strategy !== 'full') return [node('span', 'Not applicable', { class: 'na' })];
  if (presets.length === 0) return [node('span', 'Not configured', { class: 'na' })];
  return [...presets]
    .sort((a, b) => KIND_ORDER.indexOf(a.matrix.kind) - KIND_ORDER.indexOf(b.matrix.kind))
    .map((preset) => {
      const { kind } = preset.matrix;
      const button = node('button', KIND_LONG[kind], { type: 'button', class: 'cell-choice', 'data-kind': kind });
      button.setAttribute('aria-label', `${PLACEMENT_LABEL.get(placement)} · ${STRATEGY_LABEL.get(strategy)} · ${KIND_LONG[kind]}: ${preset.label}`);
      button.addEventListener('click', () => chooseSetup(preset.id));
      mapChoices.push({ id: preset.id, button });
      return button;
    });
}

function buildMap(presets) {
  const cellsByKey = new Map();
  for (const preset of presets) {
    if (!preset.matrix) continue;
    const key = `${preset.matrix.placement}|${preset.matrix.strategy}`;
    cellsByKey.set(key, [...(cellsByKey.get(key) ?? []), preset]);
  }
  mapChoices = [];
  const head = node('tr');
  head.replaceChildren(node('th', 'Placement', { scope: 'col' }),
    ...STRATEGIES.map(([, label]) => node('th', label, { scope: 'col' })));
  const rows = PLACEMENTS.map(([placement, label]) => {
    const row = node('tr');
    row.replaceChildren(node('th', label, { scope: 'row' }), ...STRATEGIES.map(([strategy]) => {
      const cell = node('td');
      cell.replaceChildren(...mapCell(placement, strategy, cellsByKey.get(`${placement}|${strategy}`) ?? []));
      return cell;
    }));
    return row;
  });
  const thead = node('thead');
  thead.replaceChildren(head);
  const tbody = node('tbody');
  tbody.replaceChildren(...rows);
  const table = node('table', undefined, { class: 'setup-grid' });
  table.replaceChildren(node('caption', 'Setup map: placement rows by architecture columns. Select a cell, then Apply and restart.'), thead, tbody);
  setupMap.replaceChildren(table);
  renderMap();
}

function renderMap() {
  for (const { id, button } of mapChoices) button.setAttribute('aria-pressed', String(id === selectedId));
}

function resetFleet() {
  clearTimeout(fleetTimer);
  fleetTimer = undefined;
  fleetSeq = -1;
  fleetLatest = undefined;
  fleetShownAt = 0;
  fleetHud.hidden = true;
  fleetSummary.textContent = '';
  fleetUsed.textContent = '';
  fleetTotals.textContent = '';
  // Plain clearing: runs at startup too, on minimal DOM stand-ins without replaceChildren.
  fleetRows.textContent = '';
}

function renderFleet() {
  clearTimeout(fleetTimer);
  fleetTimer = undefined;
  const latest = fleetLatest;
  if (!latest) return;
  fleetShownAt = Date.now();
  const names = new Map(latest.peers.map((peer) => [peer.id, peer.label || peer.id]));
  const contributing = new Set(latest.used.map((c) => c.id));
  fleetHud.hidden = false;
  fleetSummary.textContent = `${latest.used.length} contributing · ${latest.paintedFrames} painted`;
  // Labeled half-open ranges, e.g. "Peer a [0, 160)"; the object shape is kept in state.
  fleetUsed.textContent = `Latest painted contributors: ${latest.used.map((c) => `${names.get(c.id) ?? c.id} [${c.x0}, ${c.x1})`).join(', ') || 'none'}`;
  fleetTotals.textContent = `Painted frames ${latest.paintedFrames} · last painted seq ${latest.lastPaintedSeq ?? '—'}`;
  fleetRows.replaceChildren(...latest.peers.map((peer) => {
    const row = node('tr');
    const state = peer.retired ? 'retired' : peer.active ? 'active' : 'idle';
    row.replaceChildren(
      node('th', peer.label || peer.id, { scope: 'row' }),
      node('td', peer.location || '—'),
      node('td', peer.slot === null ? '—' : String(peer.slot)),
      node('td', String(peer.sent)),
      node('td', String(peer.received)),
      node('td', String(peer.painted)),
      node('td', `${(peer.frameBytes / (1024 * 1024)).toFixed(2)} MB`),
      // Unused bytes: frame bytes received but not present in any painted frame.
      node('td', `${((peer.frameBytes - peer.paintedBytes) / (1024 * 1024)).toFixed(2)} MB`),
      node('td', peer.latencyMs === null ? '—' : ms(peer.latencyMs)),
      node('td', peer.rttMs === null ? '—' : ms(peer.rttMs)),
      node('td', `${contributing.has(peer.id) ? 'painting · ' : ''}${state}`),
    );
    return row;
  }));
}

// Fleet stats never touch the paint path; bursts render at most every FLEET_RENDER_MS.
function handleFleet(msg) {
  const next = parseFleet(msg);
  if (next.seq < fleetSeq) return;
  fleetSeq = next.seq;
  fleetLatest = next;
  const wait = FLEET_RENDER_MS - (Date.now() - fleetShownAt);
  if (wait <= 0) renderFleet();
  else if (fleetTimer === undefined) fleetTimer = setTimeout(renderFleet, wait);
}

function waitForClose(ws) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, CLOSE_WAIT_MS);
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

// Each switch gets a generation. Old sockets are detached before close, so their
// late events cannot touch state, and a new socket opens only after the old one closes.
function switchTo(id) {
  const gen = ++generation;
  const previous = socket;
  const restarting = previous !== undefined;
  releaseControls();
  socket = undefined;
  ready = false;
  pendingFrame = undefined;
  protocolError = undefined;
  resetFleet();
  lastDrawn = 0;
  sentKeys = 0;
  lookSent = false;
  pendingLook = 0;
  activeId = id;
  selectedId = id;
  notice.hidden = true;
  spareButton.hidden = true;
  spareButton.disabled = true;
  connectButton.disabled = true;
  renderSetup();
  const label = setupLabel(id);
  status.textContent = restarting ? `Restarting${label ? ` with ${label}` : ''} at map start…` : 'Connecting…';
  if (previous && previous.readyState < CLOSED) previous.close(1000, 'Setup changed');
  if (previous && previous.readyState < CLOSED) {
    waitForClose(previous).then(() => openSocket(gen, id));
  } else {
    openSocket(gen, id);
  }
}

function openSocket(gen, id) {
  if (gen !== generation) return;
  const ws = new WebSocket(playUrl(location.host, setups ? id : undefined));
  socket = ws;
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('message', ({ data }) => {
    if (socket !== ws || protocolError) return;
    try {
      if (typeof data === 'string') {
        const msg = JSON.parse(data);
        if (msg.type === 'fleet') {
          handleFleet(msg);
          return;
        }
        if (typeof msg.text !== 'string') throw new Error('Invalid status');
        if (msg.type === 'ready') {
          ready = true;
          status.textContent = statusText(msg.text, msg.mode);
          spareButton.hidden = msg.mode !== 'recovery';
          spareButton.disabled = spareButton.hidden;
          if (!menuOpen) canvas.focus({ preventScroll: true });
        } else if (msg.type === 'notice') {
          notice.textContent = msg.text;
          notice.hidden = false;
          spareButton.disabled = false;
        } else if (msg.type === 'status') {
          status.textContent = statusText(msg.text, msg.mode);
        } else {
          throw new Error('Unknown status');
        }
      } else {
        const frame = decodeFrame(data, pendingFrame?.seq ?? lastDrawn);
        if (frame) pendingFrame = frame;
      }
    } catch (error) {
      protocolError = error.message;
      pendingFrame = undefined;
      ws.close(4002, 'Invalid viewer message');
    }
  });
  ws.addEventListener('close', (event) => {
    if (socket !== ws) return;
    const started = ready;
    ready = false;
    pendingFrame = undefined;
    releaseControls();
    connectButton.disabled = false;
    spareButton.disabled = true;
    const reason = protocolError || event.reason || `connection closed (${event.code})`;
    status.textContent = !started && setups
      ? `Setup did not start: ${reason}. Last painted frame held; choose a setup and Apply, or Reconnect.`
      : `Disconnected: ${reason}. Last painted frame held.`;
    renderLook();
  });
}

function connect() {
  switchTo(activeId);
}

spareButton.addEventListener('click', () => {
  if (!ready) return;
  spareButton.disabled = true;
  canvas.focus({ preventScroll: true });
  send({ type: 'spare' });
});
connectButton.addEventListener('click', connect);

async function loadSetups() {
  try {
    const response = await fetch('/setups.json', { cache: 'no-store', signal: AbortSignal.timeout?.(MANIFEST_TIMEOUT_MS) });
    if (response.status === 404) return undefined; // Older server: single setup, no menu.
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return parseSetups(await response.json());
  } catch (error) {
    return { error: error.message || String(error) };
  }
}

const loaded = await loadSetups();
if (loaded?.error) {
  setups = undefined;
} else {
  setups = loaded;
}
if (setups) {
  activeId = setups.defaultId;
  selectedId = activeId;
  setupSelect.replaceChildren(...setups.presets.map((preset) => {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = presetTitle(preset.id);
    return option;
  }));
  buildMap(setups.presets);
}
resetFleet();
renderSetup();
renderLook();
connect();
if (loaded?.error) {
  notice.textContent = `Setup list unavailable (${loaded.error}); playing the default single setup.`;
  notice.hidden = false;
}
