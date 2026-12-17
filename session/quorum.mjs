// SPDX-License-Identifier: GPL-2.0-or-later
// Epoch-fenced 3-voter quorum for DoomSwarm's per-tic input log.
//
// Voters are loopback-only HTTP servers backed by node:sqlite (WAL). A
// controller commits each tic to a majority in parallel. Takeover fences a
// majority at a higher epoch, so a stale controller's commits are rejected.
// No external dependencies: node:sqlite, node:http, node:crypto only.
import { DatabaseSync } from 'node:sqlite'
import { Agent, createServer, request as httpRequest } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { MAX_PLAYERS, MAX_SEQ, validateCommand, validateMultiCommand } from '../transport/protocol.mjs'

const SINGLE_BYTES = 9
const MULTI_HEADER_BYTES = 6
const MULTI_CMD_BYTES = 5
const MAX_BODY_BYTES = 4 << 20
const MAX_FENCE_ATTEMPTS = 5
const MAX_ID_CHARS = 256

// ---- Binary tic codec ------------------------------------------------------
// Single player: seq:u32BE, forward:i8, side:i8, turn:i16BE, buttons:u8 (9 B).
// Multiplayer:   seq:u32BE, flags:u8 (0), players:u8, then P x
//                forward:i8, side:i8, turn:i16BE, buttons:u8 (6 + 5P B).
// 9 never equals 6 + 5P for an integer P, so lengths are unambiguous.

function writeCmd(out, off, c) {
  out.writeInt8(c.forward, off)
  out.writeInt8(c.side, off + 1)
  out.writeInt16BE(c.turn, off + 2)
  out.writeUInt8(c.buttons, off + 4)
}

function readCmd(buf, off) {
  return { forward: buf.readInt8(off), side: buf.readInt8(off + 1), turn: buf.readInt16BE(off + 2), buttons: buf[off + 4] }
}

export function encodeTicPayload(cmd) {
  if (!Array.isArray(cmd?.cmds)) {
    validateCommand(cmd, cmd?.seq)
    const out = Buffer.alloc(SINGLE_BYTES)
    out.writeUInt32BE(cmd.seq, 0)
    writeCmd(out, 4, cmd)
    return out
  }
  validateMultiCommand(cmd, cmd.seq)
  const count = cmd.cmds.length
  const out = Buffer.alloc(MULTI_HEADER_BYTES + count * MULTI_CMD_BYTES)
  out.writeUInt32BE(cmd.seq, 0)
  out[4] = 0
  out[5] = count
  for (let i = 0; i < count; i++) writeCmd(out, MULTI_HEADER_BYTES + i * MULTI_CMD_BYTES, cmd.cmds[i])
  return out
}

export function decodeTicPayload(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  if (buf.length === SINGLE_BYTES) {
    const seq = buf.readUInt32BE(0)
    if (seq < 1 || seq > MAX_SEQ) throw new Error(`invalid tic seq ${seq}`)
    return { seq, ...readCmd(buf, 4) }
  }
  if (buf.length < MULTI_HEADER_BYTES + MULTI_CMD_BYTES) throw new Error(`invalid tic payload length ${buf.length}`)
  const seq = buf.readUInt32BE(0)
  const count = buf[5]
  if (seq < 1 || seq > MAX_SEQ) throw new Error(`invalid tic seq ${seq}`)
  if (buf[4] !== 0) throw new Error('invalid tic payload flags')
  if (count < 1 || count > MAX_PLAYERS || buf.length !== MULTI_HEADER_BYTES + count * MULTI_CMD_BYTES) {
    throw new Error(`invalid multiplayer tic payload length ${buf.length}`)
  }
  const cmds = []
  for (let i = 0; i < count; i++) cmds.push(readCmd(buf, MULTI_HEADER_BYTES + i * MULTI_CMD_BYTES))
  return { seq, cmds }
}

// ---- Errors ----------------------------------------------------------------

export class StaleEpochError extends Error {
  constructor(message, { sessionId, epoch, currentEpoch } = {}) {
    super(message)
    this.name = 'StaleEpochError'
    this.sessionId = sessionId
    this.epoch = epoch
    this.currentEpoch = currentEpoch
  }
}

