import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { scriptCommand } from '../session/bench.mjs'

// Multi-strategy fleet benchmark. It replays the deterministic command log from
// session/bench.mjs through an opened fleet session, then verifies every
// completed frame byte-for-byte against a fresh local full engine.
//
// Clocks: all measurements use the monotonic performance.now() clock within one
// process. Output times are offsets from the run start, never wall-clock stamps,
// so no synchronized clocks between machines are assumed.
//
// Benchmark ACKs: the benchmark calls session.painted(seq, contributors) for each
// frame that completes structural validation. These ACKs are labeled
// `ack.kind: 'benchmark'` with `browserPaint: false`. They are NOT proof that a
// browser painted the frame.

export const WIDTH = 320
export const HEIGHT = 200
const PALETTE_BYTES = 256 * 3
const TIC_HZ = 35
const TIC_MS = 1000 / TIC_HZ
// Matches the app's 16 pending-tic admission bound; a hard overload stop, not a deadline.
const WINDOW = 16
const DEFAULT_DEADLINE_MS = 100
const MAX_DEADLINE_MS = 2000
const RESPONSE_TIMEOUT_MS = 2000 // Hard watchdog, distinct from the soft display deadline.
const DEFAULT_FRAMES = 140 // One full cycle of the scripted command log.
// Each accepted frame retains about 64.8 KB of pixels for exact verification.
const MAX_FRAMES = 1024
const MAX_CANDIDATES = 64
const STRATEGIES = new Set(['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive'])
const ACK = Object.freeze({ kind: 'benchmark', browserPaint: false })

const describe = error => error?.message ?? String(error)

export function validateBenchConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('config must be a JSON object')
  if (!STRATEGIES.has(config.strategy)) {
    throw new Error(`config.strategy must be one of ${[...STRATEGIES].join(', ')}`)
  }
  if (!Array.isArray(config.candidates) || config.candidates.length === 0 || config.candidates.length > MAX_CANDIDATES) {
    throw new Error(`config.candidates must be a non-empty array of at most ${MAX_CANDIDATES} entries`)
  }
  const ids = new Set()
  for (const candidate of config.candidates) {
    if (!candidate || typeof candidate.id !== 'string' || candidate.id.length === 0) {
      throw new Error('each candidate needs a non-empty string id')
    }
    if (ids.has(candidate.id)) throw new Error(`duplicate candidate id ${candidate.id}`)
    ids.add(candidate.id)
  }
  return config
}

// Only display metadata; keys and key file paths are never copied into reports.
function candidateSummary(config) {
  return config.candidates.map(({ id, label = null, location = null, slot = null }) => ({ id, label, location, slot }))
}

function validateOptions({ config, frames, deadlineMs }) {
  validateBenchConfig(config)
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES) {
    throw new Error(`--frames must be an integer from 1 to ${MAX_FRAMES}`)
  }
  if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS) {
    throw new Error(`--deadline-ms must be an integer from 1 to ${MAX_DEADLINE_MS}`)
  }
}

async function loadFleetSession() {
  try {
    return await import('./session.mjs')
  } catch (error) {
    throw new Error(`fleet/session.mjs is not available: ${describe(error)}`, { cause: error })
  }
}

// Fresh local full engine on the same binary/WAD, as in session/index.mjs local mode.
async function openEngineReference({ binary, wad }) {
  const { createEngine } = await import('../transport/engine.mjs')
  const peer = await createEngine({ role: 'full', binary, wad })
  if (peer?.role !== 'full' || typeof peer.step !== 'function' || typeof peer.close !== 'function') {
    throw new Error('expected a full reference peer')
  }
  return peer
}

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

// Returns a problem description for a structurally invalid fleet frame, else null.
function frameProblem(frame, seq) {
  if (frame?.seq !== seq) return `expected frame ${seq}, got ${frame?.seq}`
  if (!Buffer.isBuffer(frame.palette) || frame.palette.length !== PALETTE_BYTES) {
    return `frame ${seq}: expected ${PALETTE_BYTES} palette bytes`
  }
  if (!Buffer.isBuffer(frame.indices) || frame.indices.length !== WIDTH * HEIGHT) {
    return `frame ${seq}: expected ${WIDTH * HEIGHT} index bytes`
  }
  if (!Array.isArray(frame.timing?.contributors) || frame.timing.contributors.length === 0) {
    return `frame ${seq}: missing contributors`
  }
  return null
}

