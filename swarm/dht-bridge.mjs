#!/usr/bin/env node
// Host-side Public HyperDHT <-> Local Swarm Gateway WebSocket bridge.
// Runs directly on the host OS (avoiding Docker/Colima VM symmetric UDP NAT) so
// remote Pear Electron clients can hole-punch over the public HyperDHT while
// worker containers stay isolated inside Docker.
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { keyPairFromSeed } from '../shared/auth.mjs'
import { STRATEGIES } from '../shared/tiles.mjs'
import { closeDht, isPublicBootstrap, joinDht } from '../transport/dht.mjs'
import {
  createFrameDecoder, encodeBinaryPacket, encodeJoinCode, encodeJsonPacket, KIND_BINARY, KIND_JSON,
} from './dht-wire.mjs'

const HELLO_TIMEOUT_MS = 8000
const WS_CONNECT_TIMEOUT_MS = 5000
// Clients only send small JSON control messages; anything bigger is rejected at the framing layer.
const MAX_CLIENT_PACKET_BYTES = 16 * 1024
const MAX_INVITE_CHARS = 4096
const VALID_SCALES = Object.freeze(['1', '2x1', '2'])
const VALID_MODES = Object.freeze(['solo', 'coop', 'deathmatch'])
export const DEFAULT_MAX_CLIENTS = 32

