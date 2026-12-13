// Race primitive for whole-frame and per-tile fleet strategies.
//
// pickTiles(seq, tiles, offers) settles as soon as some palette group has a
// compatible result for every slot. It never waits for losers, observes every
// offer's rejection, and rejects once no palette group can still be completed.
//
// Frame shape (matches session/index.mjs): { seq, palette: Buffer(768),
// indices: Uint8Array(width*200) } where width = x1 - x0.

import { tileDims, parseScale } from '../shared/tiles.mjs'

const WIDTH = 320
const HEIGHT = 200
const PALETTE_BYTES = 768
const ROLES = new Set(['full', 'left', 'right'])
const EXTENDED_ROLE = /^x(0|[1-9][0-9]*)-(0|[1-9][0-9]*)$/

function fail(message) {
  throw new TypeError(message)
}

function isUint(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function checkSeq(seq) {
  if (!isUint(seq)) fail(`seq must be a non-negative safe integer, got ${String(seq)}`)
}

// Validates a tile descriptor { slot, x0, x1, role } and returns a canonical copy.
function normalizeTile(tile) {
  if (tile === null || typeof tile !== 'object') fail('tile must be an object')
  const { slot, x0, x1, role } = tile
  if (!isUint(slot)) fail(`tile slot must be a non-negative integer, got ${String(slot)}`)
  if (!isUint(x0) || !isUint(x1) || x0 >= x1 || x1 > WIDTH) {
    fail(`tile ${slot} columns must satisfy 0 <= x0 < x1 <= ${WIDTH}, got ${String(x0)}..${String(x1)}`)
  }
  if (typeof role !== 'string') fail(`tile ${slot} role must be a string`)
  if (!ROLES.has(role)) {
    const match = EXTENDED_ROLE.exec(role)
    if (!match || Number(match[1]) !== x0 || Number(match[2]) !== x1) {
      fail(`tile ${slot} role ${role} does not match columns ${x0}-${x1}`)
    }
  }
  return { slot, x0, x1, role }
}

function sameTile(a, b) {
  return a.slot === b.slot && a.x0 === b.x0 && a.x1 === b.x1 && a.role === b.role
}

// Throws on wrong sequence, wrong types, palette size, or pixel dimensions.
function validateFrame(seq, tile, frame, scale) {
  if (frame === null || typeof frame !== 'object') throw new TypeError('frame must be an object')
  if (frame.seq !== seq) {
    throw new RangeError(`frame sequence ${String(frame.seq)} does not match requested ${seq}`)
  }
  if (!(frame.palette instanceof Uint8Array) || frame.palette.length !== PALETTE_BYTES) {
    throw new TypeError(`frame ${seq}: expected ${PALETTE_BYTES} palette bytes`)
  }
  if (!(frame.indices instanceof Uint8Array)) throw new TypeError(`frame ${seq}: indices must be bytes`)
  const expected = tileDims(tile.role, scale).bytes
  if (frame.indices.length !== expected) {
    throw new RangeError(`frame ${seq} slot ${tile.slot}: expected ${expected} index bytes, got ${frame.indices.length}`)
  }
}

function paletteKey(palette) {
  return Buffer.from(palette.buffer, palette.byteOffset, palette.byteLength).toString('base64')
}

function validateOffer(tiles, offer) {
  if (offer === null || typeof offer !== 'object') fail('offer must be an object')
  if (offer.id === undefined || offer.id === null) fail('offer id is required')
  if (offer.result === undefined || offer.result === null || typeof offer.result.then !== 'function') {
    fail(`offer ${String(offer.id)} result must be a promise`)
  }
  const tile = normalizeTile(offer.tile)
  const member = tiles.find(candidate => sameTile(candidate, tile))
  if (!member) fail(`offer ${String(offer.id)} tile is not a member of the layout`)
  return member
}

// Returns Promise<winners>, winners = [{tile, frame, id, arrivedMs}] ordered by x0.
export function pickTiles(seq, tiles, offers, scale = '1') {
  let checked
  let scaleId
  let normalized
  try {
    scaleId = parseScale(scale).id
    checked = checkInputs(seq, tiles, offers)
    normalized = offers.map(offer => ({
      id: offer.id,
      tile: validateOffer(checked.tiles, offer),
      result: offer.result,
    }))
  } catch (error) {
    // Still observe every result so a bad call cannot leak unhandled rejections.
    if (Array.isArray(offers)) {
      for (const offer of offers) {
        if (offer && offer.result && typeof offer.result.then === 'function') offer.result.then(undefined, () => {})
      }
    }
    return Promise.reject(error)
  }
  const { slotOrder, slotCount } = checked

  return new Promise((resolve, reject) => {
    const errors = []
    const pendingBySlot = new Map(slotOrder.map(slot => [slot, 0]))
    // palette key -> Map(slot -> best compatible winner so far)
    const groups = new Map()
    let settledDone = false

    const finish = () => {
      if (settledDone) return true
      for (const slots of groups.values()) {
        if (slots.size === slotCount) {
          settledDone = true
          const winners = [...slots.values()].sort((a, b) => a.tile.x0 - b.tile.x0)
          resolve(winners)
          return true
        }
      }
      if (!coveragePossible()) {
        settledDone = true
        reject(new AggregateError(errors, `no compatible palette coverage for seq ${seq}`))
        return true
      }
      return false
    }

    const coveragePossible = () => {
      // A fresh palette group is possible only if each slot can still produce a result.
      if (slotOrder.every(slot => pendingBySlot.get(slot) > 0)) return true
      for (const slots of groups.values()) {
        if (slotOrder.every(slot => slots.has(slot) || pendingBySlot.get(slot) > 0)) return true
      }
      return false
    }

    const accept = (offer, result) => {
      const tile = offer.tile
      const frame = result.frame
      const arrivedMs = result.arrivedMs
      if (!Number.isFinite(arrivedMs) || arrivedMs < 0) {
        throw new RangeError(`offer ${String(offer.id)} arrivedMs must be a non-negative finite number`)
      }
      validateFrame(seq, tile, frame, scaleId)
      const key = paletteKey(frame.palette)
      let slots = groups.get(key)
      if (!slots) {
        slots = new Map()
        groups.set(key, slots)
      }
      const current = slots.get(tile.slot)
      if (!current || arrivedMs < current.arrivedMs) {
        slots.set(tile.slot, { tile, frame, id: offer.id, arrivedMs })
      }
    }

    for (const offer of normalized) {
      pendingBySlot.set(offer.tile.slot, pendingBySlot.get(offer.tile.slot) + 1)
    }

    for (const offer of normalized) {
      Promise.resolve(offer.result).then(
        result => {
          pendingBySlot.set(offer.tile.slot, pendingBySlot.get(offer.tile.slot) - 1)
          if (settledDone) return
          try {
            accept(offer, result)
          } catch (error) {
            errors.push(error)
          }
          finish()
        },
        error => {
          pendingBySlot.set(offer.tile.slot, pendingBySlot.get(offer.tile.slot) - 1)
          errors.push(error)
          finish()
        },
      )
    }

    finish()
  })
}

function checkInputs(seq, tiles, offers) {
  checkSeq(seq)
  if (!Array.isArray(tiles) || tiles.length === 0) fail('tiles must be a non-empty array')
  if (!Array.isArray(offers)) fail('offers must be an array')
  const layout = tiles.map(normalizeTile)
  const slotOrder = []
  const seen = new Set()
  for (const tile of layout) {
    if (seen.has(tile.slot)) fail(`duplicate slot ${tile.slot} in layout`)
    seen.add(tile.slot)
    slotOrder.push(tile.slot)
  }
  return { tiles: layout, slotOrder, slotCount: slotOrder.length }
}