async function verify(rows, openReference, options) {
  const reference = await openReference(options)
  const actualHash = createHash('sha256')
  const referenceHash = createHash('sha256')
  let firstMismatch = null
  let mismatchedFrames = 0
  let comparedFrames = 0
  try {
    for (const row of rows) {
      const { seq } = row.command
      const expected = await watchdog(reference.step(row.command), seq)
      if (!row.frame) continue
      comparedFrames++
      actualHash.update(row.frame.palette).update(row.frame.indices)
      referenceHash.update(expected.palette).update(expected.indices)
      const paletteMatches = row.frame.palette.equals(expected.palette)
      const pixelsMatch = row.frame.indices.equals(expected.indices)
      row.verified = paletteMatches && pixelsMatch
      if (!row.verified) {
        mismatchedFrames++
        firstMismatch ??= { seq, source: row.frame.timing.source ?? null, paletteMatches, pixelsMatch }
      }
    }
  } finally {
    await reference.close()
  }
  return {
    matches: mismatchedFrames === 0, comparedFrames, mismatchedFrames, firstMismatch,
    sha256: actualHash.digest('hex'), referenceSha256: referenceHash.digest('hex'),
    hashOrder: 'palette then indices per frame, increasing seq'
  }
}

function acceptedRecord(row, start, paced, deadlineMs) {
  const { contributors, ...stats } = row.frame.timing
  return {
    seq: row.command.seq,
    source: row.frame.timing.source ?? null,
    issuedAtMs: row.issuedAt - start,
    completeAtMs: row.completeAt - start,
    latencyMs: row.completeAt - row.issuedAt,
    deadlineMet: paced ? row.completeAt <= row.scheduledAt + deadlineMs : null,
    verified: row.verified ?? null,
    contributors: contributors.map(({ id, slot, x0, x1, arrivedMs }) => ({ id, slot, x0, x1, arrivedMs })),
    stats,
    ack: { ...ACK, contributors: contributors.map(c => c.id) }
  }
}

export async function runBenchmark({
  config, configPath = null, frames = DEFAULT_FRAMES, paced = false,
  deadlineMs = DEFAULT_DEADLINE_MS, bootstrap, binary, wad
} = {}, deps = {}) {
  validateOptions({ config, frames, deadlineMs })
  const openFleet = deps.openFleet ?? (await loadFleetSession()).openFleet
  const openReference = deps.openReference ?? openEngineReference
  const now = deps.now ?? (() => performance.now())
  const sleep = deps.sleep ?? sleepMs
  // Generate the command log once, outside the measured interval, and replay
  // exactly these commands through the reference afterwards.
  const commands = Array.from({ length: frames }, (_, i) => scriptCommand(i + 1))
  const session = await openFleet({ config, configPath, bootstrap })
  const rows = []
  const inFlight = new Set()
  let peakInFlight = 0
  let failure = null
  let fleetStats = null
  const fail = (stage, error, seq) => { failure ??= { stage, seq: seq ?? null, message: describe(error) } }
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
      const issuedAt = now()
      const row = { command, issuedAt, scheduledAt, frame: null, completeAt: null, verified: null }
      rows.push(row)
      const task = watchdog(session.step(command), seq).then(frame => {
        if (!measuring) return
        const problem = frameProblem(frame, seq)
        if (problem) {
          fail('frame', new Error(problem), seq)
          return
        }
        row.completeAt = now()
        row.frame = frame
        // Benchmark-driven ACK: structural acceptance only, not browser paint.
        try {
          session.painted(seq, frame.timing.contributors.map(c => c.id))
        } catch (error) {
          fail('ack', error, seq)
        }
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
      fleetStats = typeof session.stats === 'function' ? session.stats() : null
    } catch (error) {
      fleetStats = { error: describe(error) }
    }
    try {
      await session.close()
    } catch (error) {
      fail('close', error)
    }
    // On abort, drain handlers outside the measured interval. The watchdog bounds this.
    await Promise.all(inFlight)
  }

  const complete = rows.filter(row => row.frame !== null)
  const timing = complete.map(row => row.frame.timing)
  const measuredMs = end - start
  let verification = null
  if (!failure) {
    try {
      verification = await verify(rows, openReference, { binary, wad })
    } catch (error) {
      fail('verification', error)
    }
  }
  const issueLateness = paced ? rows.map(row => Math.max(0, row.issuedAt - row.scheduledAt)) : []
  const onTime = paced ? complete.filter(row => row.completeAt <= row.scheduledAt + deadlineMs).length : null
  const expiredIncomplete = paced ? rows.filter(row => !row.frame && row.scheduledAt + deadlineMs <= end).length : null
  const sources = [...new Set(timing.map(value => value.source))]
  return {
    frames, paced, deadlineMs, tickHz: paced ? TIC_HZ : null,
    issuedFrames: rows.length, completedFrames: complete.length,
    acceptedFrames: complete.map(row => acceptedRecord(row, start, paced, deadlineMs)),
    measurement: {
      measuredMs,
      completedFramesPerSecond: measuredMs > 0 ? complete.length * 1000 / measuredMs : null,
      peakInFlight, maxInFlight: paced ? WINDOW : 1,
      responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      latencyMs: summary(complete.map(row => row.completeAt - row.issuedAt)),
      fleetElapsedMs: summary(timing.map(value => value.elapsedMs)),
      skewMs: summary(timing.flatMap(value => value.skewMs == null ? [] : [value.skewMs])),
      bySource: Object.fromEntries(sources.map(source => {
        const samples = timing.filter(value => value.source === source)
        return [source, {
          frames: samples.length,
          fleetElapsedMs: summary(samples.map(value => value.elapsedMs)),
          skewMs: summary(samples.flatMap(value => value.skewMs == null ? [] : [value.skewMs]))
        }]
      })),
      pacing: paced ? {
        hz: TIC_HZ, intervalMs: TIC_MS, deadlineFromScheduledIssueMs: deadlineMs,
        issueLatenessMs: summary(issueLateness), lateIssues: issueLateness.filter(ms => ms > 0).length,
        onTimeFrames: onTime, deadlineMisses: complete.length - onTime + expiredIncomplete,
        lateCompletions: complete.length - onTime,
        expiredIncomplete, abortedBeforeDeadline: rows.length - complete.length - expiredIncomplete
      } : null
    },
    verification,
    fleet: fleetStats,
    provenance: {
      tool: 'fleet/bench.mjs',
      commandLog: 'session/bench.mjs scriptCommand',
      firstSeq: 1, lastSeq: frames,
      reference: { role: 'full', engine: 'transport/engine.mjs createEngine', fresh: true, binary: binary ?? null, wad: wad ?? null },
      strategy: config.strategy,
      tileCount: config.tileCount ?? null,
      candidates: candidateSummary(config),
      configPath,
      ack: { ...ACK, note: 'benchmark-driven ACKs are not proof of browser paint' },
      clock: 'monotonic performance.now() offsets within one process; no cross-host clock sync'
    },
    failure
  }
}

