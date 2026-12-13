import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicy, STRATEGIES, MAX_CANDIDATES } from './policy.mjs';

function peerOf(snap, id) {
  return snap.peers.find((p) => p.id === id);
}

test('strategies are the six documented names and unknown ones throw', () => {
  assert.deepEqual(
    [...STRATEGIES],
    ['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive'],
  );
  assert.throws(() => createPolicy({ strategy: 'nope' }), TypeError);
  assert.throws(() => createPolicy({}), TypeError);
});

test('defaults and snapshot shape on an empty policy', () => {
  const p = createPolicy({ strategy: 'race-full' });
  assert.deepEqual(p.snapshot(), { paintedFrames: 0, lastPaintedSeq: -1, peers: [] });
});

test('add normalizes metadata and rejects unsafe or conflicting ids', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a1', label: 'Alpha', location: 'Paris', slot: 0 });
  p.add({ id: 'b2', slot: 0 });
  const snap = p.snapshot();
  assert.equal(peerOf(snap, 'a1').label, 'Alpha');
  assert.equal(peerOf(snap, 'a1').location, 'Paris');
  assert.equal(peerOf(snap, 'b2').label, 'b2');
  assert.equal(peerOf(snap, 'b2').location, '');
  assert.throws(() => p.add({ id: '../etc', slot: 0 }), TypeError);
  assert.throws(() => p.add({ id: 'x', slot: -1 }), TypeError);
  assert.throws(() => p.add({ id: 'x', slot: 16 }), RangeError);
  assert.throws(() => p.add({ id: 'x', slot: 0, label: 'a\nb' }), TypeError);
  // slot conflict for an existing id is an error, not a silent move
  assert.throws(() => p.add({ id: 'a1', slot: 1 }), Error);
});

test('add is idempotent for an active candidate and caps total candidates', () => {
  const p = createPolicy({ strategy: 'tiles' });
  p.add({ id: 'a', slot: 0 });
  p.sent('a');
  p.add({ id: 'a', slot: 0, label: 'renamed' });
  const snap = p.snapshot();
  assert.equal(snap.peers.length, 1);
  assert.equal(peerOf(snap, 'a').sent, 1);
  assert.equal(peerOf(snap, 'a').label, 'renamed');
  for (let i = 1; i < MAX_CANDIDATES; i++) p.add({ id: `c${i}`, slot: 0 });
  assert.throws(() => p.add({ id: 'overflow', slot: 0 }), RangeError);
});

test('arrivals are not credited; only painted ACKs credit wins', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.sent('a');
  p.received('a', { bytes: 64000, arrivedMs: 12, rttMs: 30 });
  let peer = peerOf(p.snapshot(), 'a');
  assert.equal(peer.received, 1);
  assert.equal(peer.frameBytesReceived, 64000);
  assert.equal(peer.painted, 0);
  assert.equal(peer.latestLatencyMs, 12);
  assert.equal(peer.rttMs, 30);

  p.painted(1, ['a']);
  peer = peerOf(p.snapshot(), 'a');
  assert.equal(peer.painted, 1);
  assert.equal(peer.paintedBytes, 64000);
  assert.equal(p.snapshot().paintedFrames, 1);
  assert.equal(p.snapshot().lastPaintedSeq, 1);
});

test('painted is deduped and monotonic by seq', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.painted(5, ['a']);
  assert.deepEqual(p.painted(5, ['a']), []);
  assert.deepEqual(p.painted(3, ['a']), []);
  const snap = p.snapshot();
  assert.equal(snap.paintedFrames, 1);
  assert.equal(snap.lastPaintedSeq, 5);
  assert.equal(peerOf(snap, 'a').painted, 1);
});

test('unknown contributors are ignored and duplicates counted once', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.painted(1, ['a', 'a', 'ghost']);
  assert.equal(peerOf(p.snapshot(), 'a').painted, 1);
  p.painted(2, [{ id: 'a' }]);
  assert.equal(peerOf(p.snapshot(), 'a').painted, 2);
});

test('unknown candidate events throw', () => {
  const p = createPolicy({ strategy: 'race-full' });
  assert.throws(() => p.sent('missing'), Error);
  assert.throws(() => p.received('missing', {}), Error);
  assert.throws(() => p.failed('missing', 'x'), Error);
});

