// Helpers for the opt-in fleet matrix acceptance test (DOOM_MATRIX_URL).
// Pure functions here are unit-tested without Docker or network; the live
// WebSocket helpers only run when the acceptance test is enabled.
import { decodeFrame, FRAME_BYTES } from '../app/protocol.mjs';

export const PLACEMENTS = Object.freeze(['container', 'building', 'region', 'remote-region', 'mixed']);
export const STRATEGIES = Object.freeze(['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive']);
export const EXPECTED_CELLS = 31;

// The matrix as it must appear in the manifest: one `local` cell plus five
// simulated placement rows times six algorithm columns. Local has no fleet.
export function expectedCells() {
  const cells = [{ id: 'local', placement: 'local', strategy: null, kind: 'local' }];
  for (const placement of PLACEMENTS) {
    for (const strategy of STRATEGIES) {
      cells.push({ id: `${placement}-${strategy}`, placement, strategy, kind: 'simulated' });
    }
  }
  if (cells.length !== EXPECTED_CELLS) throw new Error(`matrix expected ${EXPECTED_CELLS} cells, got ${cells.length}`);
  return cells;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Validates a GET /setups.json body. Private fields (fleetFile, stateDir) must never appear.
export function validateSetupsManifest(body) {
  if (!isPlainObject(body) || typeof body.defaultId !== 'string' || !Array.isArray(body.presets)) {
    throw new Error('setups.json: expected {defaultId, presets[]}');
  }
  const ids = new Set();
  for (const preset of body.presets) {
    if (!isPlainObject(preset) || typeof preset.id !== 'string' || typeof preset.label !== 'string') {
      throw new Error('setups.json: preset needs id and label');
    }
    for (const key of ['fleetFile', 'stateDir', 'candidates', 'key', 'keyFile']) {
      if (key in preset) throw new Error(`setups.json: private field ${key} leaked for ${preset.id}`);
    }
    if (ids.has(preset.id)) throw new Error(`setups.json: duplicate id ${preset.id}`);
    ids.add(preset.id);
  }
  if (!ids.has(body.defaultId)) throw new Error('setups.json: defaultId not among presets');
  return body;
}

// Maps each expected matrix cell to the manifest preset that claims it. A cell
// is only counted once its preset is public-tagged with the matching matrix.
export function matchManifestCells(body) {
  const tagged = new Map();
  for (const preset of body.presets) {
    if (preset.matrix === undefined) continue;
    const key = `${preset.matrix.placement}-${preset.matrix.strategy}`;
    if (tagged.has(key)) throw new Error(`setups.json: duplicate matrix cell ${key}`);
    tagged.set(key, preset);
  }
  const missing = [];
  const found = [];
  for (const cell of expectedCells()) {
    const key = cell.strategy === null ? 'local' : `${cell.placement}-${cell.strategy}`;
    // The local cell is the mode:local preset (manifest id e.g. local-full), not a placement-strategy key.
    const preset = cell.strategy === null
      ? body.presets.find((p) => p.matrix?.kind === 'local' || p.id === 'local')
      : tagged.get(key);
    if (preset) found.push({ cell, preset }); else missing.push(cell.id);
  }
  return { found, missing };
}

// Normalizes one binary WS message into a checked frame. Throws on any defect.
export function normalizeFrame(data, lastSeq = 0) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buffer.byteLength !== FRAME_BYTES) throw new Error(`frame size ${buffer.byteLength} != ${FRAME_BYTES}`);
  const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const frame = decodeFrame(copy, lastSeq);
  if (frame === null) return null;
  for (let i = 0; i < frame.indices.length; i++) {
    if (frame.indices[i] > 255) throw new Error('index out of range');
  }
  return { ...frame, palette: Buffer.from(frame.palette), indices: Buffer.from(frame.indices) };
}

