import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runBenchmark, validateBenchConfig } from './bench.mjs'
import { scriptCommand as sessionScriptCommand } from '../session/bench.mjs'

const BENCH = fileURLToPath(new URL('./bench.mjs', import.meta.url))
const KEY = 'a'.repeat(64)

const config = {
  strategy: 'split',
  candidates: [
    { id: 'left-a', label: 'Left A', location: 'lan', slot: 0, key: KEY },
    { id: 'right-a', label: 'Right A', location: 'lan', slot: 1, keyFile: '/abs/right.key' }
  ]
}

const contributors = [
  { id: 'left-a', slot: 0, x0: 0, x1: 160, arrivedMs: 2 },
  { id: 'right-a', slot: 1, x0: 160, x1: 320, arrivedMs: 3 }
]

// Deterministic bytes for a given sequence; the fake reference uses the same function.
function bytesFor(seq) {
  return {
    palette: Buffer.alloc(768, seq & 0xff),
    indices: Buffer.alloc(64000, (seq * 7) & 0xff)
  }
}

function fleetFrame(seq, overrides = {}) {
  const { palette, indices } = bytesFor(seq)
  return {
    seq, palette, indices,
    timing: {
      source: 'split', elapsedMs: 4, responseMs: null, leftMs: 2, rightMs: 3, skewMs: 1,
      contributors: contributors.map(c => ({ ...c })),
      ...overrides
    }
  }
}

function fakeReference(calls = []) {
  return async options => {
    calls.push(options)
    return {
      role: 'full',
      async step({ seq }) {
        const { palette, indices } = bytesFor(seq)
        return { seq, palette: Buffer.from(palette), indices: Buffer.from(indices) }
      },
      async close() { calls.push('close-reference') }
    }
  }
}

// Fake fleet session that records everything the benchmark asks of it.
function fakeFleet({ frameFor = (seq) => fleetFrame(seq), log = {} } = {}) {
  log.opened = []
  log.commands = []
  log.acks = []
  log.closed = false
  log.stats = 0
  const openFleet = async args => {
    log.opened.push(args)
    return {
      async step(command) {
        log.commands.push(command)
        return frameFor(command.seq)
      },
      painted(seq, ids) { log.acks.push({ seq, ids }) },
      stats() { log.stats++; return { paintedFrames: log.acks.length, peers: [] } },
      async close() { log.closed = true }
    }
  }
  return { openFleet, log }
}

test('uses the same deterministic command log as session/bench.mjs', async () => {
  const fleet = fakeFleet()
  const report = await runBenchmark({ config, frames: 6 }, {
    openFleet: fleet.openFleet, openReference: fakeReference()
  })
  assert.equal(report.failure, null)
  assert.deepEqual(fleet.log.commands, Array.from({ length: 6 }, (_, i) => sessionScriptCommand(i + 1)))
  assert.equal(report.provenance.commandLog, 'session/bench.mjs scriptCommand')
})

test('serial run verifies every completed frame against a fresh full reference and records contributors', async () => {
  const fleet = fakeFleet()
  const refCalls = []
  const report = await runBenchmark({ config, configPath: '/abs/config.json', frames: 5, binary: '/bin/engine', wad: '/w.wad' }, {
    openFleet: fleet.openFleet, openReference: fakeReference(refCalls)
  })
  assert.equal(report.failure, null)
  assert.equal(report.completedFrames, 5)
  assert.equal(report.verification.matches, true)
  assert.equal(report.verification.comparedFrames, 5)
  assert.equal(report.verification.sha256, report.verification.referenceSha256)
  assert.deepEqual(refCalls[0], { binary: '/bin/engine', wad: '/w.wad' })
  assert.equal(refCalls.at(-1), 'close-reference')
  assert.equal(fleet.log.closed, true)
  assert.equal(report.fleet.paintedFrames, 5)

  assert.equal(report.acceptedFrames.length, 5)
  for (const [i, record] of report.acceptedFrames.entries()) {
    assert.equal(record.seq, i + 1)
    assert.equal(record.verified, true)
    assert.deepEqual(record.contributors, contributors)
    assert.equal(record.stats.elapsedMs, 4)
    assert.equal(record.stats.contributors, undefined)
    assert.deepEqual(record.ack, { kind: 'benchmark', browserPaint: false, contributors: ['left-a', 'right-a'] })
  }
  assert.deepEqual(fleet.log.acks.map(a => a.seq), [1, 2, 3, 4, 5])
  assert.deepEqual(fleet.log.acks[0].ids, ['left-a', 'right-a'])
  assert.equal(report.provenance.ack.browserPaint, false)
  assert.equal(report.provenance.reference.fresh, true)
  assert.equal(report.provenance.configPath, '/abs/config.json')
})

