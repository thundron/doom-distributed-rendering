// SPDX-License-Identifier: GPL-2.0-or-later
// Quorum-backed controller: each tic is committed to a voter majority before
// the render worker sees it. Resume fences a quorum and replays the committed
// log into a fresh worker with MSIM (no rendering).
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { createEngine } from '../transport/engine.mjs'
import { scriptCommand } from './bench.mjs'
import { createQuorumClient, decodeTicPayload, encodeTicPayload } from './quorum.mjs'

const TIC_MS = 1000 / 35

export function scriptCommandMulti(seq, players = 4) {
  const cmds = []
  for (let p = 0; p < players; p++) {
    const { forward, side, turn, buttons } = scriptCommand(seq + 17 * p)
    cmds.push({ forward, side, turn, buttons })
  }
  return { seq, cmds }
}

function ticCommands(decoded) {
  return decoded.cmds ?? [{ forward: decoded.forward, side: decoded.side, turn: decoded.turn, buttons: decoded.buttons }]
}

export async function openQuorumController({
  quorum, sessionId, ownerId, players = 1, resume = false, binary, wad, role = 'full',
} = {}) {
  if (!quorum || typeof quorum.commitTic !== 'function') throw new TypeError('quorum client is required')
  if (typeof sessionId !== 'string' || typeof ownerId !== 'string') throw new TypeError('sessionId and ownerId are required')
  const recoveryStats = { fenceMs: 0, engineStartMs: 0, replayMs: 0, replayedTics: 0, replayedBytes: 0 }
  let epoch
  let lastSeq = 0
  let activePlayers = players
  let engine

  if (!resume) {
    const session = await quorum.createSession(sessionId, ownerId, { players })
    if (session.epoch !== 1) {
      throw new Error(`session ${sessionId} already exists at epoch ${session.epoch}; open with resume`)
    }
    epoch = session.epoch
    activePlayers = session.players
    engine = await createEngine({ role, players: activePlayers, binary, wad })
  } else {
    let t = performance.now()
    const acquired = await quorum.acquireOrFence(sessionId, ownerId)
    recoveryStats.fenceMs = performance.now() - t
    epoch = acquired.epoch
    activePlayers = acquired.session.players

    t = performance.now()
    engine = await createEngine({ role, players: activePlayers, binary, wad })
    recoveryStats.engineStartMs = performance.now() - t

    t = performance.now()
    try {
      for (const tic of acquired.tics) {
        const decoded = decodeTicPayload(tic.payload)
        if (decoded.seq !== tic.seq) throw new Error(`committed tic ${tic.seq} has payload seq ${decoded.seq}`)
        await engine.sim({ seq: tic.seq, cmds: ticCommands(decoded) })
        recoveryStats.replayedTics++
        recoveryStats.replayedBytes += tic.payload.length
      }
    } catch (err) {
      await engine.close().catch(() => {})
      throw err
    }
    recoveryStats.replayMs = performance.now() - t
    lastSeq = acquired.tics.length === 0 ? 0 : acquired.tics[acquired.tics.length - 1].seq
  }

  let busy = false
  let closed = false

  return {
    get epoch() { return epoch },
    get lastCommittedSeq() { return lastSeq },
    get players() { return activePlayers },
    get recoveryStats() { return { ...recoveryStats } },

    async step(cmd) {
      if (closed) throw new Error('controller is closed')
      if (busy) throw new Error('controller step is not reentrant')
      const seq = lastSeq + 1
      if (!cmd || cmd.seq !== seq) throw new RangeError(`expected command seq ${seq}`)
      const cmdPlayers = Array.isArray(cmd.cmds) ? cmd.cmds.length : 1
      if (cmdPlayers !== activePlayers) {
        throw new RangeError(`expected ${activePlayers}-player command, got ${cmdPlayers}`)
      }
      busy = true
      try {
        const payload = encodeTicPayload(cmd)
        const t0 = performance.now()
        await quorum.commitTic(sessionId, epoch, seq, payload)
        const t1 = performance.now()
        lastSeq = seq
        let frame
        try {
          frame = await engine.step(cmd)
        } catch (err) {
          closed = true
          await engine.close().catch(() => {})
          throw err
        }
        const t2 = performance.now()
        return {
          ...frame,
          timing: { epoch, commitMs: t1 - t0, renderMs: t2 - t1, totalMs: t2 - t0 },
        }
      } finally {
        busy = false
      }
    },

    async close() {
      if (closed) return
      closed = true
      await engine.close()
      quorum.close?.()
    },
  }
}

// ---- CLI -------------------------------------------------------------------
// Emits one JSON line per event so a parent process can drive and measure it.
// Usage: node session/quorum-controller.mjs --endpoints a,b,c --session ID --owner ID
//          --to N [--players 1|4] [--resume] [--paced] [--hold] [--token T]
//          [--binary PATH] [--wad PATH]

function parseArgs(argv) {
  const opts = { endpoints: null, session: null, owner: null, to: null, players: 1, resume: false, paced: false, hold: false, token: null, binary: undefined, wad: undefined }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--resume') { opts.resume = true; continue }
    if (flag === '--paced') { opts.paced = true; continue }
    if (flag === '--hold') { opts.hold = true; continue }
    const value = argv[++i]
    if (value === undefined) throw new Error(`${flag} needs a value`)
    if (flag === '--endpoints') opts.endpoints = value.split(',').filter(Boolean)
    else if (flag === '--session') opts.session = value
    else if (flag === '--owner') opts.owner = value
    else if (flag === '--to') opts.to = Number(value)
    else if (flag === '--players') opts.players = Number(value)
    else if (flag === '--token') opts.token = value
    else if (flag === '--binary') opts.binary = value
    else if (flag === '--wad') opts.wad = value
    else throw new Error(`unexpected argument: ${flag}`)
  }
  if (!opts.endpoints || !opts.session || !opts.owner || !Number.isInteger(opts.to) || opts.to < 1) {
    throw new Error('--endpoints, --session, --owner and --to N are required')
  }
  return opts
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

async function runCli(argv) {
  const opts = parseArgs(argv)
  const quorum = createQuorumClient({ endpoints: opts.endpoints, token: opts.token })
  const controller = await openQuorumController({
    quorum, sessionId: opts.session, ownerId: opts.owner, players: opts.players,
    resume: opts.resume, binary: opts.binary, wad: opts.wad,
  })
  emit({
    ready: true, epoch: controller.epoch, lastCommittedSeq: controller.lastCommittedSeq,
    players: controller.players, recoveryStats: controller.recoveryStats,
  })
  const first = controller.lastCommittedSeq + 1
  const loopStart = performance.now()
  for (let seq = first; seq <= opts.to; seq++) {
    const scheduled = loopStart + (seq - first + 1) * TIC_MS
    if (opts.paced) {
      const wait = scheduled - performance.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    }
    const cmd = controller.players === 1 ? scriptCommand(seq) : scriptCommandMulti(seq, controller.players)
    const frame = await controller.step(cmd)
    const hash = createHash('sha256').update(frame.palette).update(frame.indices).digest('hex')
    emit({
      seq: frame.seq, sha256: hash, timing: frame.timing,
      lateMs: opts.paced ? performance.now() - scheduled : null,
    })
  }
  emit({ done: true, lastCommittedSeq: controller.lastCommittedSeq, epoch: controller.epoch })
  if (opts.hold) {
    const keepAlive = setInterval(() => {}, 1 << 30)
    const stop = () => {
      clearInterval(keepAlive)
      controller.close().finally(() => { quorum.close(); process.exit(0) })
    }
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
    return
  }
  await controller.close()
  quorum.close()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
