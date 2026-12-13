import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLOSE_MS, START_ENGINE_MS, within } from './lifecycle.mjs'
import { orderedPeer } from './ordered-peer.mjs'
import { MAX_PLAYERS, MAX_SEQ, PALETTE_BYTES, parseScale, pixelBytes, readUnits } from './protocol.mjs'

const DEFAULT_BINARY = fileURLToPath(new URL('../build/doom-worker', import.meta.url))
const DEFAULT_WAD = fileURLToPath(new URL('../build/freedoom1.wad', import.meta.url))

function* readEngine(peer, pixels) {
  const ready = yield { line: 6 }
  if (ready.toString('latin1') !== 'READY\n') throw new Error('Invalid engine READY line')
  peer.markReady()

  for (;;) {
    const line = yield { line: 17 } // FRAME + space + max ten-digit seq + LF
    const match = /^FRAME ([1-9][0-9]{0,9})\n$/.exec(line.toString('latin1'))
    const seq = match ? Number(match[1]) : 0
    if (!seq || seq > MAX_SEQ) throw new Error('Invalid engine FRAME line')
    const body = yield PALETTE_BYTES + pixels
    peer.reply({ seq, palette: body.subarray(0, PALETTE_BYTES), indices: body.subarray(PALETTE_BYTES) })
  }
}

function formatMulti(prefix, { seq, cmds }) {
  const parts = [prefix, seq]
  for (const c of cmds) parts.push(c.forward, c.side, c.turn, c.buttons)
  return Buffer.from(`${parts.join(' ')}\n`)
}

export async function createEngine({ role, scale = '1', players = 1, player = 0, deathmatch = 0, binary, wad, signal } = {}) {
  const pixels = pixelBytes(role, scale)
  scale = parseScale(scale).id
  if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS) {
    throw new Error(`Invalid players: ${players}`)
  }
  if (!Number.isInteger(player) || player < 0 || player >= players) {
    throw new Error(`Invalid player: ${player}`)
  }
  if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) {
    throw new Error(`Invalid deathmatch: ${deathmatch}`)
  }
  signal?.throwIfAborted()
  const child = spawn(resolve(binary ?? process.env.DOOM_ENGINE ?? DEFAULT_BINARY), [
    '--wad', resolve(wad ?? process.env.DOOM_WAD ?? DEFAULT_WAD), '--tile', role,
    ...(scale !== '1' ? ['--scale', scale] : []),
    ...(players > 1 ? ['--players', String(players), '--player', String(player), '--deathmatch', String(deathmatch)] : []),
  ], { stdio: ['pipe', 'pipe', 'inherit'] })

  const exited = Promise.withResolvers()
  let done = false
  function onExit() { done = true; exited.resolve() }
  child.once('exit', onExit)

  async function stop() {
    signal?.removeEventListener('abort', onAbort)
    child.stdin.destroy() // EOF unless the engine already exited.
    child.stdout.destroy()
    if (done || child.pid === undefined) return
    child.kill('SIGTERM')
    try {
      await within(exited.promise, 400, 'Engine SIGTERM')
    } catch {
      child.kill('SIGKILL')
      await within(exited.promise, CLOSE_MS, 'Engine SIGKILL')
    }
  }

  const adapter = orderedPeer({
    role, label: `${role} engine`, writable: child.stdin, stop, players,
    encode: (cmd) => Array.isArray(cmd.cmds)
      ? formatMulti('MSTEP', cmd)
      : Buffer.from(`STEP ${cmd.seq} ${cmd.forward} ${cmd.side} ${cmd.turn} ${cmd.buttons}\n`),
    encodeSim: (cmd) => formatMulti('MSIM', cmd),
  })
  function onAbort() { adapter.abort(signal.reason) }
  signal?.addEventListener('abort', onAbort, { once: true })
  child.on('error', adapter.abort)
  child.on('exit', (code, sig) => adapter.abort(new Error(`Engine exited (${sig ?? code})`)))
  child.stdin.on('error', adapter.abort)
  child.stdout.on('error', adapter.abort)
  child.stdout.on('end', () => adapter.abort(new Error('Engine stdout ended')))
  readUnits(child.stdout, readEngine(adapter, pixels), adapter.abort)

  try {
    await within(adapter.ready, START_ENGINE_MS, 'Engine startup')
    adapter.peer.scale = scale
    adapter.peer.players = players
    adapter.peer.player = player
    adapter.peer.deathmatch = deathmatch
    return adapter.peer
  } catch (err) {
    await adapter.abort(err).catch(() => {})
    throw err
  }
}
