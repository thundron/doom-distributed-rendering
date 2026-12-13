import assert from 'node:assert/strict'
import test from 'node:test'
import { createScheduler } from './scheduler.mjs'

function fleet(s, n, extra = {}) {
  for (let i = 0; i < n; i++) s.registerWorker({ id: `w${i}`, key: `k${i}`, directAddr: `127.0.0.1:${9000 + i}`, maxSlots: 2, ...extra })
}

test('auto layers group workers by defaultLayerSize', () => {
  const s = createScheduler()
  fleet(s, 4)
  const snap = s.snapshot()
  assert.deepEqual(snap.layers.map(l => [l.id, l.workers]), [['layer-0', ['w0', 'w1']], ['layer-1', ['w2', 'w3']]])
  assert.equal(snap.totalSlots, 8)
  assert.equal(snap.layers[0].via, 'direct')
})

test('different sites/vias get separate layers', () => {
  const s = createScheduler({ defaultLayerSize: 4 })
  s.registerWorker({ id: 'a', site: 'x', directAddr: 'h:1' })
  s.registerWorker({ id: 'b', site: 'y', directAddr: 'h:2' })
  s.registerWorker({ id: 'c', site: 'x' })
  assert.equal(s.snapshot().layers.length, 3)
  s.registerWorker({ id: 'd', layerId: 'custom' })
  assert.equal(s.snapshot().workers.find(w => w.id === 'd').layerId, 'custom')
})

test('split halves go to distinct containers, packs then spills to next layer', () => {
  const s = createScheduler()
  fleet(s, 4)
  const a = s.assignSession('u1', { strategy: 'split' })
  assert.equal(a.layerId, 'layer-0')
  assert.deepEqual(a.candidates.map(c => c.role), ['left', 'right'])
  assert.notEqual(a.candidates[0].workerId, a.candidates[1].workerId)
  assert.equal(a.scale, '2')
  assert.equal(a.candidates[0].via, 'direct')
  const b = s.assignSession('u2', { strategy: 'split' })
  assert.equal(b.layerId, 'layer-0')
  assert.notEqual(b.candidates[0].workerId, b.candidates[1].workerId)
  const c = s.assignSession('u3', { strategy: 'split' })
  assert.equal(c.layerId, 'layer-1')
  const snap = s.snapshot()
  assert.equal(snap.activeUsers, 3)
  assert.equal(snap.usedSlots, 6)
  assert.equal(snap.freeSlots, 2)
  s.assignSession('u4', { strategy: 'split' })
  assert.equal(s.assignSession('u5', { strategy: 'split' }), null)
})

test('pack-first prefers partially occupied layer over empty one', () => {
  const s = createScheduler()
  fleet(s, 4)
  s.assignSession('u1', { strategy: 'full' })
  s.releaseSession('u1')
  // Occupy layer-1 first, then new users should pack into it.
  s.updateWorker('w0', { healthy: false })
  s.assignSession('x', { strategy: 'full' })
  s.updateWorker('w0', { healthy: true })
  const first = s.getSession('x').layerId
  const next = s.assignSession('y', { strategy: 'full' })
  assert.equal(next.layerId, first)
})

test('prefers direct and low latency, avoids overloaded', () => {
  const s = createScheduler({ defaultLayerSize: 1 })
  s.registerWorker({ id: 'remote', rttMs: 5 })
  s.registerWorker({ id: 'lan', directAddr: 'h:1', rttMs: 20 })
  assert.equal(s.assignSession('a', { strategy: 'full' }).candidates[0].workerId, 'lan')
  assert.equal(s.assignSession('b', { strategy: 'full', preferDirect: false }).candidates[0].workerId, 'remote')
  s.registerWorker({ id: 'slow', directAddr: 'h:2', rttMs: 1, meanRenderMs: 99 })
  assert.equal(s.assignSession('c', { strategy: 'full' }).candidates[0].workerId, 'lan')
})

