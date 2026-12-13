import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickTiles } from './race.mjs'

const FULL = { slot: 0, x0: 0, x1: 320, role: 'full' }
const LEFT = { slot: 0, x0: 0, x1: 160, role: 'left' }
const RIGHT = { slot: 1, x0: 160, x1: 320, role: 'right' }
const THREE = [
  { slot: 0, x0: 0, x1: 107, role: 'x0-107' },
  { slot: 1, x0: 107, x1: 213, role: 'x107-213' },
  { slot: 2, x0: 213, x1: 320, role: 'x213-320' },
]

function frame(seq, tile, fill) {
  return {
    seq,
    palette: Buffer.alloc(768, fill),
    indices: Buffer.alloc((tile.x1 - tile.x0) * 200, fill),
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// Resolve a promise now with a result; returns the offer so tests can keep references.
function offer(tile, id, result) {
  return { tile, id, result }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

// Race a promise against a short timer to prove non-blocking behaviour.
async function settlesWithin(promise, ms) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  try {
    return await Promise.race([promise.then(value => ({ value }), error => ({ error })), timeout])
  } finally {
    clearTimeout(timer)
  }
}

test('same tick: two slots resolving together with matching palette settle with both winners', async () => {
  const seq = 7
  const a = Promise.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: 10 })
  const b = Promise.resolve({ frame: frame(seq, RIGHT, 1), arrivedMs: 10 })
  const winners = await pickTiles(seq, [LEFT, RIGHT], [offer(LEFT, 'a', a), offer(RIGHT, 'b', b)])
  assert.deepEqual(winners.map(w => [w.tile.slot, w.id, w.arrivedMs]), [[0, 'a', 10], [1, 'b', 10]])
  assert.equal(winners[0].frame.indices.length, 160 * 200)
})

test('incompatible early palette does not complete; later compatible group wins', async () => {
  const seq = 3
  const early0 = deferred() // slot 0, palette 1 early
  const early1 = deferred() // slot 1, palette 2 early
  const late0 = deferred() // slot 0, palette 2 late
  const result = pickTiles(seq, [LEFT, RIGHT], [
    offer(LEFT, 'e0', early0.promise),
    offer(RIGHT, 'e1', early1.promise),
    offer(LEFT, 'l0', late0.promise),
  ])
  early0.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: 5 })
  early1.resolve({ frame: frame(seq, RIGHT, 2), arrivedMs: 6 })
  await tick()
  late0.resolve({ frame: frame(seq, LEFT, 2), arrivedMs: 40 })
  const winners = await result
  assert.deepEqual(winners.map(w => [w.id, w.frame.palette[0]]), [['l0', 2], ['e1', 2]])
})

test('late compatible alternative: a slow matching slot completes an earlier-rejected palette group', async () => {
  const seq = 9
  const s0a = deferred()
  const s1a = deferred()
  const s1b = deferred()
  const result = pickTiles(seq, [LEFT, RIGHT], [
    offer(LEFT, 'p', s0a.promise),
    offer(RIGHT, 'q', s1a.promise),
    offer(RIGHT, 'r', s1b.promise),
  ])
  s0a.resolve({ frame: frame(seq, LEFT, 5), arrivedMs: 1 })
  s1a.resolve({ frame: frame(seq, RIGHT, 6), arrivedMs: 2 })
  await tick()
  s1b.resolve({ frame: frame(seq, RIGHT, 5), arrivedMs: 90 })
  const winners = await result
  assert.deepEqual(winners.map(w => [w.id, w.arrivedMs]), [['p', 1], ['r', 90]])
})