test('cold start: no retirement before ACKs or minimum evidence, non-adaptive never retires', () => {
  const adaptive = createPolicy({ strategy: 'adaptive', minPainted: 3, minReceived: 2, graceTics: 2 });
  adaptive.add({ id: 'a', slot: 0 });
  adaptive.add({ id: 'b', slot: 0 });
  assert.deepEqual(adaptive.painted(1, ['a']), []);
  assert.deepEqual(adaptive.painted(2, ['a']), []);

  const race = createPolicy({ strategy: 'race-tiles', minPainted: 1, minReceived: 0, graceTics: 0 });
  race.add({ id: 'a', slot: 0 });
  race.add({ id: 'b', slot: 0 });
  for (let s = 1; s <= 5; s++) assert.deepEqual(race.painted(s, ['a']), []);
});

test('adaptive recommends zero-contribution peers after enough evidence; keeps winners', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 3, minReceived: 2, graceTics: 2 });
  p.add({ id: 'fast', slot: 0 });
  p.add({ id: 'slow', slot: 0 });
  let recommended = [];
  for (let s = 1; s <= 6; s++) {
    p.sent('fast');
    p.sent('slow');
    p.received('fast', { bytes: 10, arrivedMs: 5 });
    p.received('slow', { bytes: 10, arrivedMs: 40 });
    recommended = p.painted(s, ['fast']);
  }
  assert.deepEqual(recommended, ['slow']);
  assert.equal(peerOf(p.snapshot(), 'fast').painted, 6);
});

test('latency or distance alone is never evidence for retirement', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 1 });
  p.add({ id: 'near', slot: 0, location: 'same-building' });
  p.add({ id: 'far', slot: 0, location: 'remote-region' });
  for (let s = 1; s <= 4; s++) {
    p.received('far', { arrivedMs: 500, rttMs: 400 });
    p.received('near', { arrivedMs: 1, rttMs: 1 });
    // far contributes wins at the same rate as near -> nobody retired
    const recs = p.painted(s, s % 2 ? ['far'] : ['near']);
    assert.deepEqual(recs, []);
  }
});

test('low-use ratio counts as evidence but a slot keeps one healthy renderer', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 1 });
  p.add({ id: 'only', slot: 0 });
  p.add({ id: 'idle', slot: 0 });
  let recs = [];
  for (let s = 1; s <= 5; s++) {
    p.received('only', { arrivedMs: 1 });
    p.received('idle', { arrivedMs: 1 });
    recs = p.painted(s, ['only']);
  }
  assert.deepEqual(recs, ['idle']);
  p.retire('idle', 'zero contribution');
  // now 'only' is the sole healthy renderer on slot 0 and must never be recommended
  assert.deepEqual(p.painted(6, ['only']), []);
  assert.equal(peerOf(p.snapshot(), 'only').active, true);
});

test('failure marks unhealthy; last healthy renderer of a slot cannot be retired', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.add({ id: 'c', slot: 1 });
  p.failed('a', 'timeout');
  let peer = peerOf(p.snapshot(), 'a');
  assert.equal(peer.failures, 1);
  assert.equal(peer.healthy, false);
  assert.equal(peer.lastFailure, 'timeout');
  p.retire('b', 'manual'); // a is unhealthy, so b is the last healthy -> refused
  assert.equal(peerOf(p.snapshot(), 'b').retired, false);
  p.retire('c', 'manual'); // only healthy renderer of slot 1 -> refused
  assert.equal(peerOf(p.snapshot(), 'c').retired, false);
  // a frame arrival proves liveness again, then b can be retired
  p.received('a', { arrivedMs: 3 });
  assert.equal(peerOf(p.snapshot(), 'a').healthy, true);
  p.retire('b', 'manual');
  assert.equal(peerOf(p.snapshot(), 'b').retired, true);
  assert.equal(peerOf(p.snapshot(), 'b').active, false);
});

test('retire is idempotent and retired peers stay counted in telemetry', () => {
  const p = createPolicy({ strategy: 'race-tiles' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.retire('b', 'slow');
  p.retire('b', 'slow');
  p.received('b', { bytes: 7, arrivedMs: 9 });
  const peer = peerOf(p.snapshot(), 'b');
  assert.equal(peer.retired, true);
  assert.equal(peer.retiredReason, 'slow');
  assert.equal(peer.received, 1);
  assert.equal(peer.active, false);
});

test('rejoin reactivates a retired candidate idempotently and resets evidence window', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 2 });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.retire('b', 'old');
  p.add({ id: 'b', slot: 0 });
  p.add({ id: 'b', slot: 0 }); // second rejoin event is a no-op
  const peer = peerOf(p.snapshot(), 'b');
  assert.equal(peer.retired, false);
  assert.equal(peer.active, true);
  assert.equal(peer.rejoins, 1);
  // evidence restarts: a fresh painted frame is not enough to retire it yet
  p.received('b', { arrivedMs: 1 });
  assert.deepEqual(p.painted(1, ['a']), []);
});

