import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { openSession } from './index.mjs'

const TIC_MS = 1000 / 35
// Matches the app's 16 pending-tic admission bound; a hard overload stop, not a deadline.
const WINDOW = 16
const DEADLINE_MS = 100
const RESPONSE_TIMEOUT_MS = 2000 // Hard watchdog, distinct from the soft display deadline.
const MAX_FRAMES = 4096 // Bound retained frames; hashing never runs during measurement.
const MODES = new Set(['local', 'full', 'split', 'recovery'])

export function scriptCommand(seq) {
  const phase = (seq - 1) % 140
  return Object.freeze({
    seq,
    forward: phase < 86 ? 28 : phase < 110 ? -12 : 0,
    side: phase >= 110 ? 24 : 0,
    turn: phase < 32 ? 0 : phase < 80 ? 384 : -192,
    buttons: (phase >= 36 && phase < 64 ? 1 : 0) | (phase === 22 ? 2 : 0)
  })
}

const describe = error => error?.message ?? String(error)

function watchdog(promise, seq) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`frame ${seq} exceeded ${RESPONSE_TIMEOUT_MS} ms response timeout`)), RESPONSE_TIMEOUT_MS)
  })]).finally(() => clearTimeout(timer))
}

async function waitUntil(target, now, sleep) {
  let remaining
  while ((remaining = target - now()) > 0) await sleep(remaining)
}

function summary(values) {
  if (values.length === 0) return null
  const sorted = values.slice().sort((a, b) => a - b)
  const quantile = p => sorted[Math.ceil(sorted.length * p) - 1]
  return {
    count: sorted.length, min: sorted[0],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50: quantile(0.50), p95: quantile(0.95), p99: quantile(0.99), max: sorted.at(-1)
  }
}

async function verify(rows, open, options) {
  const reference = await open({ ...options, mode: 'local' })
  const actualHash = createHash('sha256')
  const referenceHash = createHash('sha256')
  let firstMismatch = null
  let mismatchedFrames = 0
  try {
    for (const { command, frame } of rows) {
      const expected = await watchdog(reference.step(command), command.seq)
      actualHash.update(frame.palette).update(frame.indices)
      referenceHash.update(expected.palette).update(expected.indices)
      const paletteMatches = frame.palette.equals(expected.palette)
      const pixelsMatch = frame.indices.equals(expected.indices)
      if (!paletteMatches || !pixelsMatch) {
        mismatchedFrames++
        firstMismatch ??= { seq: command.seq, source: frame.timing.source, paletteMatches, pixelsMatch }
      }
    }
  } finally {
    await reference.close()
  }
  return {
    matches: mismatchedFrames === 0, comparedFrames: rows.length, mismatchedFrames,
    firstMismatch, sha256: actualHash.digest('hex'), referenceSha256: referenceHash.digest('hex'),
    hashOrder: 'palette then indices per frame, increasing seq'
  }
}

function validateOptions({ mode, frames, switchAt }) {
  if (!MODES.has(mode)) throw new Error(`invalid MODE ${mode}; expected local, full, split or recovery`)
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES) {
    throw new Error(`--frames must be an integer from 1 to ${MAX_FRAMES}`)
  }
  if (switchAt !== undefined && (mode !== 'recovery' || !Number.isInteger(switchAt) || switchAt < 2 || switchAt > frames)) {
    throw new Error('--switch-at requires recovery mode and a frame number from 2 through --frames')
  }
}