export function extractConfigFromHtml(htmlText) {
  const match = htmlText.match(/window\.DOOM_SWARM_CONFIG\s*=\s*(\{[\s\S]*?\})\s*;/u)
  if (!match) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

// Validates a client hello before anything is forwarded upstream.
export function validateHello(msg) {
  if (!msg || typeof msg !== 'object' || msg.type !== 'hello') {
    return { error: 'First packet must be type "hello"' }
  }
  const value = {}
  if (msg.invite !== undefined) {
    if (typeof msg.invite !== 'string') return { error: 'invite must be a string' }
    if (msg.invite.length > MAX_INVITE_CHARS) return { error: `invite exceeds ${MAX_INVITE_CHARS} characters` }
    value.invite = msg.invite
  }
  if (msg.scale !== undefined) {
    if (!VALID_SCALES.includes(msg.scale)) return { error: `scale must be one of ${VALID_SCALES.join(', ')}` }
    value.scale = msg.scale
  }
  if (msg.strategy !== undefined) {
    if (!STRATEGIES.includes(msg.strategy)) return { error: `strategy must be one of ${STRATEGIES.join(', ')}` }
    value.strategy = msg.strategy
  }
  if (msg.mode !== undefined) {
    if (!VALID_MODES.includes(msg.mode)) return { error: `mode must be one of ${VALID_MODES.join(', ')}` }
    value.mode = msg.mode
  }
  return { value }
}

function appendInviteQuery(targetUrl, invite) {
  if (!invite) return targetUrl
  const u = new URL(targetUrl)
  u.searchParams.set('invite', invite)
  return u.toString()
}

export async function createDhtBridge({
  targetUrl,
  bootstrap = 'public',
  seed = null,
  keyPair = null,
  endpoints = [],
  invite = '',
  scale = '2',
  strategy = 'split',
  maxClients = DEFAULT_MAX_CLIENTS,
  onLog = () => {},
  onError = console.error,
} = {}) {
  if (!targetUrl || !/^wss?:\/\/\S+$/i.test(targetUrl)) {
    throw new Error('createDhtBridge requires a ws:// or wss:// targetUrl')
  }

  const resolvedKeyPair = keyPair ?? keyPairFromSeed(seed ?? undefined)
  const dht = await joinDht(bootstrap)
  const server = dht.createServer()
  const sessions = new Set()
  let closed = false

  server.on('connection', (socket) => {
    if (closed || sessions.size >= maxClients) {
      try {
        socket.write(encodeJsonPacket({ type: 'bridge-error', code: 503, message: 'Bridge at capacity' }))
      } catch {}
      socket.end()
      return
    }

    const session = { socket, ws: null, helloDone: false, queued: [], closed: false }
    sessions.add(session)

    function cleanup(reason, { graceful = false } = {}) {
      if (session.closed) return
      session.closed = true
      clearTimeout(helloTimer)
      clearTimeout(wsTimer)
      sessions.delete(session)
      if (session.ws) {
        try { session.ws.close() } catch {}
        try { session.ws.terminate() } catch {}
        session.ws = null
      }
      if (graceful && !socket.destroyed) {
        try { socket.end() } catch {}
        setTimeout(() => { try { socket.destroy() } catch {} }, 150).unref?.()
      } else {
        try { socket.end() } catch {}
        try { socket.destroy() } catch {}
      }
      if (reason) onLog(`dht-bridge: client disconnected (${reason})`)
    }

    function sendDhtJson(obj) {
      if (session.closed || socket.destroyed) return
      try { socket.write(encodeJsonPacket(obj)) } catch {}
    }

    function sendDhtBinary(bytes) {
      if (session.closed || socket.destroyed) return
      try { socket.write(encodeBinaryPacket(bytes)) } catch {}
    }

    let wsTimer = null
    const helloTimer = setTimeout(() => {
      sendDhtJson({ type: 'bridge-error', code: 408, message: 'Handshake timed out' })
      cleanup('hello-timeout')
    }, HELLO_TIMEOUT_MS)

    function openUpstream(helloMsg) {
      session.helloDone = true
      clearTimeout(helloTimer)
      const clientInvite = typeof helloMsg.invite === 'string' ? helloMsg.invite : ''
      const wsUrl = appendInviteQuery(targetUrl, clientInvite)
      let ws
      try {
        // Tag loopback upstream so the gateway reports this player as via: "dht" (honored only from 127.0.0.1/::1).
        ws = new WebSocket(wsUrl, { headers: { 'x-doom-client-via': 'dht' } })
      } catch (err) {
        sendDhtJson({ type: 'bridge-error', code: 502, message: `Bad upstream URL: ${err.message}` })
        cleanup('bad-upstream')
        return
      }
      session.ws = ws
      ws.binaryType = 'nodebuffer'

      wsTimer = setTimeout(() => {
        sendDhtJson({ type: 'bridge-error', code: 504, message: 'Gateway connect timed out' })
        cleanup('ws-timeout')
      }, WS_CONNECT_TIMEOUT_MS)

      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(wsTimer)
        const code = res.statusCode || 403
        const msg = code === 403 ? 'Unauthorized invite token (403)'
          : code === 503 ? 'Swarm is full (503)'
          : `Gateway rejected connection (${code})`
        sendDhtJson({ type: 'bridge-error', code, message: msg })
        cleanup(`http-${code}`, { graceful: true })
      })

      ws.on('open', () => {
        clearTimeout(wsTimer)
        if (session.closed) { try { ws.close() } catch {}; return }
        sendDhtJson({ type: 'bridge-ready', via: 'dht' })
        if (helloMsg.scale || helloMsg.strategy || helloMsg.mode) {
          const cfg = { type: 'config' }
          if (helloMsg.scale) cfg.scale = helloMsg.scale
          if (helloMsg.strategy) cfg.strategy = helloMsg.strategy
          if (helloMsg.mode) cfg.mode = helloMsg.mode
          ws.send(JSON.stringify(cfg))
        }
        for (const item of session.queued) {
          if (ws.readyState === WebSocket.OPEN) {
            if (item.kind === KIND_JSON) ws.send(item.text)
            else ws.send(item.payload, { binary: true })
          }
        }
        session.queued.length = 0
      })

      ws.on('message', (data, isBinary) => {
        if (session.closed) return
        if (isBinary) {
          const bytes = data instanceof Uint8Array ? data : Buffer.from(data)
          sendDhtBinary(bytes)
        } else {
          const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8')
          try {
            sendDhtJson(JSON.parse(text))
          } catch {
            // Forward non-JSON text wrapped safely if ever encountered.
            sendDhtJson({ type: 'raw', text })
          }
        }
      })

      ws.on('close', () => cleanup('ws-closed'))
      ws.on('error', (err) => {
        if (!session.closed) {
          sendDhtJson({ type: 'bridge-error', code: 502, message: `Gateway error: ${err.message}` })
          cleanup('ws-error')
        }
      })
    }

    const decoder = createFrameDecoder((pkt) => {
      if (session.closed) return
      if (!session.helloDone) {
        if (pkt.kind !== KIND_JSON) {
          sendDhtJson({ type: 'bridge-error', code: 400, message: 'Expected JSON hello handshake first' })
          cleanup('bad-hello-kind')
          return
        }
        let msg
        try { msg = JSON.parse(pkt.text) } catch {
          sendDhtJson({ type: 'bridge-error', code: 400, message: 'Malformed JSON hello' })
          cleanup('bad-hello-json')
          return
        }
        const checked = validateHello(msg)
        if (checked.error) {
          sendDhtJson({ type: 'bridge-error', code: 400, message: checked.error })
          cleanup(msg?.type === 'hello' ? 'invalid-hello' : 'missing-hello', { graceful: true })
          return
        }
        openUpstream(checked.value)
        return
      }

      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        if (pkt.kind === KIND_JSON) session.ws.send(pkt.text)
        else session.ws.send(pkt.payload, { binary: true })
      } else if (session.queued.length < 32) {
        session.queued.push(pkt)
      }
    }, { maxBytes: MAX_CLIENT_PACKET_BYTES })

    socket.on('data', (chunk) => {
      try {
        decoder.push(chunk)
      } catch (err) {
        sendDhtJson({ type: 'bridge-error', code: 400, message: err.message })
        cleanup('decode-error', { graceful: true })
      }
    })
    socket.on('error', (err) => {
      onError(err)
      cleanup('socket-error')
    })
    socket.on('close', () => cleanup('socket-closed'))
    socket.on('end', () => cleanup('socket-ended'))
  })

  await server.listen(resolvedKeyPair)
  const dhtKey = resolvedKeyPair.publicKey.toString('hex')
  const bootstrapHint = isPublicBootstrap(bootstrap) ? null : (Array.isArray(bootstrap) ? bootstrap[0] : String(bootstrap))
  const joinCode = encodeJoinCode({
    dhtKey,
    endpoints,
    invite,
    scale,
    strategy,
    bootstrap: bootstrapHint,
  })

  // No WAN host here: stdout and the ready-file must not leak the operator's public IP.
  const nat = {
    port: typeof dht.port === 'number' ? dht.port : 0,
    firewalled: Boolean(dht.firewalled),
    holePunchable: typeof dht.port === 'number' && dht.port > 0,
  }

  return {
    dhtKey,
    joinCode,
    nat,
    activeClients: () => sessions.size,
    async close() {
      if (closed) return
      closed = true
      for (const s of [...sessions]) {
        if (s.ws) { try { s.ws.terminate() } catch {} }
        try { s.socket.destroy() } catch {}
      }
      sessions.clear()
      await server.close().catch(() => {})
      await closeDht(dht).catch(() => {})
    },
  }
}

