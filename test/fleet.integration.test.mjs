// Opt-in fleet matrix acceptance. Needs a running lab/matrix.py viewer:
//   DOOM_MATRIX_URL=http://127.0.0.1:8080 node --test test/fleet.integration.test.mjs
// Optional: DOOM_MATRIX_CELLS=region-tiles,mixed-adaptive (subset for debugging),
// DOOM_MATRIX_FRAMES (frames per cell, default 20), DOOM_MATRIX_RETIRE_MS (default 15000).
// Without DOOM_MATRIX_URL only the pure helper tests run; nothing touches the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  EXPECTED_CELLS, classify, expectedCells, matchManifestCells, normalizeFrame,
  roleCovers, timeout, validateFleetMessage, validateSetupsManifest,
} from './fleet-matrix.mjs';

const baseUrl = process.env.DOOM_MATRIX_URL;
const live = Boolean(baseUrl);
const framesPerCell = Number(process.env.DOOM_MATRIX_FRAMES || 20);
const retireMs = Number(process.env.DOOM_MATRIX_RETIRE_MS || 15000);
// Bounded defaults: per-cell collection deadline ~10s, whole matrix suite ~2 minutes.
// Override with DOOM_MATRIX_CELL_MS / DOOM_MATRIX_SUITE_MS.
const cellMs = Number(process.env.DOOM_MATRIX_CELL_MS || 10000);
const suiteMs = Number(process.env.DOOM_MATRIX_SUITE_MS || 120000);
const subset = process.env.DOOM_MATRIX_CELLS ? new Set(process.env.DOOM_MATRIX_CELLS.split(',')) : null;
const liveSkip = live ? false : 'set DOOM_MATRIX_URL to a running lab/matrix.py viewer';

// --- pure helper checks (always run) ---------------------------------------

test('matrix cell enumeration is the 31-cell contract', () => {
  const cells = expectedCells();
  assert.equal(cells.length, EXPECTED_CELLS);
  assert.equal(new Set(cells.map((c) => c.id)).size, EXPECTED_CELLS);
  assert.equal(cells.filter((c) => c.kind === 'simulated').length, 30);
});

test('tile roles: canonical half-open ranges only', () => {
  assert.deepEqual(roleCovers('full'), [0, 320]);
  assert.deepEqual(roleCovers('x0-1'), [0, 1]);
  assert.deepEqual(roleCovers('x160-320'), [160, 320]);
  for (const bad of ['x01-5', 'x5-5', 'x0-321', 'x-1-3', 'x320-321', 'xx']) {
    assert.throws(() => roleCovers(bad), undefined, bad);
  }
});

test('manifest validation rejects private fields and duplicate or dangling ids', () => {
  const good = { defaultId: 'local', presets: [{ id: 'local', label: 'Local', mode: 'local' }] };
  assert.equal(validateSetupsManifest(good), good);
  assert.throws(() => validateSetupsManifest({ defaultId: 'local', presets: [
    { id: 'local', label: 'L', fleetFile: '/secret' }] }), /private field fleetFile/);
  assert.throws(() => validateSetupsManifest({ defaultId: 'missing', presets: [{ id: 'a', label: 'a' }] }), /defaultId/);
  assert.throws(() => validateSetupsManifest({ defaultId: 'a', presets: [{ id: 'a', label: 'a' }, { id: 'a', label: 'b' }] }), /duplicate/);
});

test('matchManifestCells reports missing matrix cells instead of inferring them', () => {
  const body = { defaultId: 'local', presets: [
    { id: 'local', label: 'Local', mode: 'local' },
    { id: 'region-tiles', label: 'R', mode: 'fleet', matrix: { placement: 'region', strategy: 'tiles', kind: 'simulated' } },
  ] };
  const { found, missing } = matchManifestCells(body);
  assert.equal(found.length, 2);
  assert.equal(missing.length, EXPECTED_CELLS - 2);
  assert.ok(!missing.includes('region-tiles'));
});