export class QuorumUnavailableError extends Error {
  constructor(message, { needed, reachable } = {}) {
    super(message)
    this.name = 'QuorumUnavailableError'
    this.needed = needed
    this.reachable = reachable
  }
}

class HttpError extends Error {
  constructor(status, body) {
    super(body?.error ?? `HTTP ${status}`)
    this.status = status
    this.body = body
  }
}

// ---- Voter -----------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL,
  synced_epoch INTEGER NOT NULL DEFAULT 1,
  owner_id TEXT NOT NULL,
  players INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tics (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  payload BLOB NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE IF NOT EXISTS closures (
  session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, epoch)
);
`

function sessionJson(row) {
  return {
    sessionId: row.session_id,
    epoch: row.epoch,
    syncedEpoch: row.synced_epoch,
    ownerId: row.owner_id,
    players: row.players,
    createdAt: row.created_at,
  }
}

function requireString(body, field) {
  const v = body[field]
  if (typeof v !== 'string' || v.length < 1 || v.length > MAX_ID_CHARS) {
    throw new HttpError(400, { error: 'bad_request', field })
  }
  return v
}

function requireInt(body, field, min, max) {
  const v = body[field]
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new HttpError(400, { error: 'bad_request', field })
  return v
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, { error: 'body_too_large' }))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export async function startQuorumVoter({ host = '127.0.0.1', port = 0, dbPath, voterId, token = null } = {}) {
  if (host !== '127.0.0.1') throw new Error('quorum voter must bind 127.0.0.1 (loopback only)')
  if (typeof dbPath !== 'string' || dbPath.length === 0) throw new TypeError('dbPath is required')
  if (typeof voterId !== 'string' || voterId.length === 0) throw new TypeError('voterId is required')
  if (token !== null && (typeof token !== 'string' || token.length === 0)) throw new TypeError('token must be a non-empty string')

  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
  db.exec(SCHEMA)
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name))
  if (!cols.has('synced_epoch')) {
    db.exec('ALTER TABLE sessions ADD COLUMN synced_epoch INTEGER NOT NULL DEFAULT 1; UPDATE sessions SET synced_epoch = epoch;')
  }
  const q = {
    getSession: db.prepare('SELECT session_id, epoch, synced_epoch, owner_id, players, created_at FROM sessions WHERE session_id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (session_id, epoch, synced_epoch, owner_id, players, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    setEpochOwner: db.prepare('UPDATE sessions SET epoch = ?, owner_id = ? WHERE session_id = ?'),
    setSyncedEpoch: db.prepare('UPDATE sessions SET synced_epoch = ? WHERE session_id = ?'),
    lastSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM tics WHERE session_id = ?'),
    getTic: db.prepare('SELECT payload FROM tics WHERE session_id = ? AND seq = ?'),
    insertTic: db.prepare('INSERT INTO tics (session_id, seq, epoch, payload) VALUES (?, ?, ?, ?)'),
    truncateTics: db.prepare('DELETE FROM tics WHERE session_id = ? AND seq > ?'),
    allTics: db.prepare('SELECT seq, epoch, payload FROM tics WHERE session_id = ? ORDER BY seq'),
    allClosures: db.prepare('SELECT epoch, owner_id, last_seq FROM closures WHERE session_id = ? ORDER BY epoch'),
    insertClosure: db.prepare('INSERT OR REPLACE INTO closures (session_id, epoch, owner_id, last_seq) VALUES (?, ?, ?, ?)'),
  }

  // Handlers are synchronous, so SQLite access is serialized by the event loop.
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  function snapshot(sessionId) {
    const row = q.getSession.get(sessionId)
    if (!row) return null
    return {
      session: sessionJson(row),
      tics: q.allTics.all(sessionId).map((t) => ({ seq: t.seq, epoch: t.epoch, payloadHex: Buffer.from(t.payload).toString('hex') })),
      closures: q.allClosures.all(sessionId).map((c) => ({ epoch: c.epoch, ownerId: c.owner_id, lastSeq: c.last_seq })),
    }
  }

  function create(body) {
    const sessionId = requireString(body, 'sessionId')
    const ownerId = requireString(body, 'ownerId')
    const players = body.players === undefined ? 1 : requireInt(body, 'players', 1, MAX_PLAYERS)
    const bootstrapEpoch = body.bootstrapEpoch === undefined
      ? null
      : requireInt(body, 'bootstrapEpoch', 1, Number.MAX_SAFE_INTEGER)
    const existing = q.getSession.get(sessionId)
    if (existing) {
      if (existing.owner_id !== ownerId || existing.players !== players) return [409, { error: 'conflict' }]
      return [200, snapshot(sessionId)]
    }
    const initEpoch = bootstrapEpoch ?? 1
    const initSynced = bootstrapEpoch === null ? 1 : 0
    tx(() => q.insertSession.run(sessionId, initEpoch, initSynced, ownerId, players, Date.now()))
    return [200, snapshot(sessionId)]
  }

  function fence(body) {
    const sessionId = requireString(body, 'sessionId')
    const newOwnerId = requireString(body, 'newOwnerId')
    const proposedEpoch = requireInt(body, 'proposedEpoch', 1, Number.MAX_SAFE_INTEGER)
    const current = q.getSession.get(sessionId)
    if (!current) return [404, { error: 'unknown_session' }]
    if (proposedEpoch <= current.epoch) return [409, { error: 'stale_epoch', currentEpoch: current.epoch }]
    tx(() => {
      const last = q.lastSeq.get(sessionId).last
      q.insertClosure.run(sessionId, current.epoch, current.owner_id, last)
      q.setEpochOwner.run(proposedEpoch, newOwnerId, sessionId)
    })
    return [200, snapshot(sessionId)]
  }

  function commit(body) {
    const sessionId = requireString(body, 'sessionId')
    const epoch = requireInt(body, 'epoch', 1, Number.MAX_SAFE_INTEGER)
    if (body.entryEpoch !== undefined) {
      const entryEpoch = requireInt(body, 'entryEpoch', 1, Number.MAX_SAFE_INTEGER)
      if (entryEpoch !== epoch) throw new HttpError(400, { error: 'bad_request', field: 'entryEpoch' })
    }
    const seq = requireInt(body, 'seq', 1, MAX_SEQ)
    if (typeof body.payloadHex !== 'string' || body.payloadHex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(body.payloadHex)) {
      throw new HttpError(400, { error: 'bad_request', field: 'payloadHex' })
    }
    const payload = Buffer.from(body.payloadHex, 'hex')
    let decoded
    try {
      decoded = decodeTicPayload(payload)
    } catch {
      throw new HttpError(400, { error: 'bad_payload' })
    }
    if (decoded.seq !== seq) throw new HttpError(400, { error: 'payload_seq_mismatch' })

    const current = q.getSession.get(sessionId)
    if (!current) return [404, { error: 'unknown_session' }]
    const payloadPlayers = Array.isArray(decoded.cmds) ? decoded.cmds.length : 1
    if (payloadPlayers !== current.players) {
      throw new HttpError(400, { error: 'player_count_mismatch', expected: current.players, got: payloadPlayers })
    }
    if (epoch < current.epoch) return [409, { error: 'stale_epoch', currentEpoch: current.epoch }]
    if (epoch > current.epoch) return [409, { error: 'lagging_epoch', currentEpoch: current.epoch }]
    if (current.synced_epoch !== current.epoch) {
      return [409, { error: 'unsynced_epoch', currentEpoch: current.epoch, syncedEpoch: current.synced_epoch }]
    }
    const last = q.lastSeq.get(sessionId).last
    if (seq <= last) {
      const existing = q.getTic.get(sessionId, seq)
      if (existing && Buffer.from(existing.payload).equals(payload)) return [200, { ok: true, lastSeq: last }]
      return [409, { error: 'conflict', lastSeq: last }]
    }
    if (seq !== last + 1) return [409, { error: 'gap', lastSeq: last }]
    tx(() => q.insertTic.run(sessionId, seq, current.epoch, payload))
    return [200, { ok: true, lastSeq: seq }]
  }

  function sync(body) {
    const sessionId = requireString(body, 'sessionId')
    const epoch = requireInt(body, 'epoch', 1, Number.MAX_SAFE_INTEGER)
    const ownerId = requireString(body, 'ownerId')
    if (!Array.isArray(body.tics)) throw new HttpError(400, { error: 'bad_request', field: 'tics' })
    const parsed = []
    for (let i = 0; i < body.tics.length; i++) {
      const item = body.tics[i]
      if (!item || typeof item !== 'object') throw new HttpError(400, { error: 'bad_request', field: 'tics' })
      const seq = requireInt(item, 'seq', 1, MAX_SEQ)
      if (seq !== i + 1) throw new HttpError(400, { error: 'bad_request', field: 'seq' })
      if (typeof item.payloadHex !== 'string' || item.payloadHex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(item.payloadHex)) {
        throw new HttpError(400, { error: 'bad_request', field: 'payloadHex' })
      }
      const payload = Buffer.from(item.payloadHex, 'hex')
      let decoded
      try {
        decoded = decodeTicPayload(payload)
      } catch {
        throw new HttpError(400, { error: 'bad_payload' })
      }
      if (decoded.seq !== seq) throw new HttpError(400, { error: 'payload_seq_mismatch' })
      parsed.push({ seq, payload, players: Array.isArray(decoded.cmds) ? decoded.cmds.length : 1 })
    }
    const current = q.getSession.get(sessionId)
    if (!current) return [404, { error: 'unknown_session' }]
    for (const item of parsed) {
      if (item.players !== current.players) {
        throw new HttpError(400, { error: 'player_count_mismatch', expected: current.players, got: item.players })
      }
    }
    if (epoch < current.epoch) return [409, { error: 'stale_epoch', currentEpoch: current.epoch }]
    if (epoch > current.epoch) return [409, { error: 'lagging_epoch', currentEpoch: current.epoch }]
    if (ownerId !== current.owner_id) {
      return [409, { error: 'owner_mismatch', ownerId: current.owner_id }]
    }
    if (current.synced_epoch >= current.epoch) {
      const stored = q.allTics.all(sessionId)
      const matchesPrefix = stored.length >= parsed.length && parsed.every((item, i) => (
        stored[i].seq === item.seq
        && stored[i].epoch === current.epoch
        && Buffer.from(stored[i].payload).equals(item.payload)
      ))
      if (matchesPrefix) {
        return [200, { ok: true, idempotent: true, epoch: current.epoch, syncedEpoch: current.epoch, lastSeq: stored.length }]
      }
      return [409, { error: 'already_synced', epoch: current.epoch, syncedEpoch: current.synced_epoch }]
    }
    tx(() => {
      q.truncateTics.run(sessionId, 0)
      for (const { seq, payload } of parsed) q.insertTic.run(sessionId, seq, current.epoch, payload)
      q.setSyncedEpoch.run(current.epoch, sessionId)
    })
    return [200, { ok: true, epoch: current.epoch, syncedEpoch: current.epoch, lastSeq: parsed.length }]
  }

  function authorized(header) {
    if (token === null) return true
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
    const got = Buffer.from(header.slice(7), 'utf8')
    const want = Buffer.from(token, 'utf8')
    return got.length === want.length && timingSafeEqual(got, want)
  }

  function route(method, pathname, body) {
    if (method === 'GET' && pathname === '/health') return [200, { ok: true, voterId }]
    if (method === 'POST' && pathname === '/sessions/create') return create(body)
    if (method === 'POST' && pathname === '/sessions/fence') return fence(body)
    if (method === 'POST' && pathname === '/sessions/commit') return commit(body)
    if (method === 'POST' && pathname === '/sessions/sync') return sync(body)
    if (method === 'GET' && pathname.startsWith('/sessions/')) {
      let id
      try { id = decodeURIComponent(pathname.slice('/sessions/'.length)) } catch { return [400, { error: 'bad_request' }] }
      const snap = snapshot(id)
      return snap ? [200, snap] : [404, { error: 'unknown_session' }]
    }
    return [404, { error: 'not_found' }]
  }

  const server = createServer((req, res) => {
    const reply = (status, obj) => {
      const out = Buffer.from(JSON.stringify(obj))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': out.length })
      res.end(out)
    }
    readBody(req).then((raw) => {
      if (!authorized(req.headers.authorization)) return reply(401, { error: 'unauthorized' })
      const url = new URL(req.url, 'http://127.0.0.1')
      let body = {}
      if (raw.length > 0) {
        try { body = JSON.parse(raw.toString('utf8')) } catch { return reply(400, { error: 'bad_json' }) }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'bad_json' })
      }
      const [status, out] = route(req.method, url.pathname, body)
      reply(status, out)
    }).catch((err) => {
      try {
        if (err instanceof HttpError) reply(err.status, err.body)
        else reply(500, { error: 'internal' })
      } catch {}
    })
  })
  server.keepAliveTimeout = 5000

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const boundPort = server.address().port
  const endpoint = `http://${host}:${boundPort}`
  let closing = null
  return {
    voterId,
    host,
    port: boundPort,
    endpoint,
    close() {
      closing ??= new Promise((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      }).then(() => { db.close() })
      return closing
    },
  }
}

