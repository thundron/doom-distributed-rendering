// Doom swarm node runtime. Inlined by swarm/bundle.mjs into a single-file
// `doom-node.mjs`; imports of ../shared/* are stripped during bundling.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { resolve as resolvePath } from 'node:path'
import { keyPairFromSeed, signChallenge, verifyChallenge, verifyGrant } from '../shared/auth.mjs'
import { PALETTE_BYTES, parseRole, parseScale, pixelBytes, roleAllowed } from '../shared/tiles.mjs'

const REC = { READY: 1, STEP: 2, FRAME: 3, ERROR: 4, OPEN: 5, STATUS: 6, CHALLENGE: 7 }
const HEADER = 5
const MAX_JSON = 4096
const LEGACY = ['full', 'left', 'right']

export const NODE_USAGE = 'Usage: node doom-node.mjs --keys <node.keys.json> [--direct-host 0.0.0.0] [--direct-port 0] [--no-direct] [--engine PATH] [--wad PATH] [--max-slots N] [--bootstrap public|HOST:PORT] [--no-dht] [--announce-url URL] [--port N] [--check]'

export function parseNodeArgs(argv) {
  const opts = { keys: null, directHost: '0.0.0.0', directPort: 0, direct: true, engine: null, wad: null, maxSlots: null, dht: true, check: false, announceUrl: null, port: null, bootstrap: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`Missing value for ${a}`)
      return v
    }
    if (a === '--keys') opts.keys = val()
    else if (a === '--direct-host') opts.directHost = val()
    else if (a === '--direct-port') opts.directPort = Number(val())
    else if (a === '--engine') opts.engine = val()
    else if (a === '--wad') opts.wad = val()
    else if (a === '--max-slots') opts.maxSlots = Number(val())
    else if (a === '--bootstrap') opts.bootstrap = val()
    else if (a === '--announce-url') opts.announceUrl = val()
    else if (a === '--port') opts.port = Number(val())
    else if (a === '--no-direct') opts.direct = false
    else if (a === '--no-dht') opts.dht = false
    else if (a === '--check') opts.check = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`Unknown argument: ${a}`)
  }
  return opts
}

// Load and authenticate a node key bundle. Throws on any invalid/tampered/expired key.
export function loadNodeKeys(keysPath, { now = Date.now() } = {}) {
  const keys = JSON.parse(readFileSync(keysPath, 'utf8'))
  if (keys?.schema !== 'doom-node-keys/1') throw new Error('Unsupported keys schema')
  if (typeof keys.swarmId !== 'string' || typeof keys.seed !== 'string') throw new Error('Keys missing swarmId/seed')
  const kp = keyPairFromSeed(keys.seed)
  if (keys.publicKey && keys.publicKey.toLowerCase() !== kp.publicKeyHex) throw new Error('Keys publicKey does not match seed')
  const res = verifyGrant(keys.grant, keys.swarmId, { now, expectedKind: ['worker', 'gateway', 'swarm'], expectedSubject: kp.publicKeyHex })
  if (!res.ok) throw new Error(`Invalid grant: ${res.reason}`)
  if (keys.grant.subject !== kp.publicKeyHex) throw new Error('Invalid grant: subject is not this node')
  return { keys, kp, grant: keys.grant }
}

export function identityOf({ keys, kp, grant }, extra = {}) {
  return {
    ok: true,
    nodeId: keys.nodeId,
    swarmId: keys.swarmId,
    publicKey: kp.publicKeyHex,
    kind: grant.kind,
    roles: grant.roles,
    maxSlots: grant.maxSlots,
    label: grant.label,
    expiresAt: new Date(grant.expiresAt).toISOString(),
    bootstrap: keys.bootstrap ?? 'public',
    coordinatorKey: keys.coordinatorKey ?? null,
    directEndpoints: keys.directEndpoints ?? [],
    ...extra,
  }
}

function record(type, body) {
  const out = Buffer.allocUnsafe(HEADER + body.length)
  out[0] = type
  out.writeUInt32BE(body.length, 1)
  body.copy(out, HEADER)
  return out
}

