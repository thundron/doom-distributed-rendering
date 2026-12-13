#!/usr/bin/env node
// Multi-user Swarm Gateway: serves the standalone HTML client, authenticates
// invites, places each player's session into an MMO-style worker layer via the
// scheduler, and streams v2 frames per user over one WebSocket each.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { isIPv6 } from 'node:net'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import {
  canonicalJson, decodeToken, encodeToken, issueGrant, keyPairFromSeed, verifyChallenge, verifyGrant,
} from '../shared/auth.mjs'
import { parseScale, roleAllowed, STRATEGIES } from '../shared/tiles.mjs'
import { sanitizeGameId, sanitizePlayerName, verifyPlayerChallenge, verifyPlayerChallengeKeet } from '../shared/identity.mjs'
import { createScheduler } from './scheduler.mjs'
import { buildStandaloneHtml } from '../client/build-html.mjs'
import { command, clampLook, encodeFrameV2, palettesEqual, parseClientMessageV2, KEY, MODE_KEYS } from '../client/protocol.mjs'

export const TIC_MS = 1000 / 35
export const MAX_PENDING_TICS = 16
export const MAX_ROOM_PLAYERS = 4
export const PLAYER_COLORS = Object.freeze(['Green', 'Indigo', 'Brown', 'Red'])
export const MAX_ROOM_HISTORY = 126_000 // ~1 hour of room tics at 35 Hz
const IDLE_CMD = Object.freeze({ forward: 0, side: 0, turn: 0, buttons: 0 })
const MAX_CLIENT_IN_FLIGHT = 3
const MAX_WS_BUFFERED = 128 * 1024
const ACK_TIMEOUT_MS = 5000
const HUD_MS = 200
const CONFIG_WINDOW_MS = 150
const MAX_BODY = 8 * 1024
const HEX64 = /^[0-9a-f]{64}$/i
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
const IPV6_CHARS_RE = /^[0-9A-Fa-f:.]+$/
const SECURITY_HEADERS = Object.freeze({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
const MAX_SSE_CLIENTS = 16
const EVENT_RING = 100
const RECENT_EVENTS = 50
const RENDER_HISTORY = 24
const KBPS_HISTORY = 30
const TELEMETRY_TICK_MS = 1000
const RATE_WINDOW_MS = 1000
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// Accepts only `hostname`, `IPv4`, `[IPv6]` (optionally followed by `:port`), or `host:port`.
// Returns the header value when it is safe to reflect into a URL, otherwise null.
export function safeHostHeader(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null
  if (/[\x00-\x1f\x7f\s/@?#]/.test(raw)) return null
  let host = raw
  let port = null
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']')
    if (close < 0) return null
    const inner = raw.slice(1, close)
    if (!IPV6_CHARS_RE.test(inner) || !isIPv6(inner)) return null
    host = raw.slice(0, close + 1)
    const rest = raw.slice(close + 1)
    if (rest) {
      if (rest[0] !== ':') return null
      port = rest.slice(1)
    }
  } else {
    const colon = raw.indexOf(':')
    if (colon >= 0) {
      host = raw.slice(0, colon)
      port = raw.slice(colon + 1)
    }
    if (!HOSTNAME_RE.test(host)) return null
  }
  if (port !== null && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) return null
  return raw
}

function json(res, code, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((res, rej) => {
    const chunks = []
    let n = 0
    req.on('data', (c) => {
      n += c.length
      if (n > MAX_BODY) { rej(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rej)
  })
}

function rejectUpgrade(socket, status) {
  try { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) } catch {}
  socket.destroy()
}

function roleAllowedSafe(allowed, role) {
  if (role === '*') return Array.isArray(allowed) ? allowed.includes('*') : allowed === null || allowed === '*'
  try { return roleAllowed(allowed, role) } catch { return false }
}

const candId = (id) => id.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32)

export function createSwarmGateway({
  swarmId = null, root = null, seed = null, keyPair = null, grant = null, bootstrap = 'public', disableDht = false,
  workers = [], defaultScale = '2', defaultStrategy = 'split', defaultMode = 'solo', maxUsers = 32, defaultLayerSize = 2, maxRenderMs = 24,
  openDemo = false, host = '0.0.0.0', port = 8080, publicEndpoints = [], prebuiltHtml = null, binary, wad, onError = console.error,
  openFleet: openFleetImpl = null, serveClient = true, maxRoomHistory = MAX_ROOM_HISTORY, onEvent = null,
} = {}) {
  if (!MODE_KEYS.includes(defaultMode)) throw new Error(`defaultMode must be one of ${MODE_KEYS.join(', ')}`)
  if (!Number.isInteger(maxRoomHistory) || maxRoomHistory <= 0) throw new Error('maxRoomHistory must be a positive integer')
  swarmId = swarmId ?? root?.swarmId ?? grant?.swarmId ?? null
  const kp = keyPair ?? (seed ? keyPairFromSeed(seed) : null)
  const scheduler = createScheduler({ defaultLayerSize, maxRenderMs })
  for (const w of workers) scheduler.registerWorker(w)
  const users = new Map()
  const rooms = new Map()
  const paintedCounts = new Map() // workerId -> painted frames
  let userSeq = 0
  let closed = false

  // ---- Live telemetry: sanitized stats, bounded event ring, SSE fan-out (no IPs, keys or tokens) ----
  const totals = { joins: 0, leaves: 0, transfers: 0, framesSent: 0, bytesSent: 0 }
  const startedAt = Date.now()
  const events = []
  let eventSeq = 0
  const sseClients = new Set()
  const kbpsHistory = []
  const renderHistory = new Map() // workerId -> recent render arrival samples (ms)

  function pushBounded(list, value, max) {
    list.push(value)
    while (list.length > max) list.shift()
  }

  function pruneWindow(list, now) {
    while (list.length && now - (typeof list[0] === 'number' ? list[0] : list[0].t) > RATE_WINDOW_MS) list.shift()
  }

  function recentBytes(u, now) {
    pruneWindow(u.byteWindow, now)
    let n = 0
    for (const s of u.byteWindow) n += s.n
    return n
  }

  const kbpsOf = (bytes) => Math.round(bytes * 8 / RATE_WINDOW_MS * 10) / 10

  function currentKbps(now) {
    let n = 0
    for (const u of users.values()) n += recentBytes(u, now)
    return kbpsOf(n)
  }

  function pushRender(workerId, ms) {
    let list = renderHistory.get(workerId)
    if (!list) { list = []; renderHistory.set(workerId, list) }
    pushBounded(list, Math.round(ms * 10) / 10, RENDER_HISTORY)
  }

  function sseFrame(event, data) {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  }

  function recordEvent(kind, fields = {}) {
    const ev = { seq: ++eventSeq, ts: Date.now(), kind, ...fields }
    events.push(ev)
    while (events.length > EVENT_RING) events.shift()
    if (onEvent) {
      try { onEvent(ev) } catch (err) { onError(err) }
    }
    const frame = sseFrame('event', ev)
    for (const res of sseClients) {
      try { res.write(frame) } catch { sseClients.delete(res) }
    }
    return ev
  }

  // Room roster shared by HUD (`roomPlayersList`) and public status. Never includes session ids or addresses.
  function roomPlayerList(room) {
    const out = []
    room.slots.forEach((m, slot) => {
      if (m && !m.stopped) {
        out.push({ slot, color: PLAYER_COLORS[slot], name: m.identity.name, keyShort: m.identity.keyShort, keetId: m.identity.keetId ?? null, keetShort: m.identity.keetShort ?? null, authKind: m.identity.authKind ?? 'none', verified: m.identity.verified, sourceGame: m.identity.sourceGame })
      }
    })
    return out
  }

  function telemetryTick() {
    const now = Date.now()
    pushBounded(kbpsHistory, currentKbps(now), KBPS_HISTORY)
    if (sseClients.size === 0) return
    const frame = sseFrame('status', publicStatus())
    for (const res of sseClients) {
      try { res.write(frame) } catch { sseClients.delete(res) }
    }
  }
  const telemetryTimer = setInterval(telemetryTick, TELEMETRY_TICK_MS)
  telemetryTimer.unref?.()

  const getOpenFleet = async () => openFleetImpl ?? (await import('../fleet/session.mjs')).openFleet

  function clientToken() {
    if (!root) return ''
    return encodeToken(issueGrant(root, { kind: 'client', subject: '*', roles: ['*'], maxSlots: 16, label: 'gateway-client', ttlMs: 7 * 24 * 3600_000 }))
  }

  function html(endpoints) {
    if (prebuiltHtml) return prebuiltHtml
    return buildStandaloneHtml({
      swarmId: swarmId ?? '', endpoints, inviteToken: clientToken(), title: 'Distributed Doom · Swarm',
      defaults: { scale: defaultScale, strategy: defaultStrategy, mode: defaultMode },
    })
  }

  function status() {
    const snap = scheduler.snapshot()
    return {
      swarmId, maxUsers, defaultScale, defaultStrategy, defaultMode, ...snap, activeUsers: users.size,
      workers: snap.workers.map(w => ({ ...w, painted: paintedCounts.get(w.id) ?? 0 })),
      rooms: [...rooms.values()].map(r => ({
        id: r.id, mode: r.mode, players: r.activeCount(), capacity: MAX_ROOM_PLAYERS, tic: r.seq,
      })),
    }
  }

  // Public projection for GET /status.json: no worker keys, LAN directAddrs, or session candidates.
  function playerView(u, now) {
    const inRoom = Boolean(u.room)
    pruneWindow(u.fpsWindow, now)
    return {
      id: u.id, name: u.identity.name, keyShort: u.identity.keyShort, publicKey: u.identity.publicKey,
      keetId: u.identity.keetId ?? null, keetShort: u.identity.keetShort ?? null, authKind: u.identity.authKind ?? 'none',
      verified: u.identity.verified, sourceGame: u.identity.sourceGame, via: u.via,
      mode: u.mode, roomId: inRoom ? u.room.id : null,
      playerSlot: inRoom ? u.playerSlot : null,
      playerColor: inRoom ? PLAYER_COLORS[u.playerSlot] : null,
      layerId: u.assignment?.layerId ?? null,
      workers: u.assignment?.candidates?.length ?? 0,
      scale: u.scale, strategy: u.strategy, serverFps: u.fpsWindow.length,
      rttMs: u.rttMs, kbps: kbpsOf(recentBytes(u, now)),
      framesSent: u.framesSent, framesPainted: u.framesPainted,
      connectedSec: Math.floor((now - u.connectedAt) / 1000),
    }
  }

  // Public projection for GET /status.json and the /events SSE stream. Never includes worker keys,
  // directAddrs, session candidates, client IPs, invite tokens, or private seeds.
  function publicStatus() {
    const snap = scheduler.snapshot()
    const now = Date.now()
    const liveUsers = [...users.values()]
    const fps = liveUsers.reduce((n, u) => { pruneWindow(u.fpsWindow, now); return n + u.fpsWindow.length }, 0)
    return {
      swarmId, maxUsers, defaultScale, defaultStrategy, defaultMode,
      activeUsers: users.size,
      uptimeSec: Math.floor((now - startedAt) / 1000),
      totals: { ...totals },
      throughput: { kbps: currentKbps(now), fps, historyKbps: [...kbpsHistory] },
      totalSlots: snap.totalSlots,
      usedSlots: snap.usedSlots,
      freeSlots: snap.freeSlots,
      layers: snap.layers.map(l => ({
        id: l.id, totalSlots: l.totalSlots, usedSlots: l.usedSlots,
        freeSlots: Math.max(0, l.totalSlots - l.usedSlots), workers: l.workers,
      })),
      workers: snap.workers.map(w => ({
        id: w.id, layerId: w.layerId, via: w.via, activeSlots: w.activeSlots, maxSlots: w.maxSlots,
        meanRenderMs: w.meanRenderMs, painted: paintedCounts.get(w.id) ?? 0, healthy: w.healthy,
        renderHistory: [...(renderHistory.get(w.id) ?? [])],
      })),
      rooms: [...rooms.values()].map(r => ({
        id: r.id, mode: r.mode, players: r.activeCount(), capacity: MAX_ROOM_PLAYERS, tic: r.seq,
        maxHistory: maxRoomHistory,
        historyPct: Math.min(100, Math.round(r.history.length / maxRoomHistory * 100)),
        historyFull: r.historyFull,
        members: roomPlayerList(r),
      })),
      players: liveUsers.map(u => playerView(u, now)),
      recentEvents: events.slice(-RECENT_EVENTS),
    }
  }

  function createRoom(mode) {
    const prefix = mode === 'deathmatch' ? 'dm' : 'coop'
    let n = 0
    while (rooms.has(`${prefix}-${n}`)) n++
    const id = `${prefix}-${n}`
    const room = {
      id, mode, slots: [null, null, null, null], seq: 0, history: [], historyFull: false, ticTimer: null, restartGen: 0,
      activeCount() {
        let count = 0
        for (const m of this.slots) if (m) count++
        return count
      },
      freeSlot() {
        for (let i = 0; i < MAX_ROOM_PLAYERS; i++) if (!this.slots[i]) return i
        return -1
      },
    }
    rooms.set(id, room)
    return room
  }

  // A room can be caught up by a joining player only while its full tic history is still retained.
  function roomCatchupAvailable(room) {
    return !room.historyFull && room.history.length >= room.seq && room.seq < maxRoomHistory
  }

  function resetRoomTimeline(room) {
    clearInterval(room.ticTimer)
    room.ticTimer = null
    room.seq = 0
    room.history = []
    room.historyFull = false
  }

  function findOrCreateRoom(mode) {
    for (const room of rooms.values()) {
      if (room.mode === mode && !room.historyFull && room.seq < maxRoomHistory && room.history.length < maxRoomHistory && room.freeSlot() !== -1) {
        return room
      }
    }
    return createRoom(mode)
  }

  function leaveRoom(u) {
    const room = u.room
    if (!room) return
    if (u.playerSlot !== null && room.slots[u.playerSlot] === u) {
      room.slots[u.playerSlot] = null
    }
    u.room = null
    u.playerSlot = null
    u.roomLive = false
    if (room.activeCount() === 0) {
      clearInterval(room.ticTimer)
      room.ticTimer = null
      rooms.delete(room.id)
    } else {
      for (const m of room.slots) {
        if (m && !m.stopped && m.assignment) publishHud(m)
      }
    }
  }

  async function registerFromRequest(body) {
    if (!swarmId) return [403, { ok: false, error: 'gateway has no swarmId' }]
    let msg
    try { msg = JSON.parse(body) } catch { return [400, { ok: false, error: 'invalid JSON' }] }
    const { workerId, publicKey, directAddr, roles, maxSlots, label, location, site, layerId, grant: g, ts, sig } = msg ?? {}
    if (typeof workerId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(workerId)) return [400, { ok: false, error: 'invalid workerId' }]
    if (typeof publicKey !== 'string' || !HEX64.test(publicKey)) return [400, { ok: false, error: 'invalid publicKey' }]
    if (!Number.isFinite(Number(ts)) || Math.abs(Date.now() - Number(ts)) > 120_000) return [403, { ok: false, error: 'stale registration' }]
    const v = verifyGrant(g, swarmId, { expectedKind: 'worker', expectedSubject: publicKey })
    if (!v.ok) return [403, { ok: false, error: v.reason }]
    if (typeof sig !== 'string' || !/^[0-9a-f]{128}$/i.test(sig)) return [403, { ok: false, error: 'bad signature' }]
    const signed = canonicalJson({ workerId, publicKey, directAddr: directAddr ?? null, roles: roles ?? g.roles, maxSlots: maxSlots ?? g.maxSlots, ts })
    if (!verifyChallenge(Buffer.from(signed), Buffer.from(sig, 'hex'), publicKey)) return [403, { ok: false, error: 'bad signature' }]
    let effRoles = g.roles
    if (Array.isArray(roles)) {
      effRoles = roles.filter(r => typeof r === 'string' && roleAllowedSafe(g.roles, r))
      if (!effRoles.length) return [403, { ok: false, error: 'no permitted roles' }]
    }
    const cap = Number.isInteger(maxSlots) && maxSlots > 0 ? Math.min(maxSlots, g.maxSlots) : g.maxSlots
    const w = scheduler.registerWorker({
      id: workerId, key: publicKey.toLowerCase(), directAddr: typeof directAddr === 'string' ? directAddr : null,
      roles: effRoles, maxSlots: cap, label: typeof label === 'string' ? label.slice(0, 80) : '',
      location: typeof location === 'string' ? location.slice(0, 80) : '', site: typeof site === 'string' && site ? site.slice(0, 40) : 'local',
      layerId: typeof layerId === 'string' && layerId ? layerId.slice(0, 40) : null,
    })
    recordEvent('worker', { action: 'registered', worker: workerId, layerId: w.layerId, maxSlots: cap })
    return [200, { ok: true, workerId, layerId: w.layerId }]
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x')
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'content-type' })
        return res.end()
      }
      if (serveClient && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/client.html')) {
        const safeHost = safeHostHeader(req.headers.host)
        const endpoints = [...(safeHost ? [`ws://${safeHost}/play`] : []), ...publicEndpoints]
        const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, 'X-Frame-Options': 'DENY' }
        if (url.searchParams.get('download') === '1') headers['Content-Disposition'] = 'attachment; filename="doom-client.html"'
        res.writeHead(200, headers)
        return res.end(html(endpoints))
      }
      if (req.method === 'GET' && url.pathname === '/status.json') return json(res, 200, publicStatus())
      if (req.method === 'GET' && url.pathname === '/events') {
        if (closed || sseClients.size >= MAX_SSE_CLIENTS) return json(res, 503, { ok: false, error: 'event stream unavailable' })
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*', Connection: 'keep-alive', ...SECURITY_HEADERS,
        })
        res.write(sseFrame('status', publicStatus()))
        sseClients.add(res)
        const drop = () => sseClients.delete(res)
        req.on('close', drop)
        res.on('close', drop)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/workers/register') {
        let body
        try { body = await readBody(req) } catch (e) { return json(res, e.code ?? 400, { ok: false, error: e.message }) }
        const [code, out] = await registerFromRequest(body)
        return json(res, code, out)
      }
      json(res, 404, { ok: false, error: 'not found' })
    } catch (err) {
      onError(err)
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' })
      else res.destroy()
    }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    let url
    try { url = new URL(req.url, 'http://x') } catch { return rejectUpgrade(socket, '400 Bad Request') }
    if (url.pathname !== '/play') return rejectUpgrade(socket, '404 Not Found')
    if (closed) return rejectUpgrade(socket, '503 Service Unavailable')
    if (!openDemo) {
      if (!swarmId) return rejectUpgrade(socket, '403 Forbidden')
      const swarmParam = url.searchParams.get('swarm')
      if (swarmParam !== null && swarmParam.toLowerCase() !== swarmId.toLowerCase()) return rejectUpgrade(socket, '403 Forbidden')
      const inv = decodeToken(url.searchParams.get('invite') ?? '')
      if (!verifyGrant(inv, swarmId, { expectedKind: 'client' }).ok) return rejectUpgrade(socket, '403 Forbidden')
    }
    if (users.size >= maxUsers) return rejectUpgrade(socket, '503 Service Unavailable')
    wss.handleUpgrade(req, socket, head, (ws) => startUser(ws, req))
  })

  function hudWorkers(assignment) {
    const snap = scheduler.snapshot()
    const layerSet = assignment?.layerIds?.length
      ? new Set(assignment.layerIds)
      : assignment?.layerId ? new Set(String(assignment.layerId).split('+')) : null
    const workerSet = assignment?.candidates?.length ? new Set(assignment.candidates.map(c => c.workerId)) : null
    return snap.workers.filter(w => !layerSet || layerSet.has(w.layerId) || workerSet?.has(w.id)).map(w => ({
      id: w.id, via: w.via, activeSlots: w.activeSlots, maxSlots: w.maxSlots,
      painted: paintedCounts.get(w.id) ?? 0, meanRenderMs: w.meanRenderMs,
    }))
  }

  function startUser(ws, req = null) {
    // Only trust the DHT-bridge tag when the connection itself originates from loopback.
    const remote = req?.socket?.remoteAddress ?? ''
    const clientVia = LOOPBACK_ADDRS.has(remote) && req?.headers?.['x-doom-client-via'] === 'dht' ? 'dht' : 'ws'
    const userId = `u-${++userSeq}`
    const u = {
      id: userId, ws, scale: parseScale(defaultScale).id, strategy: defaultStrategy, mode: defaultMode, gen: 0,
      room: null, playerSlot: null, roomLive: false,
      assignment: null, fleet: null, ticTimer: null, ackTimer: null, startTimer: null,
      keys: 0, tapped: 0, look: 0, issued: 0, completed: 0, inFlight: new Map(),
      waiting: null, lastPalette: null, lastSentSeq: 0, seqBase: 0, lastWireSeq: 0, lastHud: 0, hudTimer: null, stopped: false,
      fpsWindow: [], idMap: new Map(),
      challenge: null, connectedAt: Date.now(), framesSent: 0, framesPainted: 0, bytesSent: 0, byteWindow: [],
      rttMs: null, via: clientVia,
      identity: { name: `Player-${userId}`, publicKey: null, keyShort: null, keetId: null, keetShort: null, authKind: 'none', verified: false, sourceGame: null },
    }
    users.set(userId, u)
    const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)) }
    u.send = send
    u.challenge = randomBytes(32).toString('hex')
    send({ type: 'welcome', sessionId: u.id, challenge: u.challenge, swarmId })
    totals.joins++
    recordEvent('join', { player: u.id, via: clientVia })

    ws.on('message', (raw, isBinary) => {
      if (u.stopped) return
      const msg = parseClientMessageV2(isBinary ? undefined : raw.toString('utf8'), isBinary)
      if (!msg) return
      if (msg.type === 'input') {
        u.tapped |= msg.keys & ~u.keys & (KEY.fire | KEY.use)
        u.keys = msg.keys
      } else if (msg.type === 'look') u.look = clampLook(u.look + msg.dx)
      else if (msg.type === 'release') { u.keys = 0; u.tapped = 0; u.look = 0 }
      else if (msg.type === 'ping') {
        if (msg.rtt !== undefined) u.rttMs = msg.rtt
        send({ type: 'pong', t: msg.t })
      } else if (msg.type === 'identify') onIdentify(u, msg)
      else if (msg.type === 'transfer') {
        totals.transfers++
        recordEvent('transfer', { player: u.id, target: msg.target, name: u.identity.name, verified: u.identity.verified })
        send({ type: 'transfer-ack', target: msg.target, sessionId: u.id })
      }
      else if (msg.type === 'painted') onPainted(u, msg.seq)
      else if (msg.type === 'restart') {
        recordEvent('restart', { player: u.id, roomId: u.room ? u.room.id : null })
        if (u.startTimer) { clearTimeout(u.startTimer); u.startTimer = null; void openSession(u, null) }
        else if (u.room) void restartRoom(u.room)
        else void openSession(u, null)
      } else if (msg.type === 'config') {
        const prev = u.fleet || u.assignment ? { scale: u.scale, strategy: u.strategy, mode: u.mode } : null
        const scale = msg.scale ?? u.scale
        const strategy = msg.strategy ?? u.strategy
        const mode = msg.mode ?? u.mode
        const modeChanged = mode !== u.mode
        const changed = scale !== u.scale || strategy !== u.strategy || modeChanged
        if (!u.startTimer && changed && !modeChanged && u.mode !== 'solo' && u.room && !roomCatchupAvailable(u.room)) {
          if (u.room.activeCount() > 1) {
            // Other players are live in this room: keep the current session running and refuse the switch.
            u.send({ type: 'error', message: 'Room passed 1h catch-up window; click Restart to reset room before switching scale/strategy', reverted: prev })
            return
          }
          resetRoomTimeline(u.room)
          u.send({ type: 'status', text: `Room ${u.room.id} reset after catch-up window…` })
        }
        u.scale = scale; u.strategy = strategy; u.mode = mode
        if (changed) recordEvent('switch', { player: u.id, scale, strategy, mode })
        if (u.startTimer) { clearTimeout(u.startTimer); u.startTimer = null; void openSession(u, null) }
        else if (changed) void openSession(u, prev, { keepRoom: !modeChanged && u.mode !== 'solo' })
      }
    })
    ws.on('close', () => stopUser(u))
    ws.on('error', () => stopUser(u))
    u.startTimer = setTimeout(() => { u.startTimer = null; void openSession(u) }, CONFIG_WINDOW_MS)
  }

  function teardownSessionSync(u, { keepRoom = false } = {}) {
    const gen = ++u.gen
    clearInterval(u.ticTimer); u.ticTimer = null
    clearTimeout(u.ackTimer); u.ackTimer = null
    clearTimeout(u.hudTimer); u.hudTimer = null
    u.roomLive = false
    if (!keepRoom) leaveRoom(u)
    const fleet = u.fleet
    u.fleet = null
    if (u.assignment) { scheduler.releaseSession(u.id); u.assignment = null }
    u.issued = 0; u.completed = 0; u.inFlight.clear(); u.waiting = null
    // Wire seqs stay monotonic across session switches so clients never drop new frames as stale.
    u.seqBase = u.lastWireSeq
    u.lastPalette = null; u.lastSentSeq = 0; u.lastHud = 0; u.idMap = new Map()
    return { gen, fleet }
  }

  async function teardownSession(u, opts) {
    const { gen, fleet } = teardownSessionSync(u, opts)
    if (fleet) await fleet.close().catch(() => {})
    return gen
  }

  async function restartRoom(room) {
    if (closed || !rooms.has(room.id)) return
    const rGen = ++room.restartGen
    clearInterval(room.ticTimer)
    room.ticTimer = null
    const members = room.slots.filter(m => m && !m.stopped)
    for (const m of members) {
      m.gen++
      m.roomLive = false
    }
    room.seq = 0
    room.history = []
    room.historyFull = false
    await Promise.all(members.map(m => teardownSession(m, { keepRoom: true })))
    if (closed || !rooms.has(room.id) || rGen !== room.restartGen) return
    const stillIn = members.filter(m => !m.stopped && m.room === room)
    for (const m of stillIn) {
      m.send({ type: 'status', text: `Room ${room.id} restarting…` })
      void openSession(m, null, { keepRoom: true })
    }
  }

  async function openSession(u, fallback = null, { keepRoom = false, historyRetried = false } = {}) {
    const gen = await teardownSession(u, { keepRoom })
    if (gen !== u.gen || u.stopped || closed) return

    let room = null
    if (u.mode !== 'solo') {
      if (keepRoom && u.room && u.room.mode === u.mode && u.playerSlot !== null && u.room.slots[u.playerSlot] === u) {
        room = u.room
      } else {
        room = findOrCreateRoom(u.mode)
        const slot = room.freeSlot()
        room.slots[slot] = u
        u.room = room
        u.playerSlot = slot
        u.roomLive = false
      }
    }

    const assignment = scheduler.assignSession(u.id, { strategy: u.strategy, scale: u.scale, preferDirect: true })
    if (!assignment) {
      if (fallback) {
        const failedStrategy = u.strategy
        const sameRoom = fallback.mode === u.mode && u.mode !== 'solo'
        if (!sameRoom) leaveRoom(u)
        u.scale = fallback.scale
        u.strategy = fallback.strategy
        u.mode = fallback.mode
        u.send({ type: 'error', message: `Cannot switch to ${failedStrategy} (insufficient distinct workers/slots); reverted to ${fallback.strategy}`, reverted: fallback })
        void openSession(u, null, { keepRoom: sameRoom })
        return
      }
      leaveRoom(u)
      u.send({ type: 'error', message: 'Swarm at capacity; no worker slots available' })
      u.stopped = true
      users.delete(u.id)
      u.ws.close(1013, 'capacity')
      return
    }
    u.assignment = assignment
    const idMap = new Map()
    const candidates = assignment.candidates.map(c => {
      const id = candId(c.id)
      idMap.set(id, c.workerId)
      return { id, label: c.label || c.workerId, location: c.location || '', slot: c.slot, key: c.key, ...(c.directAddr ? { directAddr: c.directAddr } : {}) }
    })
    u.idMap = idMap
    const config = { strategy: assignment.strategy, tileCount: assignment.tileCount, scale: assignment.scale, candidates }
    const statusText = room
      ? `Room ${room.id} · P${u.playerSlot + 1} (${PLAYER_COLORS[u.playerSlot]}) · Layer ${assignment.layerId} · ${assignment.strategy} · scale ${assignment.scale}`
      : `Layer ${assignment.layerId} · ${assignment.strategy} · scale ${assignment.scale}`
    u.send({ type: 'status', text: statusText })
    let fleet
    try {
      const openFleet = await getOpenFleet()
      if (room) {
        fleet = await openFleet({
          config, bootstrap, scale: assignment.scale,
          players: MAX_ROOM_PLAYERS, player: u.playerSlot, deathmatch: u.mode === 'deathmatch' ? 2 : 0,
          keyPair: kp ?? undefined, grant: grant ?? undefined, preferDirect: true, disableDht,
          options: { historyMax: maxRoomHistory },
        })
      } else {
        fleet = await openFleet({
          config, bootstrap, scale: assignment.scale,
          keyPair: kp ?? undefined, grant: grant ?? undefined, preferDirect: true, disableDht,
        })
      }
    } catch (err) {
      if (gen !== u.gen) return
      onError(err)
      if (fallback) {
        const failedStrategy = u.strategy
        const sameRoom = fallback.mode === u.mode && u.mode !== 'solo'
        if (!sameRoom) leaveRoom(u)
        u.scale = fallback.scale
        u.strategy = fallback.strategy
        u.mode = fallback.mode
        u.send({ type: 'error', message: `Switch to ${failedStrategy} failed (${err.message}); reverted to ${fallback.strategy}`, reverted: fallback })
        void openSession(u, null, { keepRoom: sameRoom && !(u.room && !roomCatchupAvailable(u.room)) })
        return
      }
      u.send({ type: 'error', message: `Fleet open failed: ${err.message}` })
      stopUser(u)
      u.ws.close(1011, 'fleet open failed')
      return
    }
    if (gen !== u.gen || u.stopped || closed) { await fleet.close().catch(() => {}); return }

    if (room) {
      if (u.room !== room) { await fleet.close().catch(() => {}); return }
      try {
        let synced = 0
        while (synced < room.seq) {
          if (gen !== u.gen || u.stopped || u.room !== room || closed) {
            await fleet.close().catch(() => {})
            return
          }
          if (room.history.length < room.seq) {
            // The room outgrew its retained history while this fleet was opening.
            room.historyFull = true
            if (keepRoom && room.activeCount() <= 1) {
              // Sole occupant: restart the room timeline; the freshly opened fleet is already at tic 0.
              resetRoomTimeline(room)
              u.send({ type: 'status', text: `Room ${room.id} reset after catch-up window…` })
              break
            }
            if (!historyRetried) {
              await fleet.close().catch(() => {})
              leaveRoom(u)
              u.send({ type: 'status', text: `Room ${room.id} exceeded catch-up window; moving to a fresh room…` })
              return openSession(u, null, { keepRoom: false, historyRetried: true })
            }
            throw new Error('Room history exceeded catch-up window')
          }
          const slice = room.history.slice(synced, room.seq)
          synced += slice.length
          await fleet.fastForward(slice)
        }
      } catch (err) {
        await fleet.close().catch(() => {})
        if (gen !== u.gen) return
        onError(err)
        if (fallback) {
          const sameRoom = fallback.mode === u.mode && u.mode !== 'solo'
          if (!sameRoom) leaveRoom(u)
          u.scale = fallback.scale
          u.strategy = fallback.strategy
          u.mode = fallback.mode
          u.send({ type: 'error', message: `Room catch-up failed (${err.message}); reverted to ${fallback.strategy}`, reverted: fallback })
          void openSession(u, null, { keepRoom: sameRoom && roomCatchupAvailable(u.room ?? room) })
          return
        }
        u.send({ type: 'error', message: `Room catch-up failed: ${err.message}` })
        stopUser(u)
        u.ws.close(1011, 'catch-up failed')
        return
      }
      if (gen !== u.gen || u.stopped || u.room !== room || closed) { await fleet.close().catch(() => {}); return }
      u.fleet = fleet
      u.started = Date.now()
      u.roomLive = true
      if (!room.ticTimer) {
        room.ticTimer = setInterval(() => roomTic(room), TIC_MS)
      }
      for (const m of room.slots) {
        if (m && !m.stopped && m.assignment) publishHud(m)
      }
      return
    }

    u.fleet = fleet
    u.started = Date.now()
    u.ticTimer = setInterval(() => tic(u, gen), TIC_MS)
  }

  function roomTic(room) {
    if (closed || !rooms.has(room.id)) return
    const seq = ++room.seq
    const cmds = new Array(MAX_ROOM_PLAYERS)
    for (let slot = 0; slot < MAX_ROOM_PLAYERS; slot++) {
      const m = room.slots[slot]
      if (m && !m.stopped && m.roomLive) {
        const dx = Math.max(-512, Math.min(512, Math.trunc(m.look)))
        m.look = 0
        const c = command(seq, m.keys | m.tapped, dx)
        c.turn = Math.max(-32768, Math.min(32767, c.turn))
        m.tapped = 0
        cmds[slot] = { forward: c.forward, side: c.side, turn: c.turn, buttons: c.buttons }
      } else {
        cmds[slot] = IDLE_CMD
      }
    }
    const entry = { seq, cmds }
    if (room.history.length < maxRoomHistory) room.history.push(entry)
    else room.historyFull = true

    for (let slot = 0; slot < MAX_ROOM_PLAYERS; slot++) {
      const m = room.slots[slot]
      if (!m || m.stopped || !m.roomLive || !m.fleet) continue
      const gen = m.gen
      const fleet = m.fleet
      if (m.issued - m.completed >= MAX_PENDING_TICS) {
        fleet.sim(entry).catch((err) => {
          if (gen !== m.gen) return
          onError(err)
          m.send({ type: 'error', message: `Render failed: ${err.message}` })
          stopUser(m)
          m.ws.close(1011, 'render failed')
        })
        continue
      }
      m.issued++
      const myCmd = cmds[slot]
      fleet.step(entry).then((frame) => {
        if (gen !== m.gen) return
        m.completed++
        if (frame.seq <= m.lastSentSeq || (m.waiting && m.waiting.frame.seq > frame.seq)) return
        const now = Date.now()
        m.fpsWindow.push(now)
        while (m.fpsWindow.length && now - m.fpsWindow[0] > 1000) m.fpsWindow.shift()
        m.waiting = { frame, cmd: myCmd }
        pump(m)
      }, (err) => {
        if (gen !== m.gen) return
        m.completed++
        onError(err)
        m.send({ type: 'error', message: `Render failed: ${err.message}` })
        stopUser(m)
        m.ws.close(1011, 'render failed')
      })
    }
  }

  function tic(u, gen) {
    if (gen !== u.gen || !u.fleet) return
    if (u.issued - u.completed >= MAX_PENDING_TICS) return
    const seq = ++u.issued
    const dx = Math.max(-512, Math.min(512, Math.trunc(u.look)))
    u.look = 0
    const cmd = command(seq, u.keys | u.tapped, dx)
    cmd.turn = Math.max(-32768, Math.min(32767, cmd.turn))
    u.tapped = 0
    const fleet = u.fleet
    fleet.step(cmd).then((frame) => {
      if (gen !== u.gen) return
      u.completed++
      if (frame.seq <= u.lastSentSeq || (u.waiting && u.waiting.frame.seq > frame.seq)) return
      const now = Date.now()
      u.fpsWindow.push(now)
      while (u.fpsWindow.length && now - u.fpsWindow[0] > 1000) u.fpsWindow.shift()
      u.waiting = { frame, cmd }
      pump(u)
    }, (err) => {
      if (gen !== u.gen) return
      u.completed++
      onError(err)
      u.send({ type: 'error', message: `Render failed: ${err.message}` })
      stopUser(u)
      u.ws.close(1011, 'render failed')
    })
  }

  function pump(u) {
    if (!u.waiting || u.ws.readyState !== u.ws.OPEN) return
    if (u.inFlight.size >= MAX_CLIENT_IN_FLIGHT || (u.ws.bufferedAmount ?? 0) > MAX_WS_BUFFERED) return
    const { frame, cmd } = u.waiting
    u.waiting = null
    const includePalette = !u.lastPalette || !palettesEqual(frame.palette, u.lastPalette)
    const wireSeq = u.seqBase + frame.seq
    const bytes = encodeFrameV2(frame, {
      expectedSeq: wireSeq, elapsedMs: frame.timing?.elapsedMs ?? 0, width: frame.width, height: frame.height,
      yawDelta: cmd.turn, includePalette, serverFps: u.fpsWindow.length,
    })
    if (includePalette) u.lastPalette = Buffer.from(frame.palette)
    u.lastSentSeq = frame.seq
    u.lastWireSeq = wireSeq
    u.inFlight.set(wireSeq, {
      local: frame.seq,
      contrib: (frame.timing?.contributors ?? []).map(c => ({ id: c.id, arrivedMs: c.arrivedMs })),
    })
    u.ws.send(bytes)
    const sent = bytes.byteLength
    const now = Date.now()
    u.framesSent++
    u.bytesSent += sent
    u.byteWindow.push({ t: now, n: sent })
    pruneWindow(u.byteWindow, now)
    totals.framesSent++
    totals.bytesSent += sent
    const gen = u.gen
    clearTimeout(u.ackTimer)
    u.ackTimer = setTimeout(() => {
      if (gen !== u.gen) return
      u.inFlight.clear()
      pump(u)
    }, ACK_TIMEOUT_MS)
  }

  function onPainted(u, seq) {
    if (!u.inFlight.size || !u.fleet) return
    const entry = u.inFlight.get(seq)
    if (!entry) return
    u.framesPainted++
    // Evict any older un-acked frames superseded by this painted frame.
    for (const key of u.inFlight.keys()) {
      if (key <= seq) u.inFlight.delete(key)
    }
    if (u.inFlight.size === 0) clearTimeout(u.ackTimer)
    const used = entry.contrib
    const local = entry.local
    try {
      u.fleet.painted(local, used.map(c => c.id))
    } catch (err) { onError(err) }
    for (const c of used) {
      const wid = u.idMap.get(c.id)
      if (!wid) continue
      paintedCounts.set(wid, (paintedCounts.get(wid) ?? 0) + 1)
      const prev = scheduler.snapshot().workers.find(w => w.id === wid)?.meanRenderMs
      if (typeof c.arrivedMs === 'number') {
        pushRender(wid, c.arrivedMs)
        scheduler.updateWorker(wid, { meanRenderMs: prev == null ? c.arrivedMs : prev * 0.8 + c.arrivedMs * 0.2 })
      }
    }
    publishHud(u)
    pump(u)
  }

  function publishHud(u) {
    const now = Date.now()
    if (u.hudTimer) return
    const emit = () => {
      u.hudTimer = null
      if (u.stopped || !u.assignment) return
      u.lastHud = Date.now()
      const via = u.assignment.candidates.every(c => c.via === 'direct') ? 'direct' : 'dht'
      u.send({
        type: 'swarm', layerId: u.assignment.layerId, activeUsers: users.size, via,
        scale: u.assignment.scale, strategy: u.assignment.strategy, workers: hudWorkers(u.assignment),
        mode: u.mode,
        roomId: u.room ? u.room.id : null,
        playerSlot: u.room ? u.playerSlot : null,
        playerColor: u.room ? PLAYER_COLORS[u.playerSlot] : null,
        roomPlayers: u.room ? u.room.activeCount() : 1,
        roomCapacity: u.room ? MAX_ROOM_PLAYERS : 1,
        roomPlayersList: u.room ? roomPlayerList(u.room) : [],
      })
    }
    const wait = u.lastHud + HUD_MS - now
    if (wait <= 0) emit()
    else u.hudTimer = setTimeout(emit, wait)
  }

  // Identity is self-asserted unless the signature verifies against the per-connection challenge.
  // Unverified clients stay connected; their claimed key is dropped so it cannot be displayed as theirs.
  function onIdentify(u, msg) {
    const name = sanitizePlayerName(msg.name, u.identity.name)
    const sourceGame = typeof msg.sourceGame === 'string' ? sanitizeGameId(msg.sourceGame) : null
    let identity = null
    // Keet-delegated identity (keet-identity-key v1 proof) takes precedence when it verifies.
    if (typeof msg.keetProof === 'string') {
      const keet = verifyPlayerChallengeKeet({ challenge: u.challenge, name, sourceGame, keetProof: msg.keetProof })
      if (keet.ok) {
        const keetShort = keet.keetId.slice(0, 8)
        identity = { name, publicKey: keet.devicePublicKey, keyShort: keetShort, keetId: keet.keetId, keetShort, authKind: 'keet', verified: true, sourceGame }
      }
    }
    if (!identity) {
      let publicKey = null
      let verified = false
      if (typeof msg.publicKey === 'string' && typeof msg.sig === 'string') {
        const key = msg.publicKey.toLowerCase()
        verified = verifyPlayerChallenge({ challenge: u.challenge, name, sourceGame, publicKey: key, sig: msg.sig.toLowerCase() })
        if (verified) publicKey = key
      }
      const keyShort = publicKey ? publicKey.slice(0, 8) : null
      identity = { name, publicKey, keyShort, keetId: null, keetShort: null, authKind: verified ? 'ed25519' : 'none', verified, sourceGame }
    }
    u.identity = identity
    recordEvent('identify', {
      player: u.id, name, verified: identity.verified, keyShort: identity.keyShort,
      keetId: identity.keetId, keetShort: identity.keetShort, authKind: identity.authKind, sourceGame, via: u.via,
    })
    if (u.room) {
      for (const m of u.room.slots) if (m && !m.stopped && m.assignment) publishHud(m)
    } else if (u.assignment) {
      publishHud(u)
    }
  }

  function stopUser(u) {
    if (u.stopped && !users.has(u.id)) return
    const first = !u.stopped
    u.stopped = true
    users.delete(u.id)
    clearTimeout(u.startTimer)
    clearTimeout(u.hudTimer)
    if (first) {
      totals.leaves++
      recordEvent('leave', { player: u.id, via: u.via })
    }
    void teardownSession(u)
  }

  return {
    server, scheduler,
    address: () => server.address(),
    port: () => server.address()?.port ?? null,
    activeUsers: () => users.size,
    status,
    publicStatus,
    html,
    registerWorker: (w) => scheduler.registerWorker(w),
    unregisterWorker: (id) => scheduler.unregisterWorker(id),
    listen(p = port, h = host) {
      return new Promise((res, rej) => {
        server.once('error', rej)
        server.listen(p, h, () => { server.off('error', rej); res(server.address()) })
      })
    },
    async close() {
      if (closed) return
      closed = true
      clearInterval(telemetryTimer)
      for (const res of sseClients) { try { res.end() } catch {} }
      sseClients.clear()
      for (const room of rooms.values()) { clearInterval(room.ticTimer); room.ticTimer = null }
      rooms.clear()
      for (const u of [...users.values()]) { stopUser(u); try { u.ws.terminate() } catch {} }
      await new Promise(r => wss.close(() => r()))
      await new Promise(r => { server.close(() => r()); server.closeAllConnections?.() })
    },
  }
}