// ---- Client ----------------------------------------------------------------

export function createQuorumClient({ endpoints, token = null, timeoutMs = 2000 } = {}) {
  if (!Array.isArray(endpoints) || endpoints.length < 1) throw new TypeError('endpoints must be a non-empty array')
  for (const e of endpoints) new URL(e)
  const quorum = Math.floor(endpoints.length / 2) + 1
  const agent = new Agent({ keepAlive: true, maxSockets: 8 })
  // Client-side log of tics it has seen committed, used to repair lagging voters.
  const history = new Map()
  const backfilling = new Map()
  let closed = false

  function assertOpen() {
    if (closed) throw new Error('quorum client is closed')
  }

  function once(endpoint, method, path, body) {
    return new Promise((resolveCall, rejectCall) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
      const headers = { connection: 'keep-alive', accept: 'application/json' }
      if (payload) {
        headers['content-type'] = 'application/json'
        headers['content-length'] = payload.length
      }
      if (token !== null) headers.authorization = `Bearer ${token}`
      let timer = null
      const finish = (fn, value) => {
        clearTimeout(timer)
        fn(value)
      }
      const req = httpRequest(new URL(path, endpoint), { method, agent, headers }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('error', (err) => finish(rejectCall, err))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed = null
          if (text) {
            try { parsed = JSON.parse(text) } catch { return finish(rejectCall, new Error('malformed voter response')) }
          }
          finish(resolveCall, { status: res.statusCode, body: parsed })
        })
      })
      timer = setTimeout(() => req.destroy(new Error(`voter request timed out after ${timeoutMs} ms`)), timeoutMs)
      req.on('error', (err) => finish(rejectCall, err))
      req.end(payload ?? undefined)
    })
  }

  // Never rejects: a transport failure is reported as status 0. Only
  // idempotent requests retry, so one stale keep-alive socket cannot look like
  // a dead voter.
  async function call(endpoint, method, path, body, { retry = true } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(endpoint, method, path, body)
      } catch (error) {
        if (!retry || attempt > 0) return { status: 0, body: null, error }
      }
    }
  }

  function remember(sessionId, seq, payload) {
    let log = history.get(sessionId)
    if (!log) history.set(sessionId, (log = new Map()))
    log.set(seq, payload)
  }

  async function commitOn(endpoint, sessionId, epoch, seq, payloadHex, entryEpoch = epoch) {
    return call(endpoint, 'POST', '/sessions/commit', { sessionId, epoch, entryEpoch, seq, payloadHex })
  }

  async function syncOn(endpoint, sessionId, epoch, ownerId, tics) {
    return call(endpoint, 'POST', '/sessions/sync', { sessionId, epoch, ownerId, tics })
  }

  async function backfill(endpoint, sessionId, epoch, fromSeq, toSeq) {
    const key = `${endpoint}|${sessionId}`
    if (backfilling.has(key)) return backfilling.get(key)
    const work = (async () => {
      const log = history.get(sessionId)
      if (!log) return { kind: 'fail' }
      for (let seq = fromSeq; seq <= toSeq; seq++) {
        const payload = log.get(seq)
        if (!payload) return { kind: 'fail' }
        const r = await commitOn(endpoint, sessionId, epoch, seq, payload.toString('hex'))
        if (r.status === 409 && r.body?.error === 'stale_epoch') {
          const voterEpoch = r.body.currentEpoch
          if (voterEpoch === undefined || voterEpoch > epoch) {
            return { kind: 'stale', currentEpoch: voterEpoch }
          }
        }
        if (r.status !== 200) return { kind: 'fail' }
      }
      return { kind: 'ok' }
    })()
    backfilling.set(key, work)
    try {
      return await work
    } finally {
      if (backfilling.get(key) === work) backfilling.delete(key)
    }
  }

  async function commitVoter(endpoint, sessionId, epoch, seq, payloadHex) {
    let r = await commitOn(endpoint, sessionId, epoch, seq, payloadHex)
    if (r.status === 409 && r.body?.error === 'gap' && Number.isInteger(r.body.lastSeq)) {
      const bf = await backfill(endpoint, sessionId, epoch, r.body.lastSeq + 1, seq - 1)
      if (bf.kind === 'stale') return bf
      if (bf.kind === 'ok') {
        r = await commitOn(endpoint, sessionId, epoch, seq, payloadHex)
      }
    }
    if (r.status === 200) return { kind: 'ok' }
    if (r.status === 409 && r.body?.error === 'stale_epoch') {
      const voterEpoch = r.body.currentEpoch
      if (voterEpoch === undefined || voterEpoch > epoch) {
        return { kind: 'stale', currentEpoch: voterEpoch }
      }
    }
    return { kind: 'fail' }
  }

  return {
    quorum,
    endpoints: [...endpoints],

    async createSession(sessionId, ownerId, { players = 1 } = {}) {
      assertOpen()
      const rs = await Promise.all(endpoints.map((ep) => call(ep, 'POST', '/sessions/create', { sessionId, ownerId, players })))
      const oks = rs.filter((r) => r.status === 200)
      if (oks.length >= quorum) {
        if (!history.has(sessionId)) history.set(sessionId, new Map())
        return oks[0].body.session
      }
      if (rs.filter((r) => r.status === 409).length >= quorum) {
        throw new Error(`session ${sessionId} already exists with a different owner or player count`)
      }
      throw new QuorumUnavailableError(`create: ${oks.length} of ${quorum} voters accepted`, { needed: quorum, reachable: oks.length })
    },

    // Parallel majority-first fan-out. Resolves once `quorum` voters accept.
    // A stale_epoch response before that point rejects with StaleEpochError.
    // Stragglers finish in the background; their results are discarded.
    commitTic(sessionId, epoch, seq, payloadBuf) {
      assertOpen()
      const payload = Buffer.from(payloadBuf)
      const payloadHex = payload.toString('hex')
      return new Promise((resolveCommit, rejectCommit) => {
        let ok = 0
        let failed = 0
        let settled = false
        for (const ep of endpoints) {
          commitVoter(ep, sessionId, epoch, seq, payloadHex).then((result) => {
            if (settled) return
            if (result.kind === 'ok') {
              if (++ok >= quorum) {
                settled = true
                remember(sessionId, seq, payload)
                resolveCommit({ sessionId, epoch, seq, acks: ok })
              }
            } else if (result.kind === 'stale') {
              settled = true
              rejectCommit(new StaleEpochError(`epoch ${epoch} is fenced (current ${result.currentEpoch})`, {
                sessionId, epoch, currentEpoch: result.currentEpoch,
              }))
            } else if (++failed > endpoints.length - quorum) {
              settled = true
              rejectCommit(new QuorumUnavailableError(`commit ${seq}: fewer than ${quorum} voters accepted`, {
                needed: quorum, reachable: ok,
              }))
            }
          })
        }
      })
    },

    async read(sessionId) {
      assertOpen()
      const rs = await Promise.all(endpoints.map((ep) => call(ep, 'GET', `/sessions/${encodeURIComponent(sessionId)}`)))
      const oks = rs.filter((r) => r.status === 200).map((r) => r.body)
      if (oks.length < quorum) throw new QuorumUnavailableError(`read: ${oks.length} of ${quorum} voters answered`, { needed: quorum, reachable: oks.length })
      const winnerTics = reconcileTics(oks.map((s) => s.tics))
      const bestSession = oks.reduce((best, s) => (s.session.epoch > best.session.epoch ? s : best)).session
      const closures = new Map()
      for (const s of oks) {
        for (const c of s.closures) {
          const prev = closures.get(c.epoch)
          if (!prev || c.lastSeq > prev.lastSeq) closures.set(c.epoch, c)
        }
      }
      return {
        session: bestSession,
        tics: winnerTics,
        closures: [...closures.values()].sort((a, b) => a.epoch - b.epoch),
      }
    },

    // Takeover: read a quorum of voters already holding the session, fence and
    // reconcile strictly across those existing voters, sync them at the new
    // epoch, and only then bootstrap/re-sync any 404 voter (preventing a wiped
    // empty voter from joining the fence quorum before it is synced).
    async acquireOrFence(sessionId, newOwnerId) {
      assertOpen()
      const sid = encodeURIComponent(sessionId)
      const reads = await Promise.all(endpoints.map((ep) => call(ep, 'GET', `/sessions/${sid}`)))
      const seen = reads.flatMap((r, i) => (r.status === 200 ? [{ endpoint: endpoints[i], body: r.body }] : []))
      const missing = reads.flatMap((r, i) => (r.status === 404 ? [endpoints[i]] : []))
      if (seen.length < quorum) {
        throw new QuorumUnavailableError(`acquire: ${seen.length} of ${quorum} voters hold session`, { needed: quorum, reachable: seen.length })
      }
      // Fail fast on genuine same-epoch corruption before bumping voter epochs.
      reconcileTics(seen.map((s) => s.body.tics))

      const existingEndpoints = seen.map((s) => s.endpoint)
      let proposedEpoch = Math.max(...seen.map((s) => s.body.session.epoch)) + 1

      for (let attempt = 0; attempt < MAX_FENCE_ATTEMPTS; attempt++) {
        const rs = await Promise.all(existingEndpoints.map((ep) =>
          call(ep, 'POST', '/sessions/fence', { sessionId, newOwnerId, proposedEpoch }, { retry: false })))
        const fenced = rs.flatMap((r, i) => (r.status === 200 ? [{ endpoint: existingEndpoints[i], body: r.body }] : []))
        const stale = rs.filter((r) => r.status === 409 && r.body?.error === 'stale_epoch')
        const maxStale = stale.length > 0 ? Math.max(...stale.map((r) => r.body.currentEpoch)) : 0
        if (fenced.length >= quorum && maxStale <= proposedEpoch) {
          try {
            return await finishTakeover(sessionId, newOwnerId, proposedEpoch, fenced, missing)
          } catch (err) {
            if (err instanceof StaleEpochError && Number.isInteger(err.currentEpoch)) {
              proposedEpoch = Math.max(proposedEpoch + 1, err.currentEpoch + 1)
              continue
            }
            throw err
          }
        }
        if (stale.length === 0) {
          throw new QuorumUnavailableError(`fence: ${fenced.length} of ${quorum} voters fenced`, { needed: quorum, reachable: fenced.length })
        }
        proposedEpoch = Math.max(proposedEpoch + 1, maxStale + 1)
      }
      throw new QuorumUnavailableError('fence: contention, retry budget exhausted', { needed: quorum, reachable: 0 })
    },

    close() {
      if (closed) return
      closed = true
      agent.destroy()
    },
  }

  function logRank(tics) {
    if (tics.length === 0) return [0, 0]
    return [tics[tics.length - 1].epoch, tics.length]
  }

  function rankHigher(a, b) {
    const [ea, la] = logRank(a)
    const [eb, lb] = logRank(b)
    return ea !== eb ? ea > eb : la > lb
  }

  function reconcileTics(logs) {
    for (const log of logs) {
      for (let i = 0; i < log.length; i++) {
        if (log[i].seq !== i + 1) {
          throw new Error(`non-contiguous log after fence: expected seq ${i + 1}, found ${log[i].seq}`)
        }
      }
    }
    if (logs.length === 0) return []
    const winner = logs.reduce((best, log) => (rankHigher(log, best) ? log : best), logs[0])
    for (const other of logs) {
      const n = Math.min(winner.length, other.length)
      for (let i = 0; i < n; i++) {
        if (other[i].payloadHex !== winner[i].payloadHex) {
          if (other[i].epoch === winner[i].epoch) {
            throw new Error(`divergent committed payload at seq ${winner[i].seq} within epoch ${winner[i].epoch}`)
          }
          break
        }
      }
    }
    return winner
  }

  async function finishTakeover(sessionId, newOwnerId, proposedEpoch, fenced, missing = []) {
    const winner = reconcileTics(fenced.map(({ body }) => body.tics))
    const bestFenced = fenced.reduce((best, f) => (rankHigher(f.body.tics, best.body.tics) ? f : best), fenced[0])
    const closures = new Map()
    for (const { body } of fenced) {
      for (const c of body.closures) {
        const prev = closures.get(c.epoch)
        if (!prev || c.lastSeq > prev.lastSeq) closures.set(c.epoch, c)
      }
    }
    // Paxos/VR re-proposal: atomically sync and re-stamp every adopted entry to
    // proposedEpoch across a quorum of existing voters before returning or
    // bootstrapping any 404 voter.
    const syncPayload = winner.map((t) => ({ seq: t.seq, payloadHex: t.payloadHex }))
    const results = await Promise.all(
      fenced.map(({ endpoint }) => syncOn(endpoint, sessionId, proposedEpoch, newOwnerId, syncPayload)),
    )
    let synced = 0
    for (const r of results) {
      if (r.status === 200) synced++
      else if (r.status === 409 && r.body?.error === 'stale_epoch') {
        const voterEpoch = r.body.currentEpoch
        if (voterEpoch === undefined || voterEpoch > proposedEpoch) {
          throw new StaleEpochError(`epoch ${proposedEpoch} was fenced during sync (current ${voterEpoch})`, {
            sessionId, epoch: proposedEpoch, currentEpoch: voterEpoch,
          })
        }
      }
    }
    if (synced < quorum) {
      throw new QuorumUnavailableError(`sync: ${synced} of ${quorum} voters accepted`, {
        needed: quorum, reachable: synced,
      })
    }
    // Re-sync any 404 voter ONLY after an existing majority is fenced and synced.
    if (missing.length > 0) {
      await Promise.all(missing.map(async (ep) => {
        const cr = await call(ep, 'POST', '/sessions/create', {
          sessionId, ownerId: newOwnerId, players: bestFenced.body.session.players, bootstrapEpoch: proposedEpoch,
        })
        if (cr.status === 200) {
          await syncOn(ep, sessionId, proposedEpoch, newOwnerId, syncPayload)
        }
      }))
    }
    const tics = winner.map((t) => ({ seq: t.seq, epoch: proposedEpoch, payload: Buffer.from(t.payloadHex, 'hex') }))
    history.set(sessionId, new Map(tics.map((t) => [t.seq, t.payload])))
    const session = {
      ...bestFenced.body.session,
      epoch: proposedEpoch,
      syncedEpoch: proposedEpoch,
      ownerId: newOwnerId,
    }
    return {
      session,
      epoch: proposedEpoch,
      tics,
      closures: [...closures.values()].sort((a, b) => a.epoch - b.epoch),
    }
  }
}

