import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { FLEET_INTERVAL_MS, fleetStats } from './controller.mjs';
import { decodeFrame, PIXELS } from './protocol.mjs';
import { createViewerServer, loadSetups } from './server.mjs';

const options = { timeout: 8000 };
const config = { host: '127.0.0.1', onError: () => {}, bootstrap: 'test:49737' };

const FLEET_MENU = (fleetFile, matrix = { placement: 'mixed', strategy: 'race-tiles', kind: 'simulated' }) => JSON.stringify({
  defaultId: 'local',
  presets: [
    { id: 'local', label: 'Local (zero)', mode: 'local' },
    { id: 'fleet-race', label: 'Fleet race', mode: 'fleet', fleetFile, matrix },
  ],
});

// Contributors as the fleet assembler reports them for a two-tile split frame.
const CONTRIBUTORS = [
  { id: 'near-a', slot: 0, x0: 0, x1: 160, arrivedMs: 2 },
  { id: 'far-b', slot: 1, x0: 160, x1: 320, arrivedMs: 6 },
];

// Stand-in fleet session: same frame shape the controller encodes (seq, indices, palette, timing).
function standInFleet({ contributors = CONTRIBUTORS, stats, stepHook } = {}) {
  const log = { opened: 0, painted: [], closed: 0, steps: [] };
  const open = async (opts) => {
    log.opened++;
    log.opts = opts;
    const session = {
      async step({ seq }) {
        log.steps.push(seq);
        if (stepHook) await stepHook(seq);
        return { seq, indices: Buffer.alloc(PIXELS, seq % 256), palette: Buffer.alloc(768),
          timing: { source: 'split', elapsedMs: 6, leftMs: 2, rightMs: 6, contributors } };
      },
      painted(seq, used) { log.painted.push({ seq, used: JSON.parse(JSON.stringify(used)) }); },
      stats() { return stats ?? { paintedFrames: log.painted.length, lastPaintedSeq: log.painted.at(-1)?.seq ?? 0,
        peers: [{ id: 'near-a', label: 'Near A', location: 'lab', slot: 0, sent: 3, keyFile: '/secret/key', key: 'ff00' }] }; },
      async close() { log.closed++; },
    };
    return session;
  };
  return { open, log };
}

async function start(t, opts) {
  const app = createViewerServer({ ...config, ...opts });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  return { url: `http://127.0.0.1:${app.server.address().port}`, app };
}

// `autoPaint` controls whether the client acknowledges frames itself.
function client(url, path, { autoPaint = true } = {}) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + path, { origin: url });
  const messages = [];
  ws.binaryType = 'arraybuffer';
  ws.on('message', (data, binary) => {
    if (binary) {
      const frame = decodeFrame(data);
      messages.push({ frame: true, seq: frame.seq });
      if (autoPaint) ws.send(JSON.stringify({ type: 'painted', seq: frame.seq }));
    } else {
      messages.push({ ...JSON.parse(data), at: performance.now() });
    }
  });
  return { ws, messages,
    fleet: () => messages.filter((msg) => msg.type === 'fleet'),
    frames: () => messages.filter((msg) => msg.frame),
    paint: (seq) => ws.send(JSON.stringify({ type: 'painted', seq })),
    closed: once(ws, 'close').then(([code, reason]) => ({ code, reason: reason.toString() })) };
}

async function until(get, msg = 'condition did not become true') {
  for (let i = 0; i < 800; i++) {
    const value = get();
    if (value) return value;
    await setTimeout(5);
  }
  assert.fail(msg);
}

async function withFleetFile(t, body = '{}') {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.json');
  await writeFile(file, body);
  return file;
}

test('manifest exposes matrix tags only and never the private fleetFile', options, async (t) => {
  const file = await withFleetFile(t);
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: standInFleet().open });
  const body = await (await fetch(`${url}/setups.json`)).text();
  assert.doesNotMatch(body, /fleet\.json|fleetFile|keyFile/);
  const manifest = JSON.parse(body);
  assert.deepEqual(manifest.presets[0], { id: 'local', label: 'Local (zero)', mode: 'local' });
  assert.deepEqual(manifest.presets[1], {
    id: 'fleet-race', label: 'Fleet race', mode: 'fleet',
    matrix: { placement: 'mixed', strategy: 'race-tiles', kind: 'simulated' },
  });
});

