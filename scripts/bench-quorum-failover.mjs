#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// Reproducible failover benchmark for the 3-voter epoch-fenced input log.
// Each rep: 3 real voter processes, controller #1 (60 tics), SIGKILL of the
// controller process group + voter 0, controller #2 takeover at epoch 2, and
// a SHA-256 check of every frame against an uninterrupted local engine.
// Output is sanitized JSON: no paths, addresses, or secrets.
//
// Usage: node scripts/bench-quorum-failover.mjs [--reps N] [--frames N] [--kill-at N] [--output PATH]
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createEngine } from '../transport/engine.mjs'
import { scriptCommand } from '../session/bench.mjs'
import { createQuorumClient, encodeTicPayload } from '../session/quorum.mjs'
import { scriptCommandMulti } from '../session/quorum-controller.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CONTROLLER = resolve(ROOT, 'session/quorum-controller.mjs')
const VOTER = resolve(ROOT, 'session/quorum.mjs')
const BINARY = resolve(ROOT, 'build/doom-worker')
const WAD = resolve(ROOT, 'build/freedoom1.wad')
const VOTERS = 3
const DEADLINE_MS = 100 // Completion deadline measured from each scheduled 35 Hz tick.
const USAGE = 'Usage: node scripts/bench-quorum-failover.mjs [--reps N] [--frames N] [--kill-at N] [--output PATH]'

const children = []
const tempDirs = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const describe = (err) => err?.message ?? String(err)

function parseArgs(argv) {
  const opts = { reps: 5, frames: 120, killAt: 60, output: null }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const value = argv[++i]
    if (value === undefined) throw new Error(`${flag} needs a value`)
    if (flag === '--output') { opts.output = value; continue }
    if (!/^\d+$/.test(value)) throw new Error(`${flag} needs an integer`)
    if (flag === '--reps') opts.reps = Number(value)
    else if (flag === '--frames') opts.frames = Number(value)
    else if (flag === '--kill-at') opts.killAt = Number(value)
    else throw new Error(`unexpected argument: ${flag}`)
  }
  if (opts.reps < 1 || opts.reps > 100) throw new Error('--reps must be 1..100')
  if (opts.killAt < 1 || opts.frames <= opts.killAt || opts.frames > 4096) {
    throw new Error('need 1 <= --kill-at < --frames <= 4096')
  }
  return opts
}

// Timestamps each parsed JSON line on arrival in the parent's clock.
function jsonLines(child, label) {
  const lines = []
  const at = []
  let buf = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line) continue
      const arrived = performance.now()
      lines.push(JSON.parse(line))
      at.push(arrived)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  return {
    lines,
    at,
    async until(predicate, ms) {
      const deadline = Date.now() + ms
      for (;;) {
        const index = lines.findIndex(predicate)
        if (index >= 0) return { line: lines[index], at: at[index] }
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`${label} exited early; stderr tail: ${stderr}`)
        }
        if (Date.now() > deadline) throw new Error(`${label} timed out; stderr tail: ${stderr}`)
        await sleep(10)
      }
    },
  }
}

function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((r) => child.once('exit', r))
}

async function startVoters(dir) {
  const pool = []
  for (const id of ['v0', 'v1', 'v2']) {
    const child = spawn(process.execPath, [VOTER, '--port', '0', '--db', join(dir, `${id}.db`), '--voter-id', id],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    const sink = jsonLines(child, `voter ${id}`)
    const ready = await sink.until((l) => l.ready === true, 15000)
    pool.push({ child, endpoint: ready.line.endpoint })
  }
  return pool
}

function sha256Frame(frame) {
  return createHash('sha256').update(frame.palette).update(frame.indices).digest('hex')
}

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * p) - 1]
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function payloadBytes(log, upTo) {
  return log.tics.filter((t) => t.seq <= upTo).reduce((sum, t) => sum + t.payload.length, 0)
}

async function readLog(endpoints, sid) {
  const client = createQuorumClient({ endpoints, timeoutMs: 5000 })
  try {
    const snap = await client.read(sid)
    return { session: snap.session, closures: snap.closures, tics: snap.tics.map((t) => ({ seq: t.seq, payload: Buffer.from(t.payloadHex, 'hex') })) }
  } finally {
    client.close()
  }
}

