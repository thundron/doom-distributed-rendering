import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { KINDS, PLACEMENTS, STRATEGIES } from '../shared/tiles.mjs';
import { control } from './controller.mjs';

// Shared with the web map and lab (shared/tiles.mjs); the matrix is display metadata only.
export { KINDS, PLACEMENTS, STRATEGIES };

const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/viewer.mjs', ['viewer.mjs', 'text/javascript; charset=utf-8']],
  ['/protocol.mjs', ['protocol.mjs', 'text/javascript; charset=utf-8']],
]);
const MODES = ['local', 'full', 'split', 'recovery'];
const PRESET_MODES = [...MODES, 'fleet'];
const loopbacks = ['localhost', '127.0.0.1', '[::1]'];
const SETUP_ID = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_PRESETS = 32;
const MAX_LABEL = 80;
const MAX_STATE_DIR = 4096;
const MAX_FLEET_FILE = 4096;
const SETUPS_KEYS = new Set(['defaultId', 'presets']);
const PRESET_KEYS = new Set(['id', 'label', 'mode', 'stateDir', 'fleetFile', 'matrix']);
const MATRIX_KEYS = new Set(['placement', 'strategy', 'kind']);
const DEFAULT_LABELS = {
  local: 'Local (single machine)',
  full: 'Remote full (one machine)',
  split: 'Remote split (left and right)',
  recovery: 'Recovery (split with warm spare)',
};
// A replaced controller may still be opening or closing its session. Wait for
// it briefly, but never start a second session while the first is still live.
export const CLEANUP_WAIT_MS = 10000;

async function openBackend(options) {
  const { openSession } = await import('../session/index.mjs');
  return openSession(options);
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.has(key));

// Lazy so the single-machine viewer never loads the fleet code path.
async function openFleetBackend(options) {
  const { openFleet } = await import('../fleet/session.mjs');
  return openFleet(options);
}

function parseMatrix(raw, where) {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, MATRIX_KEYS) || !['placement', 'strategy', 'kind'].every((k) => k in raw)) {
    throw new Error(`${where}: matrix must have exactly placement, strategy and kind`);
  }
  if (!PLACEMENTS.includes(raw.placement)) throw new Error(`${where}: placement must be one of ${PLACEMENTS.join(', ')}`);
  if (!STRATEGIES.includes(raw.strategy)) throw new Error(`${where}: strategy must be one of ${STRATEGIES.join(', ')}`);
  if (!KINDS.includes(raw.kind)) throw new Error(`${where}: kind must be one of ${KINDS.join(', ')}`);
  if ((raw.placement === 'local') !== (raw.kind === 'local')) {
    throw new Error(`${where}: placement local and kind local must be used together`);
  }
  if (raw.placement === 'local' && raw.strategy !== 'full') {
    throw new Error(`${where}: the local placement only supports the full strategy`);
  }
  return { placement: raw.placement, strategy: raw.strategy, kind: raw.kind };
}

function parsePreset(raw, index, name) {
  const where = `${name} presets[${index}]`;
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, PRESET_KEYS)) throw new Error(`${where}: unexpected shape`);
  if (typeof raw.id !== 'string' || !SETUP_ID.test(raw.id)) {
    throw new Error(`${where}: id must be a lowercase slug (a-z start, then a-z, 0-9, hyphen; max 40)`);
  }
  if (typeof raw.label !== 'string' || raw.label.trim() === '' || raw.label.length > MAX_LABEL ||
      /[\u0000-\u001f\u007f]/.test(raw.label)) {
    throw new Error(`${where} (${raw.id}): label must be 1-${MAX_LABEL} printable characters`);
  }
  if (!PRESET_MODES.includes(raw.mode)) throw new Error(`${where} (${raw.id}): mode must be one of ${PRESET_MODES.join(', ')}`);
  if (raw.stateDir !== undefined && (typeof raw.stateDir !== 'string' || raw.stateDir === '' ||
      raw.stateDir.length > MAX_STATE_DIR || raw.stateDir.includes('\0'))) {
    throw new Error(`${where} (${raw.id}): stateDir must be a non-empty path string`);
  }
  // The only matrix a non-fleet preset may carry is the exact tagged local one.
  const LOCAL_TAG = { placement: 'local', strategy: 'full', kind: 'local' };
  const isLocalTag = (m) => isPlainObject(m) && Object.keys(m).length === 3 &&
    Object.entries(LOCAL_TAG).every(([k, v]) => m[k] === v);
  if (raw.mode === 'fleet') {
    if (raw.matrix !== undefined && isLocalTag(raw.matrix)) {
      throw new Error(`${where} (${raw.id}): fleet presets cannot carry the local matrix tag`);
    }
    if (typeof raw.fleetFile !== 'string' || !isAbsolute(raw.fleetFile) || raw.fleetFile.length > MAX_FLEET_FILE ||
        raw.fleetFile.includes('\0')) {
      throw new Error(`${where} (${raw.id}): fleet presets need an absolute fleetFile path`);
    }
    if (raw.stateDir !== undefined) throw new Error(`${where} (${raw.id}): fleet presets do not take stateDir`);
  } else if (raw.fleetFile !== undefined) {
    throw new Error(`${where} (${raw.id}): fleetFile and matrix are only valid on fleet presets`);
  } else if (raw.matrix !== undefined && !(raw.mode === 'local' && isLocalTag(raw.matrix))) {
    throw new Error(`${where} (${raw.id}): fleetFile and matrix are only valid on fleet presets (local presets take only the local matrix tag)`);
  }
  const matrix = raw.matrix === undefined ? undefined : parseMatrix(raw.matrix, `${where} (${raw.id})`);
  return { id: raw.id, label: raw.label, mode: raw.mode, stateDir: raw.stateDir, fleetFile: raw.fleetFile, matrix };
}

