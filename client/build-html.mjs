// Generates ONE self-contained plain .html client (no external scripts, styles, fonts or URLs).
// The protocol and renderer modules are read from disk and inlined as classic-script IIFE modules.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC_DIR = fileURLToPath(new URL('.', import.meta.url));

// Turns an ES module into an IIFE returning its named exports (so it can be inlined in a classic script).
export function inlineModule(source, varName) {
  const names = [];
  const body = source.replace(/^export\s+(const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm, (match, kind, name) => {
    names.push(name);
    return kind + ' ' + name;
  });
  if (/^export\s/m.test(body)) throw new Error('Unsupported export form in ' + varName);
  return 'const ' + varName + ' = (function () {\n' + body + '\nreturn { ' + names.join(', ') + ' };\n})();\n';
}

// JSON that is safe to place inside a <script> element.
export function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const APP_CSS = `
:root { color-scheme: dark; --bg: #0b0d10; --panel: #151a20; --line: #263040; --text: #e6edf5; --dim: #8b99ab; --accent: #5cc8ff; --ok: #5be38a; --warn: #ffb14a; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 16px; }
h1 { font-size: 20px; margin: 0 0 4px; }
.sub { color: var(--dim); margin: 0 0 12px; }
.bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; }
.badge { font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line); }
.badge.lan { color: var(--ok); border-color: var(--ok); }
.badge.swarm { color: var(--accent); border-color: var(--accent); }
.badge.id { color: var(--warn); border-color: var(--warn); letter-spacing: 0.03em; }
.badge.player { letter-spacing: 0.03em; }
.badge.player.p-green { color: #5be38a; border-color: #5be38a; background: rgba(91, 227, 138, 0.12); }
.badge.player.p-indigo { color: #8ea4ff; border-color: #8ea4ff; background: rgba(142, 164, 255, 0.14); }
.badge.player.p-brown { color: #d49a6a; border-color: #d49a6a; background: rgba(212, 154, 106, 0.14); }
.badge.player.p-red { color: #ff6b6b; border-color: #ff6b6b; background: rgba(255, 107, 107, 0.14); }
.hidden { display: none !important; }
#status { flex: 1; min-width: 180px; }
button, select, input, textarea { font: inherit; color: var(--text); background: #0f131a; border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; }
button { cursor: pointer; }
button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
button:disabled { opacity: 0.5; cursor: default; }
details { margin-top: 10px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; }
summary { cursor: pointer; font-weight: 600; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-top: 8px; }
.grid label { display: flex; flex-direction: column; gap: 4px; color: var(--dim); font-size: 12px; }
.stage { position: relative; margin-top: 10px; background: #000; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
canvas#game { display: block; width: 100%; height: auto; aspect-ratio: 16 / 10; image-rendering: auto; cursor: crosshair; }
.hud { position: absolute; top: 8px; left: 8px; font: 12px/1.4 ui-monospace, Menlo, monospace; background: rgba(0,0,0,0.6); padding: 6px 8px; border-radius: 6px; pointer-events: none; white-space: pre; }
.controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin-top: 10px; }
.controls label { display: flex; flex-direction: column; gap: 4px; color: var(--dim); font-size: 12px; }
.controls input[type="range"] { width: 200px; }
table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 12px; }
th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid var(--line); }
.dim { color: var(--dim); }
.notice { color: var(--warn); min-height: 1.2em; }
.help { color: var(--dim); font-size: 12px; margin: 10px 0 0; }
kbd { border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; font-size: 11px; }
`;

const APP_BODY = `
<main>
  <h1>Distributed Doom</h1>
  <p class="sub">Swarm client &middot; 35 logical tics/s &middot; GPU upscaling &amp; motion frame generation</p>
  <div class="bar">
    <span id="badge" class="badge swarm">SWARM</span>
    <span id="player-badge" class="badge player hidden"></span>
    <span id="id-badge" class="badge id" title="Local player ID">ID</span>
    <span id="status" role="status">Starting&hellip;</span>
    <span id="endpoint-info" class="dim"></span>
    <button id="restart-map" type="button" title="Restart current map or multiplayer match">Restart</button>
    <button id="look" type="button" aria-pressed="false">Mouse look</button>
    <button id="reconnect" type="button">Reconnect</button>
  </div>
  <p id="notice" class="notice" role="status"></p>

  <details id="conn">
    <summary>Connection / Invite</summary>
    <div class="grid">
      <label>Endpoint URL (overrides embedded list)<input id="endpoint" type="text" spellcheck="false" placeholder="wss://host:port/play"></label>
      <label>Invite token<input id="token" type="text" spellcheck="false" autocomplete="off"></label>
      <label>Swarm ID<input id="swarm" type="text" spellcheck="false" autocomplete="off"></label>
    </div>
    <p class="controls"><button id="apply" type="button">Apply &amp; reconnect</button><button id="clear" type="button">Use embedded endpoints</button></p>
  </details>

  <div class="stage">
    <canvas id="game" width="960" height="600" tabindex="0" aria-label="Doom game display">This client needs a canvas.</canvas>
    <pre id="hud" class="hud" aria-hidden="true"></pre>
  </div>

  <div class="controls">
    <label>Mode
      <select id="mode">
        <option value="coop">Co-op (Shared Map &middot; 4P)</option>
        <option value="deathmatch">Deathmatch (PvP &middot; 4P)</option>
        <option value="solo">Solo (Single Player)</option>
      </select>
    </label>
    <label>Node render scale
      <select id="scale">
        <option value="2">160&times;100 Quarter (4x lighter)</option>
        <option value="2x1">160&times;200 Half-X</option>
        <option value="1">320&times;200 Native</option>
      </select>
    </label>
    <label>Strategy
      <select id="strategy">
        <option value="split">Split (2 containers)</option>
        <option value="tiles">Tiles (3 containers)</option>
        <option value="adaptive">Adaptive Race</option>
        <option value="race-tiles">Race Tiles</option>
        <option value="race-full">Race Whole Frame</option>
        <option value="full">Whole Frame</option>
      </select>
    </label>
    <label>Client upscaler
      <select id="upscale">
        <option value="cas">FSR 3 (EASU + TAAU + RCAS)</option>
        <option value="xbrz">xBRZ (Edge Contour + TAAU)</option>
        <option value="bilinear">Bilinear</option>
        <option value="nearest">Nearest (Crisp Pixels)</option>
      </select>
    </label>
    <label>Client frame gen
      <select id="framegen">
        <option value="motion">FSR 3 Optical Flow</option>
        <option value="extrapolate">FSR 3 Flow + Live Yaw</option>
        <option value="blend">Temporal Blend</option>
        <option value="off">Off (35 Hz)</option>
      </select>
    </label>
    <label>Split-compare <span id="split-value">0%</span>
      <input id="split" type="range" min="0" max="100" value="0" aria-label="Split compare percentage">
    </label>
  </div>

  <details id="swarm-panel" open>
    <summary>Swarm &amp; Layers</summary>
    <p class="dim" id="swarm-summary">Waiting for swarm telemetry&hellip;</p>
    <table>
      <thead><tr><th>Container</th><th>Transport</th><th>Slots</th><th>Painted</th><th>Mean render</th></tr></thead>
      <tbody id="workers"></tbody>
    </table>
    <p class="dim">Connected players (room teammates)</p>
    <table>
      <thead><tr><th>Slot</th><th>Player</th><th>ID</th><th>Verified</th><th>From</th></tr></thead>
      <tbody id="players"></tbody>
    </table>
  </details>

  <details id="identity-panel">
    <summary>Identity &amp; Game Transfer</summary>
    <div class="grid">
      <label>Player handle (max 24)<input id="handle" type="text" maxlength="48" spellcheck="false" autocomplete="off" placeholder="Player"></label>
      <label>Local player ID<input id="player-id" type="text" readonly spellcheck="false"></label>
      <label>Arrival<span id="arrival" class="dim">Direct visit (no transfer)</span></label>
    </div>
    <p class="controls"><button id="handle-save" type="button">Save handle</button><button id="transfer-send" type="button">Transfer to pear-snake</button></p>
    <div class="grid">
      <label>Incoming transfer URI (paste to test arrival)<input id="transfer-in" type="text" spellcheck="false" autocomplete="off" placeholder="pearsnake://transfer#..."></label>
      <label>Transfer payload preview<textarea id="transfer-out" rows="2" readonly spellcheck="false"></textarea></label>
    </div>
    <p class="controls"><button id="transfer-test" type="button">Test arrival</button></p>
    <p id="identity-notice" class="notice" role="status"></p>
    <p class="help">The browser identity is unsigned: the gateway reports it as unverified until a signed Ed25519 identify is presented. Transfer payloads here are previews; signed tokens come from shared/identity.mjs on the Node side.</p>
  </details>

  <p class="help"><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows move &middot; <kbd>Space</kbd> fire &middot; <kbd>E</kbd> use.
    Mouse look is optional: press <strong>Mouse look</strong>, then click the game. <kbd>Esc</kbd> releases the pointer.</p>
</main>
`;

const APP_SCRIPT = `
(function () {
  'use strict';
  var CFG = window.DOOM_SWARM_CONFIG || {};
  var DEF = CFG.defaults || {};
  var endpoints = Array.isArray(CFG.endpoints) ? CFG.endpoints.filter(function (e) { return typeof e === 'string' && e; }) : [];
  var $ = function (id) { return document.getElementById(id); };
  var canvas = $('game');
  var renderer = DoomRender.createGpuRenderer(canvas);
  var VALID_MODES = { solo: true, coop: true, deathmatch: true };
  var SLOT_COLORS = ['Green', 'Indigo', 'Brown', 'Red'];
  var COLOR_CLASSES = { green: 'p-green', indigo: 'p-indigo', brown: 'p-brown', red: 'p-red' };
  var state = {
    scale: DEF.scale || '2', strategy: DEF.strategy || 'split',
    mode: VALID_MODES[DEF.mode] ? DEF.mode : 'coop',
    upscale: DEF.upscale || 'cas', frameGen: DEF.frameGen || 'motion', split: 0,
    endpointOverride: '', token: CFG.inviteToken || '', swarmId: CFG.swarmId || '',
    endpointIndex: 0, socket: null, connected: false, lastSeq: -1, cachedPalette: null,
    lastFrame: null, lastAckedSeq: -1, bytes: 0, serverFrames: 0, presented: 0, errors: 0,
    pendingLook: 0, lookOn: false, locked: false, keys: {}, keyMask: 0,
    swarm: null, reconnectTimer: null, connectTimer: null, tickTimer: null, rttMs: null, lastPingSent: 0,
    stats: { serverFps: 0, presentedFps: 0, kbps: 0 },
    lastTick: Date.now(), tickPresented: 0, tickServer: 0, tickBytes: 0,
    identity: null
  };
  var KEY_CODES = DoomProto.KEY_CODES;

  function setNotice(text) { $('notice').textContent = text || ''; }
  function setStatus(text) { $('status').textContent = text; }

  function isLan(url) {
    var host = (url.split('//')[1] || '').split('/')[0].split(':')[0];
    return host === 'localhost' || host.indexOf('127.') === 0 || host.indexOf('10.') === 0 || host.indexOf('192.168.') === 0;
  }

  function currentEndpoint() {
    if (state.endpointOverride) return state.endpointOverride;
    return endpoints.length ? endpoints[state.endpointIndex % endpoints.length] : '';
  }

  function socketUrl() {
    var base = currentEndpoint();
    if (!base) return '';
    base = base.replace(/^http/, 'ws');
    var params = [];
    if (state.swarmId) params.push('swarm=' + encodeURIComponent(state.swarmId));
    if (state.token) params.push('invite=' + encodeURIComponent(state.token));
    if (!params.length) return base;
    return base + (base.indexOf('?') < 0 ? '?' : '&') + params.join('&');
  }

  function modeLabel(mode) {
    if (mode === 'coop') return 'Co-op';
    if (mode === 'deathmatch') return 'Deathmatch';
    return 'Solo';
  }

  function formatSessionInfo(s, fallbackMode) {
    var m = s && typeof s.mode === 'string' && VALID_MODES[s.mode] ? s.mode : fallbackMode;
    var parts = ['Mode ' + modeLabel(m)];
    if (m !== 'solo' && s) {
      var slot = typeof s.playerSlot === 'number' && s.playerSlot >= 0 && s.playerSlot <= 3 ? s.playerSlot : null;
      var color = typeof s.playerColor === 'string' && s.playerColor ? s.playerColor : (slot !== null ? SLOT_COLORS[slot] : null);
      if (slot !== null && color) parts.push('P' + (slot + 1) + ' ' + color);
      if (s.roomId) {
        var cap = typeof s.roomCapacity === 'number' ? s.roomCapacity : 4;
        var count = typeof s.roomPlayers === 'number' ? ' (' + s.roomPlayers + '/' + cap + ')' : '';
        parts.push('Room ' + s.roomId + count);
      } else if (typeof s.roomPlayers === 'number') {
        var rcap = typeof s.roomCapacity === 'number' ? s.roomCapacity : 4;
        parts.push('Players ' + s.roomPlayers + '/' + rcap);
      }
    }
    return parts.join(' · ');
  }

  function updatePlayerBadge() {
    var el = $('player-badge');
    var s = state.swarm;
    var activeMode = s && typeof s.mode === 'string' && VALID_MODES[s.mode] ? s.mode : state.mode;
    if (!state.connected || !s || activeMode === 'solo' || state.mode === 'solo') {
      el.textContent = '';
      el.title = '';
      el.className = 'badge player hidden';
      return;
    }
    var slot = typeof s.playerSlot === 'number' && s.playerSlot >= 0 && s.playerSlot <= 3 ? s.playerSlot : null;
    var color = typeof s.playerColor === 'string' && s.playerColor ? s.playerColor : (slot !== null ? SLOT_COLORS[slot] : null);
    if (slot === null || !color) {
      el.textContent = '';
      el.title = '';
      el.className = 'badge player hidden';
      return;
    }
    var colorClass = COLOR_CLASSES[color.toLowerCase()] || 'p-green';
    var label = 'P' + (slot + 1) + ' ' + color.toUpperCase();
    if (s.roomId) label += ' · ' + s.roomId;
    if (typeof s.roomPlayers === 'number') {
      var cap = typeof s.roomCapacity === 'number' ? s.roomCapacity : 4;
      label += ' (' + s.roomPlayers + '/' + cap + ')';
    }
    el.textContent = label;
    el.title = modeLabel(activeMode) + ' · Player ' + (slot + 1) + ' (' + color + ')' + (s.roomId ? ' · Room ' + s.roomId : '');
    el.className = 'badge player ' + colorClass;
  }

  function updateBadge() {
    var ep = currentEndpoint();
    var badge = $('badge');
    var lan = ep && isLan(ep);
    badge.textContent = lan ? 'DIRECT LAN' : 'SWARM';
    badge.className = 'badge ' + (lan ? 'lan' : 'swarm');
    $('endpoint-info').textContent = ep ? ('Endpoint ' + (state.endpointOverride ? '(override)' : (state.endpointIndex % Math.max(1, endpoints.length) + 1) + '/' + Math.max(1, endpoints.length))) : 'No endpoint';
    $('restart-map').disabled = !state.connected;
    updatePlayerBadge();
  }

  function send(msg) {
    if (state.socket && state.connected) state.socket.send(JSON.stringify(msg));
  }

  function connect() {
    closeSocket();
    updateBadge();
    var url = socketUrl();
    if (!url) { setStatus('No endpoint configured. Open Connection / Invite.'); return; }
    var ws;
    try { ws = new WebSocket(url); } catch (e) { scheduleFailover('Invalid endpoint URL'); return; }
    ws.binaryType = 'arraybuffer';
    state.socket = ws;
    setStatus('Connecting to ' + url.split('?')[0] + '…');
    state.connectTimer = setTimeout(function () {
      state.connectTimer = null;
      if (ws === state.socket && ws.readyState === 0) {
        state.socket = null;
        try { ws.close(); } catch (e) { /* ignore */ }
        scheduleFailover('Connection timed out');
      }
    }, 4000);
    ws.onopen = function () {
      if (ws !== state.socket) return;
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
      state.connected = true;
      state.lastSeq = -1;
      state.lastAckedSeq = -1;
      state.cachedPalette = null;
      state.rttMs = null;
      setStatus('Connected');
      updateBadge();
      sendConfig(true);
      send({ type: 'ping', t: performance.now() });
    };
    ws.onmessage = function (ev) {
      if (ws !== state.socket) return;
      if (typeof ev.data === 'string') handleText(ev.data);
      else handleBinary(ev.data);
    };
    ws.onerror = function () { if (ws === state.socket) setStatus('Connection error'); };
    ws.onclose = function () {
      if (ws !== state.socket) return;
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
      state.connected = false;
      state.socket = null;
      updateBadge();
      scheduleFailover('Disconnected');
    };
  }

  function closeSocket() {
    clearTimeout(state.connectTimer);
    state.connectTimer = null;
    var ws = state.socket;
    state.socket = null;
    state.connected = false;
    updatePlayerBadge();
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
  }

  function scheduleFailover(reason) {
    clearTimeout(state.reconnectTimer);
    if (!state.endpointOverride && endpoints.length > 1) state.endpointIndex = (state.endpointIndex + 1) % endpoints.length;
    setStatus(reason + ' · retrying in 1.5 s');
    state.reconnectTimer = setTimeout(connect, 1500);
  }

  function sendConfig(initial) {
    var msg = { type: 'config', scale: state.scale, strategy: state.strategy, mode: state.mode };
    if (initial || state.connected) send(msg);
  }

  function handleBinary(buf) {
    state.bytes += buf.byteLength;
    state.tickBytes += buf.byteLength;
    var frame;
    try {
      frame = DoomProto.decodeFrameV2(buf, { lastSeq: state.lastSeq, cachedPalette: state.cachedPalette });
    } catch (e) {
      state.errors++;
      setNotice('Dropped malformed frame: ' + e.message);
      return;
    }
    if (!frame) return;
    state.lastSeq = frame.seq;
    state.cachedPalette = frame.palette;
    state.lastFrame = frame;
    state.serverFrames++;
    state.tickServer++;
    state.pendingLook = 0;
    renderer.setLiveYaw(0);
    renderer.pushFrame(frame, performance.now());
    if ($('status').textContent === 'Restarting map…') setStatus('Connected');
    if (frame.hadPalette === false) setNotice('');
  }

  function handleText(text) {
    var msg = null;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'swarm') {
      state.swarm = msg;
      if (typeof msg.mode === 'string' && VALID_MODES[msg.mode] && msg.mode !== state.mode) {
        state.mode = msg.mode;
        $('mode').value = state.mode;
      }
      renderSwarm();
      updatePlayerBadge();
    }
    else if (msg.type === 'pong' && typeof msg.t === 'number') {
      var sample = Math.max(0, performance.now() - msg.t);
      state.rttMs = state.rttMs === null ? sample : state.rttMs * 0.7 + sample * 0.3;
    }
    else if (msg.type === 'welcome') sendIdentity();
    else if (msg.type === 'transfer-ack') setIdentityNotice('Gateway acknowledged transfer to ' + String(msg.target || '').slice(0, 32));
    else if (msg.type === 'status') setStatus(String(msg.text || ''));
    else if (msg.type === 'error') {
      if (msg.reverted && typeof msg.reverted === 'object') {
        if (msg.reverted.scale) { state.scale = msg.reverted.scale; $('scale').value = state.scale; }
        if (msg.reverted.strategy) { state.strategy = msg.reverted.strategy; $('strategy').value = state.strategy; }
        if (msg.reverted.mode && VALID_MODES[msg.reverted.mode]) {
          state.mode = msg.reverted.mode;
          $('mode').value = state.mode;
          updatePlayerBadge();
        }
      }
      setNotice(String(msg.message || 'Server error').slice(0, 200));
    }
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function cell(row, text) {
    var td = document.createElement('td');
    td.textContent = String(text);
    row.appendChild(td);
  }

  function renderSwarm() {
    var s = state.swarm || {};
    var summary = formatSessionInfo(state.swarm, state.mode) +
      ' · Layer ' + (s.layerId === undefined || s.layerId === null ? '—' : s.layerId) +
      ' · active players ' + (s.activeUsers === undefined ? '—' : s.activeUsers) +
      ' · transport ' + (s.via || '—');
    $('swarm-summary').textContent = summary;
    renderPlayers(s.roomPlayersList);
    var body = $('workers');
    clear(body);
    var list = Array.isArray(s.workers) ? s.workers.slice(0, 32) : [];
    for (var i = 0; i < list.length; i++) {
      var w = list[i];
      var tr = document.createElement('tr');
      cell(tr, w.id || ('worker-' + i));
      cell(tr, w.via === 'direct' ? 'DIRECT' : 'DHT');
      cell(tr, (w.activeSlots !== undefined ? w.activeSlots : '?') + '/' + (w.maxSlots !== undefined ? w.maxSlots : '?'));
      cell(tr, w.painted !== undefined ? w.painted : '—');
      cell(tr, typeof w.meanRenderMs === 'number' ? w.meanRenderMs.toFixed(1) + ' ms' : '—');
      body.appendChild(tr);
    }
  }

  // Connected players (room teammates from the gateway HUD)
  function renderPlayers(list) {
    var body = $('players');
    clear(body);
    var rows = Array.isArray(list) ? list.slice(0, 4) : [];
    if (!rows.length) {
      var empty = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'dim';
      td.textContent = 'No teammates in this room yet';
      empty.appendChild(td);
      body.appendChild(empty);
      return;
    }
    for (var i = 0; i < rows.length; i++) {
      var p = rows[i] || {};
      var tr = document.createElement('tr');
      cell(tr, p.color || ('P' + ((typeof p.slot === 'number' ? p.slot : i) + 1)));
      cell(tr, p.name || '—');
      cell(tr, p.keyShort || '—');
      cell(tr, p.verified ? 'verified' : 'unverified');
      cell(tr, p.sourceGame || '—');
      body.appendChild(tr);
    }
  }

  // Identity & crossover. The browser holds no Ed25519 seed: identify is unsigned, so the gateway reports verified:false.
  var HANDLE_KEY = 'doom-player-handle';
  var LOCAL_ID_KEY = 'doom-local-player-id';
  function storageGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function storageSet(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* storage unavailable (file://) */ } }
  function sanitizeHandle(raw, fallback) {
    var s = String(raw === undefined || raw === null ? '' : raw).replace(/[\\x00-\\x1f\\x7f]/g, ' ').replace(/\\s+/g, ' ').trim();
    return s.slice(0, 24).trim() || fallback;
  }
  function loadLocalId() {
    var id = storageGet(LOCAL_ID_KEY) || '';
    if (!/^[0-9a-f]{16}$/.test(id)) {
      var bytes = new Uint8Array(8);
      if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
      else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      id = '';
      for (var j = 0; j < bytes.length; j++) id += (bytes[j] < 16 ? '0' : '') + bytes[j].toString(16);
      storageSet(LOCAL_ID_KEY, id);
    }
    return id;
  }
  function toBase64Url(text) {
    var bytes = new TextEncoder().encode(text);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  function fromBase64Url(text) {
    if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length > 16384) return null;
    var b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    try {
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    } catch (e) { return null; }
  }
  function decodeIncoming(raw) {
    var text = String(raw || '').trim();
    if (!text || text.length > 16384) return null;
    var json = null;
    if (text.charAt(0) === '{') json = text;
    else {
      var m = /^[a-z]+:\\/\\/transfer#([A-Za-z0-9_-]+)$/i.exec(text);
      var b64 = m ? m[1] : text;
      json = fromBase64Url(b64);
    }
    if (!json) return null;
    try {
      var token = JSON.parse(json);
      return token && typeof token === 'object' && !Array.isArray(token) ? token : null;
    } catch (e) { return null; }
  }
  function setIdentityNotice(text) { $('identity-notice').textContent = text || ''; }
  function renderIdentity() {
    var id = state.identity;
    $('id-badge').textContent = 'ID ' + id.localId.slice(0, 8);
    $('id-badge').title = 'Local player ID ' + id.localId;
    $('player-id').value = id.localId;
    $('arrival').textContent = id.arrival ? id.arrival.text : 'Direct visit (no transfer)';
  }
  function sendIdentity() {
    if (!state.connected || !state.identity) return;
    send({ type: 'identify', name: state.identity.handle, sourceGame: state.identity.arrival ? state.identity.arrival.from : 'doomswarm' });
  }
  function pingMessage() {
    var msg = { type: 'ping', t: performance.now() };
    if (typeof state.rttMs === 'number' && isFinite(state.rttMs)) msg.rtt = Math.min(60000, Math.max(0, state.rttMs));
    return msg;
  }
  function receiveTransfer(raw) {
    var token = decodeIncoming(raw);
    if (!token || token.schema !== 'pear-game-transfer/1') { setIdentityNotice('Not a pear-game-transfer link'); return; }
    if (token.from !== 'pear-snake') { setIdentityNotice('Transfer is not from pear-snake'); return; }
    var p = token.player && typeof token.player === 'object' ? token.player : {};
    var name = sanitizeHandle(p.name, 'Player');
    var shortId = typeof p.shortId === 'string' && /^[0-9a-f]{8}$/i.test(p.shortId) ? p.shortId.toLowerCase() : '--------';
    var signed = typeof token.sig === 'string' && /^[0-9a-f]{128}$/i.test(token.sig);
    state.identity.arrival = {
      from: 'pear-snake', name: name,
      text: 'from pear-snake · ' + name + ' · ' + shortId + (signed ? ' · signature present (verify with swarm tooling)' : ' · unsigned')
    };
    renderIdentity();
    setIdentityNotice('Arrived from pear-snake as ' + name);
    sendIdentity();
  }
  function readArrivalFromUrl() {
    var loc = window.location || {};
    var m = /[?&]transfer=([^&#]+)/.exec(loc.search || '') || /transfer=([^&]+)/.exec(loc.hash || '');
    if (!m) return;
    var raw = m[1];
    try { raw = decodeURIComponent(raw); } catch (e) { /* keep raw */ }
    $('transfer-in').value = raw;
    receiveTransfer(raw);
  }
  function transferToPearSnake() {
    var id = state.identity;
    var s = state.swarm || {};
    var token = {
      schema: 'pear-game-transfer/1', from: 'doomswarm', to: 'pear-snake', ts: Date.now(),
      player: { name: id.handle, publicKey: null, shortId: id.localId.slice(0, 8) },
      session: {
        mode: state.mode, roomId: s.roomId || null,
        playerSlot: typeof s.playerSlot === 'number' ? s.playerSlot : null, framesPlayed: state.serverFrames
      },
      sig: null
    };
    var uri = 'pearsnake://transfer#' + toBase64Url(JSON.stringify(token));
    $('transfer-out').value = uri;
    send({ type: 'transfer', target: 'pear-snake' });
    setIdentityNotice(state.connected ? 'Transfer payload built; notifying gateway…' : 'Transfer payload built (offline: gateway not notified)');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(uri).then(
        function () { setIdentityNotice('Transfer payload copied to clipboard'); },
        function () { setIdentityNotice('Payload built; clipboard blocked, copy it from the preview'); });
    }
  }
  function initIdentity() {
    var localId = loadLocalId();
    var savedHandle = storageGet(HANDLE_KEY) || '';
    state.identity = { localId: localId, handle: sanitizeHandle(savedHandle, 'Player-' + localId.slice(0, 4)), arrival: null };
    $('handle').value = state.identity.handle;
    $('handle-save').addEventListener('click', function () {
      state.identity.handle = sanitizeHandle($('handle').value, 'Player-' + localId.slice(0, 4));
      $('handle').value = state.identity.handle;
      storageSet(HANDLE_KEY, state.identity.handle);
      renderIdentity();
      sendIdentity();
      setIdentityNotice(state.connected ? 'Handle saved and sent to the gateway' : 'Handle saved; it will be sent on connect');
    });
    $('transfer-send').addEventListener('click', transferToPearSnake);
    $('transfer-test').addEventListener('click', function () { receiveTransfer($('transfer-in').value); });
    readArrivalFromUrl();
    renderIdentity();
  }

  // Keyboard
  function isFormTarget(t) {
    return t && /^(INPUT|SELECT|TEXTAREA|BUTTON|SUMMARY)$/.test(t.tagName);
  }
  function updateKeys() {
    var mask = DoomProto.keyMask(Object.keys(state.keys));
    if (mask !== state.keyMask) {
      state.keyMask = mask;
      send({ type: 'input', keys: mask });
    }
  }
  window.addEventListener('keydown', function (e) {
    if (isFormTarget(e.target) || !KEY_CODES[e.code]) return;
    e.preventDefault();
    state.keys[e.code] = true;
    updateKeys();
  });
  window.addEventListener('keyup', function (e) {
    if (!KEY_CODES[e.code]) return;
    delete state.keys[e.code];
    updateKeys();
  });
  function releaseAll() {
    state.keys = {};
    updateKeys();
    if (state.locked && document.exitPointerLock) document.exitPointerLock();
    if (state.locked || state.pendingLook) send({ type: 'release' });
    state.locked = false;
    state.pendingLook = 0;
    renderer.setLiveYaw(0);
  }
  window.addEventListener('blur', releaseAll);
  document.addEventListener('visibilitychange', function () { if (document.hidden) releaseAll(); });

  // Mouse look (opt-in, pointer lock)
  function setLookButton() {
    $('look').setAttribute('aria-pressed', state.lookOn ? 'true' : 'false');
    $('look').textContent = state.lookOn ? 'Mouse look on (click game)' : 'Mouse look';
  }
  $('look').addEventListener('click', function () {
    state.lookOn = !state.lookOn;
    if (!state.lookOn && document.pointerLockElement) document.exitPointerLock();
    setLookButton();
  });
  canvas.addEventListener('click', function () {
    if (state.lookOn && canvas.requestPointerLock && !document.pointerLockElement) canvas.requestPointerLock();
  });
  document.addEventListener('pointerlockchange', function () {
    state.locked = document.pointerLockElement === canvas;
    if (!state.locked) releaseAll();
  });
  document.addEventListener('mousemove', function (e) {
    if (!state.locked) return;
    var dx = DoomProto.clampLook(Math.round(e.movementX || 0));
    if (!dx) return;
    state.pendingLook += dx;
    renderer.setLiveYaw(state.pendingLook);
    send({ type: 'look', dx: dx });
  });

  // Quality controls
  function syncCanvasRendering() {
    if (canvas && canvas.style) canvas.style.imageRendering = state.upscale === 'nearest' ? 'pixelated' : 'auto';
  }
  function syncCanvasResolution() {
    if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return;
    var rect = canvas.getBoundingClientRect();
    if (!rect || rect.width < 160) return;
    var w = Math.max(640, Math.min(1280, Math.round(rect.width)));
    var h = Math.round(w * 10 / 16);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  if (typeof ResizeObserver === 'function') {
    try { new ResizeObserver(syncCanvasResolution).observe(canvas); } catch (e) { /* ignore */ }
  }
  syncCanvasResolution();
  $('mode').value = state.mode;
  $('scale').value = state.scale;
  $('strategy').value = state.strategy;
  $('upscale').value = state.upscale;
  $('framegen').value = state.frameGen;
  syncCanvasRendering();
  $('mode').addEventListener('change', function () {
    if (!VALID_MODES[this.value]) return;
    state.mode = this.value;
    sendConfig(false);
    updatePlayerBadge();
    renderSwarm();
  });
  $('scale').addEventListener('change', function () { state.scale = this.value; sendConfig(false); });
  $('strategy').addEventListener('change', function () { state.strategy = this.value; sendConfig(false); });
  $('upscale').addEventListener('change', function () { state.upscale = this.value; syncCanvasRendering(); renderer.setOptions({ upscale: this.value }); });
  $('framegen').addEventListener('change', function () { state.frameGen = this.value; renderer.setOptions({ frameGen: this.value }); });
  $('split').addEventListener('input', function () {
    state.split = Number(this.value) / 100;
    $('split-value').textContent = this.value + '%';
    renderer.setOptions({ compareSplit: state.split });
  });

  // Connection drawer
  $('endpoint').value = endpoints[0] || '';
  $('token').value = state.token;
  $('swarm').value = state.swarmId;
  $('apply').addEventListener('click', function () {
    state.endpointOverride = $('endpoint').value.trim();
    state.token = $('token').value.trim();
    state.swarmId = $('swarm').value.trim();
    state.endpointIndex = 0;
    connect();
  });
  $('clear').addEventListener('click', function () {
    state.endpointOverride = '';
    $('endpoint').value = endpoints[0] || '';
    connect();
  });
  $('restart-map').addEventListener('click', function () {
    if (!state.connected) return;
    send({ type: 'restart' });
    setStatus('Restarting map…');
  });
  $('reconnect').addEventListener('click', function () { state.endpointIndex = 0; connect(); });

  // Render loop
  function loop(now) {
    var r = renderer.render(now);
    if (r && r.presented) {
      state.presented++; state.tickPresented++;
      if (state.lastFrame && state.lastFrame.seq > state.lastAckedSeq) {
        state.lastAckedSeq = state.lastFrame.seq;
        send({ type: 'painted', seq: state.lastFrame.seq });
      }
    }
    requestAnimationFrame(loop);
  }

  function tick() {
    var now = Date.now();
    var dt = Math.max(0.001, (now - state.lastTick) / 1000);
    state.stats.serverFps = state.tickServer / dt;
    state.stats.presentedFps = state.tickPresented / dt;
    state.stats.kbps = state.tickBytes / 1024 / dt;
    state.lastTick = now;
    state.tickServer = 0; state.tickPresented = 0; state.tickBytes = 0;
    if (state.connected && now - state.lastPingSent >= 1000) {
      state.lastPingSent = now;
      send(pingMessage());
    }
    var f = state.lastFrame;
    var lines = [
      'Server  ' + state.stats.serverFps.toFixed(1) + ' fps   Display ' + state.stats.presentedFps.toFixed(1) + ' fps',
      'Bitrate ' + state.stats.kbps.toFixed(1) + ' KB/s   Backend ' + renderer.backend,
      formatSessionInfo(state.swarm, state.mode)
    ];
    if (f) {
      var skew = f.leftMs === null ? '—' : Math.abs(f.leftMs - f.rightMs).toFixed(1) + ' ms';
      var rttStr = state.rttMs === null ? '—' : state.rttMs.toFixed(1) + ' ms';
      lines.push('RTT ' + rttStr + '   Render ' + f.elapsedMs.toFixed(1) + ' ms   Skew ' + skew + '   Source ' + f.source);
      lines.push('Frame ' + f.width + 'x' + f.height + ' seq ' + f.seq + '   Layer ' + (state.swarm && state.swarm.layerId !== undefined ? state.swarm.layerId : '—'));
    }
    $('hud').textContent = lines.join('\\n');
    updateBadge();
  }

  initIdentity();
  renderer.setOptions({ upscale: state.upscale, frameGen: state.frameGen, compareSplit: state.split });
  setLookButton();
  updateBadge();
  state.tickTimer = setInterval(tick, 500);
  requestAnimationFrame(loop);
  if (!endpoints.length && !state.endpointOverride) setStatus('No embedded endpoint. Open Connection / Invite to set one.');
  else connect();
})();
`;

// Builds the complete standalone HTML document.
export function buildStandaloneHtml({ swarmId = '', endpoints = [], inviteToken = '', title = 'Distributed Doom · Swarm Client', defaults = {} } = {}) {
  const protocolSource = readFileSync(new URL('protocol.mjs', import.meta.url), 'utf8');
  const renderSource = readFileSync(new URL('render-gpu.mjs', import.meta.url), 'utf8');
  const config = {
    swarmId: String(swarmId),
    endpoints: (Array.isArray(endpoints) ? endpoints : []).map(String),
    inviteToken: String(inviteToken),
    defaults: { scale: '2', strategy: 'split', mode: 'coop', upscale: 'cas', frameGen: 'motion', ...defaults },
  };
  const libraries = inlineModule(protocolSource, 'DoomProto') + inlineModule(renderSource, 'DoomRender');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src ws: wss:; object-src \'none\'; base-uri \'none\'; form-action \'none\';">',
    '<meta name="referrer" content="no-referrer">',
    '<title>' + escapeHtml(title) + '</title>',
    '<style>' + APP_CSS + '</style>',
    '</head>',
    '<body>',
    APP_BODY.trim(),
    '<script>',
    'window.DOOM_SWARM_CONFIG = ' + safeJson(config) + ';',
    libraries,
    APP_SCRIPT.trim(),
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export { SRC_DIR };
