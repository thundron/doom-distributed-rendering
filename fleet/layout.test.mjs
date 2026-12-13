import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WIDTH, HEIGHT, PALETTE_BYTES, FRAME_BYTES,
  roleFor, parseRole, layout, validateTile, assemble,
} from './layout.mjs';
import { tileDims } from '../shared/tiles.mjs';

function palette(fill) {
  return Buffer.alloc(PALETTE_BYTES, fill);
}

// Frame for a tile whose pixel at (x,y) local is value f(x_abs, y).
// Shape matches the production transport Frame exactly: {seq, indices, palette}.
function tileFrame(seq, tile, pal = palette(7), f = (xa, y) => (xa * 3 + y) & 0xff) {
  const w = tile.x1 - tile.x0;
  const indices = Buffer.alloc(w * HEIGHT);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < w; x += 1) indices[y * w + x] = f(tile.x0 + x, y);
  }
  return { seq, indices, palette: pal };
}

// Same frame carrying the optional legacy descriptor fields.
function legacyFrame(seq, tile, pal = palette(7)) {
  const fr = tileFrame(seq, tile, pal);
  return { type: 'frame', width: tile.x1 - tile.x0, height: HEIGHT, ...fr };
}

function expectedFull(f = (xa, y) => (xa * 3 + y) & 0xff) {
  const out = Buffer.alloc(FRAME_BYTES);
  for (let y = 0; y < HEIGHT; y += 1) for (let x = 0; x < WIDTH; x += 1) out[y * WIDTH + x] = f(x, y);
  return out;
}

test('roleFor canonical names for full, left, right and generic ranges', () => {
  assert.equal(roleFor(0, 320), 'full');
  assert.equal(roleFor(0, 160), 'left');
  assert.equal(roleFor(160, 320), 'right');
  assert.equal(roleFor(0, 1), 'x0-1');
  assert.equal(roleFor(7, 9), 'x7-9');
  assert.equal(roleFor(100, 320), 'x100-320');
});

test('roleFor rejects invalid shapes', () => {
  for (const [s, e] of [[-1, 5], [5, 5], [6, 5], [0, 321], [1.5, 4], ['0', 4], [0, '4'], [NaN, 4], [0, undefined]]) {
    assert.throws(() => roleFor(s, e), RangeError, `${s},${e}`);
  }
});

test('parseRole round-trips and rejects non-canonical strings', () => {
  for (const r of ['full', 'left', 'right', 'x0-1', 'x7-9', 'x100-320']) {
    const p = parseRole(r);
    assert.ok(p, r);
    assert.equal(roleFor(p.x0, p.x1), r);
  }
  for (const r of ['x01-5', 'x5-05', 'x5-5', 'x9-4', 'x0-321', 'x-1-4', 'X0-4', 'x0-4 ', '', 'middle', undefined, null, 3]) {
    assert.equal(parseRole(r), null, String(r));
  }
});

test('layout rejects tile counts outside 1..16 and non-integers', () => {
  for (const n of [0, -1, 17, 2.5, NaN, '2', undefined]) {
    assert.throws(() => layout(n), RangeError, String(n));
  }
});

test('layout fixed shapes: 1 full, 2 left/right, 3..16 covers all 320 columns', () => {
  assert.deepEqual(layout(1), [{ slot: 0, x0: 0, x1: 320, role: 'full' }]);
  assert.deepEqual(layout(2), [
    { slot: 0, x0: 0, x1: 160, role: 'left' },
    { slot: 1, x0: 160, x1: 320, role: 'right' },
  ]);
  for (let n = 1; n <= 16; n += 1) {
    const L = layout(n);
    assert.equal(L.length, n);
    assert.equal(L[0].x0, 0);
    assert.equal(L[n - 1].x1, WIDTH);
    for (let i = 0; i < n; i += 1) {
      assert.equal(L[i].slot, i);
      assert.equal(L[i].x0, Math.floor((i * WIDTH) / n));
      assert.equal(L[i].x1, Math.floor(((i + 1) * WIDTH) / n));
      assert.ok(L[i].x1 > L[i].x0, `non-empty tile ${n}/${i}`);
      if (i > 0) assert.equal(L[i].x0, L[i - 1].x1, `contiguous ${n}/${i}`);
      assert.equal(L[i].role, roleFor(L[i].x0, L[i].x1));
    }
  }
});

