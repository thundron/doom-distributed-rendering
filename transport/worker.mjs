import DHT from 'hyperdht'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keyPairFromSeed, verifyChallenge, verifyGrant } from '../shared/auth.mjs'
import { closeDht, isPublicBootstrap, joinDht } from './dht.mjs'
import { startDirectServer } from './direct.mjs'
import { createEngine } from './engine.mjs'
import { BOOTSTRAP_MS, CLOSE_MS, REPLY_MS, ignore, send, within } from './lifecycle.mjs'
import {
  MAX_PENDING, MSTEP, OPEN, STEP, decodeMStep, decodeOpen, decodeStep, roleAllowed, encodeError, encodeFrame,
  encodeReady, pixelBytes, readRecords, readUnits, validateCommand, validateMultiCommand,
} from './protocol.mjs'

const PENDING_EXTRA = 16 // pre-OPEN handshakes allowed beyond maxSlots
const MAX_QUEUE = 262144 // covers a full 1h MSIM catch-up burst (126k room tics) without tripping the cap
const EWMA = 0.2

// Serve one stream (HyperDHT or direct TCP). Legacy mode starts the fixed-role
// engine immediately; dynamic mode first requires an authorized OPEN.
function servePeer(socket, ctx, finished, { dynamic, via, nonce = null }) {
  const abort = new AbortController()
  const closed = Promise.withResolvers()
  const queue = []
  let engine
  let engineStartup = null
  let role = dynamic ? null : ctx.role
  let scale = '1'
  let players = 1
  let player = 0
  let deathmatch = 0
  let opened = false
  let holdsSlot = false
  let ready = false
  let stopping
  let nextSeq = 1
  let pending = 0
  let busy = false

  function stop(err, notify = false) {
    if (stopping) {
      if (!notify) socket.destroy()
      return stopping
    }
    ready = false
    queue.length = 0
    abort.abort(err)
    if (holdsSlot) {
      holdsSlot = false
      ctx.release()
    }
    stopping = (async () => {
      try {
        if (notify && !socket.destroying && !socket.destroyed) {
          // Finish the write side to give ERROR a chance to reach the client,
          // but never keep a stalled peer (or its engine) alive to deliver it.
          socket.end(encodeError(err.message || 'Worker failed'))
          await within(closed.promise, 750, 'Worker error delivery').catch(ignore)
        }
      } finally {
        socket.destroy()
        try {
          await engineStartup?.then((peer) => peer.close(), ignore)
        } finally {
          finished(stop)
        }
      }
    })()
    stopping.catch((error) => console.error(`worker teardown: ${error.message}`))
    return stopping
  }

  async function pump() {
    busy = true
    try {
      while (ready && queue.length > 0) {
        const item = queue.shift()
        if (item.noRender) {
          await engine.sim(item)
          continue
        }
        const started = performance.now()
        const frame = await engine.step(item)
        ctx.recordRender(performance.now() - started)
        if (!ready) break
        await within(send(socket, encodeFrame(frame)), REPLY_MS, 'Worker reply write')
        pending--
      }
    } catch (err) {
      stop(err, true)
    } finally {
      busy = false
    }
  }

  function startEngine() {
    engineStartup = createEngine({ role, scale, players, player, deathmatch, binary: ctx.binary, wad: ctx.wad, signal: abort.signal })
    engineStartup.then(async (peer) => {
      if (stopping) return
      engine = peer
      ready = true
      await within(send(socket, encodeReady(role, scale)), CLOSE_MS, 'Worker READY write')
    }).catch((err) => stop(err, true)).catch(ignore)
  }

  socket.on('error', (err) => stop(err))
  socket.on('end', () => stop(new Error('Controller ended the stream')))
  socket.on('close', () => {
    closed.resolve()
    stop(new Error('Controller closed the stream'))
  })
  const records = readRecords(() => ({ role, scale }),
    (type) => (dynamic && !opened ? type === OPEN : ready && (players > 1 ? type === MSTEP : type === STEP)),
    (type, body) => {
      if (type === OPEN) {
        opened = true
        const open = decodeOpen(body)
        ctx.authorize(open, via === 'direct' ? nonce : socket.handshakeHash)
        if (!ctx.acquire()) throw new Error('Worker capacity full')
        holdsSlot = true
        role = open.role
        scale = open.scale
        players = open.players
        player = open.player
        deathmatch = open.deathmatch
        startEngine()
        return
      }
      if (type === MSTEP) {
        const cmd = decodeMStep(body)
        validateMultiCommand(cmd, nextSeq, players)
        if (cmd.noRender) {
          if (queue.length >= MAX_QUEUE) throw new Error(`Exceeded ${MAX_QUEUE} queued sim commands`)
        } else {
          if (pending >= MAX_PENDING) throw new Error(`Exceeded ${MAX_PENDING} pending commands`)
          pending++
        }
        nextSeq++
        queue.push(cmd)
        if (!busy) void pump()
        return
      }
      if (pending >= MAX_PENDING) throw new Error(`Exceeded ${MAX_PENDING} pending commands`)
      const cmd = decodeStep(body)
      validateCommand(cmd, nextSeq)
      nextSeq++
      pending++
      queue.push(cmd)
      if (!busy) void pump()
    })
  readUnits(socket, records, (err) => stop(err, true))
  if (!dynamic) {
    holdsSlot = ctx.acquire()
    startEngine()
  }

  return stop
}

