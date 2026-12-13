// Live native fleet convergence. Opt-in (the bare test run skips it):
//   DOOM_FLEET_NATIVE=1 node --test test/fleet-native.integration.test.mjs
// Optional: DOOM_ENGINE / DOOM_WAD (default build/doom-worker, build/freedoom1.wad,
// produced by ./engine/build.sh).
//
// Every scenario starts its own private DHT router and real worker processes
// (transport/worker.mjs startWorker, each spawning a real engine child). The
// fleet session is the real fleet/session.mjs openFleet with the real transport
// client and the real layout/race/policy modules. The only test-side changes are:
//   - a wrapper around each real peer's step() that delays the reply by a
//     controlled, per-candidate amount (frames and DHT are untouched);
//   - a real policy module wrapper that lowers the evidence thresholds so
//     adaptive retirement is reachable within a short, deterministic run.
// All scenarios are compared byte-for-byte against one local full engine
// replaying the same command log.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { ephemeralUdpPort, waitFor } from './native-harness.mjs'
import { startBootstrap } from '../transport/bootstrap.mjs'
import { startWorker } from '../transport/worker.mjs'
import { createClient } from '../transport/client.mjs'
import { createEngine } from '../transport/engine.mjs'
import { layout } from '../fleet/layout.mjs'
import { openFleet } from '../fleet/session.mjs'
import * as policyMod from '../fleet/policy.mjs'

const live = process.env.DOOM_FLEET_NATIVE === '1'
const skip = live ? false : 'set DOOM_FLEET_NATIVE=1 to run live native fleet convergence'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const binary = process.env.DOOM_ENGINE ?? join(root, 'build', 'doom-worker')
const wad = process.env.DOOM_WAD ?? join(root, 'build', 'freedoom1.wad')

// One shared command log and one shared replay reference for every scenario.
const TICKS = 240 // incumbent retirement needs > 200 painted frames at a 4-win baseline
const commands = Array.from({ length: TICKS }, (_, i) => Object.freeze({
  seq: i + 1,
  forward: i < 150 ? 35 : -20,
  side: i % 24 < 12 ? 15 : -15,
  turn: i % 32 < 16 ? 448 : -320,
  buttons: i % 7 === 0 ? 1 : 0,
}))

let referencePromise
function reference() {
  return referencePromise ??= (async () => {
    const engine = await createEngine({ role: 'full', binary, wad })
    try {
      const out = []
      for (const command of commands) {
        const frame = await engine.step(command)
        assert.equal(frame.seq, command.seq, 'reference frame ID')
        out.push({ indices: Buffer.from(frame.indices), palette: Buffer.from(frame.palette) })
      }
      return out
    } finally {
      await engine.close()
    }
  })()
}

// Each scenario gets its own private DHT router and its own real worker processes.
async function startNet() {
  const port = await ephemeralUdpPort()
  const router = await startBootstrap({ port, host: '127.0.0.1' })
  const bootstrap = [router.address]
  const workers = []
  return {
    bootstrap,
    async worker(role) {
      const w = await startWorker({ role, bootstrap, binary, wad })
      workers.push(w)
      return w.key
    },
    async stop() {
      await Promise.allSettled(workers.map(w => w.close()))
      await router.close()
    },
  }
}

// Real transport client; only the reply timing of each candidate is controlled.
// `delays` maps pinned key -> ms added after the real reply arrives. It is live:
// the test may change a candidate's delay while the session runs.
function delayedClient(delays) {
  return async ({ bootstrap }) => {
    const client = await createClient({ bootstrap })
    return {
      async connect(args) {
        const peer = await client.connect(args)
        const step = peer.step.bind(peer)
        peer.step = async cmd => {
          const frame = await step(cmd)
          const ms = delays.get(args.key) ?? 0
          if (ms > 0) await sleep(ms)
          return frame
        }
        return peer
      },
      close: () => client.close(),
    }
  }
}

// Real policy module, with low deterministic evidence thresholds for the test.
const lowThresholdPolicy = {
  ...policyMod,
  createPolicy: options => policyMod.createPolicy({ ...options, minPainted: 4, minReceived: 4, graceTics: 4 }),
}

const quietOptions = { reconnectMs: 0, watchMs: 0, deadlineMs: 4000 }

// Steps the given commands through the session, asserting exact bytes against
// the reference, then ACKs each frame with the contributor IDs it carries.
async function drive(session, from, to, ref, check) {
  const sources = []
  for (let i = from; i < to; i++) {
    const command = commands[i]
    const frame = await session.step(command)
    assert.equal(frame.seq, command.seq, `frame ID at tic ${command.seq}`)
    assert.ok(frame.indices.equals(ref[i].indices), `tic ${command.seq}: indexed pixels differ from native full reference`)
    assert.ok(frame.palette.equals(ref[i].palette), `tic ${command.seq}: palette differs from native full reference`)
    const ids = frame.timing.contributors.map(c => c.id)
    session.painted(command.seq, ids)
    sources.push({ seq: command.seq, source: frame.timing.source, ids })
    check?.(frame, command.seq)
  }
  return sources
}

test('full: one real engine, exact bytes over 240 tics', { skip, timeout: 240_000 }, async () => {
  const ref = await reference()
  const net = await startNet()
  let session
  try {
    const key = await net.worker('full')
    session = await openFleet({
      config: { strategy: 'full', tileCount: 1, candidates: [{ id: 'full-a', label: 'Full A', slot: 0, key }] },
      bootstrap: net.bootstrap,
      options: quietOptions,
    }, { createClient: delayedClient(new Map()), policy: lowThresholdPolicy })
    const sources = await drive(session, 0, TICKS, ref)
    assert.ok(sources.every(s => s.source === 'full'), 'every frame must be assembled from the full candidate')
    assert.ok(sources.every(s => s.ids.length === 1 && s.ids[0] === 'full-a'))
    console.log(`verified full: ${sources.length} frames exact`)
  } finally {
    await session?.close()
    await net.stop()
  }
})

