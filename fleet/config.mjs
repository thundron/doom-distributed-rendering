// Operator-side fleet configuration validation. Input comes from a local file
// or a local object only; nothing here accepts network-supplied paths or keys.
import { posix } from 'node:path'
import { parseScale } from '../shared/tiles.mjs'

export const MAX_CANDIDATES = 64
export const MAX_CONFIG_BYTES = 64 * 1024
export const MAX_PATH_CHARS = 512
export const DEFAULT_HISTORY = 8192

export const STRATEGIES = Object.freeze({
  full: Object.freeze({ fixed: true, race: false, min: 1, max: 1 }),
  split: Object.freeze({ fixed: true, race: false, min: 2, max: 2 }),
  tiles: Object.freeze({ fixed: true, race: false, min: 3, max: 16 }),
  'race-full': Object.freeze({ fixed: false, race: true, min: 1, max: 1 }),
  'race-tiles': Object.freeze({ fixed: false, race: true, min: 2, max: 16 }),
  adaptive: Object.freeze({ fixed: false, race: true, min: 1, max: 16 })
})

const TOP_KEYS = new Set(['strategy', 'tileCount', 'candidates', 'scale'])
const CANDIDATE_KEYS = new Set(['id', 'label', 'location', 'slot', 'key', 'keyFile', 'directAddr'])
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const TEXT_RE = /^[\x20-\x7e]+$/
const HEX64_RE = /^[0-9a-f]{64}$/i

function fail(message) {
  throw new Error(`fleet config: ${message}`)
}

export function contractFor(strategy) {
  if (!Object.hasOwn(STRATEGIES, strategy)) {
    fail(`unknown strategy ${JSON.stringify(strategy)}`)
  }
  return STRATEGIES[strategy]
}

export function validateTileCount(strategy, tileCount) {
  const c = contractFor(strategy)
  if (!Number.isInteger(tileCount) || tileCount < c.min || tileCount > c.max) {
    fail(`strategy ${strategy} requires tileCount ${c.min}..${c.max}, got ${tileCount}`)
  }
  return tileCount
}

function safeText(value, field, max, { optional = false } = {}) {
  // Optional text normalizes to '' so re-normalizing a normalized entry is idempotent.
  if ((value === undefined || value === '') && optional) return ''
  if (typeof value !== 'string' || value.length === 0 || value.length > max ||
      !TEXT_RE.test(value) || value !== value.trim()) {
    fail(`${field} must be 1..${max} printable ASCII characters without edge spaces`)
  }
  return value
}

/** Absolute, normalized, no traversal, printable ASCII. */
export function validateKeyFilePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_CHARS ||
      !TEXT_RE.test(value) || !value.startsWith('/')) {
    fail('keyFile must be an absolute printable path')
  }
  if (posix.normalize(value) !== value || value.split('/').includes('..')) {
    fail('keyFile must be a normalized path without traversal segments')
  }
  return value
}

export function validatePinnedKey(value) {
  if (typeof value !== 'string' || !HEX64_RE.test(value)) {
    fail('key must be 64 hex digits')
  }
  return value.toLowerCase()
}

const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*|\[[0-9A-Fa-f:.]+\])$/

/** Validate a direct LAN address `host:port` (IPv6 hosts must be bracketed). */
export function validateDirectAddr(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255 || !TEXT_RE.test(value)) {
    fail('directAddr must be a host:port string')
  }
  const idx = value.lastIndexOf(':')
  if (idx <= 0) fail('directAddr must be a host:port string')
  const host = value.slice(0, idx)
  const portText = value.slice(idx + 1)
  if (!HOST_RE.test(host)) fail('directAddr has an invalid host')
  if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535) fail('directAddr has an invalid port')
  return value
}

export function validateScale(value) {
  try {
    return parseScale(value ?? '1').id
  } catch {
    fail(`scale must be one of '1', '2x1', '2'`)
  }
}