export function encodeReadyRecord(role, scale = '1') {
  const { start, end } = parseRole(role)
  const sc = parseScale(scale)
  if (sc.id === '1') {
    if (LEGACY.includes(role)) return record(REC.READY, Buffer.from([1, LEGACY.indexOf(role)]))
    const b = Buffer.alloc(6); b[0] = 1; b[1] = 3; b.writeUInt16BE(start, 2); b.writeUInt16BE(end, 4)
    return record(REC.READY, b)
  }
  const b = Buffer.alloc(7); b[0] = 2; b[1] = 3; b.writeUInt16BE(start, 2); b.writeUInt16BE(end, 4); b[6] = sc.code
  return record(REC.READY, b)
}

function errorRecord(msg) {
  return record(REC.ERROR, Buffer.from(String(msg), 'utf8').subarray(0, 256))
}

// Incremental record parser over a byte stream.
function recordReader(stream, onRecord, onError) {
  let buf = Buffer.alloc(0)
  stream.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    try {
      while (buf.length >= HEADER) {
        const len = buf.readUInt32BE(1)
        if (len > 1 << 20) throw new Error('Record too large')
        if (buf.length < HEADER + len) break
        const type = buf[0]
        const body = buf.subarray(HEADER, HEADER + len)
        buf = buf.subarray(HEADER + len)
        onRecord(type, body)
      }
    } catch (err) {
      onError(err)
    }
  })
}

function startEngine({ binary, wad, role, scale }) {
  const args = ['--wad', resolvePath(wad), '--tile', role]
  if (scale !== '1') args.push('--scale', scale)
  const child = spawn(resolvePath(binary), args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const pixels = pixelBytes(role, scale)
  return { child, pixels }
}

// Serve one authenticated stream. context: Buffer the client signs (nonce or handshakeHash).
function serveStream(socket, ctx, state, context) {
  let engine = null
  let opened = false
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (opened) state.activeSlots--
    engine?.child.kill('SIGTERM')
  }
  const fail = (err) => {
    try { socket.end(errorRecord(err.message || err)) } catch {}
    release()
  }
  socket.on('error', release)
  socket.on('close', release)
  recordReader(socket, (type, body) => {
    if (!opened) {
      if (type !== REC.OPEN || body.length > MAX_JSON) throw new Error('Expected OPEN')
      const open = JSON.parse(body.toString('utf8'))
      const role = parseRole(open.role).role
      const scale = parseScale(open.scale ?? '1').id
      const g = verifyGrant(open.grant, ctx.swarmId, { expectedKind: 'gateway', requestedRole: role })
      if (!g.ok) throw new Error(`Unauthorized: ${g.reason}`)
      if (open.grant.subject !== '*') {
        if (!open.clientPubKey || open.clientPubKey.toLowerCase() !== open.grant.subject) throw new Error('Unauthorized: subject mismatch')
        if (!verifyChallenge(context, Buffer.from(String(open.sig ?? ''), 'hex'), open.clientPubKey)) throw new Error('Unauthorized: bad signature')
      }
      if (!roleAllowed(ctx.roles, role)) throw new Error(`Role ${role} not served by this node`)
      if (state.activeSlots >= ctx.maxSlots) throw new Error('Node at capacity')
      state.activeSlots++
      opened = true
      engine = startEngine({ binary: ctx.engine, wad: ctx.wad, role, scale })
      attachEngine(engine, socket, role, scale, fail)
      return
    }
    if (type !== REC.STEP || body.length !== 9) throw new Error(`Unexpected record ${type}`)
    const seq = body.readUInt32BE(0)
    engine.child.stdin.write(`STEP ${seq} ${body.readInt8(4)} ${body.readInt8(5)} ${body.readInt16BE(6)} ${body[8]}\n`)
  }, fail)
}

function attachEngine({ child, pixels }, socket, role, scale, fail) {
  let buf = Buffer.alloc(0)
  let ready = false
  child.on('error', fail)
  child.on('exit', (code) => fail(new Error(`Engine exited (${code})`)))
  child.stdin.on('error', () => {})
  child.stdout.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    for (;;) {
      if (!ready) {
        const nl = buf.indexOf(10)
        if (nl === -1) return
        if (buf.subarray(0, nl).toString('latin1') !== 'READY') return fail(new Error('Invalid engine READY'))
        buf = buf.subarray(nl + 1)
        ready = true
        socket.write(encodeReadyRecord(role, scale))
        continue
      }
      const nl = buf.indexOf(10)
      if (nl === -1) return
      const m = /^FRAME ([1-9][0-9]{0,9})$/.exec(buf.subarray(0, nl).toString('latin1'))
      if (!m) return fail(new Error('Invalid engine FRAME'))
      const need = nl + 1 + PALETTE_BYTES + pixels
      if (buf.length < need) return
      const body = Buffer.allocUnsafe(4 + PALETTE_BYTES + pixels)
      body.writeUInt32BE(Number(m[1]), 0)
      buf.copy(body, 4, nl + 1, need)
      buf = buf.subarray(need)
      socket.write(record(REC.FRAME, body))
    }
  })
}

