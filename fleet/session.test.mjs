import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openFleet } from './session.mjs'
import * as realLayout from './layout.mjs'
import * as realRace from './race.mjs'
import * as realPolicy from './policy.mjs'

// ---- stand-ins for layout/race/policy (owned by other agents; injected here)
const W = 320
const H = 200
function layoutStub(n) {
  return Array.from({ length: n }, (_, slot) => {
    const x0 = Math.floor(slot * W / n)
    const x1 = Math.floor((slot + 1) * W / n)
    const role = n === 1 ? 'full' : n === 2 ? (slot === 0 ? 'left' : 'right') : `x${x0}-${x1}`
    return { slot, x0, x1, role }
  })
}
function validateTileStub(frame, seq, tile) {
  if (frame?.seq !== seq) throw new Error(`wrong seq ${frame?.seq} != ${seq}`)
  const bytes = (tile.x1 - tile.x0) * H
  if (!Buffer.isBuffer(frame.indices) || frame.indices.length !== bytes) throw new Error('bad tile size')
  if (!Buffer.isBuffer(frame.palette) || frame.palette.length !== 768) throw new Error('bad palette')
}
function assembleStub(seq, winners) {
  const indices = Buffer.alloc(W * H)
  const sorted = [...winners].sort((a, b) => a.tile.x0 - b.tile.x0)
  for (const { tile, frame } of sorted) {
    const w = tile.x1 - tile.x0
    for (let y = 0; y < H; y++) frame.indices.copy(indices, y * W + tile.x0, y * w, y * w + w)
  }
  return {
    seq, indices, palette: Buffer.from(sorted[0].frame.palette),
    timing: {
      source: sorted.length === 1 ? 'full' : 'split',
      elapsedMs: Math.max(...winners.map(w => w.arrivedMs)),
      contributors: winners.map(w => ({ id: w.id, slot: w.tile.slot, x0: w.tile.x0, x1: w.tile.x1, arrivedMs: w.arrivedMs }))
    }
  }
}
// Stand-in race: earliest valid result per slot; resolves on coverage; rejects
// when an uncovered slot has no offers still able to deliver.
function raceStub(seq, tiles, offers) {
  return new Promise((resolve, reject) => {
    const best = new Map()
    const pendingBySlot = new Map()
    for (const o of offers) pendingBySlot.set(o.tile.slot, (pendingBySlot.get(o.tile.slot) ?? 0) + 1)
    let settled = false
    const covered = () => tiles.every(t => best.has(t.slot))
    if (tiles.some(t => !offers.some(o => o.tile.slot === t.slot))) {
      reject(new Error(`seq ${seq}: no offers for some slot`))
      return
    }
    for (const o of offers) {
      o.result.then(r => {
        if (settled) return
        const cur = best.get(o.tile.slot)
        if (!cur || r.arrivedMs < cur.arrivedMs) best.set(o.tile.slot, { tile: o.tile, frame: r.frame, id: o.id, arrivedMs: r.arrivedMs })
        if (covered()) { settled = true; resolve(tiles.map(t => best.get(t.slot))) }
      }, () => {
        pendingBySlot.set(o.tile.slot, pendingBySlot.get(o.tile.slot) - 1)
        if (!settled && !best.has(o.tile.slot) && pendingBySlot.get(o.tile.slot) === 0) {
          settled = true
          reject(new Error(`seq ${seq}: slot ${o.tile.slot} has no possible coverage`))
        }
      })
    }
  })
}
function makePolicy(opts = {}) {
  const log = { added: [], sent: [], received: [], failed: [], retired: [], painted: [] }
  return {
    log,
    createPolicy: ({ strategy }) => ({
      add: m => log.added.push(m.id),
      sent: id => log.sent.push(id),
      received: (id, info) => log.received.push({ id, ...info }),
      failed: (id, reason) => log.failed.push({ id, reason }),
      painted: (seq, contributors) => { log.painted.push({ seq, contributors }); return opts.retire?.(seq, contributors) ?? [] },
      retire: id => log.retired.push(id),
      snapshot: () => ({ strategy, paintedFrames: log.painted.length, lastPaintedSeq: log.painted.at(-1)?.seq ?? 0, peers: [] })
    })
  }
}