// Absent (or blank) DOOM_SETUPS synthesizes one preset from MODE, preserving
// the single-setup behaviour. Anything configured is validated completely here.
export function parseSetups(source, { mode = 'local', name = 'DOOM_SETUPS' } = {}) {
  if (source === undefined || (typeof source === 'string' && source.trim() === '')) {
    if (!MODES.includes(mode)) throw new Error(`Unknown MODE: ${mode}`);
    return { defaultId: mode, presets: [{ id: mode, label: DEFAULT_LABELS[mode], mode }] };
  }
  let value = source;
  if (typeof source === 'string') {
    try { value = JSON.parse(source); } catch (error) {
      throw new Error(`${name} is not valid JSON: ${error.message}`);
    }
  }
  if (!isPlainObject(value) || !hasOnlyKeys(value, SETUPS_KEYS)) {
    throw new Error(`${name} must be an object with only defaultId and presets`);
  }
  if (!Array.isArray(value.presets) || value.presets.length === 0 || value.presets.length > MAX_PRESETS) {
    throw new Error(`${name} presets must be an array of 1-${MAX_PRESETS} entries`);
  }
  const presets = value.presets.map((raw, index) => parsePreset(raw, index, name));
  const ids = new Set();
  for (const preset of presets) {
    if (ids.has(preset.id)) throw new Error(`${name} duplicate id ${preset.id}`);
    ids.add(preset.id);
  }
  if (typeof value.defaultId !== 'string' || !ids.has(value.defaultId)) {
    throw new Error(`${name} defaultId must name one of the configured presets`);
  }
  return { defaultId: value.defaultId, presets };
}

const isBlank = (value) => value === undefined || (typeof value === 'string' && value.trim() === '');

// DOOM_MATRIX_FILE is an alternative home for the same manifest; exactly one may be set.
export function loadSetups({ setups, matrixFile, mode }) {
  const hasSetups = !isBlank(setups);
  const hasMatrix = !isBlank(matrixFile);
  if (hasSetups && hasMatrix) throw new Error('Configure either DOOM_SETUPS or DOOM_MATRIX_FILE, not both');
  if (!hasMatrix) return parseSetups(setups, { mode });
  let text;
  try {
    text = readFileSync(matrixFile, 'utf8');
  } catch (error) {
    throw new Error(`DOOM_MATRIX_FILE cannot be read: ${error.code ?? error.message}`);
  }
  if (isBlank(text)) throw new Error('DOOM_MATRIX_FILE is empty');
  return parseSetups(text, { mode, name: 'DOOM_MATRIX_FILE' });
}

function contentSecurityPolicy(origin) {
  const ws = origin.replace(/^http:/, 'ws:');
  return `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${origin} ${ws}; base-uri 'none'; frame-ancestors 'none'`;
}