test('multiple slots: three tiles with a fastest candidate per slot and earliest per slot wins', async () => {
  const seq = 12
  const a0 = deferred()
  const b0 = deferred()
  const c0 = deferred()
  const c1 = deferred()
  const c2 = deferred()
  const result = pickTiles(seq, THREE, [
    offer(THREE[0], 'a0', a0.promise),
    offer(THREE[0], 'b0', b0.promise),
    offer(THREE[1], 'c1', c1.promise),
    offer(THREE[2], 'c2', c2.promise),
    offer(THREE[0], 'c0', c0.promise),
  ])
  c1.resolve({ frame: frame(seq, THREE[1], 4), arrivedMs: 20 })
  c2.resolve({ frame: frame(seq, THREE[2], 4), arrivedMs: 15 })
  a0.resolve({ frame: frame(seq, THREE[0], 4), arrivedMs: 30 })
  const winners = await result
  // The first complete palette group settles the race; a later, faster slot-0 loser is ignored.
  assert.deepEqual(winners.map(w => [w.tile.slot, w.id, w.arrivedMs]), [[0, 'a0', 30], [1, 'c1', 20], [2, 'c2', 15]])
  b0.resolve({ frame: frame(seq, THREE[0], 4), arrivedMs: 12 })
  c0.resolve({ frame: frame(seq, THREE[0], 4), arrivedMs: 1 })
})

test('never-resolving loser does not block once coverage is achieved', async () => {
  const seq = 4
  const never = new Promise(() => {})
  const winners = await pickTiles(seq, [LEFT, RIGHT], [
    offer(LEFT, 'slow', never),
    offer(LEFT, 'fast', Promise.resolve({ frame: frame(seq, LEFT, 8), arrivedMs: 3 })),
    offer(RIGHT, 'only', Promise.resolve({ frame: frame(seq, RIGHT, 8), arrivedMs: 4 })),
  ])
  assert.deepEqual(winners.map(w => w.id), ['fast', 'only'])
})

test('full topology: one candidate on one slot settles with the whole frame', async () => {
  const seq = 2
  const winners = await pickTiles(seq, [FULL], [offer(FULL, 'solo', Promise.resolve({ frame: frame(seq, FULL, 9), arrivedMs: 50 }))])
  assert.equal(winners.length, 1)
  assert.equal(winners[0].tile.role, 'full')
})

test('bad peer: wrong sequence is an observed error; valid later peer still wins', async () => {
  const seq = 21
  const bad = Promise.resolve({ frame: frame(seq - 1, LEFT, 1), arrivedMs: 1 })
  const good = deferred()
  const result = pickTiles(seq, [LEFT], [offer(LEFT, 'bad', bad), offer(LEFT, 'good', good.promise)])
  await tick()
  good.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: 99 })
  const winners = await result
  assert.equal(winners[0].id, 'good')
})

test('bad peer: wrong palette size and wrong dimensions are rejected per offer', async () => {
  const seq = 5
  const shortPalette = { seq, palette: Buffer.alloc(10), indices: Buffer.alloc(160 * 200) }
  const wrongDims = { seq, palette: Buffer.alloc(768), indices: Buffer.alloc(100) }
  const good = deferred()
  const result = pickTiles(seq, [LEFT], [
    offer(LEFT, 'short', Promise.resolve({ frame: shortPalette, arrivedMs: 1 })),
    offer(LEFT, 'dims', Promise.resolve({ frame: wrongDims, arrivedMs: 2 })),
    offer(LEFT, 'good', good.promise),
  ])
  good.resolve({ frame: frame(seq, LEFT, 3), arrivedMs: 3 })
  assert.equal((await result)[0].id, 'good')
})

test('last peer failing rejects with AggregateError of every observed error', async () => {
  const seq = 30
  const result = pickTiles(seq, [LEFT, RIGHT], [
    offer(LEFT, 'a', Promise.reject(new Error('boom a'))),
    offer(RIGHT, 'b', Promise.resolve({ frame: frame(seq + 1, RIGHT, 1), arrivedMs: 1 })),
    offer(LEFT, 'c', Promise.reject(new Error('boom c'))),
  ])
  // Coverage becomes impossible once slot 1 is exhausted, so the call rejects before the last
  // slot-0 loser settles; every error observed up to that point is reported and none is unhandled.
  await assert.rejects(result, error => {
    assert.ok(error instanceof AggregateError)
    const messages = error.errors.map(e => e.message).sort()
    assert.deepEqual(messages, ['boom a', 'frame sequence 31 does not match requested 30'])
    return true
  })
  await tick()
})

