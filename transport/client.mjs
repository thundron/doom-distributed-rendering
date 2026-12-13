import { keyPairFromSeed, signChallenge } from '../shared/auth.mjs'
import { bootstrapAddresses, closeDht, isPublicBootstrap, joinDht } from './dht.mjs'
import { attachPeer, connectDirect } from './direct.mjs'
import { CONNECT_MS, START_ENGINE_MS, ignore, within } from './lifecycle.mjs'
import { MAX_PLAYERS, encodeOpen, parseScale, pixelBytes } from './protocol.mjs'

export const MAX_CONNECTIONS = 64
const HEX64 = /^[0-9a-f]{64}$/i

export async function createClient({
  bootstrap = process.env.DHT_BOOTSTRAP, seed = null, keyPair = null, grant = null, disableDht = false,
} = {}) {
  const kp = keyPair ?? (seed ? keyPairFromSeed(seed) : null)
  if (!disableDht && !isPublicBootstrap(bootstrap)) bootstrapAddresses(bootstrap)
  let node = null
  let nodePromise = null
  const connections = new Set()
  let closing

  async function ensureDht() {
    if (disableDht) return null
    if (closing) throw new Error('DHT client closed')
    if (node) return node
    if (!nodePromise) {
      nodePromise = joinDht(bootstrap, kp ? { keyPair: kp } : {}).then((n) => {
        if (closing) {
          void closeDht(n).catch(ignore)
          throw new Error('DHT client closed')
        }
        node = n
        return n
      }, (err) => {
        nodePromise = null
        throw err
      })
    }
    return nodePromise
  }

  async function connectDht({ key, role, scale, players = 1, player = 0, deathmatch = 0, dynamic, grant: effectiveGrant }) {
    const slot = { peer: null }
    connections.add(slot)
    let dht
    try {
      dht = await ensureDht()
      if (!dht) throw new Error('DHT disabled and no reachable direct address')
    } catch (err) {
      connections.delete(slot)
      throw err
    }
    const publicKey = Buffer.from(key, 'hex')
    const socket = dht.connect(publicKey)
    const opened = Promise.withResolvers()
    opened.promise.catch(ignore)
    let authenticated = false
    let adapter = null
    function fail(err) {
      opened.reject(err)
      return adapter.abort(err)
    }
    adapter = attachPeer(socket, { role, scale, players, label: `${role} peer`, fail, isOpen: () => authenticated })
    slot.peer = adapter.peer
    socket.on('error', fail)
    socket.on('end', () => fail(new Error('DHT peer ended the stream')))
    socket.on('close', () => {
      connections.delete(slot)
      fail(new Error('DHT peer closed the stream'))
    })
    socket.once('open', () => {
      // HyperDHT's Noise handshake authenticates the responder key supplied
      // to connect(). Do not treat an unverified or differently keyed stream
      // (or a claimed identity in application data) as the requested worker.
      if (!socket.remotePublicKey?.equals(publicKey)) return fail(new Error('DHT responder identity mismatch'))
      authenticated = true
      const isMulti = players > 1 || player !== 0 || deathmatch !== 0
      if (dynamic || scale !== '1' || effectiveGrant || isMulti) {
        // v2 OPEN, bound to this Noise session by signing its handshakeHash.
        try {
          socket.write(encodeOpen({
            role, scale,
            ...(isMulti ? { players, player, deathmatch } : {}),
            ...(effectiveGrant ? { grant: effectiveGrant } : {}),
            ...(kp && socket.handshakeHash ? {
              clientPubKey: kp.publicKey.toString('hex'),
              sig: signChallenge(socket.handshakeHash, kp.secretKey).toString('hex'),
            } : {}),
          }))
        } catch (err) { return fail(err) }
      }
      opened.resolve()
    })

    try {
      await within(opened.promise, CONNECT_MS, 'DHT connect')
      await within(adapter.ready, START_ENGINE_MS + 2500, 'Worker READY')
      if (closing) throw new Error('DHT client closed')
      adapter.peer.scale = scale
      adapter.peer.players = players
      adapter.peer.player = player
      adapter.peer.deathmatch = deathmatch
      adapter.peer.via = 'dht'
      // Read-only diagnostic: the UDX stream's smoothed ACK RTT (ms) behind
      // the secret stream (`rawStream.rtt`), or null if unavailable.
      Object.defineProperty(adapter.peer, 'rttMs', {
        enumerable: false,
        get() {
          try {
            const rtt = socket.rawStream?.rtt
            return Number.isFinite(rtt) && rtt > 0 ? rtt : null
          } catch { return null }
        },
      })
      return adapter.peer
    } catch (err) {
      await fail(err).catch(ignore)
      throw err
    }
  }

  async function connect({
    key, role, scale = '1', players = 1, player = 0, deathmatch = 0,
    directAddr = null, preferDirect = true, dynamic = false, grant: callGrant = null,
  }) {
    if (closing) throw new Error('DHT client closed')
    if (connections.size >= MAX_CONNECTIONS) throw new Error('Too many DHT peer connections')
    pixelBytes(role, scale)
    scale = parseScale(scale).id
    if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS) throw new Error(`Invalid players: ${players}`)
    if (!Number.isInteger(player) || player < 0 || player >= players) throw new Error(`Invalid player: ${player}`)
    if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) throw new Error(`Invalid deathmatch: ${deathmatch}`)
    const hasKey = typeof key === 'string' && HEX64.test(key)
    if (!hasKey && (key !== undefined && key !== null || !directAddr)) throw new Error('Expected 64-digit hex peer key')
    const effectiveGrant = callGrant ?? grant
    if (directAddr && preferDirect) {
      const entry = { peer: null }
      connections.add(entry)
      try {
        entry.peer = await connectDirect({
          address: directAddr, expectedKey: hasKey ? key : null, role, scale, players, player, deathmatch,
          keyPair: kp, grant: effectiveGrant,
          onClose: () => connections.delete(entry),
        })
        if (closing) {
          await entry.peer.close()
          throw new Error('DHT client closed')
        }
        return entry.peer
      } catch (err) {
        connections.delete(entry)
        // Authorization/role rejections are final; only transport failures fall back.
        if (disableDht || !hasKey || closing || /Worker rejected stream|identity mismatch|signature invalid|Expected /.test(err.message)) throw err
      }
    }
    if (disableDht) throw new Error('DHT disabled and no reachable direct address')
    if (!hasKey) throw new Error('Expected 64-digit hex peer key')
    return connectDht({ key, role, scale, players, player, deathmatch, dynamic, grant: effectiveGrant })
  }

  function close() {
    if (!closing) {
      closing = (async () => {
        await Promise.all([...connections].map(({ peer }) => peer?.close()))
        const activeNode = node ?? (nodePromise ? await nodePromise.catch(() => null) : null)
        if (activeNode) await closeDht(activeNode)
      })()
    }
    return closing
  }

  return { connect, close, publicKey: kp ? kp.publicKey.toString('hex') : null }
}