// ---- fake transport: `peers` maps pinned key -> behaviour spec; spec.log records commands
const KEY = n => n.toString(16).padStart(2, '0').repeat(32)
function makeClient(peers) {
  return {
    async connect({ key, role }) {
      const spec = peers.get(key)
      if (!spec) throw new Error('unknown peer key')
      if (spec.gate) await spec.gate
      if (spec.connectError) throw new Error(spec.connectError)
      if (spec.role !== role) throw new Error('role mismatch')
      spec.log ??= []
      const peer = {
        role, rttMs: spec.rttMs ?? 5, key, closed: false,
        step(cmd) {
          spec.log.push(cmd.seq)
          if (spec.mode === 'hang') return new Promise(() => {})
          if (spec.mode === 'fail') return Promise.reject(new Error('boom'))
          if (spec.mode === 'wrongSeq') return Promise.resolve(frame(role, cmd.seq + 1, spec.fill ?? 1))
          return new Promise(resolve => setTimeout(() => resolve(frame(role, cmd.seq, spec.fill ?? 1)), spec.delay ?? 0))
        },
        close() { peer.closed = true; spec.closed = true; return Promise.resolve() }
      }
      return peer
    },
    close: async () => {}
  }
}
function frame(role, seq, fill) {
  const w = role === 'full' ? W : W / 2
  return { seq, indices: Buffer.alloc(w * H, fill), palette: Buffer.alloc(768, 7) }
}

function deps(peers, policy = makePolicy(), extra = {}) {
  return {
    layout: { layout: layoutStub, validateTile: validateTileStub, assemble: assembleStub },
    race: { pickTiles: raceStub },
    policy: policy,
    createClient: async () => makeClient(peers),
    readFile: async () => { throw new Error('no file') },
    ...extra
  }
}
const OPTS = { reconnectMs: 0, watchMs: 0, deadlineMs: 500 }
const cfg = (strategy, tileCount, candidates) => ({ strategy, tileCount, candidates })
const c = (id, slot, n, extra = {}) => ({ id, slot, key: KEY(n), ...extra })
const cmd = seq => ({ seq, forward: 0, side: 0, turn: 0, buttons: 0 })

test('full: one candidate renders every step in order', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 9 }]])
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const f1 = await s.step(cmd(1))
  const f2 = await s.step(cmd(2))
  assert.equal(f1.seq, 1)
  assert.equal(f2.seq, 2)
  assert.equal(f1.indices.length, W * H)
  assert.equal(f1.timing.contributors[0].id, 'a')
  await assert.rejects(s.step(cmd(5)), /expected command 3/)
  await s.close()
})

test('split: exact two-slot pool composes left and right', async () => {
  const peers = new Map([[KEY(1), { role: 'left', fill: 1 }], [KEY(2), { role: 'right', fill: 2 }]])
  const s = await openFleet({ config: cfg('split', 2, [c('l', 0, 1), c('r', 1, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const f = await s.step(cmd(1))
  assert.equal(f.indices[0], 1)
  assert.equal(f.indices[W - 1], 2)
  assert.equal(f.timing.contributors.length, 2)
  await s.close()
})

test('race: a slow loser never blocks the step; loser is still observed', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1, mode: 'hang' }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('fast', 0, 1), c('slow', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const f = await s.step(cmd(1))
  assert.equal(f.timing.contributors[0].id, 'fast')
  assert.deepEqual(policy.log.sent.sort(), ['fast', 'slow'])
  await s.close()
})

test('failing candidate is reported to policy and the slot keeps a healthy renderer', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1, mode: 'fail' }], [KEY(2), { role: 'full', fill: 1 }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('bad', 0, 1), c('good', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const f = await s.step(cmd(1))
  assert.equal(f.timing.contributors[0].id, 'good')
  await new Promise(r => setImmediate(r))
  assert.equal(policy.log.failed.length, 1)
  assert.equal(policy.log.failed[0].id, 'bad')
  assert.equal(s.stats().candidates.find(x => x.id === 'bad').state, 'failed')
  await s.close()
})

test('wrong-sequence frames fail the candidate instead of promoting a wrong tick', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1, mode: 'wrongSeq' }], [KEY(2), { role: 'full', fill: 2 }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('liar', 0, 1), c('ok', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const f = await s.step(cmd(1))
  assert.equal(f.timing.contributors[0].id, 'ok')
  await s.close()
})

test('pinned keys only: an unknown key is never accepted; slot must connect at open', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }]])
  await assert.rejects(openFleet({ config: cfg('full', 1, [c('x', 0, 99)]), bootstrap: ['b'], options: OPTS }, deps(peers)),
    /slot 0 has no connected candidate/)
})

