// Pure, deterministic MMO-style layer scheduler for Doom render containers.
// Workers (containers) are grouped into layers; sessions bin-pack into partially
// filled layers before spilling into fresh ones. No I/O, no clocks, no randomness.
import { MAX_TILES, STRATEGY_SPEC, layout, parseScale, roleAllowed } from '../shared/tiles.mjs'

const MULTI_TILE = new Set(['split', 'tiles', 'race-tiles', 'adaptive'])

function latencyOf(w) {
  return w.rttMs ?? (w.via === 'direct' ? 1 : 50)
}

function freeOf(w) {
  return Math.max(0, w.maxSlots - w.activeSlots)
}

export function createScheduler({ defaultLayerSize = 2, maxRenderMs: defaultMaxRenderMs = 24 } = {}) {
  if (!Number.isInteger(defaultLayerSize) || defaultLayerSize < 1) throw new RangeError('defaultLayerSize must be a positive integer')
  const workers = new Map() // id -> worker
  const layers = new Map() // layerId -> { id, site, via, auto, group, order, members: Set }
  const sessions = new Map()
  let layerCounter = 0

  function nextLayerId() {
    let id
    do id = `layer-${layerCounter++}`
    while (layers.has(id))
    return id
  }

  function ensureLayer(id, { site, via, auto, group }) {
    let layer = layers.get(id)
    if (!layer) {
      const m = /^layer-(\d+)$/.exec(id)
      if (m && Number(m[1]) >= layerCounter) layerCounter = Number(m[1]) + 1
      layer = { id, site, via, auto, group, order: layers.size, members: new Set() }
      layers.set(id, layer)
    }
    return layer
  }

  function placeWorker(w, explicitLayerId) {
    const group = `${w.via}:${w.site}`
    let layer
    if (explicitLayerId) {
      layer = ensureLayer(String(explicitLayerId), { site: w.site, via: w.via, auto: false, group })
    } else {
      layer = [...layers.values()].find(l => l.auto && l.group === group && l.members.size < defaultLayerSize)
      if (!layer) layer = ensureLayer(nextLayerId(), { site: w.site, via: w.via, auto: true, group })
    }
    layer.members.add(w.id)
    w.layerId = layer.id
  }

  function removeFromLayer(w) {
    const layer = layers.get(w.layerId)
    if (!layer) return
    layer.members.delete(w.id)
    if (layer.members.size === 0) layers.delete(layer.id)
  }

  function registerWorker({
    id, key = null, directAddr = null, label = '', location = '', site = 'local', roles = ['*'],
    maxSlots = 4, activeSlots = 0, layerId = null, rttMs = null, meanRenderMs = null,
    via = directAddr ? 'direct' : 'dht', healthy = true,
  } = {}) {
    if (typeof id !== 'string' || !id) throw new TypeError('worker id is required')
    if (workers.has(id)) unregisterWorker(id)
    const w = {
      id, key, directAddr, label: label || id, location, site, roles: roles ?? ['*'],
      maxSlots: Number.isInteger(maxSlots) && maxSlots > 0 ? maxSlots : 4,
      activeSlots: Number.isInteger(activeSlots) && activeSlots > 0 ? activeSlots : 0,
      meanRenderMs, rttMs, via, healthy: healthy !== false, layerId: null,
    }
    workers.set(id, w)
    placeWorker(w, layerId)
    return { ...w }
  }

  function unregisterWorker(id) {
    const w = workers.get(id)
    if (!w) return false
    removeFromLayer(w)
    workers.delete(id)
    return true
  }

  function updateWorker(id, patch = {}) {
    const w = workers.get(id)
    if (!w) return null
    for (const k of ['rttMs', 'meanRenderMs', 'directAddr', 'key', 'label', 'location', 'roles']) {
      if (k in patch) w[k] = patch[k]
    }
    if ('healthy' in patch) w.healthy = patch.healthy !== false
    if ('maxSlots' in patch && Number.isInteger(patch.maxSlots) && patch.maxSlots > 0) w.maxSlots = patch.maxSlots
    if ('activeSlots' in patch && Number.isInteger(patch.activeSlots) && patch.activeSlots >= 0) {
      // Hint from the worker itself; never drop below what this scheduler reserved.
      let reserved = 0
      for (const s of sessions.values()) for (const c of s.candidates) if (c.workerId === id) reserved++
      w.activeSlots = Math.max(patch.activeSlots, reserved)
    }
    return { ...w }
  }

  function resolveTiles(strategy, tileCount) {
    const spec = STRATEGY_SPEC[strategy]
    if (!spec) throw new RangeError(`Unknown strategy: ${strategy}`)
    const n = tileCount ?? spec.defaultTiles
    if (!Number.isInteger(n) || n < spec.min || n > Math.min(spec.max, MAX_TILES)) {
      throw new RangeError(`tileCount ${n} invalid for strategy ${strategy} (${spec.min}..${spec.max})`)
    }
    return n
  }

  // Pick workers for slots from a candidate pool; returns array of { slot, worker, replica } or null.
  // When `requireDistinct` is true, every assignment uses a unique worker.
  // When `race` is true, emits primary + replica assignments per slot (distinct workers within each slot,
  // guaranteeing at least one slot has >= 2 distinct workers so fleet race contracts are always satisfied).
  function planPool(pool, slots, { distinct, requireDistinct, race, limitMs }) {
    const free = new Map(pool.map(w => [w.id, freeOf(w)]))
    const used = new Map()
    const slotWorkers = Array.from({ length: slots.length }, () => new Set())

    function pickFor(slot, mustAvoidWorkerIds) {
      const options = pool.filter(w =>
        free.get(w.id) > 0 &&
        roleAllowed(w.roles, slot.role) &&
        !mustAvoidWorkerIds.has(w.id) &&
        (!requireDistinct || (used.get(w.id) ?? 0) === 0))
      if (!options.length) return null
      options.sort((a, b) => {
        if (distinct) {
          const d = (used.get(a.id) ?? 0) - (used.get(b.id) ?? 0)
          if (d) return d
        }
        const oa = a.meanRenderMs !== null && a.meanRenderMs > limitMs ? 1 : 0
        const ob = b.meanRenderMs !== null && b.meanRenderMs > limitMs ? 1 : 0
        if (oa !== ob) return oa - ob
        // Pack: prefer containers already serving users, then lower latency, then id.
        const pa = a.activeSlots > 0 ? 0 : 1
        const pb = b.activeSlots > 0 ? 0 : 1
        if (pa !== pb) return pa - pb
        const la = latencyOf(a) - latencyOf(b)
        if (la) return la
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      const w = options[0]
      free.set(w.id, free.get(w.id) - 1)
      used.set(w.id, (used.get(w.id) ?? 0) + 1)
      slotWorkers[slot.slot].add(w.id)
      return w
    }

    const picks = []
    for (const slot of slots) {
      const w = pickFor(slot, slotWorkers[slot.slot])
      if (!w) return null
      picks.push({ slot, worker: w, replica: 0 })
    }
    if (race) {
      let racedSlots = 0
      for (const slot of slots) {
        const w = pickFor(slot, slotWorkers[slot.slot])
        if (w) {
          picks.push({ slot, worker: w, replica: 1 })
          racedSlots++
        }
      }
      if (racedSlots === 0) return null
    }
    return picks
  }

  function layerStats(layer, limitMs) {
    const members = [...layer.members].map(id => workers.get(id))
    const healthy = members.filter(w => w.healthy)
    const usedSlots = members.reduce((n, w) => n + w.activeSlots, 0)
    const totalSlots = members.reduce((n, w) => n + w.maxSlots, 0)
    const freeSlots = healthy.reduce((n, w) => n + freeOf(w), 0)
    const direct = healthy.length > 0 && healthy.every(w => w.via === 'direct')
    const okCount = healthy.filter(w => freeOf(w) > 0 && (w.meanRenderMs === null || w.meanRenderMs <= limitMs)).length
    const latency = healthy.length ? Math.min(...healthy.map(latencyOf)) : Infinity
    return { usedSlots, totalSlots, freeSlots, direct, okCount, latency }
  }

  function toCandidate(sessionId, slot, w, replica = 0) {
    const id = replica > 0 ? `${sessionId}:${slot.slot}:r${replica}` : `${sessionId}:${slot.slot}`
    return {
      id, workerId: w.id, slot: slot.slot, role: slot.role,
      key: w.key, directAddr: w.directAddr, label: w.label, location: w.location, via: w.via,
    }
  }

  function assignSession(sessionId, { strategy = 'split', tileCount, scale = '2', preferDirect = true, maxRenderMs } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId is required')
    if (sessions.has(sessionId)) releaseSession(sessionId)
    const spec = STRATEGY_SPEC[strategy]
    const n = resolveTiles(strategy, tileCount)
    const scaleId = parseScale(scale).id
    const limitMs = maxRenderMs ?? defaultMaxRenderMs
    const slots = layout(n)
    const distinct = MULTI_TILE.has(strategy) || spec.race
    const race = Boolean(spec.race)
    const minSlotsNeeded = race ? slots.length + 1 : slots.length

    const rankedLayers = [...layers.values()]
      .map(layer => ({ layer, st: layerStats(layer, limitMs) }))
      .sort((a, b) => {
        if (preferDirect && a.st.direct !== b.st.direct) return a.st.direct ? -1 : 1
        const oa = a.st.okCount > 0 ? 0 : 1
        const ob = b.st.okCount > 0 ? 0 : 1
        if (oa !== ob) return oa - ob
        if (a.st.latency !== b.st.latency) return a.st.latency - b.st.latency
        const pa = a.st.usedSlots > 0 && a.st.freeSlots > 0 ? 0 : 1
        const pb = b.st.usedSlots > 0 && b.st.freeSlots > 0 ? 0 : 1
        if (pa !== pb) return pa - pb
        return a.layer.order - b.layer.order
      })

    let chosenLayerId = null
    let chosenLayerIds = null
    let chosenPicks = null

    // 1. Prefer a single layer where every tile/replica gets its own distinct container.
    for (const { layer, st } of rankedLayers) {
      if (st.freeSlots < minSlotsNeeded) continue
      const pool = [...layer.members].map(id => workers.get(id)).filter(w => w.healthy)
      const picks = planPool(pool, slots, { distinct, requireDistinct: true, race, limitMs })
      if (picks) {
        chosenLayerId = layer.id
        chosenLayerIds = [layer.id]
        chosenPicks = picks
        break
      }
    }

    // 2. If no single layer has enough distinct containers (e.g. 3-tile or 4-worker race on
    //    defaultLayerSize=2 layers), span across healthy layers in priority order with distinct containers.
    if (!chosenPicks && rankedLayers.length > 1) {
      const spanPool = []
      for (const { layer } of rankedLayers) {
        for (const id of layer.members) {
          const w = workers.get(id)
          if (w && w.healthy) spanPool.push(w)
        }
      }
      const picks = planPool(spanPool, slots, { distinct, requireDistinct: true, race, limitMs })
        ?? (race ? planPool(spanPool, slots, { distinct: true, requireDistinct: false, race: true, limitMs }) : null)
      if (picks) {
        chosenLayerIds = [...new Set(picks.map(p => p.worker.layerId))]
        chosenLayerId = chosenLayerIds.join('+')
        chosenPicks = picks
      }
    }

    // 3. Fallback: allow multi-slot reuse of a container across distinct slots when total containers < tiles.
    if (!chosenPicks) {
      for (const { layer, st } of rankedLayers) {
        if (st.freeSlots < minSlotsNeeded) continue
        const pool = [...layer.members].map(id => workers.get(id)).filter(w => w.healthy)
        const picks = planPool(pool, slots, { distinct, requireDistinct: false, race, limitMs })
        if (picks) {
          chosenLayerId = layer.id
          chosenLayerIds = [layer.id]
          chosenPicks = picks
          break
        }
      }
    }

    if (!chosenPicks) return null
    const candidates = chosenPicks.map(({ slot, worker, replica }) => {
      worker.activeSlots++
      return toCandidate(sessionId, slot, worker, replica)
    })
    const session = {
      sessionId, layerId: chosenLayerId, layerIds: chosenLayerIds,
      strategy, tileCount: n, scale: scaleId, candidates,
    }
    sessions.set(sessionId, session)
    return structuredClone(session)
  }

  function rebalanceSession(sessionId, failedWorkerId) {
    const session = sessions.get(sessionId)
    if (!session) return null
    const affected = session.candidates.filter(c => c.workerId === failedWorkerId)
    if (!affected.length) return structuredClone(session)
    for (const cand of affected) {
      const inSession = new Set(session.candidates.map(c => c.workerId))
      const options = [...workers.values()].filter(w =>
        w.id !== failedWorkerId && w.healthy && freeOf(w) > 0 && roleAllowed(w.roles, cand.role) &&
        (w.meanRenderMs === null || w.meanRenderMs <= defaultMaxRenderMs))
      if (!options.length) return null
      options.sort((a, b) => {
        const sa = a.layerId === session.layerId ? 0 : 1
        const sb = b.layerId === session.layerId ? 0 : 1
        if (sa !== sb) return sa - sb
        const da = inSession.has(a.id) ? 1 : 0
        const db = inSession.has(b.id) ? 1 : 0
        if (da !== db) return da - db
        const l = latencyOf(a) - latencyOf(b)
        if (l) return l
        return a.id < b.id ? -1 : 1
      })
      const next = options[0]
      const failed = workers.get(failedWorkerId)
      if (failed) failed.activeSlots = Math.max(0, failed.activeSlots - 1)
      next.activeSlots++
      Object.assign(cand, toCandidate(sessionId, { slot: cand.slot, role: cand.role }, next))
    }
    return structuredClone(session)
  }

  function releaseSession(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return false
    for (const c of session.candidates) {
      const w = workers.get(c.workerId)
      if (w) w.activeSlots = Math.max(0, w.activeSlots - 1)
    }
    sessions.delete(sessionId)
    return true
  }

  function getSession(sessionId) {
    const s = sessions.get(sessionId)
    return s ? structuredClone(s) : null
  }

  function snapshot() {
    const ws = [...workers.values()].map(w => ({ ...w, roles: Array.isArray(w.roles) ? [...w.roles] : w.roles }))
    const totalSlots = ws.reduce((n, w) => n + w.maxSlots, 0)
    const usedSlots = ws.reduce((n, w) => n + w.activeSlots, 0)
    return {
      activeUsers: sessions.size,
      totalSlots,
      usedSlots,
      freeSlots: Math.max(0, totalSlots - usedSlots),
      layers: [...layers.values()].map(l => {
        const st = layerStats(l, defaultMaxRenderMs)
        return { id: l.id, site: l.site, via: l.via, usedSlots: st.usedSlots, totalSlots: st.totalSlots, workers: [...l.members] }
      }),
      workers: ws,
      sessions: [...sessions.values()].map(s => structuredClone(s)),
    }
  }

  return { registerWorker, unregisterWorker, updateWorker, assignSession, rebalanceSession, releaseSession, getSession, snapshot }
}
