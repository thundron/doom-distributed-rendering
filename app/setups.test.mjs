import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { decodeFrame, PIXELS } from './protocol.mjs';
import { createViewerServer } from './server.mjs';

const options = { timeout: 5000 };
const config = { host: '127.0.0.1', onError: () => {}, bootstrap: 'test:49737', mode: 'local' };

const FULL_MENU = JSON.stringify({ defaultId: 'local', presets: [
  { id: 'local', label: 'Local (zero)', mode: 'local' },
  { id: 'building-full', label: 'Building whole', mode: 'full', stateDir: '/state/building-full' },
  { id: 'region-full', label: 'Region whole (45 ms)', mode: 'full', stateDir: '/state/region-full' },
  { id: 'region-split', label: 'Region split (45 ms)', mode: 'split', stateDir: '/state/region-split' },
  { id: 'cross-split', label: 'Cross split (120 ms)', mode: 'split', stateDir: '/state/cross-split' },
  { id: 'cross-recovery', label: 'Cross recovery (120 ms)', mode: 'recovery', stateDir: '/state/cross-recovery' },
] });

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

// Per-link timings exist only for split/spare frames, as the wire format requires.
function makeFrame(seq, source = 'local') {
  const split = source === 'split' || source === 'spare';
  return { seq, indices: Buffer.alloc(PIXELS, seq % 256), palette: Buffer.alloc(768),
    timing: { source, elapsedMs: 6, leftMs: split ? 2 : null, rightMs: split ? 6 : null } };
}

// Wire frames carry the active source (recovery runs split tics until a spare is chosen).
function stubSession(events, mode) {
  const source = mode === 'local' || mode === 'full' ? mode : 'split';
  return {
    step: async ({ seq }) => makeFrame(seq, source),
    close: async () => { events.push(`close ${mode}`); },
  };
}

async function start(t, opts) {
  const app = createViewerServer({ ...config, ...opts });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  return { url: `http://127.0.0.1:${app.server.address().port}`, app };
}

// Auto-paints every frame so the controller's presentation acknowledgement never times out.
function client(url, { path = '/play', origin = url } = {}) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + path, { origin });
  const messages = [];
  ws.binaryType = 'arraybuffer';
  ws.on('message', (data, binary) => {
    if (binary) {
      const frame = decodeFrame(data);
      messages.push({ frame: true, seq: frame.seq, source: frame.source });
      ws.send(JSON.stringify({ type: 'painted', seq: frame.seq }));
    } else {
      messages.push(JSON.parse(data));
    }
  });
  return { ws, messages,
    frames: () => messages.filter((msg) => msg.frame),
    closed: once(ws, 'close').then(([code, reason]) => ({ code, reason: reason.toString() })) };
}

// Rejected upgrades surface as `Unexpected server response: <status>`.
async function upgradeStatus(url, path, origin = url) {
  const ws = new WebSocket(url.replace('http:', 'ws:') + path, { origin });
  const [error] = await once(ws, 'error');
  return Number(error.message.match(/(\d{3})$/)[1]);
}