test('provenance and fleet stats never expose keys or key file paths', async () => {
  const fleet = fakeFleet()
  const report = await runBenchmark({ config, frames: 2 }, {
    openFleet: fleet.openFleet, openReference: fakeReference()
  })
  const json = JSON.stringify(report)
  assert.equal(json.includes(KEY), false)
  assert.equal(json.includes('/abs/right.key'), false)
  assert.deepEqual(report.provenance.candidates, [
    { id: 'left-a', label: 'Left A', location: 'lan', slot: 0 },
    { id: 'right-a', label: 'Right A', location: 'lan', slot: 1 }
  ])
})

for (const changed of ['palette', 'indices']) {
  test(`detects ${changed} divergence on one frame and records it as not verified`, async () => {
    const fleet = fakeFleet({
      frameFor: seq => {
        const frame = fleetFrame(seq)
        if (seq === 2) frame[changed][0] ^= 1
        return frame
      }
    })
    const report = await runBenchmark({ config, frames: 3 }, {
      openFleet: fleet.openFleet, openReference: fakeReference()
    })
    assert.equal(report.failure, null)
    assert.equal(report.verification.matches, false)
    assert.equal(report.verification.mismatchedFrames, 1)
    assert.equal(report.verification.comparedFrames, 3)
    assert.deepEqual(report.verification.firstMismatch, {
      seq: 2, source: 'split', paletteMatches: changed !== 'palette', pixelsMatch: changed !== 'indices'
    })
    assert.deepEqual(report.acceptedFrames.map(r => r.verified), [true, false, true])
    assert.notEqual(report.verification.sha256, report.verification.referenceSha256)
  })
}

test('a structurally invalid fleet frame fails the run and skips verification', async () => {
  const fleet = fakeFleet({
    frameFor: seq => seq === 2 ? fleetFrame(seq, { contributors: [] }) : fleetFrame(seq)
  })
  const report = await runBenchmark({ config, frames: 4 }, {
    openFleet: fleet.openFleet, openReference: fakeReference()
  })
  assert.equal(report.failure.stage, 'frame')
  assert.equal(report.failure.seq, 2)
  assert.match(report.failure.message, /missing contributors/)
  assert.equal(report.verification, null)
  assert.equal(fleet.log.closed, true)
})

test('wrong palette size and wrong sequence are rejected as frame failures', async () => {
  const wrongSize = fakeFleet({
    frameFor: seq => { const f = fleetFrame(seq); if (seq === 1) f.palette = Buffer.alloc(10); return f }
  })
  const short = await runBenchmark({ config, frames: 2 }, { openFleet: wrongSize.openFleet, openReference: fakeReference() })
  assert.equal(short.failure.stage, 'frame')
  assert.match(short.failure.message, /palette bytes/)

  const wrongSeq = fakeFleet({ frameFor: seq => fleetFrame(seq === 1 ? 9 : seq) })
  const seqFail = await runBenchmark({ config, frames: 2 }, { openFleet: wrongSeq.openFleet, openReference: fakeReference() })
  assert.equal(seqFail.failure.stage, 'frame')
  assert.equal(seqFail.failure.seq, 1)
})

