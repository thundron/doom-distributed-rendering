import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  FRAME_V2_MAGIC, HEADER_V2_BYTES, PALETTE_BYTES, SOURCES, KEY, KEY_CODES, LOOK_LIMIT, LOOK_SCALE,
  keyMask, validLook, clampLook, command, parseClientMessageV2, encodeFrameV2, decodeFrameV2, palettesEqual, toRGBA,
} from './protocol.mjs';
import {
  UPSCALE_MODES, FRAMEGEN_MODES, VERTEX_SHADER, FRAGMENT_SHADER, createGpuRenderer, yawUvShift,
} from './render-gpu.mjs';
import { buildStandaloneHtml, safeJson } from './build-html.mjs';

function makeFrame(w, h, seed = 1) {
  const palette = new Uint8Array(PALETTE_BYTES);
  for (let i = 0; i < PALETTE_BYTES; i++) palette[i] = (i * 7 + seed) & 255;
  const indices = new Uint8Array(w * h);
  for (let i = 0; i < indices.length; i++) indices[i] = (i * 13 + seed) & 255;
  return { palette, indices, width: w, height: h };
}

test('v2 encode/decode at 320x200, 160x200, 160x100', () => {
  for (const [w, h] of [[320, 200], [160, 200], [160, 100]]) {
    const frame = makeFrame(w, h, w);
    const bytes = encodeFrameV2(frame, { expectedSeq: 42, elapsedMs: 3.5, yawDelta: 0, serverFps: 35, source: undefined,
      width: w, height: h });
    assert.equal(bytes.length, HEADER_V2_BYTES + PALETTE_BYTES + w * h);
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint16(0), FRAME_V2_MAGIC);
    assert.equal(bytes[2] & 1, 1, 'hasPalette flag');
    assert.equal(view.getUint32(4), 42);
    assert.equal(view.getUint16(8), w);
    assert.equal(view.getUint16(10), h);
    const out = decodeFrameV2(bytes.buffer, { lastSeq: 41 });
    assert.equal(out.seq, 42);
    assert.equal(out.width, w);
    assert.equal(out.height, h);
    assert.equal(out.source, 'full');
    assert.equal(out.leftMs, null);
    assert.ok(palettesEqual(out.palette, frame.palette));
    assert.deepEqual(Array.from(out.indices), Array.from(frame.indices));
    assert.ok(Math.abs(out.elapsedMs - 3.5) < 1e-6);
    assert.ok(Math.abs(out.serverFps - 35) < 1e-6);
  }
});

test('v2 split timing sets flag and leftMs/rightMs; NaN otherwise', () => {
  const frame = { ...makeFrame(160, 100), timing: { source: 'split', leftMs: 4.25, rightMs: 5.5 } };
  const bytes = encodeFrameV2(frame, { expectedSeq: 7, elapsedMs: 1 });
  assert.equal(bytes[2] & 2, 2);
  assert.equal(bytes[3], SOURCES.indexOf('split'));
  const out = decodeFrameV2(bytes, {});
  assert.equal(out.leftMs, 4.25);
  assert.equal(out.rightMs, 5.5);
  const plain = encodeFrameV2(makeFrame(320, 200), { expectedSeq: 1, elapsedMs: 0 });
  assert.ok(Number.isNaN(new DataView(plain.buffer).getFloat32(20)));
});

test('palette caching: includePalette false shrinks payload by 768 B and reuses cached palette', () => {
  const frame = makeFrame(160, 100, 9);
  const full = encodeFrameV2(frame, { expectedSeq: 5, elapsedMs: 1 });
  const lean = encodeFrameV2(frame, { expectedSeq: 6, elapsedMs: 1, includePalette: false });
  assert.equal(full.length - lean.length, PALETTE_BYTES);
  assert.equal(lean[2] & 1, 0);
  assert.throws(() => decodeFrameV2(lean, { lastSeq: 5 }), /Palette missing/);
  const first = decodeFrameV2(full, { lastSeq: 4 });
  const second = decodeFrameV2(lean, { lastSeq: 5, cachedPalette: first.palette });
  assert.equal(second.hadPalette, false);
  assert.ok(palettesEqual(second.palette, frame.palette));
  assert.deepEqual(Array.from(second.indices), Array.from(frame.indices));
  assert.equal(decodeFrameV2(lean, { lastSeq: 6 }), null, 'stale frames return null');
});