function rawRequest(url, { method = 'GET', path = '/setups.json', host } = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = request({ hostname, port, path, method, headers: host ? { host } : {} }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

async function until(get, msg = 'condition did not become true') {
  for (let i = 0; i < 400; i++) {
    const value = get();
    if (value) return value;
    await setTimeout(5);
  }
  assert.fail(msg);
}

test('absent DOOM_SETUPS synthesizes one preset with the MODE id and a path-free manifest', options, async (t) => {
  const { url } = await start(t, { setups: '', mode: 'full' });
  const response = await fetch(`${url}/setups.json`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    defaultId: 'full',
    presets: [{ id: 'full', label: 'Remote full (one machine)', mode: 'full' }],
  });
});

test('full menu manifest exposes ids, labels and modes only, with same-origin CSP', options, async (t) => {
  const { url } = await start(t, { setups: FULL_MENU });
  const response = await fetch(`${url}/setups.json`);
  const body = await response.text();
  assert.doesNotMatch(body, /state/);
  const manifest = JSON.parse(body);
  assert.equal(manifest.defaultId, 'local');
  assert.deepEqual(manifest.presets.map((preset) => preset.id), [
    'local', 'building-full', 'region-full', 'region-split', 'cross-split', 'cross-recovery',
  ]);
  for (const preset of manifest.presets) assert.deepEqual(Object.keys(preset).sort(), ['id', 'label', 'mode']);
  const csp = response.headers.get('content-security-policy');
  const ws = url.replace('http:', 'ws:');
  assert.ok(csp.includes(`connect-src ${url} ${ws};`), csp);
  assert.doesNotMatch(csp, /\*|https?:\/\/(?!127\.0\.0\.1)/);
  assert.equal((await fetch(`${url}/`)).headers.get('content-security-policy').includes(`connect-src ${url} ${ws};`), true);
  const head = await fetch(`${url}/setups.json`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await rawRequest(url, { method: 'POST' }), 405);
  assert.equal(await rawRequest(url, { host: 'evil.test' }), 403);
});

test('rejects malformed DOOM_SETUPS once at startup', options, () => {
  const preset = (extra) => ({ id: 'local', label: 'Local', mode: 'local', ...extra });
  const bad = [
    'not json',
    '[]',
    'null',
    JSON.stringify({ defaultId: 'local' }),
    JSON.stringify({ defaultId: 'local', presets: [preset()], extra: 1 }),
    JSON.stringify({ defaultId: 'local', presets: [] }),
    JSON.stringify({ defaultId: 'local', presets: 'local' }),
    JSON.stringify({ defaultId: 'missing', presets: [preset()] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ id: 'Local' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ id: '1local' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ id: 'a_b' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ id: 'a'.repeat(41) })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ id: '' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset(), preset()] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ mode: 'bogus' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ label: '' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ label: 'x'.repeat(81) })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ label: 'a\nb' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ stateDir: '' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ stateDir: 42 })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ stateDir: 'a\u0000b' })] }),
    JSON.stringify({ defaultId: 'local', presets: [preset({ bootstrap: 'x:1' })] }),
  ];
  for (const setups of bad) {
    assert.throws(() => createViewerServer({ ...config, setups }), /DOOM_SETUPS/, setups);
  }
  assert.throws(() => createViewerServer({ ...config, setups: '', mode: 'bogus' }), /Unknown MODE/);
  const longest = 'a' + 'b'.repeat(39);
  const valid = JSON.stringify({ defaultId: longest, presets: [preset({ id: longest, stateDir: '/state/x' })] });
  assert.equal(createViewerServer({ ...config, setups: valid }).setups.defaultId, longest);
});

test('/play?setup routes each preset to its own mode and state directory; plain /play uses the default', options, async (t) => {
  const opened = [];
  const events = [];
  const { url } = await start(t, { setups: FULL_MENU, openSession: async (opts) => {
    opened.push(opts);
    return stubSession(events, opts.mode);
  } });
  for (const id of ['region-split', 'cross-recovery']) {
    const c = client(url, { path: `/play?setup=${id}` });
    const ready = await until(() => c.messages.find((msg) => msg.type === 'ready'));
    assert.equal(ready.mode, opened.at(-1).mode);
    c.ws.close();
    await c.closed;
  }
  const plain = client(url);
  await until(() => plain.messages.find((msg) => msg.type === 'ready'));
  plain.ws.close();
  await plain.closed;
  assert.deepEqual(opened.map((o) => [o.mode, o.stateDir, o.bootstrap]), [
    ['split', '/state/region-split', 'test:49737'],
    ['recovery', '/state/cross-recovery', 'test:49737'],
    ['local', undefined, 'test:49737'],
  ]);
});

test('invalid preset ids and query parameters are rejected before any session opens', options, async (t) => {
  let opens = 0;
  const { url } = await start(t, { setups: FULL_MENU, openSession: async () => { opens++; return stubSession([], 'x'); } });
  const cases = [
    ['/play?setup=', 400],
    ['/play?setup', 400],
    ['/play?setup=Local', 400],
    ['/play?setup=1local', 400],
    [`/play?setup=${'a'.repeat(41)}`, 400],
    ['/play?setup=%2Flocal', 400],
    ['/play?setup=nope', 404],
    ['/play?setup=local&setup=region-full', 400],
    ['/play?setup=local&extra=1', 400],
    ['/play?extra=1', 400],
    ['/play/', 404],
    ['/play/?setup=local', 404],
  ];
  for (const [path, status] of cases) {
    assert.equal(await upgradeStatus(url, path), status, path);
  }
  assert.equal(await upgradeStatus(url, '/play?setup=local', 'http://example.test'), 403);
  assert.equal(opens, 0);
});