// Export the same server used by the CLI so local tests don't mock the network.
// Legacy mode (fixed role, no swarmId, no directHost): immediate READY over
// private DHT exactly as v1. Dynamic mode (role 'any', swarmId or directHost):
// clients must send OPEN; grants, role allow-list and capacity are enforced.
export async function startWorker({
  role = 'full', roles = null, bootstrap, seed = null, keyPair = null, swarmId = null, maxSlots = 8,
  directHost = null, directPort = 0, disableDht = false, binary, wad, signal,
} = {}) {
  const dynamic = role === 'any' || Boolean(swarmId) || (directHost !== null && directHost !== undefined)
  if (role !== 'any') pixelBytes(role)
  if (!Number.isInteger(maxSlots) || maxSlots < 1) throw new Error('maxSlots must be a positive integer')
  if (swarmId !== null && !(typeof swarmId === 'string' && /^[0-9a-f]{64}$/i.test(swarmId))) throw new Error('swarmId must be 64 hex digits')
  if (disableDht && !dynamic) throw new Error('disableDht requires directHost')
  if (disableDht && !directHost) throw new Error('disableDht requires directHost')
  const allowed = roles ?? (role === 'any' ? 'any' : role)
  signal?.throwIfAborted()
  const kp = keyPair ?? (seed || dynamic ? keyPairFromSeed(seed) : DHT.keyPair())
  const key = kp.publicKey.toString('hex')

  const peers = new Set()
  let closing
  let activeSlots = 0
  let totalSessions = 0
  let rejected = 0
  let meanRenderMs = null
  const ctx = {
    role, binary, wad,
    acquire() {
      if (activeSlots >= maxSlots) { rejected++; return false }
      activeSlots++
      totalSessions++
      return true
    },
    release() { activeSlots-- },
    recordRender(ms) { meanRenderMs = meanRenderMs === null ? ms : meanRenderMs * (1 - EWMA) + ms * EWMA },
    authorize(open, context) {
      if (!roleAllowed(allowed, open.role)) throw new Error(`Role ${open.role} not offered by this worker`)
      let clientKey = null
      if (open.clientPubKey || open.sig) {
        if (!context || !verifyChallenge(context, open.sig, open.clientPubKey)) throw new Error('Unauthorized: client challenge signature invalid')
        clientKey = open.clientPubKey.toLowerCase()
      }
      if (swarmId) {
        if (!open.grant) throw new Error('Unauthorized: swarm grant required')
        const result = verifyGrant(open.grant, swarmId, { expectedSubject: clientKey, requestedRole: open.role })
        if (!result.ok) throw new Error(`Unauthorized: ${result.reason}`)
        if (open.grant.subject !== '*' && !clientKey) throw new Error('Unauthorized: grant subject requires signed identity')
      }
    },
  }
  const maxPeers = dynamic ? maxSlots + PENDING_EXTRA : maxSlots
  const full = () => Boolean(closing) || peers.size >= maxPeers
  function accept(socket, via, nonce) {
    if (full()) {
      socket.on('error', ignore)
      socket.destroy()
      return
    }
    peers.add(servePeer(socket, ctx, (stop) => peers.delete(stop), { dynamic, via, nonce }))
  }

  let node = null
  let server = null
  let direct = null
  function close() {
    if (!closing) {
      signal?.removeEventListener('abort', onAbort)
      // Closing the server wakes up its announcer. Force-close the DHT in
      // parallel rather than blocking on an unannounce to an offline router.
      closing = Promise.allSettled([
        server && within(server.close(), CLOSE_MS, 'DHT listener shutdown'),
        node && closeDht(node),
        direct?.close(),
        ...[...peers].map((stop) => stop(new Error('Worker shutting down'))),
      ]).then((results) => {
        const failed = results.find((result) => result.status === 'rejected')
        if (failed) throw failed.reason
      })
    }
    return closing
  }
  function onAbort() { close().catch(ignore) }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (dynamic && directHost) {
      direct = await startDirectServer({
        host: directHost, port: directPort, keyPair: kp,
        onConnection: (socket, { nonce }) => accept(socket, 'direct', nonce),
      })
    }
    if (!disableDht) {
      try {
        node = await joinDht(bootstrap)
        server = node.createServer({ firewall: full }, (socket) => accept(socket, 'dht'))
        signal?.throwIfAborted()
        await within(server.listen(kp), BOOTSTRAP_MS, 'DHT announce')
        if (!isPublicBootstrap(bootstrap) && server.relayAddresses.length === 0) {
          throw new Error('DHT announce found no private bootstrap router')
        }
      } catch (err) {
        if (!direct || !isPublicBootstrap(bootstrap) || signal?.aborted) throw err
        // Keep serving direct TCP if public HyperDHT is unreachable (e.g. blocked UDP).
        await Promise.allSettled([
          server && within(server.close(), CLOSE_MS, 'DHT listener shutdown'),
          node && closeDht(node),
        ])
        server = null
        node = null
        console.error(`worker: public DHT unavailable (${err.message}); continuing on direct TCP`)
      }
    }
    signal?.throwIfAborted()
    const directAddr = direct?.address ?? null
    const stats = () => ({
      key, directAddr, dht: Boolean(server), dynamic, roles: allowed, activeSlots, maxSlots,
      freeSlots: maxSlots - activeSlots, totalSessions, rejected, meanRenderMs,
    })
    return { key, directAddr, stats, close }
  } catch (err) {
    await close().catch(ignore)
    throw err
  }
}