test('signed yawDelta round-trips for negative and positive values', () => {
  for (const yaw of [-32768, -640, -1, 0, 1, 640, 32767]) {
    const bytes = encodeFrameV2(makeFrame(320, 200), { expectedSeq: 3, elapsedMs: 0, yawDelta: yaw });
    assert.equal(decodeFrameV2(bytes, {}).yawDelta, yaw);
  }
  assert.equal(yawUvShift(0) === 0, true);
  assert.ok(yawUvShift(640) < 0, 'positive (left) yaw gives negative uv shift');
  assert.ok(yawUvShift(-640) > 0);
});

test('decode rejects malformed frames and encode rejects bad input', () => {
  const good = encodeFrameV2(makeFrame(320, 200), { expectedSeq: 1, elapsedMs: 0 });
  const badMagic = good.slice();
  badMagic[0] = 0;
  assert.throws(() => decodeFrameV2(badMagic, {}), /magic/);
  assert.throws(() => decodeFrameV2(good.slice(0, 100), {}), /length/);
  assert.throws(() => encodeFrameV2(makeFrame(320, 200), { expectedSeq: 1, width: 321 }), /Indices/);
  assert.throws(() => encodeFrameV2(makeFrame(320, 200), { expectedSeq: -1 }), /seq/);
});

test('palettesEqual and toRGBA', () => {
  const a = new Uint8Array(PALETTE_BYTES);
  const b = new Uint8Array(PALETTE_BYTES);
  assert.ok(palettesEqual(a, b));
  b[700] = 1;
  assert.ok(!palettesEqual(a, b));
  const out = toRGBA({ palette: Uint8Array.from({ length: PALETTE_BYTES }, (_, i) => i % 256), indices: Uint8Array.from([1, 2]) }, new Uint8Array(8));
  assert.deepEqual(Array.from(out), [3, 4, 5, 255, 6, 7, 8, 255]);
});

test('keys, looks and commands', () => {
  assert.equal(keyMask(['KeyW', 'Space', 'KeyE']), KEY.forward | KEY.fire | KEY.use);
  assert.equal(KEY_CODES.ArrowLeft, KEY.left);
  assert.ok(validLook(LOOK_LIMIT) && validLook(-LOOK_LIMIT) && !validLook(LOOK_LIMIT + 1) && !validLook(1.5));
  assert.equal(clampLook(9999), LOOK_LIMIT);
  assert.equal(command(1, 0, 2).turn, -2 * LOOK_SCALE);
  assert.throws(() => command(1, 0, 9999));
});

test('parseClientMessageV2 valid and invalid cases', () => {
  assert.deepEqual(parseClientMessageV2('{"type":"input","keys":3}'), { type: 'input', keys: 3 });
  assert.deepEqual(parseClientMessageV2('{"type":"look","dx":-12}'), { type: 'look', dx: -12 });
  assert.deepEqual(parseClientMessageV2('{"type":"release"}'), { type: 'release' });
  assert.equal(parseClientMessageV2('{"type":"painted"}').type, 'painted');
  assert.deepEqual(parseClientMessageV2('{"type":"config","scale":"2","strategy":"split"}'), { type: 'config', scale: '2', strategy: 'split' });
  assert.deepEqual(parseClientMessageV2('{"type":"config","scale":"2x1"}'), { type: 'config', scale: '2x1' });
  assert.deepEqual(parseClientMessageV2('{"type":"config","strategy":"adaptive"}'), { type: 'config', strategy: 'adaptive' });

  assert.equal(parseClientMessageV2('nope'), null);
  assert.equal(parseClientMessageV2('[1]'), null);
  assert.equal(parseClientMessageV2('{"type":"input","keys":256}'), null);
  assert.equal(parseClientMessageV2('{"type":"input","keys":1.5}'), null);
  assert.equal(parseClientMessageV2('{"type":"look","dx":99999}'), null);
  assert.equal(parseClientMessageV2('{"type":"config"}'), null);
  assert.equal(parseClientMessageV2('{"type":"config","scale":"3"}'), null);
  assert.equal(parseClientMessageV2('{"type":"config","strategy":"bogus"}'), null);
  assert.equal(parseClientMessageV2('{"type":"unknown"}'), null);
  assert.equal(parseClientMessageV2('{"type":"release"}', true), null, 'binary rejected');
});