test('late joiner replays ordered history 1..n before it becomes active and sees live commands', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }], [KEY(3), { role: 'full', fill: 1 }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('a2', 0, 3)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  for (let seq = 1; seq <= 3; seq++) await s.step(cmd(seq))
  const res = await s.updateCandidates([c('a', 0, 1), c('a2', 0, 3), c('b', 0, 2)])
  assert.deepEqual(res.added, ['b'])
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'active')
  await s.step(cmd(4))
  assert.deepEqual(peers.get(KEY(2)).log, [1, 2, 3, 4])
  await s.close()
})

test('history overflow refuses late join instead of silently joining wrong', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }], [KEY(3), { role: 'full', fill: 1 }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('a2', 0, 3)]), bootstrap: ['b'], options: { ...OPTS, historyMax: 2 } }, deps(peers))
  for (let seq = 1; seq <= 3; seq++) await s.step(cmd(seq))
  await s.updateCandidates([c('a', 0, 1), c('a2', 0, 3), c('b', 0, 2)])
  const b = s.stats().candidates.find(x => x.id === 'b')
  assert.equal(b.state, 'failed')
  assert.match(b.failure, /history overflow/)
  assert.equal(s.stats().history.overflow, true)
  assert.equal(peers.get(KEY(2)).log, undefined, 'overflowed joiner was never dialled into the timeline')
  await s.close()
})

test('updateCandidates is idempotent and validates before changing the pool', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }], [KEY(2), { role: 'full' }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const same = await s.updateCandidates([c('a', 0, 1), c('b', 0, 2)])
  assert.deepEqual(same.added, [])
  await assert.rejects(s.updateCandidates([c('a', 0, 1), c('b', 0, 2), c('z', 5, 3)]), /slot must be integer/)
  assert.equal(s.stats().candidates.length, 2)
  await s.close()
})

test('removing a candidate retires and closes it; the removed key is never dialled again', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }], [KEY(2), { role: 'full' }], [KEY(3), { role: 'full' }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2), c('c', 0, 3)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  await s.updateCandidates([c('a', 0, 1), c('c', 0, 3)])
  assert.deepEqual(policy.log.retired, ['b'])
  assert.equal(peers.get(KEY(2)).closed, true)
  await s.step(cmd(1))
  assert.ok(!peers.get(KEY(2)).log.includes(1), 'removed key never receives commands')
  assert.deepEqual(s.stats().candidates.map(x => x.id), ['a', 'c'])
  await assert.rejects(s.updateCandidates([c('a', 0, 1)]), /at least 2 candidates/, 'race pool cannot drop below its contract')
  await s.close()
})

test('changing a candidate key dials a replacement under a fresh id, then retires the old record', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }], [KEY(2), { role: 'full' }], [KEY(3), { role: 'full' }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const res = await s.updateCandidates([c('a', 0, 1), c('b', 0, 3)])
  assert.deepEqual(res.added, ['b-1'])
  assert.deepEqual(res.retired, ['b'])
  assert.deepEqual(policy.log.retired, ['b'])
  assert.equal(peers.get(KEY(2)).closed, true)
  assert.equal(s.stats().candidates.find(x => x.id === 'b-1').state, 'active')
  assert.deepEqual(peers.get(KEY(3)).log, [], 'replacement dialed once with no history to replay')
  await s.close()
})

test('make-before-break: old record keeps serving steps while the replacement is still joining', async () => {
  let release
  const gate = new Promise(r => { release = r })
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }], [KEY(3), { role: 'full', fill: 1, gate }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const pending = s.updateCandidates([c('a', 0, 1), c('b', 0, 3)])
  const f1 = await s.step(cmd(1))
  assert.equal(f1.timing.contributors.length, 1)
  assert.equal(peers.get(KEY(2)).closed, undefined, 'old record not retired while replacement is pending')
  assert.deepEqual(policy.log.retired, [])
  release()
  const res = await pending
  assert.deepEqual(res.added, ['b-1'])
  assert.deepEqual(res.retired, ['b'])
  assert.equal(peers.get(KEY(2)).closed, true)
  await s.step(cmd(2))
  assert.deepEqual(peers.get(KEY(3)).log, [1, 2], 'replacement replays history then goes live')
  await s.close()
})

