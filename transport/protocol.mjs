// Stream records: [type:u8][length:u32 BE][payload]. No transport message
// boundaries are assumed. READY establishes version + role (+ scale) before any STEP.
import {
  LEGACY_ROLES, PALETTE_BYTES, parseRole, parseScale, pixelBytes, roleAllowed, scaleFromCode, tileDims,
} from '../shared/tiles.mjs'

export { LEGACY_ROLES, PALETTE_BYTES, parseRole, parseScale, pixelBytes, roleAllowed, scaleFromCode, tileDims }
export const READY = 1
export const STEP = 2
export const FRAME = 3
export const ERROR = 4
export const OPEN = 5
export const STATUS = 6
export const CHALLENGE = 7
export const MSTEP = 8
export const MAX_PLAYERS = 4
export const MSTEP_FLAG_NO_RENDER = 1
export const VERSION = 1
export const VERSION_2 = 2
export const MAX_PENDING = 64
export const MAX_SEQ = 0x7fffffff
export const MAX_ERROR_BYTES = 256
export const MAX_JSON_BYTES = 4096
export const CHALLENGE_BYTES = 128
// Legacy roles keep their original READY codes. Half-open absolute ranges
// `x<start>-<end>` use READY code RANGE_CODE with exact bounds. Scaled streams
// use a v2 7-byte READY that always carries the range plus the scale code.
const RANGE_CODE = 3
const FULL_WIDTH = 320
const READY_LEGACY_BYTES = 2
const READY_RANGE_BYTES = 6
const READY_V2_BYTES = 7
const HEADER_BYTES = 5
const STEP_BYTES = 9
const MSTEP_HEADER_BYTES = 6
const MSTEP_CMD_BYTES = 5
const MSTEP_MIN_BYTES = MSTEP_HEADER_BYTES + MSTEP_CMD_BYTES
const MSTEP_MAX_BYTES = MSTEP_HEADER_BYTES + MAX_PLAYERS * MSTEP_CMD_BYTES

export function validateCommand(cmd, seq) {
  if (!cmd || cmd.seq !== seq || seq < 1 || seq > MAX_SEQ) {
    throw new Error(`Expected command seq ${seq}`)
  }
  for (const [field, min, max] of [
    ['forward', -127, 127], ['side', -127, 127], ['turn', -32768, 32767], ['buttons', 0, 127],
  ]) {
    if (!Number.isInteger(cmd[field]) || cmd[field] < min || cmd[field] > max) {
      throw new Error(`Invalid command ${field}`)
    }
  }
}

export function validateMultiCommand(cmd, seq, expectedPlayers) {
  if (!cmd || cmd.seq !== seq || !Number.isInteger(seq) || seq < 1 || seq > MAX_SEQ) {
    throw new Error(`Expected command seq ${seq}`)
  }
  if (!Array.isArray(cmd.cmds) || cmd.cmds.length < 1 || cmd.cmds.length > MAX_PLAYERS) {
    throw new Error('Invalid multiplayer command count')
  }
  if (expectedPlayers !== undefined && expectedPlayers !== null && cmd.cmds.length !== expectedPlayers) {
    throw new Error(`Expected ${expectedPlayers} player commands, got ${cmd.cmds.length}`)
  }
  for (let i = 0; i < cmd.cmds.length; i++) {
    const c = cmd.cmds[i]
    if (!c || typeof c !== 'object') throw new Error(`Invalid command cmds[${i}]`)
    for (const [field, min, max] of [
      ['forward', -127, 127], ['side', -127, 127], ['turn', -32768, 32767], ['buttons', 0, 127],
    ]) {
      if (!Number.isInteger(c[field]) || c[field] < min || c[field] > max) {
        throw new Error(`Invalid command cmds[${i}].${field}`)
      }
    }
  }
}

function record(type, length) {
  const out = Buffer.allocUnsafe(HEADER_BYTES + length)
  out[0] = type
  out.writeUInt32BE(length, 1)
  return out
}