test('shader sources: GLSL ES 3.00, HUD guard, all modes', () => {
  assert.ok(VERTEX_SHADER.startsWith('#version 300 es'));
  assert.ok(FRAGMENT_SHADER.startsWith('#version 300 es'));
  assert.ok(FRAGMENT_SHADER.includes('0.84'), 'HUD guard');
  assert.ok(FRAGMENT_SHADER.includes('u_liveYawUv'), 'live yaw extrapolation');
  assert.ok(FRAGMENT_SHADER.includes('u_split'), 'split compare');
  assert.ok(FRAGMENT_SHADER.includes('texelFetch'), 'palette lookup via texel fetch');
  assert.ok(FRAGMENT_SHADER.includes('SHARP'), 'CAS sharpening');
  assert.deepEqual(UPSCALE_MODES, ['nearest', 'bilinear', 'cas', 'xbrz']);
  assert.deepEqual(FRAMEGEN_MODES, ['off', 'blend', 'motion', 'extrapolate']);
  assert.equal(yawUvShift(65536), -4);
});

// Lightweight mock canvas/context (no WebGL2, forces the Canvas2D fallback path).
function mockCanvas() {
  const calls = [];
  const ctx = {
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    createImageData(w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData(img, x, y) { calls.push(['putImageData', img.width, img.height, x, y]); },
    drawImage(...args) { calls.push(['drawImage', ...args.slice(1)]); },
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, fillRect() {},
  };
  return {
    width: 320,
    height: 200,
    calls,
    getContext(kind) {
      if (kind === '2d') return ctx;
      return null; // webgl2 unavailable -> fallback
    },
  };
}

test('render-gpu Canvas2D fallback renders, and option updates are validated', () => {
  const canvas = mockCanvas();
  canvas.width = 640;
  canvas.height = 400;
  const r = createGpuRenderer(canvas);
  assert.equal(r.backend, 'canvas2d');
  assert.deepEqual(r.render(0), { presented: false, generated: false, backend: 'canvas2d', width: 0, height: 0 });
  r.pushFrame(makeFrame(320, 200, 3), 1000);
  const out = r.render(1000);
  assert.equal(out.presented, true);
  assert.equal(out.width, 320);
  assert.equal(out.height, 200);
  assert.ok(canvas.calls.some((c) => c[0] === 'putImageData'), 'curr presented without surfaces');
  r.setOptions({ upscale: 'bilinear', frameGen: 'blend', compareSplit: 0.5 });
  r.pushFrame(makeFrame(320, 200, 4), 1040);
  const second = r.render(1050);
  assert.equal(second.presented, true);
  assert.equal(second.generated, true, 'blend active with a prev frame');
  r.setLiveYaw(-10);
  r.setOptions({ compareSplit: 7 });
  assert.throws(() => r.setOptions({ upscale: 'lanczos' }), /Unknown upscale/);
  assert.throws(() => r.setOptions({ frameGen: 'warp' }), /Unknown frameGen/);
  assert.throws(() => r.pushFrame({ ...makeFrame(320, 200), palette: new Uint8Array(3) }, 0), /palette/);
  r.dispose();
  assert.equal(r.render(0).presented, false);
});

test('build-html: complete standalone document with no external resources', () => {
  const html = buildStandaloneHtml({
    swarmId: 'swarm</script><b>x',
    endpoints: ['ws://192.168.1.5:8080/play', 'wss://relay.example/play'],
    inviteToken: 'tok"en',
    title: 'Test <Swarm>',
  });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.trimEnd().endsWith('</html>'));
  assert.equal(/<script[^>]*\ssrc\s*=/i.test(html), false, 'no external script');
  assert.equal(/<link[^>]*href/i.test(html), false, 'no link tags');
  assert.equal(/https?:\/\//i.test(html), false, 'no http(s) URLs anywhere');
  assert.equal(/@import/.test(html), false);
  assert.ok(html.includes('<title>Test &lt;Swarm&gt;</title>'));
  assert.ok(html.includes('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src ws: wss:; object-src \'none\'; base-uri \'none\'; form-action \'none\';">'), 'CSP meta tag present');
  assert.ok(html.includes('<meta name="referrer" content="no-referrer">'), 'referrer meta tag present');
  assert.ok(Buffer.byteLength(html, 'utf8') > 1000);
  console.log(`standalone HTML bytes: ${Buffer.byteLength(html, 'utf8')}`);
});

test('build-html: embedded config parses and is </script>-safe', () => {
  const html = buildStandaloneHtml({ swarmId: 'a</script>', endpoints: ['ws://127.0.0.1:1/play'], inviteToken: 'x' });
  const line = html.split('\n').find((l) => l.startsWith('window.DOOM_SWARM_CONFIG = '));
  assert.ok(line, 'config line present');
  const json = line.slice('window.DOOM_SWARM_CONFIG = '.length, -1);
  const config = JSON.parse(json);
  assert.equal(config.swarmId, 'a</script>');
  assert.deepEqual(config.endpoints, ['ws://127.0.0.1:1/play']);
  assert.deepEqual(config.defaults, { scale: '2', strategy: 'split', mode: 'coop', upscale: 'cas', frameGen: 'motion' });
  assert.equal(json.includes('</script'), false);
  assert.equal(safeJson({ v: '</script>' }).includes('<'), false);
});

test('build-html: accepts custom defaults.mode and renders multiplayer controls', () => {
  const html = buildStandaloneHtml({
    endpoints: ['ws://127.0.0.1:8080/play'],
    defaults: { mode: 'deathmatch', scale: '1' },
  });
  const line = html.split('\n').find((l) => l.startsWith('window.DOOM_SWARM_CONFIG = '));
  const config = JSON.parse(line.slice('window.DOOM_SWARM_CONFIG = '.length, -1));
  assert.equal(config.defaults.mode, 'deathmatch');
  assert.equal(config.defaults.scale, '1');
  assert.ok(html.includes('id="mode"'));
  assert.ok(html.includes('Co-op (Shared Map &middot; 4P)'));
  assert.ok(html.includes('Deathmatch (PvP &middot; 4P)'));
  assert.ok(html.includes('Solo (Single Player)'));
  assert.ok(html.includes('id="restart-map"'));
  assert.ok(html.includes('id="player-badge"'));
});

test('build-html: inline script parses with zero syntax errors', () => {
  const html = buildStandaloneHtml({ endpoints: ['ws://127.0.0.1:1/play'] });
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline script found');
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'inline.js' }));
  assert.ok(!/^\s*export\s/m.test(match[1]), 'no ES module export leftovers');
});

