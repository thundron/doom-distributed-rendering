import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runBenchmark, scriptCommand } from './bench.mjs'

function frame(seq, source) {
  const split = source === 'split' || source === 'spare'
  return {
    seq, palette: Buffer.alloc(768, seq), indices: Buffer.alloc(64000, seq * 7),
    timing: { source, elapsedMs: 4, responseMs: split ? null : 3,
      leftMs: split ? 2 : null, rightMs: split ? 3 : null, skewMs: split ? 1 : null }
  }
}

for (const mode of ['local', 'full', 'split', 'recovery']) {
  test(`${mode} benchmark times the target then independently replays the exact same inputs`, async () => {
    const inputs = [[], []]
    const events = []
    let opened = 0
    const report = await runBenchmark({ frames: 4, mode, switchAt: mode === 'recovery' ? 3 : undefined }, {
      async openSession(options) {
        const index = opened++
        events.push(`open:${options.mode}`)
        const label = options.mode === 'recovery' ? 'split' : options.mode
        let source = label
        return {
          async step(command) {
            inputs[index].push(command)
            return frame(command.seq, source)
          },
          useSpare() { source = 'spare' },
          async close() { events.push(`close:${options.mode}`) }
        }
      }
    })
    assert.deepEqual(events, [`open:${mode}`, `close:${mode}`, 'open:local', 'close:local'])
    assert.deepEqual(inputs[0], Array.from({ length: 4 }, (_, i) => scriptCommand(i + 1)))
    assert.deepEqual(inputs[0], inputs[1])
    assert.equal(report.failure, null)
    assert.equal(report.completedFrames, 4)
    assert.equal(report.measurement.peakInFlight, 1)
    assert.equal(report.verification.comparedFrames, 4)
    assert.equal(report.verification.matches, true)
    assert.equal(report.verification.sha256, report.verification.referenceSha256)
    if (mode === 'recovery') {
      assert.equal(report.switchedAt, 3)
      assert.equal(report.measurement.bySource.split.frames, 2)
      assert.equal(report.measurement.bySource.spare.frames, 2)
    }
  })
}

for (const changed of ['palette', 'indices']) {
  test(`detects ${changed} divergence from local, even on a valid-size frame`, async () => {
    const report = await runBenchmark({ frames: 3, mode: 'split' }, {
      async openSession({ mode }) {
        return {
          async step({ seq }) {
            const f = frame(seq, mode)
            if (mode === 'split' && seq === 2) f[changed][0] ^= 1
            return f
          },
          async close() {}
        }
      }
    })
    assert.equal(report.failure, null)
    assert.equal(report.verification.matches, false)
    assert.equal(report.verification.mismatchedFrames, 1)
    assert.equal(report.verification.comparedFrames, 3)
    assert.deepEqual(report.verification.firstMismatch, {
      seq: 2, source: 'split', paletteMatches: changed !== 'palette', pixelsMatch: changed !== 'indices'
    })
    assert.notEqual(report.verification.sha256, report.verification.referenceSha256)
  })
}

test('paced replay pipelines on the scheduled cadence and reports a late out-of-order completion', async () => {
  let time = 0
  let finishFirst
  const issued = []
  const report = await runBenchmark({ frames: 5, mode: 'full', paced: true }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openSession({ mode }) {
      return {
        step({ seq }) {
          if (mode === 'full') {
            issued.push([seq, time])
            // No frame 1 response until command 5 is issued. Waiting on every
            // response would stall, not record this valid but late frame.
            if (seq === 1) return new Promise(resolve => { finishFirst = resolve })
            if (seq === 5) finishFirst(frame(1, 'full'))
          }
          return Promise.resolve(frame(seq, mode))
        },
        async close() {}
      }
    }
  })
  assert.deepEqual(issued, [1, 2, 3, 4, 5].map(seq => [seq, seq * (1000 / 35)]))
  assert.equal(report.measurement.peakInFlight > 1, true)
  assert.equal(report.measurement.pacing.deadlineMisses, 1)
  assert.equal(report.measurement.pacing.lateCompletions, 1)
  assert.equal(report.measurement.pacing.onTimeFrames, 4)
  assert.equal(report.completedFrames, 5)
  assert.equal(report.verification.matches, true)
})