function advertisedHost(host) {
  if (host && host !== '0.0.0.0' && host !== '::') return host
  for (const list of Object.values(networkInterfaces())) {
    const found = (list ?? []).find(a => a?.family === 'IPv4' && !a.internal)
    if (found) return found.address
  }
  return '127.0.0.1'
}

export async function runNode(argv = process.argv.slice(2), { log = console.log } = {}) {
  const opts = parseNodeArgs(argv)
  if (opts.help || !opts.keys) {
    log(NODE_USAGE)
    return opts.help ? 0 : 1
  }
  const loaded = loadNodeKeys(opts.keys)
  const { keys, kp, grant } = loaded
  const maxSlots = Math.max(1, Math.min(opts.maxSlots || grant.maxSlots, grant.maxSlots))
  if (opts.check) {
    log(JSON.stringify(identityOf(loaded, { check: true, maxSlots }), null, 2))
    return 0
  }
  if (grant.kind === 'swarm' && (opts.announceUrl || opts.port)) {
    log(JSON.stringify(identityOf(loaded, {
      subSwarm: true, announceUrl: opts.announceUrl, port: opts.port,
      status: 'authorized to spawn a sub-swarm; worker grants for this swarm may be issued by the root holder',
    }), null, 2))
  }
  const engine = opts.engine ?? process.env.DOOM_ENGINE ?? 'build/doom-worker'
  const wad = opts.wad ?? process.env.DOOM_WAD ?? 'build/freedoom1.wad'
  if (!existsSync(engine)) log(JSON.stringify({ warning: `engine binary not found at ${engine}` }))
  const ctx = { swarmId: keys.swarmId, roles: grant.roles, maxSlots, engine, wad, seed: kp.seed }
  const state = { activeSlots: 0 }
  const closers = []
  const info = identityOf(loaded, { maxSlots, directAddr: null, dht: false })

  if ((opts.direct && opts.directHost !== null) || !opts.dht) {
    const host = opts.directHost ?? '127.0.0.1'
    const server = createServer((socket) => {
      socket.setNoDelay(true)
      const nonce = randomBytes(32)
      const sig = signChallenge(nonce, kp.seed)
      socket.write(record(REC.CHALLENGE, Buffer.concat([nonce, kp.publicKey, sig])))
      serveStream(socket, ctx, state, nonce)
    })
    await new Promise((res, rej) => { server.once('error', rej); server.listen(opts.directPort || 0, host, res) })
    info.directAddr = `${advertisedHost(host)}:${server.address().port}`
    closers.push(() => new Promise(r => server.close(r)))
  }
  if (opts.dht) {
    let DHT = null
    try { DHT = (await import('hyperdht')).default } catch { log(JSON.stringify({ warning: 'hyperdht not installed; direct TCP only' })) }
    if (DHT) {
      const bootstrap = opts.bootstrap ?? keys.bootstrap ?? 'public'
      const isPublic = !bootstrap || bootstrap === 'public'
      const node = isPublic
        ? new DHT({ keyPair: { publicKey: kp.publicKey, secretKey: kp.secretKey } })
        : new DHT({ bootstrap: String(bootstrap).split(','), ephemeral: true, firewalled: false })
      const server = node.createServer({ firewall: () => state.activeSlots >= maxSlots }, (socket) => {
        serveStream(socket, ctx, state, socket.handshakeHash)
      })
      await server.listen({ publicKey: kp.publicKey, secretKey: kp.secretKey })
      info.dht = true
      closers.push(() => server.close(), () => node.destroy({ force: true }))
    }
  }
  log(JSON.stringify({ ...info, status: 'listening' }))
  await new Promise((res) => { process.once('SIGINT', res); process.once('SIGTERM', res) })
  for (const c of closers) await Promise.resolve(c()).catch(() => {})
  return 0
}