test('build-html: 4s connect timeout closes stalled socket and fails over', () => {
  const html = buildStandaloneHtml({
    endpoints: ['ws://192.0.2.10:8080/play', 'ws://127.0.0.1:8080/play'],
  });
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline script found');

  const elements = new Map();
  function getEl(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id, textContent: '', value: '', className: '', firstChild: null,
        attributes: {}, listeners: {},
        setAttribute(k, v) { this.attributes[k] = v; },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        removeChild() {}, appendChild() {},
        getContext() { return null; },
      });
    }
    return elements.get(id);
  }
  getEl('game').getContext = (kind) => (kind === '2d' ? mockCanvas().getContext('2d') : null);

  let nextTimerId = 1;
  const timers = new Map();
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(data); }
    close() {
      this.closed = true;
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
  }

  const sandbox = {
    window: { addEventListener() {} },
    document: {
      hidden: false, pointerLockElement: null,
      getElementById: getEl,
      addEventListener() {},
      createElement: () => ({ textContent: '', appendChild() {} }),
    },
    WebSocket: FakeWebSocket,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    Date, Math, Array, Object, Number, String, JSON, Uint8Array, Uint8ClampedArray,
    DataView, ArrayBuffer, Float32Array, RegExp, Error, encodeURIComponent,
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(match[1], sandbox, { filename: 'inline.js' });

  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'ws://192.0.2.10:8080/play');
  const connectEntry = [...timers.entries()].find(([, t]) => t.delay === 4000);
  assert.ok(connectEntry, '4000ms connect timer scheduled');

  // onerror must NOT clear the connect timeout.
  sockets[0].onerror();
  assert.equal(timers.has(connectEntry[0]), true, 'onerror leaves connectTimer armed');
  assert.equal(getEl('status').textContent, 'Connection error');

  // Trigger the 4s connect timeout while socket is still CONNECTING (readyState 0).
  timers.delete(connectEntry[0]);
  connectEntry[1].fn();
  assert.equal(sockets[0].closed, true, 'stalled socket closed on timeout');
  assert.match(getEl('status').textContent, /Connection timed out/);

  // Failover timer (1500ms) advances to the second endpoint.
  const retryEntry = [...timers.entries()].find(([, t]) => t.delay === 1500);
  assert.ok(retryEntry, '1500ms failover timer scheduled');
  timers.delete(retryEntry[0]);
  retryEntry[1].fn();

  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].url, 'ws://127.0.0.1:8080/play');
  const secondConnectEntry = [...timers.entries()].find(([, t]) => t.delay === 4000);
  assert.ok(secondConnectEntry, 'second 4000ms connect timer scheduled');

  // Successful open clears the connect timer.
  sockets[1].readyState = 1;
  sockets[1].onopen();
  assert.equal(timers.has(secondConnectEntry[0]), false, 'onopen clears connectTimer');
  assert.equal(getEl('status').textContent, 'Connected');
});