export function encodeReady(role, scale = '1') {
  const { start, end } = parseRole(role)
  const sc = parseScale(scale)
  if (sc.id !== '1') {
    const out = record(READY, READY_V2_BYTES)
    out[5] = VERSION_2
    out[6] = RANGE_CODE
    out.writeUInt16BE(start, 7)
    out.writeUInt16BE(end, 9)
    out[11] = sc.code
    return out
  }
  if (LEGACY_ROLES.includes(role)) {
    const out = record(READY, READY_LEGACY_BYTES)
    out[5] = VERSION
    out[6] = LEGACY_ROLES.indexOf(role)
    return out
  }
  const out = record(READY, READY_RANGE_BYTES)
  out[5] = VERSION
  out[6] = RANGE_CODE
  out.writeUInt16BE(start, 7)
  out.writeUInt16BE(end, 9)
  return out
}

function rangeRole(start, end) {
  if (!(start < end && end <= FULL_WIDTH)) return null
  return LEGACY_ROLES.find((r) => parseRole(r).start === start && parseRole(r).end === end) ?? `x${start}-${end}`
}

// { role, scale } announced by a READY body (version byte already checked), or null.
function readyInfo(body) {
  if (body[0] === VERSION_2) {
    if (body.length !== READY_V2_BYTES || body[1] !== RANGE_CODE) return null
    let scale
    try { scale = scaleFromCode(body[6]).id } catch { return null }
    const role = rangeRole(body.readUInt16BE(2), body.readUInt16BE(4))
    return role ? { role, scale } : null
  }
  if (body.length === READY_LEGACY_BYTES) {
    const role = LEGACY_ROLES[body[1]]
    return role ? { role, scale: '1' } : null
  }
  if (body.length === READY_RANGE_BYTES && body[1] === RANGE_CODE) {
    const start = body.readUInt16BE(2)
    const end = body.readUInt16BE(4)
    return start < end && end <= FULL_WIDTH ? { role: `x${start}-${end}`, scale: '1' } : null
  }
  return null
}

export function checkReady(body, role, scale = '1') {
  const want = parseRole(role)
  const sc = parseScale(scale)
  const v2 = body[0] === VERSION_2 && body.length === READY_V2_BYTES
  if (body[0] !== VERSION && !v2) throw new Error(`Unsupported transport version ${body[0]}`)
  const got = readyInfo(body)
  if (v2 || sc.id !== '1') {
    // Scaled READY carries bounds only, so compare exact column ranges.
    const gotRange = got ? parseRole(got.role) : null
    const label = got ? `${got.role}@${got.scale}` : 'invalid role'
    if (!got || !v2 || gotRange.start !== want.start || gotRange.end !== want.end || got.scale !== sc.id) {
      throw new Error(`Expected ${role}@${sc.id} peer, got ${label}`)
    }
    return
  }
  if (got?.role !== want.role) throw new Error(`Expected ${role} peer, got ${got?.role ?? 'invalid role'}`)
}

function encodeJson(type, obj, label) {
  const bytes = Buffer.from(JSON.stringify(obj), 'utf8')
  if (bytes.length < 1 || bytes.length > MAX_JSON_BYTES) throw new Error(`${label} exceeds ${MAX_JSON_BYTES} bytes`)
  const out = record(type, bytes.length)
  bytes.copy(out, HEADER_BYTES)
  return out
}