test('normalizeFrame rejects wrong sizes and classify splits JSON from binary', () => {
  assert.throws(() => normalizeFrame(Buffer.alloc(10)), /frame size/);
  assert.equal(classify(Buffer.from('{"type":"status"}'), false).kind, 'status');
  assert.equal(classify(Buffer.alloc(3), true).kind, 'frame');
  assert.throws(() => classify(Buffer.from('nope'), false), /non-JSON/);
});

// Fixture mirrors the exact output of app/controller.mjs (fleetStats + fleetContributors).
const wirePeer = (id, extra = {}) => ({
  id, label: `Peer ${id}`, location: 'lan', slot: 0, active: true, retired: false,
  sent: 4, received: 3, painted: 2, failures: 0,
  frameBytesReceived: 1048576, frameBytes: 1048576, paintedBytes: 524288,
  latestLatencyMs: 12.5, latencyMs: 12.5, meanLatencyMs: 12.5, rttMs: null, ...extra,
});
const wireFleet = (seq, used, peers) => ({
  type: 'fleet', seq, used, stats: { paintedFrames: seq, lastPaintedSeq: seq, peers },
});

test('fleet message validator accepts the controller wire and refuses leaked identity fields', () => {
  const ok = wireFleet(3, [{ id: 'a', slot: 0, x0: 0, x1: 320, arrivedMs: 4.5 }], [wirePeer('a')]);
  assert.equal(validateFleetMessage(ok), ok);
  const leaked = structuredClone(ok);
  leaked.stats.peers[0].keyFile = '/x';
  assert.throws(() => validateFleetMessage(leaked), /leaked/);
});

test('fleet validator: receipt ranges must not overlap and used entries must be objects', () => {
  const a = { id: 'a', slot: 0, x0: 0, x1: 200, arrivedMs: 1 };
  const b = { id: 'b', slot: 1, x0: 160, x1: 320, arrivedMs: 1 };
  assert.throws(() => validateFleetMessage(wireFleet(1, [a, b], [wirePeer('a'), wirePeer('b')])), /overlapping/);
  assert.throws(() => validateFleetMessage(wireFleet(1, ['a'], [wirePeer('a')])), /bad used contributor/);
  assert.throws(() => validateFleetMessage(wireFleet(1, [{ ...a, slot: 16 }], [wirePeer('a')])), /bad used contributor/);
  const ok = wireFleet(1, [{ ...a, x1: 160 }, b], [wirePeer('a'), wirePeer('b')]);
  assert.equal(validateFleetMessage(ok), ok);
});

test('fleet validator: renamed wire pairs must agree and legacy stat names are refused', () => {
  assert.throws(() => validateFleetMessage(wireFleet(1, [], [wirePeer('a', { frameBytes: 1 })])), /frame bytes/);
  assert.throws(() => validateFleetMessage(wireFleet(1, [], [wirePeer('a', { latestLatencyMs: 3 })])), /latency/);
  const legacy = wirePeer('a');
  delete legacy.frameBytesReceived;
  delete legacy.frameBytes;
  legacy.wins = 3; legacy.bytes = 1048576;
  assert.throws(() => validateFleetMessage(wireFleet(1, [], [legacy])), /frame bytes/);
});

// --- live acceptance (needs DOOM_MATRIX_URL) --------------------------------

async function fetchJson(path) {
  const res = await fetch(new URL(path, baseUrl));
  assert.equal(res.status, 200, `GET ${path}`);
  return res.json();
}

// Sequential close helper: resolves with the close code/reason as soon as the
// socket reports 'close'. If the peer does not finish the handshake within `ms`,
// the socket is terminated and the result says so instead of hanging.
function closeSocket(ws, ms = 2000) {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve({ code: null, reason: 'already closed' });
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      ws.terminate();
      resolve({ code: null, reason: `close timeout after ${ms}ms` });
    }, ms);
    ws.once('close', (code, reason) => {
      clearTimeout(t);
      resolve({ code, reason: String(reason || '') });
    });
    if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    else if (ws.readyState === WebSocket.OPEN) ws.close();
  });
}