test('build-html: mode switcher, restart button, player badges, HUD, and rollback', () => {
  const html = buildStandaloneHtml({
    endpoints: ['ws://127.0.0.1:8080/play'],
    defaults: { mode: 'coop' },
  });
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'inline script found');

  const elements = new Map();
  function getEl(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id, textContent: '', value: '', className: '', title: '', disabled: false, firstChild: null,
        attributes: {}, listeners: {},
        setAttribute(k, v) { this.attributes[k] = v; },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        removeChild() {}, appendChild() {},
        getContext() { return null; },
      });
    }
    return elements.get(id);
  }
  getEl('game').getContext = (kind) => (kind === '2d' ? mockCanvas().getContext('2d') : null);

  let tickFn = null;
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }

  const sandbox = {
    window: { addEventListener() {} },
    document: {
      hidden: false, pointerLockElement: null,
      getElementById: getEl,
      addEventListener() {},
      createElement: () => ({ textContent: '', appendChild() {} }),
    },
    WebSocket: FakeWebSocket,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    setInterval(fn) { tickFn = fn; return 1; },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Date, Math, Array, Object, Number, String, JSON, Uint8Array, Uint8ClampedArray,
    DataView, ArrayBuffer, Float32Array, RegExp, Error, encodeURIComponent,
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(match[1], sandbox, { filename: 'inline.js' });

  assert.equal(getEl('mode').value, 'coop');
  assert.equal(getEl('restart-map').disabled, true);
  assert.match(getEl('player-badge').className, /hidden/);

  const ws = sockets[0];
  ws.readyState = 1;
  ws.onopen();
  assert.equal(getEl('restart-map').disabled, false);
  assert.deepEqual(ws.sent[0], { type: 'config', scale: '2', strategy: 'split', mode: 'coop' });

  // Switch mode to deathmatch via select
  getEl('mode').value = 'deathmatch';
  getEl('mode').listeners.change.call(getEl('mode'));
  assert.deepEqual(ws.sent[ws.sent.length - 1], { type: 'config', scale: '2', strategy: 'split', mode: 'deathmatch' });

  // Click restart map button
  getEl('restart-map').listeners.click();
  assert.deepEqual(ws.sent[ws.sent.length - 1], { type: 'restart' });

  // Receive multiplayer swarm telemetry for all 4 slots/colors
  const cases = [
    { slot: 0, color: 'Green', cls: 'p-green', room: 'coop-0', mode: 'coop', players: 2, expected: 'P1 GREEN · coop-0 (2/4)' },
    { slot: 1, color: 'Indigo', cls: 'p-indigo', room: 'dm-0', mode: 'deathmatch', players: 3, expected: 'P2 INDIGO · dm-0 (3/4)' },
    { slot: 2, color: 'Brown', cls: 'p-brown', room: 'dm-0', mode: 'deathmatch', players: 4, expected: 'P3 BROWN · dm-0 (4/4)' },
    { slot: 3, color: 'Red', cls: 'p-red', room: 'coop-1', mode: 'coop', players: 4, expected: 'P4 RED · coop-1 (4/4)' },
  ];
  for (const c of cases) {
    ws.onmessage({
      data: JSON.stringify({
        type: 'swarm',
        mode: c.mode,
        roomId: c.room,
        playerSlot: c.slot,
        playerColor: c.color,
        roomPlayers: c.players,
        roomCapacity: 4,
        layerId: 'layer-0',
        activeUsers: c.players,
        via: 'direct',
        workers: [],
      }),
    });
    assert.equal(getEl('mode').value, c.mode);
    assert.equal(getEl('player-badge').textContent, c.expected);
    assert.equal(getEl('player-badge').className, `badge player ${c.cls}`);
  }

  // Verify HUD and swarm summary include Mode, Player, and Room
  ws.onmessage({
    data: JSON.stringify({
      type: 'swarm',
      mode: 'coop',
      roomId: 'coop-0',
      playerSlot: 0,
      playerColor: 'Green',
      roomPlayers: 2,
      roomCapacity: 4,
      layerId: 'layer-0',
      activeUsers: 2,
      via: 'direct',
      workers: [],
    }),
  });
  tickFn();
  assert.match(getEl('hud').textContent, /Mode Co-op · P1 Green · Room coop-0 \(2\/4\)/);
  assert.match(getEl('swarm-summary').textContent, /Mode Co-op · P1 Green · Room coop-0 \(2\/4\)/);

  // Solo mode hides the player badge
  ws.onmessage({
    data: JSON.stringify({
      type: 'swarm',
      mode: 'solo',
      roomId: null,
      playerSlot: null,
      playerColor: null,
      roomPlayers: 1,
      roomCapacity: 1,
      layerId: 'layer-0',
      activeUsers: 1,
      via: 'direct',
      workers: [],
    }),
  });
  assert.equal(getEl('mode').value, 'solo');
  assert.equal(getEl('player-badge').className, 'badge player hidden');
  assert.equal(getEl('player-badge').textContent, '');

  // Error rollback reverts mode cleanly
  ws.onmessage({
    data: JSON.stringify({
      type: 'error',
      message: 'Room full',
      reverted: { mode: 'coop', scale: '2x1' },
    }),
  });
  assert.equal(getEl('mode').value, 'coop');
  assert.equal(getEl('scale').value, '2x1');
  assert.equal(getEl('notice').textContent, 'Room full');
});