test('new candidates can join mid-session and are evaluated from their join point', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 3 });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  for (let s = 1; s <= 3; s++) {
    p.received('a', { arrivedMs: 1 });
    p.received('b', { arrivedMs: 1 });
    p.painted(s, ['a']);
  }
  p.add({ id: 'late', slot: 0 });
  // 'late' has zero painted since join: grace period must protect it
  p.received('late', { arrivedMs: 1 });
  const recs = p.painted(4, ['a']);
  assert.ok(!recs.includes('late'));
  assert.ok(recs.includes('b'));
});

test('snapshot is a plain copy and bounded fields only', () => {
  const p = createPolicy({ strategy: 'full' });
  p.add({ id: 'a', slot: 0 });
  const snap = p.snapshot();
  snap.peers[0].painted = 999;
  assert.equal(peerOf(p.snapshot(), 'a').painted, 0);
  assert.equal(peerOf(p.snapshot(), 'a').meanLatencyMs, null);
  assert.equal(peerOf(p.snapshot(), 'a').rttMs, null);
  assert.doesNotThrow(() => JSON.stringify(p.snapshot()));
});

test('exact bytes: receive seq 1 then 2, paint 1 then 2 attributes each frame its own bytes', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.received('a', { seq: 1, bytes: 100, arrivedMs: 1 });
  p.received('a', { seq: 2, bytes: 250, arrivedMs: 1 });
  p.painted(1, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 100);
  p.painted(2, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 350);
  assert.equal(peerOf(p.snapshot(), 'a').frameBytesReceived, 350);
});

test('exact bytes: out-of-order paint and pipelined arrivals still match by seq', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.received('a', { seq: 1, bytes: 10 });
  p.received('a', { seq: 2, bytes: 20 });
  p.received('a', { seq: 3, bytes: 30 });
  // seq 2 painted directly: seq 1 is skipped (older than painted), 2 credited exactly
  p.painted(2, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 20);
  p.painted(3, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 50);
});

test('exact bytes: old and duplicate arrivals never double-credit or misattribute', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.received('a', { seq: 1, bytes: 100 });
  p.received('a', { seq: 1, bytes: 999 }); // duplicate with different bytes: first wins
  p.received('a', { seq: 2, bytes: 200 });
  p.painted(2, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 200);
  // seq 1 arriving after seq 2 was painted is old: stored nowhere, never credited
  p.received('b', { seq: 1, bytes: 555 });
  p.painted(3, ['b']);
  assert.equal(peerOf(p.snapshot(), 'b').paintedBytes, 0);
  // a repeated ACK of an old seq is skipped entirely
  assert.deepEqual(p.painted(1, ['a']), []);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 200);
  assert.equal(peerOf(p.snapshot(), 'a').painted, 1);
});

test('exact bytes: a missing per-seq entry credits 0 and does not steal another frame bytes', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.received('a', { seq: 2, bytes: 70 });
  p.received('b', { seq: 1, bytes: 40 });
  p.painted(1, ['a', 'b']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 0);
  assert.equal(peerOf(p.snapshot(), 'b').paintedBytes, 40);
  p.painted(2, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 70);
});

test('exact bytes: a non-contributor pending entry survives unrelated ACKs until its seq', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  p.received('b', { seq: 5, bytes: 500 });
  p.painted(4, ['a']); // not a global clear: b's seq 5 is still pending
  p.painted(5, ['b']);
  assert.equal(peerOf(p.snapshot(), 'b').paintedBytes, 500);
});

test('exact bytes: pending store is bounded per peer', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  for (let s = 1; s <= 300; s++) p.received('a', { seq: s, bytes: s });
  // oldest entries were evicted: seq 1 no longer credits, seq 300 still does
  p.painted(1, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 0);
  p.painted(300, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 300);
});

test('legacy callers without seq still attribute the latest unkeyed arrival once', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.received('a', { bytes: 10 });
  p.received('a', { bytes: 30 });
  p.painted(1, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 30);
  p.painted(2, ['a']);
  assert.equal(peerOf(p.snapshot(), 'a').paintedBytes, 30);
});

