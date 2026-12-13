// Compact scale-aware client protocol (v2 binary frames + JSON control messages).
// Pure ESM with zero imports: runs identically in Node and inlined in a plain browser .html file.

export const WIDTH = 320;
export const HEIGHT = 200;
export const PALETTE_BYTES = 768;
export const HEADER_V2_BYTES = 32;
export const FRAME_V2_MAGIC = 0x4432; // 'D2'
export const FLAG_PALETTE = 1;
export const FLAG_SPLIT = 2;
export const SOURCES = Object.freeze(['local', 'full', 'split', 'spare', 'fleet']);
export const SCALE_KEYS = Object.freeze(['1', '2x1', '2']);
export const STRATEGY_KEYS = Object.freeze(['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive']);
export const MODE_KEYS = Object.freeze(['solo', 'coop', 'deathmatch']);

export const KEY = Object.freeze({ forward: 1, back: 2, left: 4, right: 8,
  strafeLeft: 16, strafeRight: 32, fire: 64, use: 128 });
export const KEY_CODES = Object.freeze({ ArrowUp: KEY.forward, KeyW: KEY.forward,
  ArrowDown: KEY.back, KeyS: KEY.back, ArrowLeft: KEY.left, ArrowRight: KEY.right,
  KeyA: KEY.strafeLeft, KeyD: KEY.strafeRight, Space: KEY.fire, KeyE: KEY.use });

export function keyMask(codes) {
  let mask = 0;
  for (const code of codes) mask |= KEY_CODES[code] ?? 0;
  return mask;
}

// Relative pointer look: dx is signed integer pixels, positive is right.
export const LOOK_LIMIT = 512;
export const LOOK_SCALE = 24;

export function validLook(dx) {
  return Number.isInteger(dx) && dx >= -LOOK_LIMIT && dx <= LOOK_LIMIT;
}

export function clampLook(value) {
  return Math.max(-LOOK_LIMIT, Math.min(LOOK_LIMIT, value));
}

// Downstream Doom command: turn is positive for left, so a right look (dx > 0) subtracts.
export function command(seq, keys, look = 0) {
  if (!validLook(look)) throw new Error(`Invalid look delta: ${look}`);
  const axis = (plus, minus, magnitude) => (((keys & plus) !== 0) - ((keys & minus) !== 0)) * magnitude;
  return { seq, forward: axis(KEY.forward, KEY.back, 50), side: axis(KEY.strafeRight, KEY.strafeLeft, 40),
    turn: axis(KEY.left, KEY.right, 640) - look * LOOK_SCALE,
    buttons: ((keys & KEY.fire) ? 1 : 0) | ((keys & KEY.use) ? 2 : 0) };
}

// Game slug shared by sourceGame and transfer targets (case-insensitive, e.g. "pear-snake").
const GAME_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const HEX_RE = { 64: /^[0-9a-f]{64}$/i, 128: /^[0-9a-f]{128}$/i };
export const MAX_RTT_MS = 60000;

function validRtt(rtt) {
  return typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 && rtt <= MAX_RTT_MS;
}

function validGameId(id) {
  return typeof id === 'string' && GAME_ID_RE.test(id);
}

// Keet v1 proof as base64url (length 64..2048 chars).
const KEET_PROOF_RE = /^[A-Za-z0-9_-]{64,2048}$/;

function validHex(value, length) {
  return typeof value === 'string' && HEX_RE[length].test(value);
}

// Raw 1..48 chars, no control characters, trimmed length 1..24.
function validPlayerName(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 48) return false;
  if (CONTROL_RE.test(name)) return false;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 24;
}

