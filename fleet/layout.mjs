// Fixed tile layout, validation and dense assembly for Doom fleet rendering.
// Owned by fleet/layout.mjs. Pure functions only: no sockets, no clocks, no I/O.

import {
  WIDTH, HEIGHT, PALETTE_BYTES, roleFor, tryParseRole, layout, tileDims, frameDims, parseScale,
} from '../shared/tiles.mjs';

export { WIDTH, HEIGHT, PALETTE_BYTES, roleFor, layout };
export const FRAME_BYTES = WIDTH * HEIGHT;

// Parse a role back into its column range. Returns null for unknown roles.
export function parseRole(role) {
  const r = tryParseRole(role);
  return r ? { x0: r.x0, x1: r.x1 } : null;
}

function checkTileShape(tile) {
  if (tile === null || typeof tile !== 'object') {
    throw new TypeError('tile must be an object {slot,x0,x1,role}');
  }
  const r = parseRole(tile.role);
  if (!r) throw new TypeError(`invalid tile role ${String(tile.role)}`);
  if (tile.x0 !== r.x0 || tile.x1 !== r.x1) {
    throw new TypeError(`tile role ${tile.role} does not match columns [${tile.x0}, ${tile.x1})`);
  }
  if (!Number.isInteger(tile.slot) || tile.slot < 0) {
    throw new TypeError(`invalid tile slot ${String(tile.slot)}`);
  }
  return r;
}

function isByteArray(v) {
  return v instanceof Uint8Array; // Buffer is a Uint8Array subclass
}

// validateTile(frame,seq,tile): throws on wrong sequence, palette or index dimensions.
// Production transport Frame (session/index.mjs) is exactly
//   {seq, indices: Buffer(width*200), palette: Buffer(768), timing}
// with no type/width/height fields, so those are REQUIRED only as base fields
// seq/indices/palette. Optional type/width/height are validated when the key is
// present (including present-but-undefined, which is ambiguous and rejected).
// tile: {slot,x0,x1,role} from layout(). Returns the frame's palette on success.
export function validateTile(frame, seq, tile, scale = '1') {
  checkTileShape(tile);
  const dims = tileDims(tile.role, scale);
  if (frame === null || typeof frame !== 'object') throw new TypeError('frame must be an object');
  if (!Number.isInteger(seq) || seq < 0) throw new TypeError(`invalid expected seq ${String(seq)}`);
  if (frame.seq !== seq) {
    throw new Error(`sequence mismatch: frame seq ${String(frame.seq)} expected ${seq}`);
  }
  const width = dims.width;
  if (Object.hasOwn(frame, 'type') && frame.type !== 'frame') {
    throw new TypeError(`wrong frame type ${String(frame.type)}`);
  }
  if (Object.hasOwn(frame, 'width') && frame.width !== width) {
    throw new Error(`dimension mismatch: got width ${String(frame.width)}, expected ${width}`);
  }
  if (Object.hasOwn(frame, 'height') && frame.height !== dims.height) {
    throw new Error(`dimension mismatch: got height ${String(frame.height)}, expected ${dims.height}`);
  }
  if (!isByteArray(frame.palette) || frame.palette.length !== PALETTE_BYTES) {
    throw new Error(`palette must be ${PALETTE_BYTES} RGB bytes`);
  }
  if (!isByteArray(frame.indices) || frame.indices.length !== dims.bytes) {
    throw new Error(`dimension mismatch: indices must be ${dims.bytes} bytes for ${tile.role}`);
  }
  return frame.palette;
}

function finiteNonNeg(v, what) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new TypeError(`${what} must be a finite non-negative number`);
  }
}

// assemble(seq,winners): winners [{tile,frame,id,arrivedMs}] -> {seq,indices,palette,timing}.
// Requires exact coverage of columns 0..320 with no gaps/overlaps, one shared palette,
// matching seq and dimensions. Writes row by row into a fresh 64000-byte buffer.
export function assemble(seq, winners, scale = '1') {
  const scaleId = parseScale(scale).id;
  const fd = frameDims(scaleId);
  const outW = fd.width;
  const outH = fd.height;
  if (!Number.isInteger(seq) || seq < 0) throw new TypeError(`invalid seq ${String(seq)}`);
  if (!Array.isArray(winners) || winners.length === 0) {
    throw new Error('assemble requires at least one winner');
  }
  const entries = winners.map((w, i) => {
    if (w === null || typeof w !== 'object') throw new TypeError(`winner ${i} must be an object`);
    checkTileShape(w.tile);
    validateTile(w.frame, seq, w.tile, scaleId);
    finiteNonNeg(w.arrivedMs, `winner ${i} arrivedMs`);
    return w;
  });

  entries.sort((a, b) => a.tile.x0 - b.tile.x0);

  // Exact, gap-free, overlap-free coverage of [0,320).
  let cursor = 0;
  for (const w of entries) {
    if (w.tile.x0 !== cursor) {
      throw new Error(`coverage gap or overlap at column ${cursor} (next tile starts at ${w.tile.x0})`);
    }
    cursor = w.tile.x1;
  }
  if (cursor !== WIDTH) throw new Error(`coverage ends at column ${cursor}, expected ${WIDTH}`);

  // Single palette group only.
  const palette0 = entries[0].frame.palette;
  for (const w of entries) {
    const p = w.frame.palette;
    if (Buffer.compare(Buffer.from(p.buffer, p.byteOffset, p.length), Buffer.from(palette0.buffer, palette0.byteOffset, palette0.length)) !== 0) {
      throw new Error('mixed palettes across tiles');
    }
  }

  const indices = Buffer.alloc(fd.bytes);
  const dimsList = entries.map((w) => tileDims(w.tile.role, scaleId));
  for (let y = 0; y < outH; y += 1) {
    entries.forEach((w, i) => {
      const dims = dimsList[i];
      const src = w.frame.indices;
      const srcOff = y * dims.width;
      indices.set(src.subarray(srcOff, srcOff + dims.width), y * outW + dims.sx0);
    });
  }

  const contributors = entries.map((w) => ({
    id: w.id,
    slot: w.tile.slot,
    x0: w.tile.x0,
    x1: w.tile.x1,
    arrivedMs: w.arrivedMs,
  }));
  const arrivals = contributors.map((c) => c.arrivedMs);
  const elapsedMs = Math.max(...arrivals);
  const leftMs = contributors[0].arrivedMs;
  const rightMs = contributors[contributors.length - 1].arrivedMs;
  const skewMs = Math.max(...arrivals) - Math.min(...arrivals);
  const source = entries.length === 1 && entries[0].tile.role === 'full' ? 'full' : 'split';
  // Whole-frame path: the viewer parser requires leftMs/rightMs/skewMs null for source 'full',
  // and the single arrival is the response time.
  const timing = source === 'full'
    ? { source, elapsedMs, responseMs: elapsedMs, leftMs: null, rightMs: null, skewMs: null, contributors }
    : { source, elapsedMs, leftMs, rightMs, skewMs, contributors };

  return {
    seq,
    indices,
    palette: Buffer.from(palette0),
    timing,
    width: outW,
    height: outH,
    scale: scaleId,
  };
}