test('a fleet session rejection is reported as a frame failure, not a silent success', async () => {
  const report = await runBenchmark({ config, frames: 3 }, {
    async openFleet() {
      return {
        async step({ seq }) {
          if (seq === 2) throw new Error('peer lost')
          return fleetFrame(seq)
        },
        painted() {},
        async close() {}
      }
    },
    openReference: fakeReference()
  })
  assert.equal(report.failure.stage, 'frame')
  assert.equal(report.failure.seq, 2)
  assert.equal(report.failure.message, 'peer lost')
  assert.equal(report.verification, null)
})

test('a reference that cannot be opened is reported during verification, not as a match', async () => {
  const fleet = fakeFleet()
  const report = await runBenchmark({ config, frames: 2 }, {
    openFleet: fleet.openFleet,
    async openReference() { throw new Error('engine missing') }
  })
  assert.equal(report.failure.stage, 'verification')
  assert.equal(report.failure.message, 'engine missing')
  assert.equal(report.verification, null)
})

test('an ACK failure is recorded as a failure stage', async () => {
  const report = await runBenchmark({ config, frames: 2 }, {
    async openFleet() {
      return {
        async step({ seq }) { return fleetFrame(seq) },
        painted() { throw new Error('policy rejected ack') },
        async close() {}
      }
    },
    openReference: fakeReference()
  })
  assert.equal(report.failure.stage, 'ack')
  assert.equal(report.failure.seq, 1)
})

test('paced replay pipelines on the scheduled cadence and counts a late out-of-order completion as a miss', async () => {
  let time = 0
  let finishFirst
  const issued = []
  const fleet = fakeFleet({
    frameFor: () => fleetFrame(1)
  })
  const report = await runBenchmark({ config, frames: 5, paced: true }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openFleet() {
      return {
        step({ seq }) {
          issued.push([seq, time])
          // No frame 1 until command 5 is issued; this is valid but late.
          if (seq === 1) return new Promise(resolve => { finishFirst = resolve })
          if (seq === 5) finishFirst(fleetFrame(1))
          return Promise.resolve(fleetFrame(seq))
        },
        painted() {},
        async close() {}
      }
    },
    openReference: fakeReference()
  })
  void fleet
  assert.deepEqual(issued, [1, 2, 3, 4, 5].map(seq => [seq, seq * (1000 / 35)]))
  assert.equal(report.failure, null)
  assert.equal(report.measurement.peakInFlight > 1, true)
  assert.equal(report.measurement.pacing.deadlineMisses, 1)
  assert.equal(report.measurement.pacing.lateCompletions, 1)
  assert.equal(report.measurement.pacing.onTimeFrames, 4)
  assert.equal(report.acceptedFrames.find(r => r.seq === 1).deadlineMet, false)
  assert.equal(report.verification.matches, true, 'late delivery must still be byte-exact')
})

test('a wider soft deadline turns the same late completion into an on-time frame', async () => {
  let time = 0
  let finishFirst
  const report = await runBenchmark({ config, frames: 5, paced: true, deadlineMs: 200 }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openFleet() {
      return {
        step({ seq }) {
          if (seq === 1) return new Promise(resolve => { finishFirst = resolve })
          if (seq === 5) finishFirst(fleetFrame(1))
          return Promise.resolve(fleetFrame(seq))
        },
        painted() {},
        async close() {}
      }
    },
    openReference: fakeReference()
  })
  assert.equal(report.measurement.pacing.deadlineMisses, 0)
  assert.equal(report.measurement.pacing.onTimeFrames, 5)
})

test('paced pipeline stops before overflowing the fixed window rather than skipping a command', async () => {
  let time = 0
  const issued = []
  const pending = []
  const report = await runBenchmark({ config, frames: 24, paced: true }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openFleet() {
      return {
        step({ seq }) {
          issued.push(seq)
          return new Promise((_, reject) => pending.push(reject))
        },
        painted() {},
        async close() { for (const reject of pending) reject(new Error('closed')) }
      }
    },
    openReference: fakeReference()
  })
  assert.deepEqual(issued, Array.from({ length: 16 }, (_, i) => i + 1))
  assert.equal(report.failure.stage, 'window')
  assert.equal(report.failure.seq, 17)
  assert.equal(report.measurement.maxInFlight, 16)
  assert.equal(report.measurement.peakInFlight, 16)
  assert.equal(report.measurement.pacing.expiredIncomplete, 13)
  assert.equal(report.measurement.pacing.abortedBeforeDeadline, 3)
  assert.equal(report.verification, null)
})