// Client-to-server messages. Returns null for anything invalid.
export function parseClientMessageV2(raw, binary = false) {
  if (binary || raw === undefined || raw === null) return null;
  let msg;
  try {
    msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  switch (msg.type) {
    case 'input':
      return Number.isInteger(msg.keys) && msg.keys >= 0 && msg.keys <= 255 ? { type: 'input', keys: msg.keys } : null;
    case 'look':
      return validLook(msg.dx) ? { type: 'look', dx: msg.dx } : null;
    case 'release':
      return { type: 'release' };
    case 'painted':
      return msg;
    case 'ping': {
      if (typeof msg.t !== 'number' || !Number.isFinite(msg.t)) return null;
      if (msg.rtt === undefined) return { type: 'ping', t: msg.t };
      if (!validRtt(msg.rtt)) return null;
      return { type: 'ping', t: msg.t, rtt: msg.rtt };
    }
    case 'identify': {
      if (!validPlayerName(msg.name)) return null;
      const out = { type: 'identify', name: msg.name.trim() };
      if (msg.publicKey !== undefined) {
        if (!validHex(msg.publicKey, 64)) return null;
        out.publicKey = msg.publicKey;
      }
      if (msg.sourceGame !== undefined) {
        if (!validGameId(msg.sourceGame)) return null;
        out.sourceGame = msg.sourceGame;
      }
      if (msg.sig !== undefined) {
        if (!validHex(msg.sig, 128)) return null;
        out.sig = msg.sig;
      }
      if (msg.keetProof !== undefined) {
        if (typeof msg.keetProof !== 'string' || !KEET_PROOF_RE.test(msg.keetProof)) return null;
        out.keetProof = msg.keetProof;
      }
      return out;
    }
    case 'transfer':
      return validGameId(msg.target) ? { type: 'transfer', target: msg.target } : null;
    case 'restart':
      return { type: 'restart' };
    case 'config': {
      const out = { type: 'config' };
      let any = false;
      if (msg.scale !== undefined) {
        if (!SCALE_KEYS.includes(msg.scale)) return null;
        out.scale = msg.scale;
        any = true;
      }
      if (msg.strategy !== undefined) {
        if (!STRATEGY_KEYS.includes(msg.strategy)) return null;
        out.strategy = msg.strategy;
        any = true;
      }
      if (msg.mode !== undefined) {
        if (!MODE_KEYS.includes(msg.mode)) return null;
        out.mode = msg.mode;
        any = true;
      }
      return any ? out : null;
    }
    default:
      return null;
  }
}

function isU8Array(value, length) {
  return value instanceof Uint8Array && value.length === length;
}

// Encodes a frame. `frame` = { seq?, palette, indices, width?, height?, yawDelta?, elapsedMs?, serverFps?,
// source? | timing?: { source, leftMs, rightMs } }. `opts` may override any of those values.
export function encodeFrameV2(frame, opts = {}) {
  const width = opts.width ?? frame.width ?? WIDTH;
  const height = opts.height ?? frame.height ?? HEIGHT;
  const seq = opts.expectedSeq ?? frame.seq;
  const sourceName = frame.timing?.source ?? frame.source ?? 'full';
  const source = SOURCES.indexOf(sourceName);
  const yawDelta = opts.yawDelta ?? frame.yawDelta ?? 0;
  const elapsedMs = opts.elapsedMs ?? frame.elapsedMs ?? 0;
  const serverFps = opts.serverFps ?? frame.serverFps ?? 0;
  const includePalette = opts.includePalette ?? true;
  const leftMs = frame.timing?.leftMs ?? opts.leftMs ?? null;
  const rightMs = frame.timing?.rightMs ?? opts.rightMs ?? null;
  const splitTiming = leftMs !== null && rightMs !== null;
  const pixels = width * height;

  if (!Number.isInteger(width) || width < 1 || width > 0xffff || !Number.isInteger(height) || height < 1 || height > 0xffff) {
    throw new Error(`Invalid frame size ${width}x${height}`);
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) throw new Error(`Invalid frame seq ${seq}`);
  if (source < 0) throw new Error(`Invalid frame source ${sourceName}`);
  if (!Number.isInteger(yawDelta) || yawDelta < -32768 || yawDelta > 32767) throw new Error(`Invalid yawDelta ${yawDelta}`);
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(serverFps)) throw new Error('Invalid timing');
  if (splitTiming && (!Number.isFinite(leftMs) || !Number.isFinite(rightMs))) throw new Error('Invalid split timing');
  if (!isU8Array(frame.indices, pixels)) throw new Error(`Indices must be ${pixels} bytes`);
  if (includePalette && !isU8Array(frame.palette, PALETTE_BYTES)) throw new Error('Palette must be 768 bytes');

  const hasPalette = includePalette;
  const payload = (hasPalette ? PALETTE_BYTES : 0) + pixels;
  const bytes = new Uint8Array(HEADER_V2_BYTES + payload);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, FRAME_V2_MAGIC);
  bytes[2] = (hasPalette ? FLAG_PALETTE : 0) | (splitTiming ? FLAG_SPLIT : 0);
  bytes[3] = source;
  view.setUint32(4, seq);
  view.setUint16(8, width);
  view.setUint16(10, height);
  view.setInt16(12, yawDelta);
  view.setUint16(14, 0);
  view.setFloat32(16, elapsedMs);
  view.setFloat32(20, splitTiming ? leftMs : NaN);
  view.setFloat32(24, splitTiming ? rightMs : NaN);
  view.setFloat32(28, serverFps);
  let offset = HEADER_V2_BYTES;
  if (hasPalette) {
    bytes.set(frame.palette, offset);
    offset += PALETTE_BYTES;
  }
  bytes.set(frame.indices, offset);
  return bytes;
}