test('provenance trace is bounded to the last 128 ACKs and absent from snapshot', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  for (let s = 1; s <= 200; s++) {
    p.received('a', { seq: s, bytes: 1 });
    p.painted(s, ['a']);
  }
  const t = p.trace();
  assert.equal(t.provenance.length, 128);
  assert.equal(t.provenance[0].seq, 73);
  assert.equal(t.provenance[127].seq, 200);
  assert.deepEqual(t.provenance[127], { seq: 200, ids: ['a'], bytes: [1] });
  assert.equal(t.lastPaintedSeq, 200);
  assert.equal('provenance' in p.snapshot(), false);
});

test('failed and retire diagnostics never throw and are truncated/sanitized', () => {
  const p = createPolicy({ strategy: 'race-full' });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  const hostile = { toString() { throw new Error('boom'); } };
  assert.doesNotThrow(() => p.failed('a', hostile));
  assert.equal(peerOf(p.snapshot(), 'a').lastFailure, 'failed');
  assert.doesNotThrow(() => p.failed('a', Symbol('s')));
  assert.equal(peerOf(p.snapshot(), 'a').lastFailure, 'Symbol(s)');
  p.failed('a', 'line1\nline2\u0000' + 'x'.repeat(500));
  const lf = peerOf(p.snapshot(), 'a').lastFailure;
  assert.equal(lf.length, 200);
  assert.ok(!/[\u0000-\u001f]/.test(lf));
  assert.doesNotThrow(() => p.retire('b', 'bad\treason'));
  // b is the only other healthy one: refused, so no reason stored
  assert.equal(peerOf(p.snapshot(), 'b').retired, false);
});

test('healthy-slot minimum and ACK-only selection still hold with exact bytes', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 1 });
  p.add({ id: 'only', slot: 0 });
  p.add({ id: 'idle', slot: 0 });
  let recs = [];
  for (let s = 1; s <= 4; s++) {
    p.received('only', { seq: s, bytes: 5, arrivedMs: 1 });
    p.received('idle', { seq: s, bytes: 5, arrivedMs: 1 });
    recs = p.painted(s, ['only']);
  }
  assert.deepEqual(recs, ['idle']);
  assert.equal(peerOf(p.snapshot(), 'idle').paintedBytes, 0);
  p.retire('idle', 'zero');
  assert.deepEqual(p.painted(5, ['only']), []);
});

test('recent reversal: a former winner that slows is retired after the bounded ACK window, not lifetime', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 4 });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  const retiredAt = [];
  for (let s = 1; s <= 600; s++) {
    p.received('a', { arrivedMs: 1 });
    p.received('b', { arrivedMs: 1 });
    // phase 1 (1..200): a and b split wins evenly; phase 2: b wins everything
    const contributors = s <= 200 ? (s % 2 ? ['a'] : ['b']) : ['b'];
    const recs = p.painted(s, contributors);
    if (recs.includes('a')) retiredAt.push(s);
  }
  // a's wins at 197 and 199 are the last two in the 128-ACK window at s=323;
  // 2/128 < LOW_USE_RATIO (0.02), so a is retired there (zero-wins would be 327).
  assert.equal(retiredAt[0], 323);
  assert.equal(peerOf(p.snapshot(), 'a').painted, 100, 'cumulative telemetry kept');
  assert.equal(peerOf(p.snapshot(), 'b').active, true, 'the new winner is never retired');
});

test('recent reversal: retired former winner rejoins with a fresh window and is kept if it wins again', () => {
  const p = createPolicy({ strategy: 'adaptive', minPainted: 2, minReceived: 1, graceTics: 4 });
  p.add({ id: 'a', slot: 0 });
  p.add({ id: 'b', slot: 0 });
  let s = 0;
  const step = (contributors) => {
    s++;
    p.received('a', { arrivedMs: 1 });
    p.received('b', { arrivedMs: 1 });
    return p.painted(s, contributors);
  };
  for (let i = 0; i < 200; i++) step(['b']);
  let recs = [];
  for (let i = 0; i < 128; i++) recs = step(['b']);
  assert.deepEqual(recs, ['a']);
  p.retire('a', 'slow');
  p.add({ id: 'a', slot: 0 }); // re-probe succeeded: evidence window restarts
  for (let i = 0; i < 20; i++) assert.deepEqual(step(['a', 'b']), []);
  assert.equal(peerOf(p.snapshot(), 'a').active, true);
  assert.equal(peerOf(p.snapshot(), 'a').rejoins, 1);
});