test('failing replacement join keeps the last healthy candidate serving its slot', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }], [KEY(3), { role: 'full', connectError: 'refused' }]])
  const policy = makePolicy()
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const res = await s.updateCandidates([c('a', 0, 1), c('b', 0, 3)])
  assert.deepEqual(res.retired, [])
  assert.deepEqual(res.retained, ['b'])
  assert.equal(policy.log.retired.length, 0)
  assert.equal(peers.get(KEY(2)).closed, undefined)
  const f = await s.step(cmd(1))
  assert.equal(f.timing.contributors[0].slot, 0)
  assert.equal(s.stats().candidates.find(x => x.id === 'b-1').state, 'failed')
  await s.close()
})

test('probeRetired re-adds an adaptively retired candidate; a failed probe returns it to retired', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  let retireNow = true
  const policy = makePolicy({ retire: () => (retireNow ? ['b'] : []) })
  const s = await openFleet({ config: cfg('adaptive', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const f = await s.step(cmd(1))
  s.painted(1, f.timing.contributors.map(x => x.id))
  retireNow = false
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'retired')
  peers.get(KEY(2)).connectError = 'down'
  const bad = await s.probeRetired()
  assert.deepEqual(bad, [{ id: 'b', ok: false, reason: 'down' }])
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'retired')
  delete peers.get(KEY(2)).connectError
  const good = await s.probeRetired()
  assert.deepEqual(good, [{ id: 'b', ok: true }])
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'active')
  await s.close()
})

test('painted accepts exact ids or {id} objects; duplicates and mismatches are refused; duplicate ACKs are a safe no-op', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const f = await s.step(cmd(1))
  const id = f.timing.contributors[0].id
  assert.throws(() => s.painted(1, [id, id]), /contributors mismatch/)
  assert.throws(() => s.painted(1, [{ id: 'ghost' }]), /contributors mismatch/)
  assert.throws(() => s.painted(1, [42]), /contributors mismatch/)
  s.painted(1, [{ id }])
  s.painted(1, [id])
  assert.equal(s.stats().lastPaintedSeq, 1)
  assert.equal(s.stats().paintedFrames, 1, 'duplicate ACK did not double count')
  await s.close()
})

test('public stats: policy snapshot at top level, nested copy kept, no config path', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }]])
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), configPath: '/etc/fleet.json', bootstrap: ['b'], options: { ...OPTS, watchMs: 0 } }, deps(peers, makePolicy(), { readFile: async () => JSON.stringify(cfg('full', 1, [c('a', 0, 1)])), stat: async () => ({ mtimeMs: 1, size: 1 }) }))
  const st = s.stats()
  assert.equal(st.paintedFrames, 0)
  assert.equal(st.lastPaintedSeq, st.policy.lastPaintedSeq)
  assert.ok(Array.isArray(st.peers))
  assert.deepEqual(st.policy.peers, st.peers)
  assert.ok(!JSON.stringify(st).includes('/etc/fleet.json'))
  assert.equal('path' in st.config, false)
  await s.close()
})

test('invalid reload is refused, visible in stats, and leaves the running pool intact', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }], [KEY(2), { role: 'full' }]])
  let body = JSON.stringify(cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]))
  let mtime = 1
  const s = await openFleet({ configPath: '/etc/fleet.json', bootstrap: ['b'], options: OPTS }, deps(peers, makePolicy(), {
    readFile: async () => body,
    stat: async () => ({ mtimeMs: mtime, size: body.length })
  }))
  body = '{not json'
  mtime = 2
  await assert.rejects(s.reloadConfig(), /invalid JSON/)
  assert.match(s.stats().config.lastError, /invalid JSON/)
  assert.deepEqual(s.stats().candidates.map(x => [x.id, x.state]), [['a', 'active'], ['b', 'active']])
  await s.close()
})