const USAGE = `Usage: node fleet/bench.mjs --config PATH [--frames N] [--paced] [--deadline-ms N] [--output PATH]

Deterministic multi-strategy fleet benchmark. Replays the session/bench.mjs
command log through the fleet session and compares every completed frame
(palette and pixel bytes) with a fresh local full engine on the same binary.

Options:
  --config PATH       Fleet config JSON (required). Strategy and candidates come
                      from this file; keys are read by the fleet session only.
  --frames N          Number of commands, 1..${MAX_FRAMES} (default ${DEFAULT_FRAMES}).
  --paced             Issue at ${TIC_HZ} Hz with up to ${WINDOW} outstanding frames.
                      Without it, each frame is awaited before the next is issued.
  --deadline-ms N     Soft display deadline from scheduled issue, 1..${MAX_DEADLINE_MS}
                      (default ${DEFAULT_DEADLINE_MS}). Misses are reported, not fatal.
  --output PATH       Write the JSON report to PATH instead of stdout.
  --help              Show this help.

Environment:
  DHT_BOOTSTRAP       Private DHT bootstrap for the fleet session (required).
  DOOM_ENGINE         Engine binary for the local full reference.
  DOOM_WAD            WAD file for the local full reference.

Output: JSON with measurement, verification, fleet stats and per-frame accepted
records (contributors, stats, verified flag, and ack labeled benchmark with
browserPaint false). Benchmark ACKs are NOT proof of browser paint.
Exit status is 1 on failure or any verification mismatch.
`

function parseArgs(argv) {
  const flags = new Map([
    ['--config', 'config'], ['--frames', 'frames'], ['--paced', 'paced'],
    ['--deadline-ms', 'deadlineMs'], ['--output', 'output']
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
      if (flag === '--config' || flag === '--output') {
        opts[field] = value
      } else {
        if (!/^\d+$/.test(value)) throw new Error(`${flag} needs an integer`)
        opts[field] = Number(value)
      }
    }
  }
  return opts
}

async function main(argv) {
  if (argv.includes('--help')) {
    process.stdout.write(USAGE)
    return
  }
  const { config: configPath, output, ...options } = parseArgs(argv)
  if (!configPath) throw new Error('--config is required')
  let config
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read --config ${configPath}: ${describe(error)}`, { cause: error })
  }
  if (!process.env.DHT_BOOTSTRAP) throw new Error('DHT_BOOTSTRAP is required')
  const report = await runBenchmark({
    ...options, config, configPath: resolve(configPath),
    bootstrap: process.env.DHT_BOOTSTRAP,
    binary: process.env.DOOM_ENGINE, wad: process.env.DOOM_WAD
  })
  const json = JSON.stringify(report, null, 2) + '\n'
  if (output) await writeFile(output, json)
  else process.stdout.write(json)
  if (report.failure || !report.verification?.matches) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`${describe(error)}\n${USAGE}`)
    process.exitCode = 1
  }
}