// Splits JSON control messages from binary frames. Returns {kind, value}.
export function classify(data, isBinary) {
  if (isBinary) return { kind: 'frame', value: data };
  let value;
  try { value = JSON.parse(data.toString()); } catch { throw new Error('non-JSON text message'); }
  if (!isPlainObject(value) || typeof value.type !== 'string') throw new Error('control message needs type');
  return { kind: value.type, value };
}

const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isMsOrNull = (v) => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

// Strict validator for the fleet JSON emitted on the current connection (app/controller.mjs).
// used[] is contributor objects {id, slot, x0, x1, arrivedMs}; the frame's receipt ranges must not overlap.
export function validateFleetMessage(msg) {
  if (msg.type !== 'fleet' || !Number.isInteger(msg.seq) || msg.seq < 1) throw new Error('bad fleet seq');
  if (!Array.isArray(msg.used)) throw new Error('bad used list');
  for (const c of msg.used) {
    if (!isPlainObject(c) || typeof c.id !== 'string' || !Number.isInteger(c.slot) || c.slot < 0 || c.slot > 15 ||
        !Number.isInteger(c.x0) || !Number.isInteger(c.x1) || c.x0 < 0 || c.x0 >= c.x1 || c.x1 > 320 ||
        typeof c.arrivedMs !== 'number' || !Number.isFinite(c.arrivedMs) || c.arrivedMs < 0) {
      throw new Error('bad used contributor');
    }
  }
  const sorted = [...msg.used].sort((a, b) => a.x0 - b.x0);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].x0 < sorted[i - 1].x1) throw new Error(`overlapping receipt ranges for ${sorted[i - 1].id} and ${sorted[i].id}`);
  }
  const stats = msg.stats;
  if (!isPlainObject(stats) || !Number.isInteger(stats.paintedFrames) || !Number.isInteger(stats.lastPaintedSeq) ||
      !Array.isArray(stats.peers)) {
    throw new Error('bad fleet stats');
  }
  for (const peer of stats.peers) {
    if (typeof peer.id !== 'string' || typeof peer.label !== 'string') throw new Error('peer missing id/label');
    if ('key' in peer || 'keyFile' in peer || 'path' in peer) throw new Error('fleet message leaked private identity');
    if (typeof peer.active !== 'boolean' || typeof peer.retired !== 'boolean') throw new Error(`peer ${peer.id}: bad state`);
    if (!isCount(peer.sent) || !isCount(peer.received) || !isCount(peer.painted) || !isCount(peer.failures)) {
      throw new Error(`peer ${peer.id}: bad counters`);
    }
    // Renamed pairs are emitted together and must agree (see fleetStats in app/controller.mjs).
    if (!isCount(peer.frameBytes) || peer.frameBytes !== peer.frameBytesReceived) throw new Error(`peer ${peer.id}: bad frame bytes`);
    if (!isCount(peer.paintedBytes)) throw new Error(`peer ${peer.id}: bad painted bytes`);
    if (!isMsOrNull(peer.latencyMs) || peer.latencyMs !== peer.latestLatencyMs) throw new Error(`peer ${peer.id}: bad latency`);
    if (!isMsOrNull(peer.meanLatencyMs) || !isMsOrNull(peer.rttMs)) throw new Error(`peer ${peer.id}: bad timing`);
  }
  return msg;
}

// Range of a tile role: full, left, right or x<start>-<end> (half-open, canonical).
export function roleCovers(role) {
  if (role === 'full') return [0, 320];
  if (role === 'left') return [0, 160];
  if (role === 'right') return [160, 320];
  const match = /^x(0|[1-9][0-9]{0,2})-(0|[1-9][0-9]{0,2})$/.exec(role);
  if (!match) throw new Error(`bad tile role ${role}`);
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!(start < end && end <= 320)) throw new Error(`bad tile range ${role}`);
  return [start, end];
}

// Fixed deadline helper; resolves with the value or rejects after ms.
export function timeout(ms, label) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return { promise, clear: () => clearTimeout(timer) };
}
