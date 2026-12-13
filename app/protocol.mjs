// Shared by the HTTP/WS process and browser. Network header uses big endian.
export const WIDTH = 320;
export const HEIGHT = 200;
export const PALETTE_BYTES = 256 * 3;
export const PIXELS = WIDTH * HEIGHT;
export const HEADER_BYTES = 29;
export const FRAME_BYTES = HEADER_BYTES + PALETTE_BYTES + PIXELS;
export const MAX_SEQ = 0x7fffffff;
const SOURCES = ['local', 'full', 'split', 'spare'];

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
// Keyboard turn is at most 640 and look at most 512 * 24 = 12288, well inside int16.
export function command(seq, keys, look = 0) {
  if (!validLook(look)) throw new Error(`Invalid look delta: ${look}`);
  const axis = (plus, minus, magnitude) => (((keys & plus) !== 0) - ((keys & minus) !== 0)) * magnitude;
  return { seq, forward: axis(KEY.forward, KEY.back, 50), side: axis(KEY.strafeRight, KEY.strafeLeft, 40),
    turn: axis(KEY.left, KEY.right, 640) - look * LOOK_SCALE,
    buttons: ((keys & KEY.fire) ? 1 : 0) | ((keys & KEY.use) ? 2 : 0) };
}

// Client-to-server WebSocket messages. Returns null for anything not valid.
export function parseClientMessage(raw, binary = false) {
  if (binary) return null;
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return null; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  switch (msg.type) {
    case 'input':
      return Number.isInteger(msg.keys) && msg.keys >= 0 && msg.keys <= 255 ? msg : null;
    case 'look':
      return validLook(msg.dx) ? { type: 'look', dx: msg.dx } : null;
    case 'release':
      return { type: 'release' };
    case 'painted':
    case 'spare':
      return msg;
    default:
      return null;
  }
}

function validSeq(seq) {
  return Number.isInteger(seq) && seq >= 1 && seq <= MAX_SEQ;
}

function validTime(value) {
  return Number.isFinite(value) && value >= 0;
}

export function encodeFrame(frame, expectedSeq, elapsedMs) {
  const { seq, palette, indices, timing } = frame;
  const source = SOURCES.indexOf(timing?.source);
  const leftMs = timing?.leftMs ?? null;
  const rightMs = timing?.rightMs ?? null;
  if (!validSeq(seq) || seq !== expectedSeq || palette?.length !== PALETTE_BYTES ||
      indices?.length !== PIXELS || !(palette instanceof Uint8Array) || !(indices instanceof Uint8Array) ||
      source < 0 || !validTime(elapsedMs) ||
      (source >= 2 ? !validTime(leftMs) || !validTime(rightMs) : leftMs !== null || rightMs !== null)) {
    throw new Error(`Invalid complete frame for tic ${expectedSeq}`);
  }
  const bytes = new Uint8Array(FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, seq);
  view.setFloat64(4, elapsedMs);
  view.setFloat64(12, leftMs ?? NaN);
  view.setFloat64(20, rightMs ?? NaN);
  view.setUint8(28, source);
  bytes.set(palette, HEADER_BYTES);
  bytes.set(indices, HEADER_BYTES + PALETTE_BYTES);
  return bytes;
}

export function decodeFrame(buffer, lastSeq = 0) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== FRAME_BYTES) throw new Error('Invalid frame size');
  const view = new DataView(buffer);
  const seq = view.getUint32(0);
  if (!validSeq(seq)) throw new Error('Invalid frame sequence');
  if (seq <= lastSeq) return null;
  const source = view.getUint8(28);
  const elapsedMs = view.getFloat64(4);
  const leftMs = view.getFloat64(12);
  const rightMs = view.getFloat64(20);
  if (!SOURCES[source] || !validTime(elapsedMs) ||
      (source >= 2 ? !validTime(leftMs) || !validTime(rightMs) : !Number.isNaN(leftMs) || !Number.isNaN(rightMs))) {
    throw new Error('Invalid frame timing');
  }
  return { seq, source: SOURCES[source], elapsedMs, leftMs: source >= 2 ? leftMs : null,
    rightMs: source >= 2 ? rightMs : null, palette: new Uint8Array(buffer, HEADER_BYTES, PALETTE_BYTES),
    indices: new Uint8Array(buffer, HEADER_BYTES + PALETTE_BYTES, PIXELS) };
}

export function toRGBA({ palette, indices }, output) {
  for (let i = 0, dest = 0; i < PIXELS; i++, dest += 4) {
    const color = indices[i] * 3;
    output[dest] = palette[color];
    output[dest + 1] = palette[color + 1];
    output[dest + 2] = palette[color + 2];
    output[dest + 3] = 255;
  }
}