// ---- CLI: standalone voter -------------------------------------------------

function parseArgs(argv) {
  const opts = { port: 0, db: null, voterId: null, token: null }
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (value === undefined) throw new Error(`${flag} needs a value`)
    if (flag === '--port') {
      if (!/^\d+$/.test(value) || Number(value) > 65535) throw new Error('--port needs 0..65535')
      opts.port = Number(value)
    } else if (flag === '--db') opts.db = value
    else if (flag === '--voter-id') opts.voterId = value
    else if (flag === '--token') opts.token = value
    else throw new Error(`unexpected argument: ${flag}`)
  }
  if (!opts.db || !opts.voterId) throw new Error('--db and --voter-id are required')
  return opts
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const voter = await startQuorumVoter({
      host: '127.0.0.1', port: opts.port, dbPath: opts.db, voterId: opts.voterId, token: opts.token,
    })
    process.stdout.write(`${JSON.stringify({ ready: true, voterId: voter.voterId, endpoint: voter.endpoint })}\n`)
    let stopping = false
    const stop = (signal) => {
      if (stopping) return
      stopping = true
      voter.close().then(() => process.exit(0), () => process.exit(1))
      void signal
    }
    process.on('SIGTERM', () => stop('SIGTERM'))
    process.on('SIGINT', () => stop('SIGINT'))
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