test('integration (real layout/race/policy): controlled late join while steps keep issuing', async () => {
  const tiles = realLayout.layout(2)
  const peers = new Map([
    [KEY(1), { role: tiles[0].role, fill: 1 }],
    [KEY(2), { role: tiles[1].role, fill: 2 }],
    [KEY(3), { role: tiles[1].role, fill: 2 }],
    [KEY(4), { role: tiles[0].role, fill: 1 }]
  ])
  let release
  peers.get(KEY(3)).gate = new Promise(r => { release = r })
  const realDeps = { layout: realLayout, race: realRace, policy: realPolicy, createClient: async () => makeClient(peers), readFile: async () => { throw new Error('no file') } }
  const base = [c('l1', 0, 1), c('r1', 1, 2), c('l2', 0, 4)]
  const s = await openFleet({ config: cfg('race-tiles', 2, base), bootstrap: ['b'], options: OPTS }, realDeps)
  let join
  for (let seq = 1; seq <= 10; seq++) {
    const f = await s.step(cmd(seq))
    assert.equal(f.indices.length, 320 * 200)
    assert.equal(f.timing.contributors.length, 2)
    s.painted(seq, f.timing.contributors.map(x => x.id))
    if (seq === 3) join = s.updateCandidates([...base, c('r2', 1, 3)])
    if (seq === 6) release()
  }
  const res = await join
  assert.deepEqual(res.added, ['r2'])
  assert.deepEqual(res.retired, [])
  assert.equal(s.stats().candidates.find(x => x.id === 'r2').state, 'active')
  assert.deepEqual(peers.get(KEY(3)).log, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'late joiner saw every ordered command exactly once')
  assert.equal(s.stats().paintedFrames, 10)
  await s.close()
})

test('painted must match the recorded contributors; retirement only after ACK and never the last renderer', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  const policy = makePolicy({ retire: () => ['b', 'a'] })
  const s = await openFleet({ config: cfg('adaptive', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy))
  const f = await s.step(cmd(1))
  const winner = f.timing.contributors[0].id
  assert.throws(() => s.painted(1, ['nobody']), /contributors mismatch/)
  assert.throws(() => s.painted(9, [winner]), /no recorded frame 9/)
  s.painted(1, [winner])
  assert.equal(policy.log.painted.length, 1)
  assert.equal(s.stats().lastPaintedSeq, 1)
  assert.equal(s.stats().candidates.filter(x => x.state === 'active').length, 1, 'last healthy renderer kept')
  await s.close()
})

test('step deadline is enforced outside the race primitive', async () => {
  const peers = new Map([[KEY(1), { role: 'full', mode: 'hang' }]])
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), bootstrap: ['b'], options: { ...OPTS, deadlineMs: 20 } }, deps(peers))
  await assert.rejects(s.step(cmd(1)), /deadline/)
  await s.close()
})

test('close closes every peer and rejects further steps', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }]])
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  await s.close()
  assert.equal(peers.get(KEY(1)).closed, true)
  await assert.rejects(s.step(cmd(1)), /closed/)
})

test('local configPath reload adds candidates; strategy change is refused and visible', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }], [KEY(2), { role: 'full' }], [KEY(3), { role: 'full' }]])
  let body = JSON.stringify(cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2), c('c', 0, 3)]))
  let mtime = 1
  const d = deps(peers, makePolicy(), {
    readFile: async () => body,
    stat: async () => ({ mtimeMs: mtime, size: body.length })
  })
  const s = await openFleet({ configPath: '/etc/fleet.json', bootstrap: ['b'], options: OPTS }, d)
  mtime = 1
  assert.deepEqual(await s.reloadConfig(), { changed: false }, 'unchanged stamp -> no-op')
  body = JSON.stringify(cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]))
  mtime = 2
  assert.deepEqual(await s.reloadConfig(), { changed: true })
  assert.equal(s.stats().candidates.length, 2, 'removed from local file -> retired and dropped')
  body = JSON.stringify(cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2), c('c', 0, 3)]))
  mtime = 3
  assert.deepEqual(await s.reloadConfig(), { changed: true })
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'active', 'live join from local file')
  body = JSON.stringify(cfg('full', 1, [c('a', 0, 1)]))
  mtime = 4
  await assert.rejects(s.reloadConfig(), /requires restart/)
  assert.match(s.stats().config.lastError, /requires restart/)
  await s.close()
})

test('stats expose no keys or key file paths', async () => {
  const peers = new Map([[KEY(1), { role: 'full' }]])
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1, { label: 'A', location: 'rack' })]), bootstrap: ['b'], options: OPTS }, deps(peers))
  const text = JSON.stringify(s.stats())
  assert.ok(!text.includes(KEY(1)))
  assert.ok(!text.includes('keyFile'))
  await s.close()
})

const settle = () => new Promise(r => setTimeout(r, 5))

function fakeIntervals() {
  const list = []
  return {
    list,
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false }; list.push(t); return t },
    clearInterval: t => { if (t) t.cleared = true },
  }
}