function decodeJson(body, label) {
  let value
  try { value = JSON.parse(Buffer.from(body).toString('utf8')) } catch { throw new Error(`Malformed ${label}`) }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Malformed ${label}`)
  return value
}

// OPEN: { v: 2, role, scale, players?, player?, deathmatch?, grant?, clientPubKey?, sig? } (hex strings).
export function encodeOpen(obj) {
  const payload = { v: 2, ...obj }
  const players = payload.players ?? 1
  const player = payload.player ?? 0
  const deathmatch = payload.deathmatch ?? 0
  if (players === 1 && player === 0 && deathmatch === 0) {
    delete payload.players
    delete payload.player
    delete payload.deathmatch
  }
  return encodeJson(OPEN, payload, 'OPEN')
}

export function decodeOpen(body) {
  const open = decodeJson(body, 'OPEN')
  if (open.v !== 2) throw new Error('Unsupported OPEN version')
  const role = parseRole(open.role).role
  const scale = parseScale(open.scale ?? '1').id
  const players = open.players === undefined ? 1 : open.players
  const player = open.player === undefined ? 0 : open.player
  const deathmatch = open.deathmatch === undefined ? 0 : open.deathmatch
  if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS) {
    throw new Error(`Invalid OPEN players: ${players}`)
  }
  if (!Number.isInteger(player) || player < 0 || player >= players) {
    throw new Error(`Invalid OPEN player: ${player}`)
  }
  if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) {
    throw new Error(`Invalid OPEN deathmatch: ${deathmatch}`)
  }
  for (const field of ['clientPubKey', 'sig']) {
    if (open[field] !== undefined && open[field] !== null && typeof open[field] !== 'string') throw new Error(`Malformed OPEN ${field}`)
  }
  return { ...open, role, scale, players, player, deathmatch }
}

export function encodeStatus(obj) {
  return encodeJson(STATUS, obj, 'STATUS')
}

export function decodeStatus(body) {
  return decodeJson(body, 'STATUS')
}

export function encodeChallenge({ nonce, publicKey, sig }) {
  const out = record(CHALLENGE, CHALLENGE_BYTES)
  for (const [buf, at, len] of [[nonce, 5, 32], [publicKey, 37, 32], [sig, 69, 64]]) {
    if (!buf || buf.length !== len) throw new Error('Malformed CHALLENGE field')
    Buffer.from(buf).copy(out, at)
  }
  return out
}

export function decodeChallenge(body) {
  if (body.length !== CHALLENGE_BYTES) throw new Error('Malformed CHALLENGE')
  const b = Buffer.from(body)
  return { nonce: b.subarray(0, 32), publicKey: b.subarray(32, 64), sig: b.subarray(64, 128) }
}

export function encodeStep(cmd) {
  const out = record(STEP, STEP_BYTES)
  out.writeUInt32BE(cmd.seq, 5)
  out.writeInt8(cmd.forward, 9)
  out.writeInt8(cmd.side, 10)
  out.writeInt16BE(cmd.turn, 11)
  out.writeUInt8(cmd.buttons, 13)
  return out
}

export function decodeStep(body) {
  return {
    seq: body.readUInt32BE(0), forward: body.readInt8(4), side: body.readInt8(5),
    turn: body.readInt16BE(6), buttons: body[8],
  }
}

export function encodeMStep({ seq, cmds, noRender = false }) {
  if (!Array.isArray(cmds) || cmds.length < 1 || cmds.length > MAX_PLAYERS) {
    throw new Error('Invalid MSTEP cmds length')
  }
  const count = cmds.length
  const out = record(MSTEP, MSTEP_HEADER_BYTES + count * MSTEP_CMD_BYTES)
  out.writeUInt32BE(seq, 5)
  out[9] = count
  out[10] = noRender ? MSTEP_FLAG_NO_RENDER : 0
  for (let i = 0; i < count; i++) {
    const c = cmds[i]
    const off = 11 + i * MSTEP_CMD_BYTES
    out.writeInt8(c.forward, off)
    out.writeInt8(c.side, off + 1)
    out.writeInt16BE(c.turn, off + 2)
    out.writeUInt8(c.buttons, off + 4)
  }
  return out
}

export function decodeMStep(body) {
  if (body.length < MSTEP_MIN_BYTES || body.length > MSTEP_MAX_BYTES) throw new Error('Malformed MSTEP')
  const seq = body.readUInt32BE(0)
  const count = body[4]
  const flags = body[5]
  if (count < 1 || count > MAX_PLAYERS || body.length !== MSTEP_HEADER_BYTES + count * MSTEP_CMD_BYTES) {
    throw new Error('Malformed MSTEP')
  }
  if ((flags & ~MSTEP_FLAG_NO_RENDER) !== 0) throw new Error('Malformed MSTEP flags')
  const cmds = new Array(count)
  for (let i = 0; i < count; i++) {
    const off = MSTEP_HEADER_BYTES + i * MSTEP_CMD_BYTES
    cmds[i] = {
      forward: body.readInt8(off),
      side: body.readInt8(off + 1),
      turn: body.readInt16BE(off + 2),
      buttons: body[off + 4],
    }
  }
  return { seq, cmds, noRender: (flags & MSTEP_FLAG_NO_RENDER) !== 0 }
}

export function encodeFrame(frame) {
  const out = record(FRAME, 4 + PALETTE_BYTES + frame.indices.length)
  out.writeUInt32BE(frame.seq, 5)
  frame.palette.copy(out, 9)
  frame.indices.copy(out, 9 + PALETTE_BYTES)
  return out
}

export function decodeFrame(body) {
  return { seq: body.readUInt32BE(0), palette: body.subarray(4, 4 + PALETTE_BYTES), indices: body.subarray(4 + PALETTE_BYTES) }
}

export function encodeError(message) {
  const bytes = Buffer.from(message, 'utf8').subarray(0, MAX_ERROR_BYTES)
  const out = record(ERROR, bytes.length)
  bytes.copy(out, HEADER_BYTES)
  return out
}

// Read one bounded unit at a time (either a fixed-size Buffer or a newline
// with a maximum length). Works for arbitrary stream splits/coalescing. A
// hostile header can't make us allocate arbitrary amounts or wait for gigabytes.
export function readUnits(stream, units, onError) {
  let request, buf, used
  function next(value) {
    const result = units.next(value)
    if (result.done) throw new Error('Unexpected end of parser')
    request = result.value
    buf = Buffer.allocUnsafe(typeof request === 'number' ? request : request.line)
    used = 0
  }
  next()
  stream.on('data', function parse(chunk) {
    try {
      let offset = 0
      while (offset < chunk.length && !stream.destroyed) {
        let count = Math.min(buf.length - used, chunk.length - offset)
        let complete = count === buf.length - used
        if (typeof request !== 'number') {
          const nl = chunk.subarray(offset, offset + count).indexOf(10)
          complete = nl !== -1
          if (complete) count = nl + 1
          else if (count === buf.length - used) throw new Error('Engine protocol line too long')
        }
        chunk.copy(buf, used, offset, offset + count)
        offset += count
        used += count
        if (complete) next(buf.subarray(0, used))
      }
    } catch (err) {
      stream.off('data', parse)
      onError(err)
    }
  })
}

// `role` may be a fixed role string or a getter returning { role, scale } (or
// a role string) so a stream can learn its role/scale from OPEN or READY.
// FRAME records are only valid once a role is known.
export function* readRecords(role, accept, receive, scale = '1') {
  const current = typeof role === 'function' ? role : () => ({ role, scale })
  for (;;) {
    const header = yield HEADER_BYTES
    const type = header[0]
    const length = header.readUInt32BE(1)
    let frameLength = -1
    if (type === FRAME) {
      const info = current()
      const r = typeof info === 'string' ? info : info?.role
      const s = typeof info === 'string' ? '1' : info?.scale ?? '1'
      if (r) frameLength = 4 + PALETTE_BYTES + pixelBytes(r, s)
    }
    const validLength = type === ERROR ? length > 0 && length <= MAX_ERROR_BYTES
      : type === READY ? length === READY_LEGACY_BYTES || length === READY_RANGE_BYTES || length === READY_V2_BYTES
      : type === OPEN || type === STATUS ? length > 0 && length <= MAX_JSON_BYTES
      : type === CHALLENGE ? length === CHALLENGE_BYTES
      : type === STEP ? length === STEP_BYTES
      : type === MSTEP ? length >= MSTEP_MIN_BYTES && length <= MSTEP_MAX_BYTES
      : type === FRAME ? length === frameLength : false
    if (!validLength || !accept(type)) throw new Error(`Invalid transport record ${type} (length ${length})`)
    receive(type, yield length)
  }
}