async function referenceHashes(frames) {
  const engine = await createEngine({ role: 'full', players: 1, binary: BINARY, wad: WAD })
  const out = []
  try {
    for (let seq = 1; seq <= frames; seq++) out.push(sha256Frame(await engine.step(scriptCommand(seq))))
  } finally {
    await engine.close()
  }
  return out
}

function spawnController(endpoints, args) {
  const child = spawn(process.execPath, [CONTROLLER, '--endpoints', endpoints.join(','), ...args, '--binary', BINARY, '--wad', WAD],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  children.push(child)
  return child
}

async function runRep(rep, opts, expected) {
  const dir = await mkdtemp(join(tmpdir(), 'quorum-bench-'))
  tempDirs.push(dir)
  const pool = await startVoters(dir)
  const endpoints = pool.map((p) => p.endpoint)
  const sid = `bench-${process.pid}-${rep}`

  try {
    // Controller #1: paced, commits every tic, then parks its worker until SIGKILL.
    const ctl1 = spawnController(endpoints, ['--session', sid, '--owner', 'controller-1', '--to', String(opts.killAt), '--paced', '--hold'])
    const sink1 = jsonLines(ctl1, 'controller 1')
    await sink1.until((l) => l.ready === true, 30000)
    await sink1.until((l) => l.done === true, 120000)
    const frames1 = sink1.lines.filter((l) => Number.isInteger(l.seq))
    const logAt60 = await readLog(endpoints, sid)
    const bytesAt60 = payloadBytes(logAt60, opts.killAt)

    const killedAt = performance.now()
    process.kill(-ctl1.pid, 'SIGKILL')
    pool[0].child.kill('SIGKILL')
    await Promise.all([exited(ctl1), exited(pool[0].child)])

    // Controller #2 takes over at epoch 2 with ALL 3 configured endpoints
    // (including dead Voter #0) and renders the remaining tics at 35 Hz.
    const resumeSpawnAt = performance.now()
    const ctl2 = spawnController(endpoints, ['--session', sid, '--owner', 'controller-2', '--to', String(opts.frames), '--resume', '--paced'])
    const sink2 = jsonLines(ctl2, 'controller 2')
    const ready2 = await sink2.until((l) => l.ready === true, 60000)
    const first = await sink2.until((l) => l.seq === opts.killAt + 1, 120000)
    await sink2.until((l) => l.done === true, 120000)
    await exited(ctl2)
    const frames2 = sink2.lines.filter((l) => Number.isInteger(l.seq))
    const frames = [...frames1, ...frames2]
    if (ready2.line.epoch !== 2) throw new Error(`controller 2 epoch ${ready2.line.epoch}, expected 2`)
    if (frames.length !== opts.frames) throw new Error(`rendered ${frames.length} frames, expected ${opts.frames}`)

    const matches = frames.every((f) => f.sha256 === expected[f.seq - 1])
    const logAt120 = await readLog(endpoints, sid)
    const contiguous = logAt120.tics.every((t, i) => t.seq === i + 1) && logAt120.tics.length === opts.frames
    if (!contiguous) throw new Error('committed log is not contiguous 1..N after failover')
    const lateMs = frames.map((f) => f.lateMs)
    const steadyStateOnTime = lateMs.filter((ms) => ms <= DEADLINE_MS).length

    const stale = createQuorumClient({ endpoints, timeoutMs: 2000 })
    let staleRejected = false
    try {
      await stale.commitTic(sid, 1, opts.frames + 1, encodeTicPayload(scriptCommand(opts.frames + 1)))
    } catch (err) {
      staleRejected = err?.name === 'StaleEpochError'
    } finally {
      stale.close()
    }

    const commits = frames.map((f) => f.timing.commitMs)
    const totals = frames.map((f) => f.timing.totalMs)
    return {
      rep,
      commit_p50_ms: percentile(commits, 0.5),
      commit_p95_ms: percentile(commits, 0.95),
      frame_p50_ms: percentile(totals, 0.5),
      frame_p95_ms: percentile(totals, 0.95),
      fence_ms: ready2.line.recoveryStats.fenceMs,
      engine_start_ms: ready2.line.recoveryStats.engineStartMs,
      replay_write_60_ms: ready2.line.recoveryStats.replayMs,
      replay_60_plus_frame61_ms: frames2[0].timing.renderMs,
      first_resumed_frame_ms: first.at - resumeSpawnAt,
      total_recovery_ms: first.at - killedAt,
      steady_state_on_time_frames: steadyStateOnTime,
      steady_state_deadline_misses: frames.length - steadyStateOnTime,
      all_120_sha256_match: matches,
      log_bytes_at_60: bytesAt60,
      log_bytes_at_120: payloadBytes(logAt120, opts.frames),
      stale_epoch_rejected: staleRejected,
    }
  } finally {
    for (const p of pool) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
}

async function runFourPlayer(tics) {
  const dir = await mkdtemp(join(tmpdir(), 'quorum-bench4-'))
  tempDirs.push(dir)
  const pool = await startVoters(dir)
  const endpoints = pool.map((p) => p.endpoint)
  const sid = `bench4-${process.pid}`
  try {
    const ctl1 = spawnController(endpoints, ['--session', sid, '--owner', 'controller-1', '--to', String(tics), '--players', '4'])
    const sink1 = jsonLines(ctl1, 'four-player controller')
    const start = await sink1.until((l) => l.ready === true, 30000)
    const done = await sink1.until((l) => l.done === true, 240000)
    await exited(ctl1)
    const frames = sink1.lines.filter((l) => Number.isInteger(l.seq))
    const elapsedMs = done.at - start.at
    const commits = frames.map((f) => f.timing.commitMs)

    // Resume the 4P log with no new tics: exercises the MSIM replay path for all 26 B entries.
    const ctl2 = spawnController(endpoints, ['--session', sid, '--owner', 'controller-2', '--to', String(tics), '--players', '4', '--resume'])
    const sink2 = jsonLines(ctl2, 'four-player resume')
    const ready2 = await sink2.until((l) => l.ready === true, 60000)
    await sink2.until((l) => l.done === true, 120000)
    await exited(ctl2)

    const log = await readLog(endpoints, sid)
    return {
      players: 4,
      tics,
      payload_bytes: encodeTicPayload(scriptCommandMulti(1, 4)).length,
      log_bytes_at_120: payloadBytes(log, tics),
      commit_p50_ms: percentile(commits, 0.5),
      commit_p95_ms: percentile(commits, 0.95),
      tics_per_second: frames.length * 1000 / elapsedMs,
      resume_epoch: ready2.line.epoch,
      resume_replayed_tics: ready2.line.recoveryStats.replayedTics,
      resume_replayed_bytes: ready2.line.recoveryStats.replayedBytes,
    }
  } finally {
    for (const p of pool) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
}

const MEDIAN_FIELDS = [
  'commit_p50_ms', 'commit_p95_ms', 'frame_p50_ms', 'frame_p95_ms',
  'fence_ms', 'engine_start_ms', 'replay_write_60_ms', 'replay_60_plus_frame61_ms',
  'first_resumed_frame_ms', 'total_recovery_ms',
  'steady_state_on_time_frames', 'steady_state_deadline_misses',
  'log_bytes_at_60', 'log_bytes_at_120',
]

export async function runBenchmark(opts) {
  const expected = await referenceHashes(opts.frames)
  const reps = []
  for (let rep = 1; rep <= opts.reps; rep++) reps.push(await runRep(rep, opts, expected))
  const medians = Object.fromEntries(MEDIAN_FIELDS.map((k) => [k, median(reps.map((r) => r[k]))]))
  const four = await runFourPlayer(opts.frames)
  return {
    benchmark: 'quorum-failover',
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    voters: VOTERS,
    quorum: Math.floor(VOTERS / 2) + 1,
    frames: opts.frames,
    kill_at: opts.killAt,
    reps: opts.reps,
    deadline_ms: DEADLINE_MS,
    four_player_payload_bytes: four.payload_bytes,
    all_120_sha256_match: reps.every((r) => r.all_120_sha256_match),
    all_stale_epoch_rejected: reps.every((r) => r.stale_epoch_rejected),
    median: medians,
    rep_results: reps,
    four_player: four,
  }
}

function cleanup() {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.on('exit', cleanup)
  try {
    const opts = parseArgs(process.argv.slice(2))
    const report = await runBenchmark(opts)
    const json = `${JSON.stringify(report, null, 2)}\n`
    if (opts.output) await writeFile(opts.output, json)
    else process.stdout.write(json)
    if (!report.all_120_sha256_match || !report.all_stale_epoch_rejected) process.exitCode = 1
  } catch (err) {
    console.error(`${describe(err)}\n${USAGE}`)
    process.exitCode = 1
  } finally {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