test('roles are respected', () => {
  const s = createScheduler()
  s.registerWorker({ id: 'L', roles: ['left'], directAddr: 'h:1' })
  s.registerWorker({ id: 'R', roles: ['right'], directAddr: 'h:2' })
  const a = s.assignSession('a', { strategy: 'split' })
  assert.deepEqual(a.candidates.map(c => c.workerId), ['L', 'R'])
  assert.equal(s.assignSession('b', { strategy: 'full' }), null)
})

test('single container can host both halves when alone', () => {
  const s = createScheduler()
  s.registerWorker({ id: 'solo', maxSlots: 4 })
  const a = s.assignSession('a', { strategy: 'tiles', tileCount: 3 })
  assert.equal(a.candidates.length, 3)
  assert.ok(a.candidates.every(c => c.workerId === 'solo'))
})

test('release is idempotent and rebalance moves failed slot', () => {
  const s = createScheduler({ defaultLayerSize: 3 })
  fleet(s, 3)
  const a = s.assignSession('a', { strategy: 'split' })
  const failed = a.candidates[0].workerId
  s.updateWorker(failed, { healthy: false })
  const r = s.rebalanceSession('a', failed)
  assert.notEqual(r.candidates[0].workerId, failed)
  assert.notEqual(r.candidates[0].workerId, r.candidates[1].workerId)
  assert.equal(s.snapshot().workers.find(w => w.id === failed).activeSlots, 0)
  assert.equal(s.releaseSession('a'), true)
  assert.equal(s.releaseSession('a'), false)
  assert.equal(s.snapshot().usedSlots, 0)
  assert.equal(s.getSession('a'), null)
})

test('unregister and invalid strategy', () => {
  const s = createScheduler()
  fleet(s, 2)
  assert.equal(s.unregisterWorker('w0'), true)
  assert.equal(s.unregisterWorker('w0'), false)
  assert.throws(() => s.assignSession('a', { strategy: 'nope' }))
  assert.throws(() => s.assignSession('a', { strategy: 'split', tileCount: 5 }))
})

test('all 6 strategies place cleanly across distinct containers on 4-worker layerSize=2 swarm', () => {
  const s = createScheduler({ defaultLayerSize: 2 })
  for (let i = 0; i < 4; i++) {
    s.registerWorker({ id: `w${i}`, key: (i + 1).toString(16).padStart(64, '0'), directAddr: `127.0.0.1:${9100 + i}`, maxSlots: 4 })
  }

  // tiles (3 stripes) spans layer-0 + layer-1 so all 3 containers are distinct
  const tiles = s.assignSession('u1', { strategy: 'tiles' })
  assert.equal(tiles.candidates.length, 3)
  assert.equal(new Set(tiles.candidates.map(c => c.workerId)).size, 3)
  assert.equal(tiles.layerId, 'layer-0+layer-1')

  // adaptive (2 tiles raced) spans 4 distinct containers (2 per tile)
  const adaptive = s.assignSession('u1', { strategy: 'adaptive' })
  assert.equal(adaptive.candidates.length, 4)
  assert.equal(new Set(adaptive.candidates.map(c => c.workerId)).size, 4)
  assert.equal(adaptive.candidates.filter(c => c.slot === 0).length, 2)
  assert.equal(adaptive.candidates.filter(c => c.slot === 1).length, 2)

  // race-full uses 2 distinct containers in layer-0 for slot 0
  const raceFull = s.assignSession('u1', { strategy: 'race-full' })
  assert.equal(raceFull.candidates.length, 2)
  assert.equal(raceFull.layerId, 'layer-0')
  assert.notEqual(raceFull.candidates[0].workerId, raceFull.candidates[1].workerId)

  // race-tiles uses 4 distinct containers
  const raceTiles = s.assignSession('u1', { strategy: 'race-tiles' })
  assert.equal(raceTiles.candidates.length, 4)
  assert.equal(new Set(raceTiles.candidates.map(c => c.workerId)).size, 4)

  // race strategies return null when only 1 worker exists (cannot race against self)
  const solo = createScheduler()
  solo.registerWorker({ id: 'only', key: '1'.repeat(64), maxSlots: 4 })
  assert.equal(solo.assignSession('u1', { strategy: 'race-full' }), null)
  assert.equal(solo.assignSession('u1', { strategy: 'adaptive' }), null)
})
