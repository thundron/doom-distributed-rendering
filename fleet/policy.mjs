// Adaptive race retirement / scoring and per-candidate telemetry.
//
// Pure, socket-free policy. The session feeds it events:
//   add(candidate)                      candidate joined or rejoined (idempotent)
//   sent(id)                            a command was issued to the candidate
//   received(id,{seq,bytes,arrivedMs,rttMs}) a frame ARRIVED (not yet credited)
//   failed(id,reason)                   transport/protocol failure
//   painted(seq,contributors)           an ACK: the browser actually painted seq
//   retire(id)                          the session retired the candidate
//
// Credit ("wins"/painted) is only given on painted(), never on arrival.
// Exact bytes: when received() carries a seq, bytes are stored per peer keyed
// by seq (bounded) and attributed only to the ACKed seq on painted(). Callers
// without seq keep the legacy behaviour: the peer's latest unkeyed arrival is
// attributed to its next painted frame, and only that peer's slot is consumed.
// Retirement recommendations come only from painted() in the adaptive
// strategy and only after enough evidence; geography/latency alone is never
// evidence. A slot always keeps at least one healthy active candidate.

export const STRATEGIES = Object.freeze([
  'full',
  'split',
  'tiles',
  'race-full',
  'race-tiles',
  'adaptive',
]);

export const MAX_CANDIDATES = 64;
export const MAX_SLOTS = 16;
// Ratio of painted frames (since join) below which a candidate counts as
// "low use" evidence. Zero contribution always counts.
export const LOW_USE_RATIO = 0.02;
// Per-peer bound on arrived-but-not-yet-painted seq→bytes entries.
export const MAX_PENDING_PER_PEER = 128;
// Bound on the ACK provenance ring exposed via trace().
export const MAX_PROVENANCE = 128;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_LABEL = 80;
const MAX_LOCATION = 120;
const MAX_REASON = 200;
const MAX_CONTRIBUTORS = 64;