const GATEWAY_FLAGS = new Set(['disable-dht', 'open-demo', 'no-public-client', 'help'])

export const GATEWAY_USAGE = `Usage: node swarm/gateway.mjs [--keys FILE] [--root FILE] [--swarm-id HEX] [--workers-file FILE]
  [--host ADDR] [--port N] [--scale 1|2x1|2] [--strategy STRAT] [--mode solo|coop|deathmatch] [--max-users N] [--layer-size N]
  [--bootstrap public|HOST:PORT] [--disable-dht] [--open-demo] [--no-public-client] [--public-url URL] [--client-file PATH] [--export-client PATH]`

export function parseGatewayArgs(argv) {
  const out = { 'public-url': [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`)
    const name = a.slice(2)
    if (GATEWAY_FLAGS.has(name)) { out[name] = true; continue }
    const v = argv[++i]
    if (v === undefined) throw new Error(`Missing value for ${a}`)
    if (name === 'public-url') out[name].push(v)
    else out[name] = v
  }
  return out
}

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  const o = parseGatewayArgs(argv)
  if (o.help) { log(GATEWAY_USAGE); return 0 }
  const keys = o.keys ? JSON.parse(await readFile(o.keys, 'utf8')) : null
  const root = o.root ? JSON.parse(await readFile(o.root, 'utf8')) : null
  let workers = []
  if (o['workers-file']) {
    const data = JSON.parse(await readFile(o['workers-file'], 'utf8'))
    workers = Array.isArray(data) ? data : (data.workers ?? [])
  }
  const scale = parseScale(o.scale ?? '2').id
  const strategy = o.strategy ?? 'split'
  if (!STRATEGIES.includes(strategy)) throw new Error(`--strategy must be one of ${STRATEGIES.join(', ')}`)
  const mode = o.mode ?? 'solo'
  if (!MODE_KEYS.includes(mode)) throw new Error(`--mode must be one of ${MODE_KEYS.join(', ')}`)
  const int = (v, d, n) => { const x = Number(v ?? d); if (!Number.isInteger(x) || x < 0) throw new Error(`--${n} must be an integer`); return x }
  const prebuiltHtml = o['client-file'] ? await readFile(o['client-file'], 'utf8') : null
  const gw = createSwarmGateway({
    swarmId: o['swarm-id'] ?? keys?.swarmId ?? root?.swarmId ?? null,
    root, seed: keys?.seed ?? null, grant: keys?.grant ?? null,
    bootstrap: o.bootstrap ?? keys?.bootstrap ?? 'public', disableDht: Boolean(o['disable-dht']),
    workers, defaultScale: scale, defaultStrategy: strategy, defaultMode: mode,
    maxUsers: int(o['max-users'], 32, 'max-users') || 32, defaultLayerSize: int(o['layer-size'], 2, 'layer-size') || 2,
    openDemo: Boolean(o['open-demo']), host: o.host ?? '0.0.0.0', port: int(o.port, 8080, 'port'),
    serveClient: !o['no-public-client'],
    publicEndpoints: o['public-url'], prebuiltHtml,
  })
  const addr = await gw.listen()
  if (o['export-client']) {
    const out = resolve(o['export-client'])
    await mkdir(dirname(out), { recursive: true })
    // The exported HTML embeds a signed client invite token, so keep it owner-only.
    await writeFile(out, gw.html(o['public-url'].length ? o['public-url'] : [`ws://${addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address}:${addr.port}/play`]), { mode: 0o600 })
    log(JSON.stringify({ ok: true, exportedClient: out }))
  }
  log(JSON.stringify({ ok: true, status: 'listening', host: addr.address, port: addr.port, swarmId: gw.status().swarmId, workers: workers.length }))
  await new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r) })
  await gw.close()
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then((code) => { process.exitCode = code }, (err) => { console.error(`gateway: ${err.message}`); process.exitCode = 1 })
}