test('an open failure from the fleet session is surfaced to the caller', async () => {
  await assert.rejects(runBenchmark({ config, frames: 2 }, {
    async openFleet() { throw new Error('no bootstrap') },
    openReference: fakeReference()
  }), /no bootstrap/)
})

test('invalid options and configs are rejected before opening a fleet session', async () => {
  const deps = {
    openFleet() { assert.fail('should not open') },
    openReference() { assert.fail('should not open reference') }
  }
  await assert.rejects(runBenchmark({ config, frames: 0 }, deps), /--frames/)
  await assert.rejects(runBenchmark({ config, frames: 1025 }, deps), /--frames/)
  await assert.rejects(runBenchmark({ config, frames: 2, deadlineMs: 0 }, deps), /--deadline-ms/)
  await assert.rejects(runBenchmark({ config: { ...config, strategy: 'bogus' }, frames: 2 }, deps), /strategy/)
  await assert.rejects(runBenchmark({ config: { ...config, candidates: [] }, frames: 2 }, deps), /candidates/)
  await assert.rejects(runBenchmark({ config: undefined, frames: 2 }, deps), /JSON object/)
})

test('validateBenchConfig accepts every supported strategy and rejects duplicate ids', () => {
  for (const strategy of ['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive']) {
    assert.equal(validateBenchConfig({ strategy, candidates: [{ id: 'a' }] }).strategy, strategy)
  }
  assert.throws(() => validateBenchConfig({ strategy: 'split', candidates: [{ id: 'a' }, { id: 'a' }] }), /duplicate/)
  assert.throws(() => validateBenchConfig({ strategy: 'split', candidates: Array.from({ length: 65 }, (_, i) => ({ id: `p${i}` })) }), /at most 64/)
})

test('paced summary reports the configured soft deadline and tick rate', async () => {
  let time = 0
  const report = await runBenchmark({ config, frames: 3, paced: true, deadlineMs: 150 }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openFleet() {
      return {
        step: async ({ seq }) => fleetFrame(seq),
        painted() {},
        async close() {}
      }
    },
    openReference: fakeReference()
  })
  assert.equal(report.tickHz, 35)
  assert.equal(report.deadlineMs, 150)
  assert.equal(report.measurement.pacing.deadlineFromScheduledIssueMs, 150)
  assert.equal(report.measurement.pacing.deadlineMisses, 0)
})

test('CLI --help prints the documented usage and exits successfully', () => {
  const result = spawnSync(process.execPath, [BENCH, '--help'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Usage: node fleet\/bench\.mjs --config PATH/)
  assert.match(result.stdout, /--paced/)
  assert.match(result.stdout, /--deadline-ms N/)
  assert.match(result.stdout, /DHT_BOOTSTRAP/)
  assert.match(result.stdout, /NOT proof of browser paint/)
})

test('CLI without --config fails with usage on stderr', () => {
  const result = spawnSync(process.execPath, [BENCH, '--frames', '3'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--config is required/)
  assert.match(result.stderr, /Usage:/)
})

test('CLI rejects unknown flags and non-integer frame counts before touching the network', () => {
  const unknown = spawnSync(process.execPath, [BENCH, '--config', '/nope.json', '--bogus'], { encoding: 'utf8' })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /unexpected argument: --bogus/)
  const nonInt = spawnSync(process.execPath, [BENCH, '--config', '/nope.json', '--frames', 'x'], { encoding: 'utf8' })
  assert.equal(nonInt.status, 1)
  assert.match(nonInt.stderr, /--frames needs an integer/)
})