// Opens one controller on a setup, sends input at a steady cadence and
// collects normalized frames plus fleet messages until `frames` arrive.
// `closed` resolves with {code, reason} whenever the socket closes, so callers
// can observe an unexpected close even after `done` has settled.
function openCell(setupId, { onMessage, frames = framesPerCell, ms = cellMs }) {
  const url = new URL('/play', baseUrl);
  url.protocol = url.protocol.replace('http', 'ws');
  url.searchParams.set('setup', setupId);
  // The server requires the viewer's own Origin on the upgrade (403 otherwise).
  const ws = new WebSocket(url, { headers: { Origin: new URL(baseUrl).origin } });
  const received = [];
  const fleet = [];
  let lastSeq = 0;
  let settled = false;
  const closed = new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
  });
  const done = new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn(value);
    };
    const deadline = setTimeout(() => {
      ws.terminate();
      settle(reject, new Error(`${setupId}: only ${received.length}/${frames} frames in ${ms}ms`));
    }, ms);
    // Observer: a socket close before collection finished is a failure, with its code/reason.
    closed.then(({ code, reason }) => {
      settle(reject, new Error(`${setupId}: socket closed code=${code} reason=${reason} after ${received.length}/${frames} frames`));
    });
    ws.on('message', (data, isBinary) => {
      try {
        const { kind, value } = classify(data, isBinary);
        if (kind === 'frame') {
          const frame = normalizeFrame(data, lastSeq);
          if (frame === null) return;
          lastSeq = frame.seq;
          received.push(frame);
          // Flow control: the controller presents the next tic only after the viewer acks this seq.
          ws.send(JSON.stringify({ type: 'painted', seq: frame.seq }));
          if (onMessage) onMessage({ type: 'frame', frame });
        } else if (kind === 'fleet') {
          fleet.push(validateFleetMessage(value));
          if (onMessage) onMessage({ type: 'fleet', value });
        } else if (kind === 'error') {
          throw new Error(`${setupId}: server error ${value.text || ''}`);
        }
        if (received.length >= frames) settle(resolve, { received, fleet, ws });
      } catch (error) {
        ws.terminate();
        settle(reject, error);
      }
    });
    ws.on('error', (error) => settle(reject, error));
  });
  ws.on('open', () => {
    // Steady input so the simulation advances; no key state is accumulated.
    const pump = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', keys: 0 })); }, 50);
    ws.once('close', () => clearInterval(pump));
  });
  return { done, ws, closed };
}

test('manifest exposes the full 31-cell matrix with no private fields', { skip: liveSkip }, async () => {
  const manifest = validateSetupsManifest(await fetchJson('/setups.json'));
  const { found, missing } = matchManifestCells(manifest);
  assert.deepEqual(missing, [], `manifest lacks cells: ${missing.join(', ')}`);
  assert.equal(found.length, EXPECTED_CELLS);
});

test('every matrix cell produces normalized frames over WS', { skip: liveSkip, timeout: suiteMs }, async () => {
  const manifest = validateSetupsManifest(await fetchJson('/setups.json'));
  const { found } = matchManifestCells(manifest);
  const selected = found.filter(({ cell }) => !subset || subset.has(cell.id));
  assert.ok(selected.length > 0, 'DOOM_MATRIX_CELLS selected no cells');
  const report = [];
  for (const { cell, preset } of selected) {
    const { done, ws } = openCell(preset.id, {});
    let result;
    try {
      result = await done;
    } finally {
      await closeSocket(ws);
    }
    const { received, fleet } = result;
    let last = 0;
    for (const frame of received) {
      assert.ok(frame.seq > last, `${cell.id}: seq not increasing`);
      last = frame.seq;
      assert.equal(frame.palette.length, 768, `${cell.id}: palette`);
      assert.equal(frame.indices.length, 320 * 200, `${cell.id}: pixels`);
    }
    const sources = [...new Set(received.map((f) => f.source))];
    report.push({ cell: cell.id, frames: received.length, sources, fleetMessages: fleet.length });
    // Local is the matrix's mode:local cell: no fleet metadata there. Simulated cells must carry it.
    if (cell.strategy === null) assert.equal(fleet.length, 0, `${cell.id}: local cell must not emit fleet metadata`);
    else assert.ok(fleet.length > 0, `${cell.id}: no fleet metadata received`);
  }
  console.log(JSON.stringify({ fleetMatrixReport: report }, null, 2));
});