test('the exact tagged local preset is accepted and exposes only its matrix tag', options, async (t) => {
  const file = await withFleetFile(t);
  const local = { placement: 'local', strategy: 'full', kind: 'local' };
  const setups = JSON.stringify({ defaultId: 'local', presets: [
    { id: 'local', label: 'Local (zero)', mode: 'local', matrix: local },
    { id: 'fleet-race', label: 'Fleet race', mode: 'fleet', fleetFile: file },
  ] });
  const { url } = await start(t, { setups, openFleet: standInFleet().open });
  const body = await (await fetch(`${url}/setups.json`)).text();
  assert.doesNotMatch(body, /fleet\.json|fleetFile/);
  const manifest = JSON.parse(body);
  assert.deepEqual(manifest.presets[0], { id: 'local', label: 'Local (zero)', mode: 'local', matrix: local });
  assert.deepEqual(manifest.presets[1], { id: 'fleet-race', label: 'Fleet race', mode: 'fleet' });
});

test('fleet presets without a matrix tag stay plain three-field entries', options, async (t) => {
  const file = await withFleetFile(t);
  const setups = JSON.stringify({ defaultId: 'plain', presets: [
    { id: 'plain', label: 'Plain fleet', mode: 'fleet', fleetFile: file },
  ] });
  const { url } = await start(t, { setups, openFleet: standInFleet().open });
  const manifest = await (await fetch(`${url}/setups.json`)).json();
  assert.deepEqual(manifest.presets, [{ id: 'plain', label: 'Plain fleet', mode: 'fleet' }]);
});

test('invalid fleet and matrix configurations are rejected at startup with a precise message', options, async (t) => {
  const file = await withFleetFile(t);
  const preset = (extra) => ({ id: 'f', label: 'Fleet', mode: 'fleet', fleetFile: file, ...extra });
  const wrap = (p) => JSON.stringify({ defaultId: 'f', presets: [p] });
  const bad = [
    [wrap({ id: 'f', label: 'Fleet', mode: 'fleet' }), /absolute fleetFile/],
    [wrap(preset({ fleetFile: 'relative/fleet.json' })), /absolute fleetFile/],
    [wrap(preset({ fleetFile: `${file}\u0000` })), /absolute fleetFile/],
    [wrap(preset({ stateDir: '/state' })), /do not take stateDir/],
    [wrap(preset({ matrix: { placement: 'mars', strategy: 'full', kind: 'real' } })), /placement must be one of/],
    [wrap(preset({ matrix: { placement: 'mixed', strategy: 'fastest', kind: 'real' } })), /strategy must be one of/],
    [wrap(preset({ matrix: { placement: 'mixed', strategy: 'full', kind: 'fake' } })), /kind must be one of/],
    [wrap(preset({ matrix: { placement: 'mixed', strategy: 'full' } })), /exactly placement, strategy and kind/],
    [wrap(preset({ matrix: { placement: 'mixed', strategy: 'full', kind: 'real', fleetFile: file } })), /exactly placement/],
    [wrap(preset({ matrix: { placement: 'local', strategy: 'full', kind: 'simulated' } })), /placement local and kind local/],
    [wrap(preset({ matrix: { placement: 'mixed', strategy: 'full', kind: 'local' } })), /placement local and kind local/],
    [wrap(preset({ matrix: { placement: 'local', strategy: 'full', kind: 'local' } })), /cannot carry the local matrix tag/],
    [wrap(preset({ matrix: { placement: 'local', strategy: 'split', kind: 'local' } })), /only supports the full strategy/],
    [JSON.stringify({ defaultId: 'local', presets: [
      { id: 'local', label: 'Local', mode: 'local', fleetFile: file }] }), /fleetFile and matrix are only valid on fleet/],
    [JSON.stringify({ defaultId: 'local', presets: [
      { id: 'local', label: 'Local', mode: 'local', matrix: { placement: 'mixed', strategy: 'full', kind: 'real' } }] }),
    /fleetFile and matrix are only valid on fleet/],
  ];
  for (const [setups, pattern] of bad) {
    assert.throws(() => createViewerServer({ ...config, setups, openFleet: standInFleet().open }), pattern, setups);
  }
});