test('layout 3 has odd-width slots and matches floor boundaries', () => {
  const L = layout(3);
  assert.deepEqual(L.map((t) => [t.x0, t.x1]), [[0, 106], [106, 213], [213, 320]]);
  assert.deepEqual(L.map((t) => t.role), ['x0-106', 'x106-213', 'x213-320']);
});

test('validateTile accepts exact transport-shaped frames and returns palette', () => {
  for (const n of [1, 2, 3, 16]) {
    for (const tile of layout(n)) {
      const fr = tileFrame(9, tile);
      assert.deepEqual(Object.keys(fr).sort(), ['indices', 'palette', 'seq']);
      assert.equal(validateTile(fr, 9, tile), fr.palette);
    }
  }
});

test('validateTile accepts optional legacy type/width/height when they agree', () => {
  const tile = layout(3)[1];
  const fr = legacyFrame(9, tile);
  assert.equal(validateTile(fr, 9, tile), fr.palette);
});

test('validateTile rejects present-but-wrong or ambiguous optional fields', () => {
  const tile = layout(3)[1];
  const good = legacyFrame(9, tile);
  assert.throws(() => validateTile({ ...good, type: 'tile' }, 9, tile), /frame type/);
  assert.throws(() => validateTile({ ...good, type: undefined }, 9, tile), /frame type/);
  assert.throws(() => validateTile({ ...good, width: 106 }, 9, tile), /dimension/);
  assert.throws(() => validateTile({ ...good, width: undefined }, 9, tile), /dimension/);
  assert.throws(() => validateTile({ ...good, height: 199 }, 9, tile), /dimension/);
  assert.throws(() => validateTile({ ...good, height: undefined }, 9, tile), /dimension/);
});

test('validateTile throws on wrong sequence, palette and index dimensions', () => {
  const tile = layout(2)[0];
  const good = tileFrame(4, tile);
  assert.throws(() => validateTile(good, 5, tile), /sequence mismatch/);
  assert.throws(() => validateTile({ ...good, palette: palette(1).subarray(1) }, 4, tile), /palette/);
  assert.throws(() => validateTile({ ...good, palette: new Array(PALETTE_BYTES).fill(0) }, 4, tile), /palette/);
  assert.throws(() => validateTile({ ...good, indices: good.indices.subarray(1) }, 4, tile), /indices/);
  assert.throws(() => validateTile({ seq: 4, palette: palette(7) }, 4, tile), /indices/);
  assert.throws(() => validateTile({ seq: 4, indices: good.indices }, 4, tile), /palette/);
  assert.throws(() => validateTile({ indices: good.indices, palette: good.palette }, 4, tile), /sequence mismatch/);
  assert.throws(() => validateTile(null, 4, tile), TypeError);
  assert.throws(() => validateTile(good, 4, { slot: 0, x0: 0, x1: 160, role: 'right' }), /does not match|invalid tile role/);
  assert.throws(() => validateTile(good, 4, { slot: 0, x0: 0, x1: 100, role: 'x0-100' }), /dimension/);
  assert.throws(() => validateTile(good, 4, { slot: -1, x0: 0, x1: 160, role: 'left' }), /slot/);
  assert.throws(() => validateTile(good, 4, { slot: 0, x0: 0, x1: 160, role: 'bogus' }), /invalid tile role/);
});

test('assemble yields fresh buffers with exact lengths for full frame', () => {
  const tile = layout(1)[0];
  const fr = tileFrame(1, tile);
  const out = assemble(1, [{ tile, frame: fr, id: 'a', arrivedMs: 12 }]);
  assert.equal(out.seq, 1);
  assert.ok(Buffer.isBuffer(out.indices));
  assert.ok(Buffer.isBuffer(out.palette));
  assert.equal(out.indices.length, FRAME_BYTES);
  assert.equal(out.palette.length, PALETTE_BYTES);
  assert.deepEqual(out.indices, expectedFull());
  assert.notEqual(out.indices.buffer, fr.indices.buffer);
  assert.notEqual(out.palette.buffer, fr.palette.buffer);
  assert.equal(out.timing.source, 'full');
  assert.equal(out.timing.elapsedMs, 12);
  assert.equal(out.timing.responseMs, 12);
  assert.equal(out.timing.leftMs, null);
  assert.equal(out.timing.rightMs, null);
  assert.equal(out.timing.skewMs, null);
  assert.deepEqual(out.timing.contributors, [{ id: 'a', slot: 0, x0: 0, x1: 320, arrivedMs: 12 }]);
});