test('mixed adaptive retires slow candidates within the window while frames stay stable', {
  skip: liveSkip, timeout: retireMs + 60000,
}, async () => {
  const { found } = matchManifestCells(validateSetupsManifest(await fetchJson('/setups.json')));
  const cell = found.find(({ cell: c }) => c.id === 'mixed-adaptive');
  assert.ok(cell, 'mixed-adaptive not in manifest');
  const started = Date.now();
  let retiredAt = null;
  let framesAfterRetire = 0;
  let lastFrameAt = 0;
  let maxGapAfterRetire = 0;
  let closedInfo = null;
  let observing = true;
  // Keep collecting for the whole window: a single frame must not end the test.
  const { done, ws, closed } = openCell(cell.preset.id, {
    frames: Infinity, ms: retireMs + 30000,
    onMessage: ({ type, value }) => {
      if (type === 'fleet' && retiredAt === null && value.stats.peers.some((p) => p.retired === true)) {
        retiredAt = Date.now() - started;
        lastFrameAt = Date.now();
      }
      if (type === 'frame' && retiredAt !== null) {
        const now = Date.now();
        maxGapAfterRetire = Math.max(maxGapAfterRetire, now - lastFrameAt);
        lastFrameAt = now;
        framesAfterRetire++;
      }
    },
  });
  done.catch(() => {}); // outcome is checked through closedInfo / assertions below
  closed.then((info) => { if (observing) closedInfo = info; });
  try {
    await new Promise((resolve, reject) => {
      const t = timeout(retireMs, 'wait for retirement');
      const poll = setInterval(() => {
        if (closedInfo !== null) {
          clearInterval(poll); t.clear();
          reject(new Error(`socket closed before retirement code=${closedInfo.code} reason=${closedInfo.reason}`));
        } else if (retiredAt !== null) {
          clearInterval(poll); t.clear(); resolve();
        }
      }, 100);
      t.promise.catch((e) => { clearInterval(poll); reject(e); });
    });
    // Keep observing after retirement: frames must keep arriving with no long stall.
    await new Promise((r) => setTimeout(r, 3000));
    assert.equal(closedInfo, null, `socket closed during observation code=${closedInfo?.code} reason=${closedInfo?.reason}`);
  } finally {
    observing = false;
    await closeSocket(ws);
  }
  assert.notEqual(retiredAt, null, 'no candidate retired');
  assert.ok(retiredAt <= retireMs, `retired at ${retiredAt}ms, want <= ${retireMs}ms`);
  assert.ok(framesAfterRetire > 0, 'no frames after retirement');
  assert.ok(maxGapAfterRetire < 5000, `frame stall after retirement: ${maxGapAfterRetire}ms`);
});

test('second controller is rejected while one is connected, and reconnect works after close', {
  skip: liveSkip,
}, async () => {
  const { found } = matchManifestCells(validateSetupsManifest(await fetchJson('/setups.json')));
  const { preset } = found.find(({ cell: c }) => c.id === 'local');
  const first = openCell(preset.id, { frames: 3 });
  let again = null;
  try {
    await first.done;
    const second = new WebSocket(new URL(`/play?setup=${preset.id}`, baseUrl.replace('http', 'ws')),
      { headers: { Origin: new URL(baseUrl).origin } });
    const closeInfo = await new Promise((resolve, reject) => {
      second.once('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
      second.once('error', reject);
    });
    assert.equal(closeInfo.code, 1008, `second controller close code=${closeInfo.code} reason=${closeInfo.reason}`);
    // Sequential close: wait for the first socket's handshake before reconnecting.
    const firstClose = await closeSocket(first.ws);
    assert.notEqual(firstClose.code, null, `first controller: ${firstClose.reason}`);
    again = openCell(preset.id, { frames: 2 });
    await again.done;
  } finally {
    await closeSocket(first.ws);
    if (again) await closeSocket(again.ws);
  }
});