export const BRIDGE_USAGE = `Usage: node swarm/dht-bridge.mjs --target ws://127.0.0.1:8081/play [options]
  --bootstrap public|HOST:PORT   DHT bootstrap (default: public)
  --invite TOKEN                 Signed client invite token baked into join code
  --invite-file PATH             Extract invite/endpoints/defaults from doom-client.html
  --endpoint URL                 Direct ws:// or wss:// endpoint (repeatable)
  --scale 1|2x1|2                Default scale baked into join code (default: 2)
  --strategy STRAT               Default strategy baked into join code (default: split)
  --max-clients N                Max concurrent DHT clients, positive integer (default: 32)
  --key-file PATH                Optional persistent 32-byte hex seed file
  --out-code PATH                Write doomswarm://join#... code to file (0600)
  --ready-file PATH              Write ready metadata JSON to file (0600)`

export function parseBridgeArgs(argv) {
  const out = { endpoint: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { out.help = true; continue }
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`)
    const name = a.slice(2)
    const v = argv[++i]
    if (v === undefined) throw new Error(`Missing value for ${a}`)
    if (name === 'endpoint') out.endpoint.push(v)
    else out[name] = v
  }
  return out
}

export function parseMaxClients(value) {
  if (value === undefined) return DEFAULT_MAX_CLIENTS
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new Error('--max-clients must be a positive integer')
  return n
}

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const o = parseBridgeArgs(argv)
  if (o.help) { log(BRIDGE_USAGE); return 0 }
  if (!o.target) throw new Error('--target ws://.../play is required')
  const maxClients = parseMaxClients(o['max-clients'])

  let invite = o.invite ?? ''
  let endpoints = [...o.endpoint]
  let scale = o.scale ?? '2'
  let strategy = o.strategy ?? 'split'

  if (o['invite-file']) {
    const html = await readFile(o['invite-file'], 'utf8')
    const cfg = extractConfigFromHtml(html)
    if (cfg) {
      if (!invite && typeof cfg.inviteToken === 'string') invite = cfg.inviteToken
      if (!endpoints.length && Array.isArray(cfg.endpoints)) endpoints = cfg.endpoints
      if (!o.scale && cfg.defaults?.scale) scale = cfg.defaults.scale
      if (!o.strategy && cfg.defaults?.strategy) strategy = cfg.defaults.strategy
    }
  }

  let seed = null
  if (o['key-file']) {
    const keyPath = resolve(o['key-file'])
    try {
      const saved = JSON.parse(await readFile(keyPath, 'utf8'))
      if (saved?.seed) seed = saved.seed
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      seed = randomBytes(32).toString('hex')
      await mkdir(dirname(keyPath), { recursive: true })
      await writeFile(keyPath, JSON.stringify({ seed }, null, 2) + '\n', { mode: 0o600 })
    }
  }

  const bridge = await createDhtBridge({
    targetUrl: o.target,
    bootstrap: o.bootstrap ?? 'public',
    seed,
    endpoints,
    invite,
    scale,
    strategy,
    maxClients,
  })

  if (o['out-code']) {
    const outPath = resolve(o['out-code'])
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, `${bridge.joinCode}\n`, { mode: 0o600 })
  }
  if (o['ready-file']) {
    const readyPath = resolve(o['ready-file'])
    await mkdir(dirname(readyPath), { recursive: true })
    await writeFile(readyPath, JSON.stringify({
      dhtKey: bridge.dhtKey,
      joinCode: bridge.joinCode,
      nat: bridge.nat,
      target: o.target,
    }, null, 2) + '\n', { mode: 0o600 })
  }

  log(JSON.stringify({
    ok: true,
    status: 'listening',
    dhtKey: bridge.dhtKey,
    nat: bridge.nat,
    joinCode: bridge.joinCode,
  }))

  await new Promise((res) => {
    process.once('SIGINT', res)
    process.once('SIGTERM', res)
  })
  await bridge.close()
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then((code) => { process.exitCode = code }, (err) => {
    console.error(`dht-bridge: ${err.message}`)
    process.exitCode = 1
  })
}