test('assemble of arbitrary odd-width slots is deterministic and covers all 320 columns', () => {
  const f = (xa, y) => (xa * 7 + y * 13) & 0xff;
  for (const n of [3, 5, 7, 9, 11, 13, 16]) {
    const L = layout(n);
    const winners = L.map((tile, i) => ({ tile, frame: tileFrame(42, tile, palette(3), f), id: `w${i}`, arrivedMs: 10 + i }));
    const a = assemble(42, winners);
    const b = assemble(42, [...winners].reverse());
    assert.deepEqual(a.indices, b.indices, `order independent n=${n}`);
    assert.deepEqual(a.indices, expectedFull(f), `dense assembly n=${n}`);
    assert.equal(a.timing.source, 'split');
    assert.equal(a.timing.elapsedMs, 10 + (n - 1));
    assert.equal(a.timing.leftMs, 10);
    assert.equal(a.timing.rightMs, 10 + (n - 1));
    assert.equal(a.timing.skewMs, n - 1);
    assert.deepEqual(a.timing.contributors.map((c) => c.slot), L.map((t) => t.slot));
  }
});

test('assemble rejects gaps, overlaps, duplicate coverage and short coverage', () => {
  const L = layout(3);
  const w = (t, id = 'x') => ({ tile: t, frame: tileFrame(2, t), id, arrivedMs: 1 });
  assert.throws(() => assemble(2, [w(L[0]), w(L[2])]), /gap or overlap/);
  assert.throws(() => assemble(2, [w(L[0]), w(L[1]), w(L[1])]), /gap or overlap/);
  assert.throws(() => assemble(2, [w(L[0]), w(L[1])]), /coverage ends at column 213/);
  assert.throws(() => assemble(2, []), /at least one winner/);
});

test('assemble rejects wrong seq, mixed palettes, bad arrivals', () => {
  const L = layout(2);
  const a = { tile: L[0], frame: tileFrame(5, L[0]), id: 'a', arrivedMs: 1 };
  const bBadSeq = { tile: L[1], frame: tileFrame(6, L[1]), id: 'b', arrivedMs: 1 };
  assert.throws(() => assemble(5, [a, bBadSeq]), /sequence mismatch/);
  const bPal = { tile: L[1], frame: tileFrame(5, L[1], palette(9)), id: 'b', arrivedMs: 1 };
  assert.throws(() => assemble(5, [a, bPal]), /mixed palettes/);
  const bNeg = { tile: L[1], frame: tileFrame(5, L[1]), id: 'b', arrivedMs: -1 };
  assert.throws(() => assemble(5, [a, bNeg]), /arrivedMs/);
  const bNaN = { tile: L[1], frame: tileFrame(5, L[1]), id: 'b', arrivedMs: NaN };
  assert.throws(() => assemble(5, [a, bNaN]), /arrivedMs/);
});

test('assemble computes elapsed as max arrival and skew as max-min', () => {
  const L = layout(4);
  const arr = [30, 5, 50, 20];
  const winners = L.map((tile, i) => ({ tile, frame: tileFrame(3, tile), id: `p${i}`, arrivedMs: arr[i] }));
  const out = assemble(3, winners);
  assert.equal(out.timing.elapsedMs, 50);
  assert.equal(out.timing.skewMs, 45);
  assert.equal(out.timing.leftMs, 30);
  assert.equal(out.timing.rightMs, 20);
  assert.equal(out.timing.contributors.length, 4);
});

test('assemble accepts production transport frames carrying extra timing and copies bytes', () => {
  const L = layout(2);
  const f = (xa, y) => (xa * 5 + y) & 0xff;
  const frames = L.map((tile, i) => ({ ...tileFrame(11, tile, palette(4), f), timing: { source: 'split', elapsedMs: 3, leftMs: 1, rightMs: 2 } }));
  const winners = L.map((tile, i) => ({ tile, frame: frames[i], id: `t${i}`, arrivedMs: i + 1 }));
  const out = assemble(11, winners);
  assert.deepEqual(out.indices, expectedFull(f));
  assert.equal(out.palette.length, PALETTE_BYTES);
  assert.notEqual(out.palette.buffer, frames[0].palette.buffer);
  assert.notEqual(out.indices.buffer, frames[0].indices.buffer);
  frames[0].palette.fill(0);
  frames[0].indices.fill(0);
  assert.deepEqual(out.indices, expectedFull(f), 'output unaffected by later mutation of tile buffers');
  assert.equal(out.palette[0], 4);
  assert.deepEqual(out.timing.contributors.map((c) => c.id), ['t0', 't1']);
});