test('no possible coverage rejects as soon as the last candidate for a slot is gone', async () => {
  const seq = 40
  const left = deferred()
  const right = deferred()
  const result = pickTiles(seq, [LEFT, RIGHT], [offer(LEFT, 'l', left.promise), offer(RIGHT, 'r', right.promise)])
  // Attach the observer before any rejection can occur.
  const outcomePromise = settlesWithin(result, 200)
  right.reject(new Error('right gone'))
  // Slot 1 has no pending offers and no winner, so the call must reject even though slot 0 is still open.
  const outcome = await outcomePromise
  assert.ok(outcome.error instanceof AggregateError)
  left.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: 1 }) // ignored after rejection, no unhandled error
})

test('empty offers reject immediately', async () => {
  await assert.rejects(pickTiles(1, [LEFT], []), AggregateError)
})

test('offers outside the layout or with an unrouted tile are a usage error and observe results', async () => {
  const seq = 6
  const observed = Promise.reject(new Error('unobserved?'))
  await assert.rejects(
    pickTiles(seq, [LEFT], [offer({ slot: 0, x0: 0, x1: 100, role: 'x0-100' }, 'x', observed)]),
    TypeError,
  )
  await assert.rejects(pickTiles(seq, [LEFT], [offer(LEFT, 'bad', null)]), TypeError)
  await assert.rejects(pickTiles(-1, [LEFT], []), TypeError)
  await assert.rejects(pickTiles(seq, [{ slot: 0, x0: 0, x1: 321, role: 'full' }], []), TypeError)
  await assert.rejects(pickTiles(seq, [LEFT, { ...RIGHT, slot: 0 }], []), TypeError)
})

test('non-finite arrival time is an observed per-offer error', async () => {
  const seq = 8
  const good = deferred()
  const result = pickTiles(seq, [LEFT], [
    offer(LEFT, 'nan', Promise.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: Number.NaN })),
    offer(LEFT, 'good', good.promise),
  ])
  good.resolve({ frame: frame(seq, LEFT, 2), arrivedMs: 7 })
  assert.equal((await result)[0].id, 'good')
})

test('a fully matching palette group never completes from a mix of palettes', async () => {
  const seq = 11
  const winnersPromise = pickTiles(seq, [LEFT, RIGHT], [
    offer(LEFT, 'a', Promise.resolve({ frame: frame(seq, LEFT, 1), arrivedMs: 1 })),
    offer(RIGHT, 'b', Promise.resolve({ frame: frame(seq, RIGHT, 2), arrivedMs: 2 })),
  ])
  // Both slots resolved but with different palettes: must reject, not promote a mixed frame.
  await assert.rejects(winnersPromise, AggregateError)
})

test('scaled racing validates scaled tile bytes', async () => {
  const sframe = (seq, bytes, fill) => ({ seq, palette: Buffer.alloc(768, fill), indices: Buffer.alloc(bytes, fill) })
  const w = await pickTiles(1, [LEFT, RIGHT], [
    { id: 'a', tile: LEFT, result: Promise.resolve({ frame: sframe(1, 80 * 100, 1), arrivedMs: 2 }) },
    { id: 'bad', tile: RIGHT, result: Promise.resolve({ frame: sframe(1, 160 * 200, 1), arrivedMs: 1 }) },
    { id: 'b', tile: RIGHT, result: Promise.resolve({ frame: sframe(1, 80 * 100, 1), arrivedMs: 3 }) },
  ], '2')
  assert.deepEqual(w.map(x => x.id), ['a', 'b'])
  const t = await pickTiles(1, THREE, THREE.map((tile, i) => ({ id: `t${i}`, tile, result: Promise.resolve({ frame: sframe(1, [54, 53, 53][i] * 200, 1), arrivedMs: 1 }) })), '2x1')
  assert.equal(t.length, 3)
  await assert.rejects(pickTiles(1, [FULL], [{ id: 'x', tile: FULL, result: Promise.resolve({ frame: sframe(1, 64000, 1), arrivedMs: 1 }) }], '2'))
})