test('parseClientMessageV2: ping rtt, identify and transfer are validated; legacy messages unchanged', () => {
  assert.deepEqual(parseClientMessageV2('{"type":"ping","t":12.5}'), { type: 'ping', t: 12.5 });
  assert.deepEqual(parseClientMessageV2('{"type":"ping","t":1,"rtt":42.5}'), { type: 'ping', t: 1, rtt: 42.5 });
  assert.deepEqual(parseClientMessageV2('{"type":"ping","t":1,"rtt":0}'), { type: 'ping', t: 1, rtt: 0 });
  assert.equal(parseClientMessageV2('{"type":"ping","t":1,"rtt":60001}'), null);
  assert.equal(parseClientMessageV2('{"type":"ping","t":1,"rtt":-1}'), null);
  assert.equal(parseClientMessageV2('{"type":"ping","t":1,"rtt":"5"}'), null);
  assert.equal(parseClientMessageV2('{"type":"ping"}'), null);

  assert.deepEqual(parseClientMessageV2(JSON.stringify({ type: 'identify', name: '  Ada  ' })), { type: 'identify', name: 'Ada' });
  const pk = 'ab'.repeat(32);
  const sig = 'cd'.repeat(64);
  assert.deepEqual(
    parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'Ada', publicKey: pk, sourceGame: 'pear-snake', sig })),
    { type: 'identify', name: 'Ada', publicKey: pk, sourceGame: 'pear-snake', sig },
  );
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: '' })), null);
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'x'.repeat(49) })), null);
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'x'.repeat(25) })), null, 'trimmed name capped at 24');
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'bad\u0007name' })), null);
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'Ada', publicKey: 'zz' })), null);
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'Ada', sig: 'ab' })), null);
  assert.equal(parseClientMessageV2(JSON.stringify({ type: 'identify', name: 'Ada', sourceGame: '-bad' })), null);

  assert.deepEqual(parseClientMessageV2('{"type":"transfer","target":"pear-snake"}'), { type: 'transfer', target: 'pear-snake' });
  assert.deepEqual(parseClientMessageV2('{"type":"transfer","target":"Pear-Snake"}'), { type: 'transfer', target: 'Pear-Snake' });
  assert.equal(parseClientMessageV2('{"type":"transfer","target":"bad target"}'), null);
  assert.equal(parseClientMessageV2('{"type":"transfer"}'), null);

  // Existing messages remain identical.
  assert.deepEqual(parseClientMessageV2('{"type":"release"}'), { type: 'release' });
  assert.equal(parseClientMessageV2('{"type":"identify","name":"Ada"}', true), null, 'binary rejected');
});