test('DOOM_MATRIX_FILE is an alternative source with the same shape; both sources at once are refused', options, async (t) => {
  const file = await withFleetFile(t);
  const dir = await mkdtemp(join(tmpdir(), 'matrix-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const matrixFile = join(dir, 'matrix.json');
  await writeFile(matrixFile, FLEET_MENU(file));
  const { url } = await start(t, { setups: '', matrixFile, openFleet: standInFleet().open });
  const manifest = await (await fetch(`${url}/setups.json`)).json();
  assert.equal(manifest.presets.length, 2);
  assert.equal(manifest.presets[1].matrix.strategy, 'race-tiles');

  assert.throws(() => createViewerServer({ ...config, setups: FLEET_MENU(file), matrixFile }), /not both/);
  assert.throws(() => loadSetups({ setups: undefined, matrixFile: join(dir, 'missing.json'), mode: 'local' }),
    /DOOM_MATRIX_FILE cannot be read: ENOENT/);
  const blank = join(dir, 'blank.json');
  await writeFile(blank, '  \n');
  assert.throws(() => loadSetups({ setups: undefined, matrixFile: blank, mode: 'local' }), /DOOM_MATRIX_FILE is empty/);
  const broken = join(dir, 'broken.json');
  await writeFile(broken, '{"defaultId":');
  assert.throws(() => loadSetups({ setups: undefined, matrixFile: broken, mode: 'local' }), /DOOM_MATRIX_FILE is not valid JSON/);
});

test('opens fleet presets through the injected openFleet with configPath and bootstrap, never openSession', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet();
  let sessionOpens = 0;
  const { url } = await start(t, { setups: FLEET_MENU(file), stateDir: '/unused',
    openSession: async () => { sessionOpens++; throw new Error('must not open'); }, openFleet: fleet.open });
  const c = client(url, '/play?setup=fleet-race');
  await until(() => c.messages.find((msg) => msg.type === 'ready'));
  assert.equal(fleet.log.opts.configPath, file);
  assert.equal(fleet.log.opts.bootstrap, 'test:49737');
  assert.equal(sessionOpens, 0);
  c.ws.close();
  await c.closed;
  await until(() => fleet.log.closed === 1, 'fleet session not closed');
});

test('attaches contributors to the frame actually sent and calls painted once per matching ACK', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet();
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: fleet.open });
  const c = client(url, '/play?setup=fleet-race', { autoPaint: false });
  await until(() => c.frames().length === 1);
  const first = c.frames()[0].seq;
  c.paint(first);
  c.paint(first); // duplicate ACK must not repaint
  c.paint(first + 99); // unrelated seq must be ignored
  await until(() => fleet.log.painted.length === 1);
  await setTimeout(20);
  assert.equal(fleet.log.painted.length, 1);
  assert.equal(fleet.log.painted[0].seq, first);
  assert.deepEqual(fleet.log.painted[0].used, CONTRIBUTORS);
  c.ws.close();
  await c.closed;
});

test('an un-acknowledged frame never reports painted; the viewer only sees its sent contributors', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet();
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: fleet.open });
  const c = client(url, '/play?setup=fleet-race', { autoPaint: false });
  await until(() => c.frames().length === 1);
  await setTimeout(60);
  assert.equal(fleet.log.painted.length, 0);
  assert.ok(fleet.log.steps.length >= 2, 'later tics still complete while the frame is held');
  c.paint(c.frames()[0].seq);
  await until(() => fleet.log.painted.length === 1);
  assert.equal(c.frames().length >= 2, true);
  c.ws.close();
  await c.closed;
});

test('sends a fleet snapshot after each painted frame with public stats only, throttled to 5 Hz', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet();
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: fleet.open });
  const c = client(url, '/play?setup=fleet-race');
  await setTimeout(1100);
  c.ws.close();
  await c.closed;
  const snaps = c.fleet();
  assert.ok(snaps.length >= 2, 'several painted frames produce snapshots');
  assert.ok(snaps.length <= Math.ceil(1100 / FLEET_INTERVAL_MS) + 1, `too many snapshots: ${snaps.length}`);
  for (let i = 1; i < snaps.length; i++) {
    assert.ok(snaps[i].at - snaps[i - 1].at >= FLEET_INTERVAL_MS - 15, `gap ${snaps[i].at - snaps[i - 1].at}`);
  }
  const snap = snaps[0];
  assert.deepEqual(Object.keys(snap).sort(), ['at', 'seq', 'stats', 'type', 'used']);
  assert.equal(snap.type, 'fleet');
  assert.deepEqual(snap.used, CONTRIBUTORS);
  assert.deepEqual(snap.stats.peers[0], { id: 'near-a', label: 'Near A', location: 'lab', slot: 0, sent: 3 });
  assert.doesNotMatch(JSON.stringify(c.fleet()), /secret|keyFile|"key"/);
});