export function createViewerServer({
  host = process.env.HOST || '127.0.0.1', mode = process.env.MODE || 'local',
  setups = process.env.DOOM_SETUPS, matrixFile = process.env.DOOM_MATRIX_FILE,
  bootstrap = process.env.DHT_BOOTSTRAP,
  stateDir = process.env.STATE_DIR, binary = process.env.DOOM_ENGINE, wad = process.env.DOOM_WAD,
  openSession = openBackend, openFleet = openFleetBackend, onError = console.error,
  cleanupWaitMs = CLEANUP_WAIT_MS,
} = {}) {
  const config = loadSetups({ setups, matrixFile, mode });
  const presetsById = new Map(config.presets.map((preset) => [preset.id, preset]));
  // fleetFile stays server-side; matrix is public metadata and only present when tagged.
  const manifest = Buffer.from(JSON.stringify({
    defaultId: config.defaultId,
    presets: config.presets.map(({ id, label, mode: presetMode, matrix }) =>
      (matrix ? { id, label, mode: presetMode, matrix: { ...matrix } } : { id, label, mode: presetMode })),
  }));
  const allowedHosts = new Set(loopbacks);
  if (host !== '0.0.0.0' && host !== '::') {
    allowedHosts.add(host.includes(':') ? `[${host.toLowerCase()}]` : host.toLowerCase());
  }
  function requestOrigin(req) {
    try {
      if (!req.headers.host) return null;
      const url = new URL(`http://${req.headers.host}`);
      if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
      return allowedHosts.has(url.hostname) ? url.origin : null;
    } catch { return null; }
  }
  // Each preset carries its own mode and state directory; shared settings are common.
  function sessionOptions(preset) {
    return { mode: preset.mode, bootstrap, stateDir: preset.stateDir ?? stateDir, binary, wad };
  }
  // Returns the preset for a valid /play target, or an HTTP status line to reject with.
  function resolvePlay(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return { status: '404 Not Found' };
    let url;
    try { url = new URL(rawUrl, 'http://viewer.invalid'); } catch { return { status: '400 Bad Request' }; }
    if (url.pathname !== '/play') return { status: '404 Not Found' };
    for (const key of new Set(url.searchParams.keys())) {
      if (key !== 'setup') return { status: '400 Bad Request' };
    }
    const ids = url.searchParams.getAll('setup');
    if (ids.length === 0) return { preset: presetsById.get(config.defaultId) };
    if (ids.length > 1) return { status: '400 Bad Request' };
    if (!SETUP_ID.test(ids[0])) return { status: '400 Bad Request' };
    const preset = presetsById.get(ids[0]);
    if (!preset) return { status: '404 Not Found' };
    return { preset };
  }

  const server = createServer(async (req, res) => {
    const origin = requestOrigin(req);
    if (!origin) { res.writeHead(403).end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const path = req.url?.split('?')[0];
    const csp = contentSecurityPolicy(origin);
    if (path === '/setups.json') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8', 'Content-Length': manifest.length,
        'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff',
      }).end(req.method === 'HEAD' ? undefined : manifest);
      return;
    }
    const file = STATIC.get(path);
    if (!file) { res.writeHead(404).end(); return; }
    try {
      const body = await readFile(new URL(file[0], import.meta.url));
      res.writeHead(200, {
        'Content-Type': file[1], 'Content-Length': body.length, 'Cache-Control': 'no-store',
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
      }).end(req.method === 'HEAD' ? undefined : body);
    } catch (error) {
      onError('Asset read failed', error);
      res.writeHead(500).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256, perMessageDeflate: false });
  let current;   // { ws, done } for the controller that owns the session
  let waiting;   // { ws, preset, timer } at most one replacement waiting for cleanup
  let closing = false;
  let closePromise;

  function openPreset(preset) {
    if (preset.mode === 'fleet') return openFleet({ configPath: preset.fleetFile, bootstrap });
    return openSession(sessionOptions(preset));
  }

  function startController(ws, preset) {
    const entry = { ws };
    entry.done = control(ws, { mode: preset.mode, open: () => openPreset(preset), onError })
      .catch((error) => onError('Controller failed', error))
      .then(() => {
        if (current === entry) current = undefined;
        promoteWaiting();
      });
    current = entry;
  }

  function promoteWaiting() {
    if (!waiting) return;
    const { ws, preset, timer } = waiting;
    waiting = undefined;
    clearTimeout(timer);
    if (closing) { ws.terminate(); return; }
    if (ws.readyState !== WebSocket.OPEN) return;
    startController(ws, preset);
  }

  server.on('upgrade', (req, socket, head) => {
    function reject(status) {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
    const origin = requestOrigin(req);
    if (!origin || req.headers.origin !== origin) { reject('403 Forbidden'); return; }
    const route = resolvePlay(req.url);
    if (route.status) { reject(route.status); return; }
    if (closing) { reject('503 Service Unavailable'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (closing) { ws.terminate(); return; }
      if (!current) { startController(ws, route.preset); return; }
      ws.on('error', () => {});
      if (current.ws.readyState === WebSocket.OPEN) {
        ws.close(1008, 'Controller already connected');
        return;
      }
      if (waiting) {
        ws.close(1013, 'Controller cleanup already queued');
        return;
      }
      const queued = { ws, preset: route.preset, timer: undefined };
      queued.timer = setTimeout(() => {
        if (waiting !== queued) return;
        waiting = undefined;
        ws.close(1013, 'Previous controller did not finish cleanup in time');
      }, cleanupWaitMs);
      waiting = queued;
      // Closing while queued drops the waiter; no session is ever opened for it.
      ws.once('close', () => {
        if (waiting === queued) {
          clearTimeout(queued.timer);
          waiting = undefined;
        }
      });
      ws.send(JSON.stringify({ type: 'status', text: 'Waiting for previous session to close…', mode: route.preset.mode }));
    });
  });

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    const controller = current?.done;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting = undefined;
    }
    for (const ws of wss.clients) ws.terminate();
    const socketsClosed = new Promise((resolve) => wss.close(resolve));
    const httpClosed = new Promise((resolve) => server.close(resolve));
    return closePromise = Promise.all([controller, socketsClosed, httpClosed]);
  }

  return { server, close, setups: config };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT ?? 8080);
  const { server, close, setups } = createViewerServer({ host });
  const defaultPreset = setups.presets.find((preset) => preset.id === setups.defaultId);
  server.listen(port, host, () => {
    const address = host.includes(':') ? `[${host}]` : host;
    console.log(`Doom viewer (${defaultPreset.mode}): http://${address}:${server.address().port}/`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => {
    close().catch((error) => { console.error(error); process.exitCode = 1; });
  });
}