async function runWorker() {
  const env = process.env
  const { READY_FILE } = env
  const keys = env.NODE_KEYS_FILE ? JSON.parse(await readFile(resolve(env.NODE_KEYS_FILE), 'utf8')) : null
  const options = {
    role: env.ROLE ?? (keys ? 'any' : 'full'),
    roles: keys?.grant?.roles ?? null,
    bootstrap: /^(1|true|yes)$/i.test(env.DHT_PUBLIC ?? '') ? 'public' : env.DHT_BOOTSTRAP ?? keys?.bootstrap,
    seed: keys?.seed ?? null,
    swarmId: env.SWARM_ID || keys?.swarmId || null,
    maxSlots: env.MAX_SLOTS ? Number(env.MAX_SLOTS) : keys?.grant?.maxSlots ?? 8,
    directHost: env.DIRECT_HOST || null,
    directPort: env.DIRECT_PORT ? Number(env.DIRECT_PORT) : 0,
    disableDht: /^(1|true|yes)$/i.test(env.DISABLE_DHT ?? ''),
  }
  if (!READY_FILE) throw new Error('Set READY_FILE for worker readiness')
  const readyFile = resolve(READY_FILE)
  const tempFile = `${readyFile}.${randomUUID()}.tmp`
  const shutdown = new AbortController()
  const stop = () => shutdown.abort(new Error('Worker interrupted'))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let worker
  try {
    await mkdir(dirname(readyFile), { recursive: true })
    await rm(readyFile, { force: true })
    worker = await startWorker({ ...options, signal: shutdown.signal })
    if (worker.directAddr) console.error(`worker: direct TCP on ${worker.directAddr}`)
    await writeFile(tempFile, `${worker.key}\n`, { flag: 'wx' })
    shutdown.signal.throwIfAborted()
    await rename(tempFile, readyFile)
    if (!shutdown.signal.aborted) {
      await new Promise((resolve) => shutdown.signal.addEventListener('abort', resolve, { once: true }))
    }
  } catch (err) {
    if (!shutdown.signal.aborted) throw err
  } finally {
    try {
      await worker?.close()
    } finally {
      await rm(tempFile, { force: true })
      if (worker && (await readFile(readyFile, 'utf8').catch(ignore))?.trim() === worker.key) {
        await rm(readyFile, { force: true })
      }
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runWorker().catch((err) => {
    console.error(`worker: ${err.message}`)
    process.exitCode = 1
  })
}