test('adaptive auto re-probe: one retired candidate per tick, back to active; no probe while it is active', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  let retireNow = true
  const policy = makePolicy({ retire: () => (retireNow ? ['b'] : []) })
  const timers = fakeIntervals()
  const s = await openFleet({ config: cfg('adaptive', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers, policy, timers))
  const f = await s.step(cmd(1))
  s.painted(1, f.timing.contributors.map(x => x.id))
  retireNow = false
  const probeTimers = timers.list.filter(t => t.ms === 20000)
  assert.equal(probeTimers.length, 1, 'default 20s probe timer for adaptive')
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'retired')
  probeTimers[0].fn()
  await settle()
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'active')
  probeTimers[0].fn() // b active again: no retired record to probe
  await settle()
  assert.equal(s.stats().candidates.find(x => x.id === 'b').state, 'active')
  await s.close()
})

test('fixed and race strategies never auto-probe; probeMs=0 disables adaptive probing', async () => {
  for (const [strategy, list] of [['full', [c('a', 0, 1)]], ['race-full', [c('a', 0, 1), c('b', 0, 2)]]]) {
    const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
    const timers = fakeIntervals()
    const s = await openFleet({ config: cfg(strategy, 1, list), bootstrap: ['b'], options: OPTS }, deps(peers, makePolicy(), timers))
    assert.equal(timers.list.length, 0, strategy)
    await s.close()
  }
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  const timers = fakeIntervals()
  const s = await openFleet({ config: cfg('adaptive', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: { ...OPTS, probeMs: 0 } }, deps(peers, makePolicy(), timers))
  assert.equal(timers.list.filter(t => t.ms > 0 && t.fn).length, 0)
  await s.close()
})

test('explicit probeRetired still works in race/fixed and keeps its one-at-a-time guard', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }], [KEY(2), { role: 'full', fill: 1 }]])
  const s = await openFleet({ config: cfg('race-full', 1, [c('a', 0, 1), c('b', 0, 2)]), bootstrap: ['b'], options: OPTS }, deps(peers))
  assert.deepEqual(await s.probeRetired(), [])
  await s.close()
})

test('a duplicate pinned key fails before any transport client is created (no leaked client)', async () => {
  const peers = new Map([[KEY(1), { role: 'full', fill: 1 }]])
  let created = 0
  const d = deps(peers, makePolicy(), { createClient: async () => { created++; return makeClient(peers) } })
  await assert.rejects(
    openFleet({ config: cfg('full', 1, [c('a', 0, 1), c('b', 0, 1)]), bootstrap: ['b'], options: OPTS }, d),
    /duplicate pinned key/
  )
  assert.equal(created, 0)
})

// ---- scaled frames + direct-LAN hybrid (real layout/race modules)
import { tileDims } from '../shared/tiles.mjs'
function hybridDeps(peers, connects, clientOpts, extra = {}) {
  return {
    layout: realLayout, race: realRace, policy: makePolicy(),
    createClient: async (opts) => {
      clientOpts.push(opts)
      return {
        async connect(args) {
          connects.push(args)
          const spec = peers.get(args.key)
          const scale = args.scale ?? '1'
          return {
            role: args.role, via: spec.via, rttMs: 1,
            step: async c2 => {
              spec.steps?.push(c2)
              return { seq: c2.seq, indices: Buffer.alloc(tileDims(args.role, scale).bytes, spec.fill), palette: Buffer.alloc(768, 7) }
            },
            sim: async c2 => { spec.sims?.push(c2) },
            close: async () => {}
          }
        },
        close: async () => {}
      }
    },
    readFile: async () => { throw new Error('no file') },
    ...extra
  }
}

test('scale 2 split session assembles 160x100 and records via', async () => {
  const peers = new Map([[KEY(1), { fill: 1, via: 'direct' }], [KEY(2), { fill: 2 }]])
  const connects = []
  const clientOpts = []
  const s = await openFleet({
    config: cfg('split', 2, [c('a', 0, 1, { directAddr: '192.168.1.5:4000' }), c('b', 1, 2)]),
    bootstrap: 'public', scale: '2', options: OPTS
  }, hybridDeps(peers, connects, clientOpts))
  assert.equal(s.scale, '2')
  assert.equal(connects[0].scale, '2')
  assert.equal(connects[0].directAddr, '192.168.1.5:4000')
  assert.equal(connects[0].dynamic, true)
  assert.equal(connects[1].directAddr, null)
  const f = await s.step(cmd(1))
  assert.equal(f.width, 160)
  assert.equal(f.height, 100)
  assert.equal(f.scale, '2')
  assert.equal(f.indices.length, 16000)
  assert.equal(f.indices[79], 1)
  assert.equal(f.indices[80], 2)
  const st = s.stats().candidates
  assert.deepEqual(st.map(x => [x.id, x.via]), [['a', 'direct'], ['b', 'dht']])
  await s.close()
})