test('assembled full and multi-tile results round-trip through app/protocol encodeFrame/decodeFrame', async () => {
  const { encodeFrame, decodeFrame } = await import('../app/protocol.mjs');
  const f = (xa, y) => (xa * 3 + y) & 0xff;
  const full = layout(1)[0];
  const fullOut = assemble(9, [{ tile: full, frame: tileFrame(9, full, palette(2), f), id: 'f', arrivedMs: 17 }]);
  assert.equal(fullOut.timing.source, 'full');
  const fullBytes = encodeFrame(fullOut, 9, fullOut.timing.elapsedMs);
  const fullDecoded = decodeFrame(fullBytes.buffer, 0);
  assert.equal(fullDecoded.source, 'full');
  assert.equal(fullDecoded.leftMs, null);
  assert.equal(fullDecoded.rightMs, null);
  assert.equal(fullDecoded.elapsedMs, 17);
  assert.deepEqual(Buffer.from(fullDecoded.indices), expectedFull(f));

  const L = layout(3);
  const split = assemble(10, L.map((tile, i) => ({ tile, frame: tileFrame(10, tile, palette(2), f), id: `s${i}`, arrivedMs: 5 + i })));
  assert.equal(split.timing.source, 'split');
  const splitBytes = encodeFrame(split, 10, split.timing.elapsedMs);
  const splitDecoded = decodeFrame(splitBytes.buffer, 0);
  assert.equal(splitDecoded.source, 'split');
  assert.equal(splitDecoded.leftMs, 5);
  assert.equal(splitDecoded.rightMs, 7);
  assert.deepEqual(Buffer.from(splitDecoded.indices), expectedFull(f));
});

test('assembled output matches full-engine bytes for the 2-tile left/right split', () => {
  const f = (xa, y) => (xa + y * 2) & 0xff;
  const L = layout(2);
  const out = assemble(8, L.map((tile, i) => ({ tile, frame: tileFrame(8, tile, palette(1), f), id: i, arrivedMs: i })));
  assert.deepEqual(out.indices, expectedFull(f));
  assert.equal(out.timing.source, 'split');
});

function scaledFrame(seq, tile, scale, fill) {
  const d = tileDims(tile.role, scale);
  return { seq, indices: Buffer.alloc(d.bytes, fill), palette: palette(7) };
}

for (const [scale, W2, H2] of [['2', 160, 100], ['2x1', 160, 200]]) {
  test(`assemble scale ${scale} for 2 and 3 tiles`, () => {
    for (const n of [2, 3]) {
      const L = layout(n);
      const winners = L.map((t, i) => ({ tile: t, frame: scaledFrame(5, t, scale, i + 1), id: `p${i}`, arrivedMs: i }));
      const f = assemble(5, winners, scale);
      assert.equal(f.width, W2);
      assert.equal(f.height, H2);
      assert.equal(f.scale, scale);
      assert.equal(f.indices.length, W2 * H2);
      for (const t of L) {
        const d = tileDims(t.role, scale);
        assert.equal(f.indices[(H2 - 1) * W2 + d.sx0], t.slot + 1);
        assert.equal(f.indices[d.sx1 - 1], t.slot + 1);
      }
      assert.throws(() => validateTile(scaledFrame(5, L[0], '1', 1), 5, L[0], scale), /dimension/);
      assert.throws(() => validateTile({ ...scaledFrame(5, L[0], scale, 1), height: 200 }, 5, L[0], '2' === scale ? scale : '2'), /dimension/);
    }
  });
}

test('assemble default scale returns native dims', () => {
  const [t] = layout(1);
  const f = assemble(1, [{ tile: t, frame: scaledFrame(1, t, '1', 3), id: 'a', arrivedMs: 1 }]);
  assert.equal(f.width, 320);
  assert.equal(f.height, 200);
  assert.equal(f.scale, '1');
});