test('split: two real engines (left/right), exact bytes over 240 tics', { skip, timeout: 240_000 }, async () => {
  const ref = await reference()
  const net = await startNet()
  let session
  try {
    const [left, right] = [await net.worker('left'), await net.worker('right')]
    session = await openFleet({
      config: {
        strategy: 'split', tileCount: 2, candidates: [
          { id: 'left-a', label: 'Left A', slot: 0, key: left },
          { id: 'right-a', label: 'Right A', slot: 1, key: right },
        ],
      },
      bootstrap: net.bootstrap,
      options: quietOptions,
    }, { createClient: delayedClient(new Map()), policy: lowThresholdPolicy })
    const sources = await drive(session, 0, TICKS, ref)
    assert.ok(sources.every(s => s.source === 'split'))
    assert.ok(sources.every(s => s.ids.length === 2 && s.ids.includes('left-a') && s.ids.includes('right-a')))
    console.log(`verified split: ${sources.length} frames exact`)
  } finally {
    await session?.close()
    await net.stop()
  }
})

test('3-way tiles: three real engines on canonical columns, exact bytes over 240 tics', { skip, timeout: 240_000 }, async () => {
  const ref = await reference()
  const net = await startNet()
  let session
  try {
    const tiles = layout(3)
    const candidates = []
    for (const tile of tiles) {
      candidates.push({ id: `tile-${tile.slot}`, label: `Tile ${tile.slot}`, slot: tile.slot, key: await net.worker(tile.role) })
    }
    session = await openFleet({
      config: { strategy: 'tiles', tileCount: 3, candidates },
      bootstrap: net.bootstrap,
      options: quietOptions,
    }, { createClient: delayedClient(new Map()), policy: lowThresholdPolicy })
    const sources = await drive(session, 0, TICKS, ref)
    assert.ok(sources.every(s => s.source === 'split'), 'three-way assembly is a split frame')
    assert.ok(sources.every(s => s.ids.length === 3))
    console.log(`verified 3-way tiles (${tiles.map(t => t.role).join(', ')}): ${sources.length} frames exact`)
  } finally {
    await session?.close()
    await net.stop()
  }
})

test('race-tiles/adaptive: slow incumbent, late authenticated fast candidate joins live, catches up, paints, incumbent retires', { skip, timeout: 240_000 }, async () => {
  const ref = await reference()
  const net = await startNet()
  const delays = new Map()
  let session
  try {
    const slowKey = await net.worker('left')
    const rightA = await net.worker('right')
    const rightB = await net.worker('right')
    delays.set(slowKey, 30) // incumbent answers ~30 ms late, always
    const incumbent = { id: 'left-slow', label: 'Left slow', slot: 0, key: slowKey }
    const base = [incumbent,
      { id: 'right-a', label: 'Right A', slot: 1, key: rightA },
      { id: 'right-b', label: 'Right B', slot: 1, key: rightB }]
    session = await openFleet({
      config: { strategy: 'adaptive', tileCount: 2, candidates: base },
      bootstrap: net.bootstrap,
      options: quietOptions,
    }, { createClient: delayedClient(delays), policy: lowThresholdPolicy })

    // Phase 1: only the incumbent serves slot 0.
    const GROW_AT = 4
    const phase1 = await drive(session, 0, GROW_AT, ref)
    assert.ok(phase1.every(s => s.ids.includes('left-slow')), 'incumbent is the only left candidate before growth')

    // Phase 2: a late authenticated fast candidate is added to the live pool.
    const fastKey = await net.worker('left')
    const fast = { id: 'left-fast', label: 'Left fast', slot: 0, key: fastKey }
    const update = await session.updateCandidates([...base, fast])
    assert.deepEqual(update.added, ['left-fast'], 'only the late candidate is added')

    // Wait until it has caught up through history and is active.
    await waitFor('late candidate active', async () => session.stats().candidates
      .find(c => c.id === 'left-fast')?.state === 'active', { ms: 60_000 })

    const CAUGHT_UP_TICS = 150
    const sourcesAfterGrowth = await drive(session, GROW_AT, GROW_AT + CAUGHT_UP_TICS, ref)
    const fastWins = sourcesAfterGrowth.filter(s => s.ids.includes('left-fast')).length
    assert.ok(fastWins >= 20, `late candidate must paint frames after catch-up (got ${fastWins})`)

    // Phase 3: adaptive retirement of the incumbent after rendered ACKs. Keep
    // stepping; slot 0 must keep being served and frames must stay exact.
    const rest = await drive(session, GROW_AT + CAUGHT_UP_TICS, TICKS, ref)
    const stats = session.stats()
    const slow = stats.candidates.find(c => c.id === 'left-slow')
    const fastFinal = stats.candidates.find(c => c.id === 'left-fast')
    assert.equal(slow.state, 'retired', `incumbent should be retired by adaptive policy (state ${slow.state}, ${slow.failure})`)
    assert.equal(fastFinal.state, 'active', 'fast candidate remains active')
    const afterRetire = rest.filter(s => s.ids.includes('left-fast'))
    assert.ok(afterRetire.length > 0 && rest.every(s => s.ids.some(id => id.startsWith('left-'))))
    console.log(`verified race-tiles/adaptive: incumbent retired=${slow.state}, fast paints after growth=${fastWins}, post-retire frames=${rest.length}`)
  } finally {
    await session?.close()
    await net.stop()
  }
})

