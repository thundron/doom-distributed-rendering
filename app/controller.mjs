import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { clampLook, command, encodeFrame, FRAME_BYTES, KEY, MAX_SEQ, parseClientMessage, WIDTH } from './protocol.mjs';

export const TIC_MS = 1000 / 35;
export const MAX_PENDING_TICS = 16;
export const FRAME_ACK_MS = 2000;
// Fleet snapshots are advisory: at most 5 per second, the first one immediate.
export const FLEET_INTERVAL_MS = 200;
const MAX_WS_BUFFER_BYTES = 2 * FRAME_BYTES;
const MAX_FLEET_CONTRIBUTORS = 64;
const MAX_FLEET_PEERS = 64;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Names match the fleet/policy.mjs snapshot. The UI's agreed wire names are
// kept as aliases: frameBytes <- frameBytesReceived, latencyMs <- latestLatencyMs.
// `via` ('direct' | 'dht') is optional transport metadata, passed through only when present.
const PEER_KEYS = ['id', 'label', 'location', 'slot', 'active', 'retired', 'sent', 'received', 'painted',
  'frameBytesReceived', 'paintedBytes', 'failures', 'latestLatencyMs', 'meanLatencyMs', 'rttMs', 'via'];
const WIRE_ALIASES = { frameBytes: 'frameBytesReceived', latencyMs: 'latestLatencyMs' };

// Only the frame's own contributors are attested to the session; ids are display slugs.
function fleetContributors(frame) {
  const list = frame.timing?.contributors;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_FLEET_CONTRIBUTORS) {
    throw new Error('Fleet frame has no valid contributor list');
  }
  return list.map((c) => {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !SLUG.test(c.id) ||
        !Number.isInteger(c.slot) || c.slot < 0 || c.slot > 15 ||
        !Number.isInteger(c.x0) || !Number.isInteger(c.x1) || c.x0 < 0 || c.x1 > WIDTH || c.x0 >= c.x1 ||
        !Number.isFinite(c.arrivedMs) || c.arrivedMs < 0) {
      throw new Error('Fleet frame contributor is malformed');
    }
    return { id: c.id, slot: c.slot, x0: c.x0, x1: c.x1, arrivedMs: c.arrivedMs };
  });
}