/** Validate candidate list shape and slot contract. Returns normalized copies. */
export function normalizeCandidates(list, { strategy, tileCount }) {
  const contract = contractFor(strategy)
  validateTileCount(strategy, tileCount)
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CANDIDATES) {
    fail(`candidates must be an array of 1..${MAX_CANDIDATES} entries`)
  }
  const ids = new Set()
  const slotKeys = Array.from({ length: tileCount }, () => new Set())
  const perSlot = Array.from({ length: tileCount }, () => 0)
  const out = list.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      fail(`candidate ${index} must be an object`)
    }
    for (const field of Object.keys(raw)) {
      if (!CANDIDATE_KEYS.has(field)) fail(`candidate ${index}: unknown field ${field}`)
    }
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) fail(`candidate ${index}: invalid id`)
    if (ids.has(raw.id)) fail(`duplicate candidate id ${raw.id}`)
    ids.add(raw.id)
    if (!Number.isInteger(raw.slot) || raw.slot < 0 || raw.slot >= tileCount) {
      fail(`candidate ${raw.id}: slot must be integer 0..${tileCount - 1}`)
    }
    const hasKey = raw.key !== undefined
    const hasFile = raw.keyFile !== undefined
    if (hasKey === hasFile) fail(`candidate ${raw.id}: exactly one of key or keyFile is required`)
    const label = safeText(raw.label ?? raw.id, `candidate ${raw.id} label`, 64)
    const location = safeText(raw.location, `candidate ${raw.id} location`, 64, { optional: true })
    perSlot[raw.slot]++
    const entry = { id: raw.id, label, location, slot: raw.slot }
    if (raw.directAddr !== undefined && raw.directAddr !== null) entry.directAddr = validateDirectAddr(raw.directAddr)
    if (hasKey) {
      entry.key = validatePinnedKey(raw.key)
      if (slotKeys[raw.slot].has(entry.key)) fail(`candidate ${raw.id}: duplicate pinned key`)
      slotKeys[raw.slot].add(entry.key)
    } else {
      entry.keyFile = validateKeyFilePath(raw.keyFile)
    }
    return entry
  })
  for (let slot = 0; slot < tileCount; slot++) {
    if (perSlot[slot] === 0) fail(`slot ${slot} has no candidate`)
    if (contract.fixed && perSlot[slot] !== 1) {
      fail(`strategy ${strategy} requires exactly one candidate per slot; slot ${slot} has ${perSlot[slot]}`)
    }
  }
  if (contract.race && !perSlot.some(n => n >= 2)) {
    fail(`strategy ${strategy} requires at least 2 candidates in some slot`)
  }
  return out
}

/** Validate a complete config object. */
export function normalizeConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('config must be an object')
  for (const field of Object.keys(raw)) {
    if (!TOP_KEYS.has(field)) fail(`unknown top-level field ${field}`)
  }
  const strategy = raw.strategy
  contractFor(strategy)
  const tileCount = validateTileCount(strategy, raw.tileCount)
  return {
    strategy,
    tileCount,
    scale: validateScale(raw.scale),
    candidates: normalizeCandidates(raw.candidates, { strategy, tileCount })
  }
}

export function parseConfigText(text) {
  if (typeof text !== 'string' && !Buffer.isBuffer(text)) fail('config text must be a string')
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) fail(`config exceeds ${MAX_CONFIG_BYTES} bytes`)
  let raw
  try {
    raw = JSON.parse(text.toString())
  } catch (error) {
    fail(`invalid JSON: ${error.message}`)
  }
  return normalizeConfig(raw)
}

/** Read a local config file (absolute path only). */
export async function loadConfigFile(path, readFile) {
  validateKeyFilePath(path)
  const text = await readFile(path, 'utf8')
  return parseConfigText(text)
}

/** Resolve a candidate's pinned key from inline key or local key file. */
export async function resolveKey(candidate, readFile) {
  if (candidate.key !== undefined) return validatePinnedKey(candidate.key)
  const text = (await readFile(candidate.keyFile, 'utf8')).toString().trim()
  if (!HEX64_RE.test(text)) fail(`candidate ${candidate.id}: key file does not hold a 64-hex key`)
  return text.toLowerCase()
}

/** Public, display-safe view of a candidate: never keys or paths. */
export function candidateMeta(candidate) {
  const meta = { id: candidate.id, label: candidate.label, location: candidate.location, slot: candidate.slot }
  if (typeof candidate.via === 'string') meta.via = candidate.via
  return meta
}