function toBytes(buffer) {
  if (buffer instanceof Uint8Array) return buffer;
  if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  throw new Error('Invalid frame buffer');
}

// Decodes a v2 frame. Returns null for stale frames (seq <= lastSeq).
// When hasPalette is 0 the returned palette is `cachedPalette` (throws if none); when 1 it is a fresh copy
// that the caller should store as the new cachedPalette.
export function decodeFrameV2(buffer, { lastSeq = -1, cachedPalette = null } = {}) {
  const bytes = toBytes(buffer);
  if (bytes.byteLength < HEADER_V2_BYTES) throw new Error('Frame too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== FRAME_V2_MAGIC) throw new Error('Invalid frame magic');
  const flags = bytes[2];
  const hasPalette = (flags & FLAG_PALETTE) !== 0;
  const splitTiming = (flags & FLAG_SPLIT) !== 0;
  const sourceCode = bytes[3];
  if (sourceCode >= SOURCES.length) throw new Error('Invalid frame source');
  const seq = view.getUint32(4);
  const width = view.getUint16(8);
  const height = view.getUint16(10);
  if (width < 1 || width > WIDTH || height < 1 || height > HEIGHT) throw new Error('Invalid frame size');
  if (view.getUint16(14) !== 0) throw new Error('Reserved bytes must be zero');
  const pixels = width * height;
  const expected = HEADER_V2_BYTES + (hasPalette ? PALETTE_BYTES : 0) + pixels;
  if (bytes.byteLength !== expected) throw new Error(`Invalid frame length ${bytes.byteLength}, expected ${expected}`);
  const yawDelta = view.getInt16(12);
  const elapsedMs = view.getFloat32(16);
  const leftMs = view.getFloat32(20);
  const rightMs = view.getFloat32(24);
  const serverFps = view.getFloat32(28);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error('Invalid frame timing');
  if (splitTiming ? !(Number.isFinite(leftMs) && Number.isFinite(rightMs)) : !(Number.isNaN(leftMs) && Number.isNaN(rightMs))) {
    throw new Error('Invalid split timing');
  }
  if (seq <= lastSeq) return null;

  let palette;
  if (hasPalette) {
    palette = bytes.slice(HEADER_V2_BYTES, HEADER_V2_BYTES + PALETTE_BYTES);
  } else {
    if (!isU8Array(cachedPalette, PALETTE_BYTES)) throw new Error('Palette missing for palette-less frame');
    palette = cachedPalette;
  }
  const indices = bytes.subarray(expected - pixels, expected);
  return {
    seq,
    source: SOURCES[sourceCode],
    width,
    height,
    yawDelta,
    elapsedMs,
    leftMs: splitTiming ? leftMs : null,
    rightMs: splitTiming ? rightMs : null,
    serverFps,
    palette,
    indices,
    hadPalette: hasPalette,
  };
}

export function palettesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// CPU reference conversion (fallback / tests). Output is RGBA, width*height*4 bytes.
export function toRGBA(frame, output) {
  const { palette, indices } = frame;
  for (let i = 0, dest = 0; i < indices.length; i++, dest += 4) {
    const color = indices[i] * 3;
    output[dest] = palette[color];
    output[dest + 1] = palette[color + 1];
    output[dest + 2] = palette[color + 2];
    output[dest + 3] = 255;
  }
  return output;
}