test('build-html: identity panel, ID badge, transfer controls and connected players list exist', () => {
  const html = buildStandaloneHtml({ swarmId: 'a'.repeat(64), endpoints: ['ws://127.0.0.1:1/play'], inviteToken: 'x' });
  assert.match(html, /<details id="identity-panel">/);
  assert.match(html, /<span id="id-badge"/);
  for (const id of ['handle', 'handle-save', 'player-id', 'arrival', 'transfer-send', 'transfer-in', 'transfer-test', 'transfer-out', 'identity-notice', 'players']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.ok(html.includes('Transfer to pear-snake'), 'transfer button label');
  assert.ok(html.includes("type: 'transfer', target: 'pear-snake'"), 'transfer message sent to gateway');
  assert.ok(html.includes("type: 'identify'"), 'identify message sent');
  assert.ok(html.includes('roomPlayersList'), 'connected players fed from roomPlayersList');
  assert.ok(html.includes("localStorage") && html.includes('doom-player-handle'), 'handle persisted in localStorage');
  assert.ok(html.includes('#transfer=') || html.includes('transfer=([^&#]+)'), 'arrival read from ?transfer= / #transfer=');
});

test('build-html: zero forbidden sinks and zero external URLs in the standalone client', () => {
  const html = buildStandaloneHtml({ swarmId: 'a'.repeat(64), endpoints: ['ws://127.0.0.1:1/play'], inviteToken: 'x' });
  const forbidden = [/\binnerHTML\b/, /\bouterHTML\b/, /insertAdjacentHTML/, /\beval\s*\(/, /new Function\s*\(/, /document\.write/, /setTimeout\s*\(\s*['"`]/];
  for (const re of forbidden) assert.equal(re.test(html), false, `forbidden sink ${re}`);
  assert.equal(/https?:\/\//i.test(html), false, 'no http(s) URLs');
  assert.equal(/\bsrc\s*=\s*["']?(?!data:)[a-z]+:/i.test(html), false, 'no external src attributes');
  assert.equal(/@import|url\(\s*['"]?(?!data:)[a-z]+:/i.test(html), false, 'no external CSS resources');
});
