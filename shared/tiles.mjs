// Single source of truth for Doom tile geometry, render scales, and strategy specs.
// Pure functions and frozen constants only: no I/O, no sockets, no clocks.

export const WIDTH = 320
export const HEIGHT = 200
export const PALETTE_BYTES = 256 * 3
export const MAX_TILES = 16
export const MAX_CANDIDATES = 64

// Supported node render scales. Lower scales skip raster work on worker nodes
// and shrink frame payloads; clients upscale and optionally generate frames.
export const SCALES = Object.freeze({
  '1': Object.freeze({ id: '1', code: 0, scaleX: 1, scaleY: 1, width: 320, height: 200, label: 'Native 320×200 (1x)' }),
  '2x1': Object.freeze({ id: '2x1', code: 1, scaleX: 2, scaleY: 1, width: 160, height: 200, label: 'Half-X 160×200 (0.5x width)' }),
  '2': Object.freeze({ id: '2', code: 2, scaleX: 2, scaleY: 2, width: 160, height: 100, label: 'Quarter 160×100 (0.5x)' }),
})
export const SCALE_IDS = Object.freeze(Object.keys(SCALES))
const SCALE_BY_CODE = Object.freeze(Object.fromEntries(Object.values(SCALES).map(s => [s.code, s])))

export const PLACEMENTS = Object.freeze(['local', 'container', 'building', 'region', 'remote-region', 'mixed'])
export const STRATEGIES = Object.freeze(['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive'])
export const KINDS = Object.freeze(['real', 'simulated', 'local'])

export const STRATEGY_SPEC = Object.freeze({
  full: Object.freeze({ fixed: true, race: false, min: 1, max: 1, defaultTiles: 1 }),
  split: Object.freeze({ fixed: true, race: false, min: 2, max: 2, defaultTiles: 2 }),
  tiles: Object.freeze({ fixed: true, race: false, min: 3, max: MAX_TILES, defaultTiles: 3 }),
  'race-full': Object.freeze({ fixed: false, race: true, min: 1, max: 1, defaultTiles: 1 }),
  'race-tiles': Object.freeze({ fixed: false, race: true, min: 2, max: MAX_TILES, defaultTiles: 2 }),
  adaptive: Object.freeze({ fixed: false, race: true, min: 1, max: MAX_TILES, defaultTiles: 2 }),
})

export const LEGACY_ROLES = Object.freeze(['full', 'left', 'right'])
const LEGACY_BOUNDS = Object.freeze({ full: [0, WIDTH], left: [0, WIDTH / 2], right: [WIDTH / 2, WIDTH] })
const RANGE_ROLE = /^x(0|[1-9][0-9]{0,2})-(0|[1-9][0-9]{0,2})$/

export function parseScale(scale = '1') {
  if (typeof scale === 'number') {
    const byCode = SCALE_BY_CODE[scale]
    if (byCode) return byCode
    throw new RangeError(`Invalid render scale code: ${scale}`)
  }
  const key = String(scale ?? '1')
  const spec = Object.hasOwn(SCALES, key) ? SCALES[key] : null
  if (!spec) throw new RangeError(`Invalid render scale: ${scale} (expected ${SCALE_IDS.join(', ')})`)
  return spec
}

export function scaleFromCode(code) {
  const spec = Number.isInteger(code) ? SCALE_BY_CODE[code] : null
  if (!spec) throw new RangeError(`Invalid render scale code: ${code}`)
  return spec
}

export function roleFor(start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > WIDTH || start >= end) {
    throw new RangeError(`Invalid column range [${start}, ${end})`)
  }
  if (start === 0 && end === WIDTH) return 'full'
  if (start === 0 && end === WIDTH / 2) return 'left'
  if (start === WIDTH / 2 && end === WIDTH) return 'right'
  return `x${start}-${end}`
}

// Canonical role grammar: full | left | right | x<start>-<end>, base-10 with no
// leading zeros (except 0) and 0 <= start < end <= 320.
// Returns { role, start, end, x0, x1, width }.
export function parseRole(role) {
  if (typeof role === 'string' && Object.hasOwn(LEGACY_BOUNDS, role)) {
    const [start, end] = LEGACY_BOUNDS[role]
    return { role, start, end, x0: start, x1: end, width: end - start }
  }
  const match = typeof role === 'string' ? RANGE_ROLE.exec(role) : null
  const start = match ? Number(match[1]) : NaN
  const end = match ? Number(match[2]) : NaN
  if (!(start < end && end <= WIDTH)) throw new Error(`Invalid Doom role: ${role}`)
  return { role, start, end, x0: start, x1: end, width: end - start }
}

export function tryParseRole(role) {
  try { return parseRole(role) } catch { return null }
}

// Emitted pixel dimensions for a role at a given render scale.
// Even-column sampling: columns x in [start, end) with x % scaleX === 0.
// Count is ceil(end/scaleX) - ceil(start/scaleX), which partitions [0, 320)
// cleanly across arbitrary N-way splits with zero gaps or overlaps.
export function tileDims(role, scale = '1') {
  const parsed = typeof role === 'object' && role !== null && 'x0' in role ? role : parseRole(role)
  const sc = typeof scale === 'object' && scale !== null && 'scaleX' in scale ? scale : parseScale(scale)
  const sx0 = Math.ceil(parsed.x0 / sc.scaleX)
  const sx1 = Math.ceil(parsed.x1 / sc.scaleX)
  const width = sx1 - sx0
  const height = Math.ceil(HEIGHT / sc.scaleY)
  return {
    role: parsed.role,
    x0: parsed.x0,
    x1: parsed.x1,
    sx0,
    sx1,
    scale: sc.id,
    scaleCode: sc.code,
    scaleX: sc.scaleX,
    scaleY: sc.scaleY,
    width,
    height,
    bytes: width * height,
  }
}

export function pixelBytes(role, scale = '1') {
  return tileDims(role, scale).bytes
}

export function frameDims(scale = '1') {
  const sc = typeof scale === 'object' && scale !== null && 'scaleX' in scale ? scale : parseScale(scale)
  return {
    scale: sc.id,
    scaleCode: sc.code,
    scaleX: sc.scaleX,
    scaleY: sc.scaleY,
    width: sc.width,
    height: sc.height,
    bytes: sc.width * sc.height,
  }
}

// Ordered slots for N tiles: [{ slot, x0, x1, role }] with boundaries floor(i*320/N).
export function layout(tileCount) {
  if (!Number.isInteger(tileCount) || tileCount < 1 || tileCount > MAX_TILES) {
    throw new RangeError(`tileCount must be an integer in 1..${MAX_TILES}, got ${tileCount}`)
  }
  const out = []
  for (let i = 0; i < tileCount; i++) {
    const x0 = Math.floor((i * WIDTH) / tileCount)
    const x1 = Math.floor(((i + 1) * WIDTH) / tileCount)
    out.push({ slot: i, x0, x1, role: roleFor(x0, x1) })
  }
  return out
}

// Check if a worker's allowed roles (null/'any' or list of roles/patterns) permits requestedRole.
export function roleAllowed(allowed, requestedRole) {
  parseRole(requestedRole)
  if (!allowed || allowed === 'any' || allowed === '*') return true
  if (typeof allowed === 'string') return allowed === requestedRole
  if (!Array.isArray(allowed)) return false
  return allowed.some(pattern => {
    if (pattern === '*' || pattern === 'any') return true
    if (pattern === 'x*') return requestedRole.startsWith('x')
    return pattern === requestedRole
  })
}