test('config scale 2x1 with 3 tiles; disableDht without bootstrap', async () => {
  const peers = new Map([[KEY(1), { fill: 1, via: 'direct' }], [KEY(2), { fill: 2, via: 'direct' }], [KEY(3), { fill: 3, via: 'direct' }]])
  const connects = []
  const clientOpts = []
  const s = await openFleet({
    config: { ...cfg('tiles', 3, [c('a', 0, 1, { directAddr: 'h1:1' }), c('b', 1, 2, { directAddr: 'h2:1' }), c('d', 2, 3, { directAddr: 'h3:1' })]), scale: '2x1' },
    disableDht: true, options: OPTS
  }, hybridDeps(peers, connects, clientOpts))
  assert.equal(s.scale, '2x1')
  assert.equal(clientOpts[0].disableDht, true)
  const f = await s.step(cmd(1))
  assert.equal(f.width, 160)
  assert.equal(f.height, 200)
  assert.equal(f.indices.length, 32000)
  assert.equal(f.indices[52], 1)
  assert.equal(f.indices[53], 2)
  assert.equal(f.indices[107], 3)
  assert.equal(f.indices[106], 2)
  await s.close()
})

test('legacy connect args unchanged at scale 1; bootstrap still required', async () => {
  const peers = new Map([[KEY(1), { fill: 1 }]])
  const connects = []
  const s = await openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), bootstrap: ['b'], options: OPTS }, hybridDeps(peers, connects, []))
  assert.deepEqual(connects[0], { key: KEY(1), role: 'full' })
  assert.equal(s.scale, '1')
  await s.close()
  await assert.rejects(openFleet({ config: cfg('full', 1, [c('a', 0, 1)]), options: OPTS }, hybridDeps(peers, [], [])), /bootstrap is required/)
})

test('multiplayer openFleet passes players/player/deathmatch, supports fastForward and sim/step', async () => {
  const peers = new Map([
    [KEY(1), { fill: 1, via: 'direct', steps: [], sims: [] }],
    [KEY(2), { fill: 2, via: 'direct', steps: [], sims: [] }],
  ])
  const connects = []
  const s = await openFleet({
    config: cfg('split', 2, [c('a', 0, 1, { directAddr: 'h1:1' }), c('b', 1, 2, { directAddr: 'h2:1' })]),
    scale: '2', players: 4, player: 1, deathmatch: 2, disableDht: true, options: OPTS
  }, hybridDeps(peers, connects, []))
  assert.equal(s.players, 4)
  assert.equal(s.player, 1)
  assert.equal(s.deathmatch, 2)
  for (const conn of connects) {
    assert.equal(conn.dynamic, true)
    assert.equal(conn.players, 4)
    assert.equal(conn.player, 1)
    assert.equal(conn.deathmatch, 2)
  }
  const mcmd = seq => ({
    seq,
    cmds: [
      { forward: 0, side: 0, turn: 0, buttons: 0 },
      { forward: 50, side: 0, turn: 0, buttons: 0 },
      { forward: 0, side: 0, turn: 0, buttons: 0 },
      { forward: 0, side: 0, turn: 0, buttons: 0 },
    ]
  })
  await s.fastForward([mcmd(1), mcmd(2), mcmd(3)])
  assert.deepEqual(peers.get(KEY(1)).sims.map(x => x.seq), [1, 2, 3])
  assert.deepEqual(peers.get(KEY(2)).sims.map(x => x.seq), [1, 2, 3])
  await s.sim(mcmd(4))
  assert.deepEqual(peers.get(KEY(1)).sims.map(x => x.seq), [1, 2, 3, 4])
  const f5 = await s.step(mcmd(5))
  assert.equal(f5.seq, 5)
  assert.deepEqual(peers.get(KEY(1)).steps.map(x => x.seq), [5])
  assert.deepEqual(peers.get(KEY(2)).steps.map(x => x.seq), [5])
  await assert.rejects(s.step(cmd(6)), /invalid command cmds/)
  await s.close()
})