function requirePositiveInt(name, value, min) {
  if (!Number.isInteger(value) || value < min) {
    throw new TypeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

function safeText(name, value, max, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string`);
  if (value.length > max) throw new RangeError(`${name} exceeds ${max} chars`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`${name} has control characters`);
  return value;
}

// Failure-path diagnostics must never throw: coerce arbitrary values, replace
// control characters, and truncate to the bound.
function sanitizeDiagnostic(value, max, fallback) {
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    return fallback;
  }
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
  return text.length ? text : fallback;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    throw new TypeError('candidate must be an object');
  }
  const { id } = candidate;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw new TypeError('candidate id must match ' + ID_RE.source);
  }
  const slot = requirePositiveInt('candidate slot', candidate.slot ?? 0, 0);
  if (slot >= MAX_SLOTS) throw new RangeError(`candidate slot must be < ${MAX_SLOTS}`);
  return {
    id,
    label: safeText('candidate label', candidate.label, MAX_LABEL, id),
    location: safeText('candidate location', candidate.location, MAX_LOCATION, ''),
    slot,
  };
}

function newPeer(meta, joinAt) {
  return {
    ...meta,
    active: true,
    unhealthy: false,
    retired: false,
    retiredReason: null,
    rejoins: 0,
    sent: 0,
    received: 0,
    painted: 0,
    frameBytesReceived: 0,
    paintedBytes: 0,
    pendingBySeq: new Map(), // seq -> exact bytes, insertion-ordered, bounded
    unkeyedBytes: 0, // legacy: latest arrival without seq
    failures: 0,
    lastFailure: null,
    latestLatencyMs: null,
    latencySumMs: 0,
    latencyCount: 0,
    rttMs: null,
    // baselines used to measure evidence since (re)join
    joinPainted: joinAt.painted,
    joinSent: joinAt.sent,
    joinReceived: joinAt.received,
    joinWins: joinAt.wins,
  };
}

export function createPolicy({
  strategy,
  minPainted = 90,
  minReceived = 90,
  graceTics = 90,
} = {}) {
  if (!STRATEGIES.includes(strategy)) {
    throw new TypeError(`unknown strategy: ${strategy}`);
  }
  requirePositiveInt('minPainted', minPainted, 1);
  requirePositiveInt('minReceived', minReceived, 0);
  requirePositiveInt('graceTics', graceTics, 0);

  const peers = new Map(); // id -> peer, insertion order preserved
  let paintedFrames = 0;
  let lastPaintedSeq = -1;
  let refusedRetires = 0;
  let totalWins = 0;
  const provenance = []; // bounded ring of recent ACK records

  const adaptive = strategy === 'adaptive';

  function requirePeer(id) {
    const peer = peers.get(id);
    if (!peer) throw new Error(`unknown candidate: ${id}`);
    return peer;
  }

  function healthyCount(slot, exceptId = null) {
    let n = 0;
    for (const p of peers.values()) {
      if (p.slot === slot && p.active && !p.retired && !p.unhealthy && p.id !== exceptId) n++;
    }
    return n;
  }

  // Evidence since (re)join. Wins are counted over the bounded recent ACK
  // window (last MAX_PROVENANCE paints, capped to frames painted since join),
  // so an old winner that slows down is retired after ~one window, while
  // cumulative counters (peer.painted, paintedBytes) keep the full history.
  // Limit: the window is 128 ACKs, so a candidate's share is only measured
  // over that span; anything older is forgotten by design.
  function baselineFor(peer) {
    const painted = paintedFrames - peer.joinPainted;
    const span = Math.min(MAX_PROVENANCE, painted, provenance.length);
    let wins = 0;
    for (let i = provenance.length - span; i < provenance.length; i++) {
      if (provenance[i].ids.includes(peer.id)) wins++;
    }
    return {
      painted,
      span,
      sent: peer.sent - peer.joinSent,
      received: peer.received - peer.joinReceived,
      wins,
    };
  }

  function isEligible(peer) {
    if (!adaptive) return false;
    if (!peer.active || peer.retired) return false;
    // Cold start: no retirement before real ACKs and enough global evidence.
    if (paintedFrames < minPainted || lastPaintedSeq < 0) return false;
    const ev = baselineFor(peer);
    if (ev.painted < graceTics) return false; // grace period after join
    if (ev.received < minReceived) return false; // needs arrival evidence
    // Need a full-enough recent window (capped at MAX_PROVENANCE) before judging.
    if (ev.span < Math.min(graceTics, MAX_PROVENANCE)) return false;
    const zero = ev.wins === 0;
    const low = ev.wins / ev.span < LOW_USE_RATIO;
    return zero || low;
  }

  function recommendRetirements() {
    const out = [];
    // Simulate removals slot by slot so we never plan to empty a slot.
    const planned = new Set();
    for (const peer of peers.values()) {
      if (!isEligible(peer)) continue;
      const remaining = healthyCountAfterPlan(peer.slot, planned, peer.id);
      if (remaining < 1) continue;
      planned.add(peer.id);
      out.push(peer.id);
    }
    return out;
  }

  function healthyCountAfterPlan(slot, planned, exceptId) {
    let n = 0;
    for (const p of peers.values()) {
      if (p.slot !== slot || p.id === exceptId) continue;
      if (!p.active || p.retired || p.unhealthy) continue;
      if (planned.has(p.id)) continue;
      n++;
    }
    return n;
  }

  function normalizeContributors(contributors) {
    if (!Array.isArray(contributors)) throw new TypeError('contributors must be an array');
    if (contributors.length > MAX_CONTRIBUTORS) throw new RangeError('too many contributors');
    const ids = [];
    for (const c of contributors) {
      const id = typeof c === 'string' ? c : c && typeof c === 'object' ? c.id : undefined;
      if (typeof id !== 'string') throw new TypeError('contributor id must be a string');
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  function storePending(peer, seq, bytes) {
    if (peer.pendingBySeq.has(seq)) return; // duplicate arrival: first bytes win
    peer.pendingBySeq.set(seq, bytes);
    if (peer.pendingBySeq.size > MAX_PENDING_PER_PEER) {
      // evict the oldest-inserted entry to stay bounded
      const oldest = peer.pendingBySeq.keys().next().value;
      peer.pendingBySeq.delete(oldest);
    }
  }

  return {
    snapshot() {
      return {
        paintedFrames,
        lastPaintedSeq,
        peers: [...peers.values()].map((p) => {
          const meanLatencyMs = p.latencyCount ? p.latencySumMs / p.latencyCount : null;
          return {
            id: p.id,
            label: p.label,
            location: p.location,
            slot: p.slot,
            active: p.active && !p.retired,
            retired: p.retired,
            retiredReason: p.retiredReason,
            healthy: p.active && !p.retired && !p.unhealthy,
            rejoins: p.rejoins,
            sent: p.sent,
            received: p.received,
            painted: p.painted,
            wins: p.painted,
            frameBytesReceived: p.frameBytesReceived,
            paintedBytes: p.paintedBytes,
            failures: p.failures,
            lastFailure: p.lastFailure,
            latestLatencyMs: p.latestLatencyMs,
            meanLatencyMs,
            rttMs: p.rttMs,
          };
        }),
      };
    },

    // Diagnostics: bounded ACK provenance. Kept out of snapshot() on purpose.
    trace() {
      return {
        lastPaintedSeq,
        refusedRetires,
        provenance: provenance.map((r) => ({
          seq: r.seq,
          ids: [...r.ids],
          bytes: [...r.bytes],
        })),
      };
    },

    add(candidate) {
      const meta = normalizeCandidate(candidate);
      const existing = peers.get(meta.id);
      if (existing) {
        if (existing.slot !== meta.slot) {
          throw new Error(`candidate ${meta.id} already registered on slot ${existing.slot}`);
        }
        existing.label = meta.label;
        existing.location = meta.location;
        if (existing.active && !existing.retired) return; // idempotent no-op
        // rejoin: reactivate, restart evidence window, keep cumulative counters
        existing.active = true;
        existing.retired = false;
        existing.retiredReason = null;
        existing.unhealthy = false;
        existing.rejoins++;
        existing.joinPainted = paintedFrames;
        existing.joinSent = existing.sent;
        existing.joinReceived = existing.received;
        existing.joinWins = existing.painted;
        return;
      }
      if (peers.size >= MAX_CANDIDATES) throw new RangeError(`at most ${MAX_CANDIDATES} candidates`);
      peers.set(meta.id, newPeer(meta, {
        painted: paintedFrames,
        sent: 0,
        received: 0,
        wins: 0,
      }));
    },

    sent(id) {
      requirePeer(id).sent++;
    },

    received(id, { seq, bytes = 0, arrivedMs, rttMs } = {}) {
      const peer = requirePeer(id);
      peer.received++;
      const b = requirePositiveInt('bytes', bytes, 0);
      peer.frameBytesReceived += b;
      if (seq === undefined || seq === null) {
        peer.unkeyedBytes = b; // legacy: latest unkeyed arrival
      } else {
        const s = requirePositiveInt('seq', seq, 0);
        // Arrivals at or before the last painted seq can never be credited.
        if (s > lastPaintedSeq) storePending(peer, s, b);
      }
      if (Number.isFinite(arrivedMs) && arrivedMs >= 0) {
        peer.latestLatencyMs = arrivedMs;
        peer.latencySumMs += arrivedMs;
        peer.latencyCount++;
      }
      const rtt = finiteOrNull(rttMs);
      if (rtt !== null) peer.rttMs = rtt;
      // A frame arrival proves liveness again.
      if (peer.active && !peer.retired) peer.unhealthy = false;
    },

    failed(id, reason = 'failed') {
      const peer = requirePeer(id);
      peer.failures++;
      peer.lastFailure = sanitizeDiagnostic(reason, MAX_REASON, 'failed');
      peer.unhealthy = true;
    },

    painted(seq, contributors) {
      requirePositiveInt('seq', seq, 0);
      const ids = normalizeContributors(contributors);
      if (seq <= lastPaintedSeq) return []; // deduped / monotonic
      lastPaintedSeq = seq;
      paintedFrames++;
      const record = { seq, ids: [], bytes: [] };
      for (const id of ids) {
        const peer = peers.get(id);
        if (!peer) continue; // unknown contributor: ignore, never credit
        peer.painted++;
        totalWins++;
        let bytes = 0;
        if (peer.pendingBySeq.has(seq)) {
          bytes = peer.pendingBySeq.get(seq);
        } else {
          bytes = peer.unkeyedBytes;
        }
        peer.unkeyedBytes = 0;
        peer.paintedBytes += bytes;
        record.ids.push(id);
        record.bytes.push(bytes);
      }
      // Drop per-peer arrivals for this seq and anything older: they can no
      // longer be painted. Other peers' newer pending entries are untouched.
      for (const p of peers.values()) {
        for (const k of [...p.pendingBySeq.keys()]) {
          if (k <= seq) p.pendingBySeq.delete(k);
        }
        if (!ids.includes(p.id)) p.unkeyedBytes = 0; // legacy unkeyed cannot be attributed later
      }
      provenance.push(record);
      if (provenance.length > MAX_PROVENANCE) provenance.shift();
      return adaptive ? recommendRetirements() : [];
    },

    retire(id, reason = 'retired') {
      const peer = requirePeer(id);
      if (peer.retired) return;
      if (healthyCount(peer.slot, id) < 1) {
        // Never retire the last healthy renderer of a slot.
        refusedRetires++;
        return;
      }
      peer.active = false;
      peer.retired = true;
      peer.retiredReason = sanitizeDiagnostic(reason, MAX_REASON, 'retired');
    },
  };
}
