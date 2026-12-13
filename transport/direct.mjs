// Direct TCP transport for same-host / same-building / LAN peers. Bypasses
// HyperDHT entirely; identity is proven by a mutual Ed25519 challenge:
//   server -> CHALLENGE [nonce:32][serverPubKey:32][sig(nonce):64]
//   client -> OPEN { v:2, role, scale, grant?, clientPubKey?, sig(nonce)? }
//   server -> READY(role, scale) | ERROR(reason)
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { keyPairFromSeed, signChallenge, verifyChallenge } from '../shared/auth.mjs'
import { CLOSE_MS, CONNECT_MS, START_ENGINE_MS, ignore, within } from './lifecycle.mjs'
import { orderedPeer } from './ordered-peer.mjs'
import {
  CHALLENGE, ERROR, FRAME, MAX_PLAYERS, READY, checkReady, decodeChallenge, decodeFrame, encodeChallenge, encodeMStep,
  encodeOpen, encodeStep, parseRole, parseScale, readRecords, readUnits,
} from './protocol.mjs'

const HEX64 = /^[0-9a-f]{64}$/i

export function parseDirectAddr(address) {
  const match = typeof address === 'string' && /^\[?([a-z0-9.:-]+?)\]?:(\d{1,5})$/i.exec(address.trim())
  const port = match ? Number(match[2]) : 0
  if (!match || port < 1 || port > 65535) throw new Error(`Invalid direct address: ${address}`)
  return { host: match[1], port }
}

export async function startDirectServer({ host = '127.0.0.1', port = 0, keyPair, onConnection } = {}) {
  if (!keyPair?.publicKey || !keyPair?.secretKey) throw new Error('Direct server requires an Ed25519 keyPair')
  const sockets = new Set()
  const server = net.createServer((socket) => {
    socket.setNoDelay(true)
    socket.on('error', ignore)
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const nonce = randomBytes(32)
    socket.write(encodeChallenge({ nonce, publicKey: keyPair.publicKey, sig: signChallenge(nonce, keyPair.secretKey) }))
    onConnection(socket, { nonce })
  })
  const listening = Promise.withResolvers()
  server.once('error', listening.reject)
  server.listen(port, host, listening.resolve)
  await within(listening.promise, CONNECT_MS, 'Direct listen')
  server.off('error', listening.reject)
  server.on('error', ignore)
  const bound = server.address().port
  const shown = host.includes(':') ? `[${host}]` : host
  let closing
  function close() {
    closing ??= (async () => {
      const done = new Promise((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await within(done, CLOSE_MS, 'Direct listener shutdown')
    })()
    return closing
  }
  return { host, port: bound, address: `${shown}:${bound}`, close }
}

// Shared client-side record handling for direct TCP and HyperDHT streams.
export function attachPeer(socket, { role, scale, players = 1, label, fail, isOpen = () => true, onChallenge = null }) {
  let challenged = !onChallenge
  let ready = false
  const adapter = orderedPeer({
    role, label, writable: socket, players,
    encode: (cmd) => Array.isArray(cmd.cmds)
      ? encodeMStep({ seq: cmd.seq, cmds: cmd.cmds, noRender: false })
      : encodeStep(cmd),
    encodeSim: (cmd) => encodeMStep({ seq: cmd.seq, cmds: cmd.cmds, noRender: true }),
    stop: () => { socket.destroy() },
  })
  const records = readRecords(() => ({ role, scale }),
    (type) => isOpen() && (type === ERROR || (!challenged ? type === CHALLENGE : ready ? type === FRAME : type === READY)),
    (type, body) => {
      if (type === ERROR) throw new Error(`Worker rejected stream: ${body.toString('utf8')}`)
      if (type === CHALLENGE) {
        challenged = true
        onChallenge(decodeChallenge(body))
      } else if (type === READY) {
        checkReady(body, role, scale)
        adapter.markReady()
        ready = true
      } else {
        adapter.reply(decodeFrame(body))
      }
    })
  readUnits(socket, records, fail)
  return adapter
}

export async function connectDirect({
  address, expectedKey = null, role, scale = '1', players = 1, player = 0, deathmatch = 0,
  auth = false, seed = null, keyPair = null, grant = null, onClose = null,
} = {}) {
  parseRole(role)
  scale = parseScale(scale).id
  if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS) throw new Error(`Invalid players: ${players}`)
  if (!Number.isInteger(player) || player < 0 || player >= players) throw new Error(`Invalid player: ${player}`)
  if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) throw new Error(`Invalid deathmatch: ${deathmatch}`)
  const { host, port } = parseDirectAddr(address)
  if (expectedKey !== null && expectedKey !== undefined && !(typeof expectedKey === 'string' && HEX64.test(expectedKey))) {
    throw new Error('Expected 64-digit hex peer key')
  }
  if (auth && !expectedKey) throw new Error('Direct auth requires expectedKey')
  const expected = expectedKey ? Buffer.from(expectedKey, 'hex') : null
  const kp = keyPair ?? (seed ? keyPairFromSeed(seed) : null)
  const started = performance.now()
  const socket = net.connect({ host, port })
  socket.setNoDelay(true)
  const connected = Promise.withResolvers()
  connected.promise.catch(ignore)
  let rttMs = null
  let remoteKey = null
  let adapter = null
  function fail(err) {
    connected.reject(err)
    return adapter.abort(err)
  }
  adapter = attachPeer(socket, {
    role, scale, players, label: `${role} direct peer`, fail,
    onChallenge({ nonce, publicKey, sig }) {
      if (expected && !publicKey.equals(expected)) throw new Error('Direct peer identity mismatch')
      if (!verifyChallenge(nonce, sig, publicKey)) throw new Error('Direct peer challenge signature invalid')
      remoteKey = publicKey.toString('hex')
      socket.write(encodeOpen({
        role, scale,
        ...(players > 1 || player !== 0 || deathmatch !== 0 ? { players, player, deathmatch } : {}),
        ...(grant ? { grant } : {}),
        ...(kp ? { clientPubKey: kp.publicKey.toString('hex'), sig: signChallenge(nonce, kp.secretKey).toString('hex') } : {}),
      }))
    },
  })
  socket.once('connect', () => {
    rttMs = performance.now() - started
    connected.resolve()
  })
  socket.on('error', fail)
  socket.on('end', () => fail(new Error('Direct peer ended the stream')))
  socket.on('close', () => {
    onClose?.()
    fail(new Error('Direct peer closed the stream'))
  })
  try {
    await within(connected.promise, CONNECT_MS, 'Direct connect')
    await within(adapter.ready, START_ENGINE_MS + 2500, 'Worker READY')
    Object.assign(adapter.peer, { scale, players, player, deathmatch, via: 'direct', rttMs, remoteKey, address })
    return adapter.peer
  } catch (err) {
    await fail(err).catch(ignore)
    throw err
  }
}