// Display-only view of session stats: whitelisted keys, no paths or key material.
export function fleetStats(raw) {
  const plain = (v) => (typeof v === 'string' ? v.slice(0, 80) : (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || v === null ? v : null);
  const peers = Array.isArray(raw?.peers) ? raw.peers.slice(0, MAX_FLEET_PEERS).map((peer) => {
    const out = {};
    for (const key of PEER_KEYS) if (peer && key in peer) out[key] = plain(peer[key]);
    for (const [wire, source] of Object.entries(WIRE_ALIASES)) {
      if (out[source] !== undefined) out[wire] = out[source];
      else if (peer && wire in peer) out[wire] = plain(peer[wire]);
    }
    return out;
  }) : [];
  return { paintedFrames: plain(raw?.paintedFrames) ?? 0, lastPaintedSeq: plain(raw?.lastPaintedSeq) ?? 0, peers };
}

// First tic is due one interval after readiness. An absolute schedule avoids
// drift from timer rounding, callback work or accumulating fractional tics.
export function ticsDue(start, now, issued) {
  return Math.max(0, Math.floor((now - start) / TIC_MS) - issued);
}

export async function control(ws, { mode, open, onError = console.error }) {
  let session, tickTimer, ackTimer;
  let stopped = false;
  let keys = 0;
  let tapped = 0;
  let look = 0; // Pending relative pointer dx, bounded to ±LOOK_LIMIT, consumed once per tic.
  let issued = 0;
  let pending = 0;
  let latestComplete = 0;
  let inFlight = 0;
  let waitingFrame;
  let inFlightContributors = [];
  let pendingFleet;
  let fleetTimer;
  let lastFleetAt = -Infinity;
  let start;
  let stopResolve;
  const done = new Promise((resolve) => { stopResolve = resolve; });

  function stop(reason, code = 1011) {
    if (stopped) return;
    stopped = true;
    clearTimeout(tickTimer);
    clearTimeout(ackTimer);
    clearTimeout(fleetTimer);
    waitingFrame = undefined;
    pendingFleet = undefined;
    if (reason && ws.readyState === WebSocket.OPEN) {
      ws.close(code, reason);
    }
    stopResolve();
  }

  function fail(reason, error) {
    onError(reason, error);
    stop(reason);
  }

  // Optional messages (fleet snapshots) are dropped, never queued, when the socket is backed up.
  function send(data, optional = false) {
    if (stopped || ws.readyState !== WebSocket.OPEN) return;
    const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    if (ws.bufferedAmount + size > MAX_WS_BUFFER_BYTES) {
      if (optional) return;
      stop('Presentation overloaded: WebSocket output buffer is full', 1013);
      return;
    }
    ws.send(data, (error) => { if (error && !stopped) fail('WebSocket write failed', error); });
  }

  function status(text, type = 'status') {
    send(JSON.stringify({ type, text, mode }));
  }

  function present() {
    if (stopped || inFlight || !waitingFrame) return;
    inFlight = waitingFrame.seq;
    const { bytes, contributors } = waitingFrame;
    waitingFrame = undefined;
    inFlightContributors = contributors;
    ackTimer = setTimeout(() => stop('Presentation overloaded: browser did not paint in time', 1013), FRAME_ACK_MS);
    send(bytes);
  }

  // Throttled to FLEET_INTERVAL_MS; the newest pending snapshot wins on the trailing edge.
  function publishFleet(seq, used) {
    if (mode !== 'fleet' || stopped) return;
    pendingFleet = { seq, used };
    if (fleetTimer) return;
    const wait = lastFleetAt + FLEET_INTERVAL_MS - performance.now();
    if (wait <= 0) flushFleet();
    else fleetTimer = setTimeout(flushFleet, wait);
  }

  function flushFleet() {
    fleetTimer = undefined;
    if (stopped || !pendingFleet) return;
    const { seq, used } = pendingFleet;
    pendingFleet = undefined;
    lastFleetAt = performance.now();
    let stats;
    try {
      stats = fleetStats(session?.stats?.());
    } catch (error) {
      onError('Fleet stats unavailable', error);
      return;
    }
    send(JSON.stringify({ type: 'fleet', seq, used, stats }), true);
  }

  function receive(raw, binary) {
    if (stopped) return;
    const msg = parseClientMessage(raw, binary);
    if (msg?.type === 'input') {
      // Preserve a quick fire/use press even if released before the next tic.
      tapped |= msg.keys & ~keys & (KEY.fire | KEY.use);
      keys = msg.keys;
    } else if (msg?.type === 'look') {
      look = clampLook(look + msg.dx);
    } else if (msg?.type === 'release') {
      keys = 0;
      tapped = 0;
      look = 0;
    } else if (msg?.type === 'painted' && inFlight !== 0 && msg.seq === inFlight) {
      clearTimeout(ackTimer);
      const seq = inFlight;
      const used = inFlightContributors;
      inFlight = 0;
      inFlightContributors = [];
      if (mode === 'fleet') {
        try {
          session.painted(seq, used);
        } catch (error) {
          fail('Fleet painted bookkeeping failed', error);
          return;
        }
        publishFleet(seq, used);
      }
      present();
    } else if (msg?.type === 'spare' && mode === 'recovery') {
      if (!session) return;
      try {
        session.useSpare();
        status('Warm spare selected for new tics', 'notice');
      } catch (error) {
        status(`Spare switch failed: ${error.message}`, 'notice');
      }
    } else {
      stop('Invalid controller message', 1008);
    }
  }

  async function step(seq, input, dx, issuedAt) {
    try {
      const frame = await session.step(command(seq, input, dx));
      if (stopped) return;
      if (frame.seq !== seq) throw new Error(`Tic ${seq} returned frame ${frame.seq}`);
      if (seq <= latestComplete) return; // A newer complete frame already won.
      const bytes = encodeFrame(frame, seq, performance.now() - issuedAt);
      const contributors = mode === 'fleet' ? fleetContributors(frame) : [];
      latestComplete = seq;
      waitingFrame = { seq, bytes, contributors };
      present();
    } catch (error) {
      if (!stopped) fail('Simulation failed; last complete frame held', error);
    } finally {
      pending--;
    }
  }

  function tick() {
    if (stopped) return;
    const due = ticsDue(start, performance.now(), issued);
    if (due + pending > MAX_PENDING_TICS) {
      stop('Simulation overloaded: tic backlog limit reached', 1013);
      return;
    }
    if (issued + due > MAX_SEQ) {
      stop('Tic sequence exhausted; reconnect to restart', 1000);
      return;
    }
    for (let i = 0; i < due && !stopped; i++) {
      pending++;
      const input = keys | tapped;
      tapped = 0;
      // The first due tic takes the pending look; catch-up tics in this batch get 0.
      const dx = look;
      look = 0;
      void step(++issued, input, dx, performance.now());
    }
    if (!stopped) {
      tickTimer = setTimeout(tick, Math.max(1, start + (issued + 1) * TIC_MS - performance.now()));
    }
  }

  ws.on('message', receive);
  ws.once('close', () => stop());
  ws.on('error', (error) => { if (!stopped) fail('WebSocket failed', error); });
  status('Opening session…');
  try {
    session = await open();
    if (mode === 'fleet' && typeof session?.painted !== 'function') {
      throw new Error('fleet session must provide painted(seq, contributors)');
    }
    if (!stopped) {
      status('Playing', 'ready');
      start = performance.now();
      tick();
    }
    await done;
  } catch (error) {
    if (!stopped) fail('Could not open session; see server log', error);
  } finally {
    if (session) {
      try { await session.close(); }
      catch (error) { onError('Session close failed', error); }
    }
  }
}