test('paced replay stops before overflowing the fixed window rather than skipping a command', async () => {
  let time = 0
  const issued = []
  const pending = []
  const report = await runBenchmark({ frames: 24, mode: 'split', paced: true }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openSession({ mode }) {
      assert.equal(mode, 'split', 'do not verify an incomplete run')
      return {
        step({ seq }) {
          issued.push(seq)
          return new Promise((_, reject) => pending.push(reject))
        },
        async close() { for (const reject of pending) reject(new Error('closed')) }
      }
    }
  })
  assert.deepEqual(issued, Array.from({ length: 16 }, (_, i) => i + 1))
  assert.equal(report.failure.stage, 'window')
  assert.equal(report.failure.seq, 17)
  assert.equal(report.measurement.maxInFlight, 16)
  assert.equal(report.measurement.peakInFlight, 16)
  assert.equal(report.measurement.pacing.deadlineMisses, 13)
  assert.equal(report.measurement.pacing.expiredIncomplete, 13)
  assert.equal(report.measurement.pacing.abortedBeforeDeadline, 3)
  assert.equal(report.verification, null)
})

test('an unavailable cutover aborts at the requested sequence, without silent fallback or retiming', async () => {
  const issued = []
  const report = await runBenchmark({ frames: 4, mode: 'recovery', switchAt: 2 }, {
    async openSession() {
      return {
        async step({ seq }) { issued.push(seq); return frame(seq, 'split') },
        useSpare() { throw new Error('not ready') },
        async close() {}
      }
    }
  })
  assert.deepEqual(issued, [1])
  assert.equal(report.switchedAt, null)
  assert.deepEqual(report.failure, { stage: 'switch', message: 'not ready', seq: 2 })
})

test('invalid frame counts and cutover requests are rejected before opening a peer', async () => {
  const deps = { openSession() { assert.fail('should not open') } }
  await assert.rejects(runBenchmark({ frames: 0 }, deps), /--frames/)
  await assert.rejects(runBenchmark({ mode: 'split', frames: 10, switchAt: 3 }, deps), /--switch-at/)
  await assert.rejects(runBenchmark({ mode: 'recovery', frames: 10, switchAt: 1 }, deps), /--switch-at/)
})

test('paced long-latency replay (~143 ms) completes in order inside the window and counts real misses', async () => {
  let time = 0
  const issued = []
  const waiting = new Map()
  const report = await runBenchmark({ frames: 20, mode: 'split', paced: true }, {
    now: () => time,
    sleep: async duration => { time += duration },
    async openSession({ mode }) {
      return {
        step({ seq }) {
          if (mode !== 'split') return Promise.resolve(frame(seq, mode))
          issued.push(seq)
          const p = new Promise(resolve => waiting.set(seq, () => resolve(frame(seq, 'split'))))
          // Each response arrives five tics later; the tail drains at the end.
          const ready = seq === 20 ? [...waiting.keys()] : [seq - 5]
          for (const k of ready) { waiting.get(k)?.(); waiting.delete(k) }
          return p
        },
        async close() {}
      }
    }
  })
  assert.deepEqual(issued, Array.from({ length: 20 }, (_, i) => i + 1))
  assert.equal(report.failure, null)
  assert.equal(report.completedFrames, 20)
  assert.ok(report.measurement.peakInFlight > 5 && report.measurement.peakInFlight < 16)
  assert.equal(report.measurement.pacing.deadlineMisses, 16)
  assert.equal(report.measurement.pacing.lateCompletions, 16)
  assert.equal(report.measurement.pacing.onTimeFrames, 4)
  assert.equal(report.measurement.pacing.expiredIncomplete, 0)
  assert.equal(report.verification.matches, true)
})