test('switching presets closes each session before the next opens, one controller at a time', options, async (t) => {
  const events = [];
  let live = 0;
  let maxLive = 0;
  const { url } = await start(t, { setups: FULL_MENU, openSession: async (opts) => {
    live++;
    maxLive = Math.max(maxLive, live);
    events.push(`open ${opts.mode}`);
    const session = stubSession(events, opts.mode);
    return { step: session.step, close: async () => { live--; await session.close(); } };
  } });
  for (const id of ['local', 'building-full', 'region-split', 'cross-recovery']) {
    const c = client(url, { path: `/play?setup=${id}` });
    await until(() => c.frames().length >= 2);
    assert.equal(c.frames()[0].seq, 1, 'frame sequence restarts on each connection');
    c.ws.close();
    await c.closed; // reconnect immediately, while the previous session may still be closing
  }
  await until(() => live === 0);
  assert.equal(maxLive, 1);
  assert.deepEqual(events, [
    'open local', 'close local',
    'open full', 'close full',
    'open split', 'close split',
    'open recovery', 'close recovery',
  ]);
});

test('a replacement waits for cleanup, one waiter at most, and close-while-queued never opens a session', options, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve());
  const opened = [];
  let closed = 0;
  const { url } = await start(t, { setups: FULL_MENU, openSession: async (opts) => {
    opened.push(opts.mode);
    if (opened.length === 1) await gate.promise;
    return { step: async ({ seq }) => makeFrame(seq), close: async () => { closed++; } };
  } });
  const a = client(url, { path: '/play?setup=local' });
  await until(() => a.messages.find((msg) => msg.type === 'status'));
  a.ws.close();
  await a.closed; // first session still opening behind the gate

  const b = client(url, { path: '/play?setup=region-full' });
  await until(() => b.messages.find((msg) => msg.text === 'Waiting for previous session to close…'));
  const c = client(url, { path: '/play?setup=cross-split' });
  assert.match((await c.closed).reason, /already queued/);

  b.ws.close();
  await b.closed;
  await setTimeout(20);
  gate.resolve();
  await until(() => closed === 1, 'first session did not close');
  assert.deepEqual(opened, ['local'], 'queued client closed before its turn must never open');

  const d = client(url, { path: '/play?setup=cross-split' });
  await until(() => d.messages.find((msg) => msg.type === 'ready'));
  assert.deepEqual(opened, ['local', 'split']);
  d.ws.close();
  await d.closed;
  await until(() => closed === 2);
});

test('a queued replacement times out instead of overlapping a stuck controller', options, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve());
  let opens = 0;
  const { url } = await start(t, { setups: FULL_MENU, cleanupWaitMs: 100, openSession: async () => {
    opens++;
    await gate.promise;
    return stubSession([], 'local');
  } });
  const a = client(url, { path: '/play?setup=local' });
  await until(() => a.messages.find((msg) => msg.type === 'status'));
  a.ws.close();
  await a.closed;
  const b = client(url, { path: '/play?setup=region-full' });
  const { code, reason } = await b.closed;
  assert.equal(code, 1013);
  assert.match(reason, /cleanup in time/);
  assert.equal(opens, 1);
});

test('server shutdown closes an active session', options, async (t) => {
  let closes = 0;
  const { url, app } = await start(t, { setups: FULL_MENU, openSession: async () => ({
    step: async ({ seq }) => makeFrame(seq), close: async () => { closes++; },
  }) });
  const active = client(url, { path: '/play?setup=local' });
  await until(() => active.messages.find((msg) => msg.type === 'ready'));
  await app.close();
  assert.equal(closes, 1);
  await active.closed;
});

test('server shutdown drops a queued replacement without opening it', options, async (t) => {
  const gate = deferred();
  t.after(() => gate.resolve());
  let opens = 0;
  let closes = 0;
  const { url, app } = await start(t, { setups: FULL_MENU, openSession: async () => {
    opens++;
    await gate.promise; // first session is still opening when its client leaves
    return { step: async ({ seq }) => makeFrame(seq), close: async () => { closes++; } };
  } });
  const first = client(url, { path: '/play?setup=local' });
  await until(() => first.messages.find((msg) => msg.type === 'status'));
  first.ws.close();
  await first.closed;
  const queued = client(url, { path: '/play?setup=region-full' });
  await until(() => queued.messages.find((msg) => msg.text === 'Waiting for previous session to close…'));
  const shutdown = app.close();
  await queued.closed;
  gate.resolve();
  await shutdown;
  assert.equal(opens, 1, 'queued replacement opened a session during shutdown');
  assert.equal(closes, 1);
});