test('a reconnect starts a fresh throttle: the first snapshot of a new setup is immediate', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet();
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: fleet.open });
  const a = client(url, '/play?setup=fleet-race');
  await until(() => a.fleet().length >= 2);
  a.ws.close();
  await a.closed;
  const b = client(url, '/play?setup=fleet-race');
  await until(() => b.fleet().length >= 1);
  assert.equal(b.fleet()[0].seq, 1, 'sequence restarts on the new connection');
  b.ws.close();
  await b.closed;
});

test('fleet stats whitelist drops keys and secrets and bounds peer lists', () => {
  const peers = Array.from({ length: 80 }, (_, i) => ({ id: `p${i}`, keyFile: '/x', rttMs: i, label: 'L'.repeat(200) }));
  const stats = fleetStats({ paintedFrames: 3, lastPaintedSeq: 9, peers });
  assert.equal(stats.peers.length, 64);
  assert.equal(stats.peers[0].keyFile, undefined);
  assert.equal(stats.peers[0].label.length, 80);
  assert.equal(stats.paintedFrames, 3);
  assert.deepEqual(fleetStats(undefined), { paintedFrames: 0, lastPaintedSeq: 0, peers: [] });
});

test('fleet stats keep policy snapshot numbers and wire aliases while dropping private fields', () => {
  const policyPeer = {
    id: 'edge-1', label: 'Edge 1', location: 'region', slot: 2, active: true, retired: false,
    retiredReason: undefined, healthy: true, rejoins: 0, sent: 40, received: 38, painted: 12, wins: 12,
    frameBytesReceived: 4096, paintedBytes: 1024, failures: 1, lastFailure: 'timeout',
    latestLatencyMs: 17, meanLatencyMs: 19.5, rttMs: 31, keyFile: '/secret/key', path: '/secret/fleet.json',
  };
  const [peer] = fleetStats({ paintedFrames: 12, lastPaintedSeq: 99, peers: [policyPeer] }).peers;
  assert.equal(peer.frameBytesReceived, 4096);
  assert.equal(peer.latestLatencyMs, 17);
  assert.equal(peer.meanLatencyMs, 19.5);
  assert.equal(peer.rttMs, 31);
  assert.equal(peer.sent, 40);
  assert.equal(peer.painted, 12);
  assert.equal(peer.frameBytes, 4096, 'wire alias for the UI');
  assert.equal(peer.latencyMs, 17, 'wire alias for the UI');
  assert.equal(peer.keyFile, undefined);
  assert.equal(peer.path, undefined);
  assert.equal(peer.lastFailure, undefined);
  assert.equal(peer.wins, undefined);
});

test('malformed fleet contributors fail the session instead of attesting a wrong frame', options, async (t) => {
  const file = await withFleetFile(t);
  const fleet = standInFleet({ contributors: [{ id: '../etc', slot: 0, x0: 0, x1: 320, arrivedMs: 1 }] });
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: fleet.open });
  const c = client(url, '/play?setup=fleet-race');
  const { code, reason } = await c.closed;
  assert.equal(code, 1011);
  assert.match(reason, /Simulation failed/);
  assert.equal(fleet.log.painted.length, 0);
});

test('a fleet session without painted() is refused at open', options, async (t) => {
  const file = await withFleetFile(t);
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: async () => ({
    step: async () => { throw new Error('unreached'); }, close: async () => {},
  }) });
  const c = client(url, '/play?setup=fleet-race');
  const { code, reason } = await c.closed;
  assert.equal(code, 1011);
  assert.match(reason, /Could not open session/);
});

test('the fleet mode does not change the existing setup wire types or routes', options, async (t) => {
  const file = await withFleetFile(t);
  const { url } = await start(t, { setups: FLEET_MENU(file), openFleet: standInFleet().open,
    openSession: async () => ({ step: async ({ seq }) => ({ seq, indices: Buffer.alloc(PIXELS), palette: Buffer.alloc(768),
      timing: { source: 'full', elapsedMs: 1, leftMs: null, rightMs: null } }), close: async () => {} }) });
  const local = client(url, '/play?setup=local');
  await until(() => local.messages.find((msg) => msg.type === 'ready'));
  assert.equal(local.fleet().length, 0, 'non-fleet sessions never emit fleet snapshots');
  local.ws.close();
  await local.closed;
  const unknown = await fetch(`${url}/fleet.json`);
  assert.equal(unknown.status, 404);
});