export async function runBenchmark({ frames, paced = false, switchAt, mode = process.env.MODE ?? 'local', ...options }, deps = {}) {
  validateOptions({ mode, frames, switchAt })
  const open = deps.openSession ?? openSession
  const now = deps.now ?? (() => performance.now())
  const sleep = deps.sleep ?? sleepMs
  // Generate inputs once outside the measured interval and replay exactly these
  // commands on a new local full renderer after timing the target.
  const commands = Array.from({ length: frames }, (_, i) => scriptCommand(i + 1))
  const session = await open({ ...options, mode })
  const rows = []
  const inFlight = new Set()
  let peakInFlight = 0
  let failure = null
  let switchedAt = null
  const fail = (stage, error, seq) => { failure ??= { stage, seq, message: describe(error) } }
  const start = now()
  let end
  let measuring = true

  try {
    for (const command of commands) {
      const { seq } = command
      const scheduledAt = paced ? start + seq * TIC_MS : null
      if (paced) await waitUntil(scheduledAt, now, sleep)
      if (failure) break
      if (inFlight.size >= WINDOW) {
        // Do not skip input or turn a paced run into a serial RTT loop.
        fail('window', new Error(`paced pipeline exceeded ${WINDOW} outstanding frames; stopped before command ${seq}`), seq)
        break
      }
      if (seq === switchAt) {
        try {
          session.useSpare()
          switchedAt = seq
        } catch (error) {
          fail('switch', error, seq)
          break
        }
      }
      const issuedAt = now()
      const row = { command, issuedAt, scheduledAt, frame: null, completeAt: null }
      rows.push(row)
      const task = watchdog(session.step(command), seq).then(frame => {
        if (!measuring) return
        row.completeAt = now()
        row.frame = frame
      }, error => {
        fail('frame', error, seq)
      }).finally(() => inFlight.delete(task))
      inFlight.add(task)
      peakInFlight = Math.max(peakInFlight, inFlight.size)
      if (!paced) await task
    }
    if (!failure) await Promise.all(inFlight)
  } catch (error) {
    fail('issue', error, rows.at(-1)?.command.seq)
  } finally {
    measuring = false
    end = now()
    try {
      await session.close()
    } catch (error) {
      fail('close', error)
    }
    // On abort, drain handlers outside the measured interval. The watchdog
    // bounds this even if a broken peer does not reject promptly on close.
    await Promise.all(inFlight)
  }

  const complete = rows.filter(row => row.frame !== null)
  const timing = complete.map(row => row.frame.timing)
  const sources = [...new Set(timing.map(value => value.source))]
  const measuredMs = end - start
  let verification = null
  if (!failure) {
    try {
      verification = await verify(rows, open, options)
    } catch (error) {
      fail('verification', error)
    }
  }
  const issueLateness = paced ? rows.map(row => Math.max(0, row.issuedAt - row.scheduledAt)) : []
  const onTime = paced ? complete.filter(row => row.completeAt <= row.scheduledAt + DEADLINE_MS).length : null
  const expiredIncomplete = paced ? rows.filter(row => !row.frame && row.scheduledAt + DEADLINE_MS <= end).length : null
  return {
    mode, frames, paced, switchAt: switchAt ?? null, switchedAt,
    issuedFrames: rows.length, completedFrames: complete.length,
    measurement: {
      measuredMs,
      completedFramesPerSecond: measuredMs > 0 ? complete.length * 1000 / measuredMs : null,
      peakInFlight, maxInFlight: paced ? WINDOW : 1,
      responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      latencyMs: summary(timing.map(value => value.elapsedMs)),
      skewMs: summary(timing.flatMap(value => value.skewMs == null ? [] : [value.skewMs])),
      // Application command-to-response timings, not RTT/one-way link probes.
      bySource: Object.fromEntries(sources.map(source => {
        const samples = timing.filter(value => value.source === source)
        return [source, {
          frames: samples.length,
          latencyMs: summary(samples.map(value => value.elapsedMs)),
          responseMs: summary(samples.flatMap(value => value.responseMs == null ? [] : [value.responseMs])),
          leftResponseMs: summary(samples.flatMap(value => value.leftMs == null ? [] : [value.leftMs])),
          rightResponseMs: summary(samples.flatMap(value => value.rightMs == null ? [] : [value.rightMs])),
          skewMs: summary(samples.flatMap(value => value.skewMs == null ? [] : [value.skewMs]))
        }]
      })),
      pacing: paced ? {
        hz: 35, intervalMs: TIC_MS, deadlineFromScheduledIssueMs: DEADLINE_MS,
        issueLatenessMs: summary(issueLateness), lateIssues: issueLateness.filter(ms => ms > 0).length,
        onTimeFrames: onTime, deadlineMisses: complete.length - onTime + expiredIncomplete,
        lateCompletions: complete.length - onTime,
        expiredIncomplete, abortedBeforeDeadline: rows.length - complete.length - expiredIncomplete
      } : null
    },
    verification, failure
  }
}

function parseArgs(argv) {
  const flags = new Map([
    ['--frames', 'frames'], ['--paced', 'paced'], ['--switch-at', 'switchAt'], ['--output', 'output']
  ])
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const field = flags.get(flag)
    if (!field || field in opts) throw new Error(`unexpected argument: ${flag}`)
    if (flag === '--paced') {
      opts[field] = true
    } else {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`)
      if (flag !== '--output' && !/^\d+$/.test(value)) throw new Error(`${flag} needs an integer`)
      opts[field] = flag === '--output' ? value : Number(value)
    }
  }
  return opts
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const usage = 'Usage: node session/bench.mjs --frames N [--paced] [--switch-at N] [--output path]'
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(usage)
  } else {
    try {
      const { output, ...options } = parseArgs(process.argv.slice(2))
      const report = await runBenchmark(options)
      const json = JSON.stringify(report, null, 2) + '\n'
      if (output) await writeFile(output, json)
      else process.stdout.write(json)
      if (report.failure || !report.verification?.matches) process.exitCode = 1
    } catch (error) {
      console.error(`${describe(error)}\n${usage}`)
      process.exitCode = 1
    }
  }
}
