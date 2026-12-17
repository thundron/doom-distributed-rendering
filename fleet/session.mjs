// Backend fleet session: one ordered Doom timeline fanned out to a pool of
// pinned-key renderer candidates. Shared modules (layout, race, policy) are
// injected via deps; defaults load the sibling files when present.
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import {
  DEFAULT_HISTORY, candidateMeta, normalizeCandidates, normalizeConfig,
  parseConfigText, resolveKey
} from './config.mjs'
import { parseScale } from '../shared/tiles.mjs'

const WINDOW = 64 // pipelining capacity promised by the transport
const FAST_FORWARD_CHUNK = 256 // bounded batch size for MSIM fast-forward catch-up
const MAX_PLAYERS = 4
const CONTRIB_WINDOW = 256 // bounded per-seq contributor record for painted() checks
const DEFAULT_DEADLINE_MS = 2000
const DEFAULT_RECONNECT_MS = 5000
const DEFAULT_WATCH_MS = 2000
const CLOSE_TIMEOUT_MS = 2000
const DEFAULT_PROBE_MS = 20000

const CMD_RANGES = {
  forward: [-127, 127], side: [-127, 127],
  turn: [-32768, 32767], buttons: [0, 127]
}

function orderedCommand(cmd, expectedSeq, players = 1) {
  const seq = cmd?.seq
  if (!Number.isInteger(seq) || seq < 1 || seq > 0x7fffffff) {
    throw new RangeError('invalid command seq: expected integer 1..2147483647')
  }
  if (players > 1 || Array.isArray(cmd?.cmds)) {
    if (!Array.isArray(cmd?.cmds) || cmd.cmds.length < 1 || cmd.cmds.length > MAX_PLAYERS) {
      throw new RangeError(`invalid command cmds: expected array of length 1..${MAX_PLAYERS}`)
    }
    if (players > 1 && cmd.cmds.length !== players) {
      throw new RangeError(`invalid command cmds: expected ${players} player commands, got ${cmd.cmds.length}`)
    }
    const cmds = cmd.cmds.map((entry, idx) => {
      const copy = {}
      for (const [field, [min, max]] of Object.entries(CMD_RANGES)) {
        const value = entry?.[field]
        if (!Number.isInteger(value) || value < min || value > max) {
          throw new RangeError(`invalid command cmds[${idx}].${field}: expected integer ${min}..${max}`)
        }
        copy[field] = value
      }
      return Object.freeze(copy)
    })
    if (seq !== expectedSeq) throw new RangeError(`expected command ${expectedSeq}, got ${seq}`)
    return Object.freeze({ seq, cmds: Object.freeze(cmds) })
  }
  const copy = { seq }
  for (const [field, [min, max]] of Object.entries(CMD_RANGES)) {
    const value = cmd?.[field]
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`invalid command ${field}: expected integer ${min}..${max}`)
    }
    copy[field] = value
  }
  if (copy.seq !== expectedSeq) throw new RangeError(`expected command ${expectedSeq}, got ${copy.seq}`)
  return Object.freeze(copy)
}

function withTimeout(promise, ms, setT, clearT, message) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setT(() => reject(new Error(message)), ms)
    timer?.unref?.()
  })
  return Promise.race([promise, deadline]).finally(() => clearT(timer))
}

/**
 * Open a fleet session. `config` is the validated-or-raw config object; if
 * omitted, `configPath` is read. `configPath` is also watched for live updates
 * (reloadConfig) when `watch` is enabled. Only pinned keys are ever dialed.
 */
export async function openFleet({
  config, configPath, bootstrap, scale, seed, keyPair, grant,
  players = 1, player = 0, deathmatch = 0,
  preferDirect = true, disableDht = false, options = {}
} = {}, deps = {}) {
  if (!Number.isInteger(players) || players < 1 || players > MAX_PLAYERS) {
    throw new RangeError(`fleet: players must be integer 1..${MAX_PLAYERS}`)
  }
  if (!Number.isInteger(player) || player < 0 || player >= players) {
    throw new RangeError(`fleet: player must be integer 0..${players - 1}`)
  }
  if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) {
    throw new RangeError('fleet: deathmatch must be 0, 1, or 2')
  }
  const readFile = deps.readFile ?? fsReadFile
  const statFile = deps.stat ?? fsStat
  const now = deps.now ?? (() => performance.now())
  const setT = deps.setTimeout ?? setTimeout
  const clearT = deps.clearTimeout ?? clearTimeout
  const setI = deps.setInterval ?? setInterval
  const clearI = deps.clearInterval ?? clearInterval
  const layoutMod = deps.layout ?? await import('./layout.mjs')
  const raceMod = deps.race ?? await import('./race.mjs')
  const policyMod = deps.policy ?? await import('./policy.mjs')
  const createClient = deps.createClient ?? (await import('../transport/client.mjs')).createClient

  const historyMax = options.historyMax ?? DEFAULT_HISTORY
  if (!Number.isInteger(historyMax) || historyMax < 1 || historyMax > 0x7fffffff) {
    throw new Error('fleet options: historyMax must be a positive integer')
  }
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS
  const reconnectMs = options.reconnectMs ?? DEFAULT_RECONNECT_MS
  const watchMs = options.watchMs ?? DEFAULT_WATCH_MS
  // Adaptive only: periodic re-probe of one retired, still-configured candidate
  // per tick (cooldown = probeMs). 0 disables; fixed/race never auto-probe.
  const probeMs = options.probeMs ?? DEFAULT_PROBE_MS // effective only for adaptive

  let loadedStamp = null
  if (config === undefined) {
    if (!configPath) throw new Error('fleet: config or configPath is required')
    if (!configPath.startsWith('/')) throw new Error('fleet: configPath must be absolute')
    const info = await statFile(configPath)
    loadedStamp = `${info.mtimeMs}:${info.size}`
    config = parseConfigText(await readFile(configPath, 'utf8'))
  } else {
    config = normalizeConfig(config)
  }
  if (!disableDht && bootstrap !== 'public' &&
      (!bootstrap || (Array.isArray(bootstrap) && bootstrap.length === 0))) {
    throw new Error('fleet: bootstrap is required')
  }

  const { strategy, tileCount } = config
  const effectiveScale = parseScale(scale ?? config.scale ?? '1').id
  const tiles = layoutMod.layout(tileCount)
  if (!Array.isArray(tiles) || tiles.length !== tileCount) throw new Error('layout produced wrong slot count')
  const tileBySlot = new Map(tiles.map(t => [t.slot, t]))
  const policy = policyMod.createPolicy({ strategy })
  // Resolve every pinned key before opening the transport so a bad key file
  // cannot leak a client/timer.
  const initialResolved = await resolveCandidates(normalizeCandidates(config.candidates, { strategy, tileCount }))
  const client = await createClient({
    bootstrap,
    ...(seed ? { seed } : {}),
    ...(keyPair ? { keyPair } : {}),
    ...(grant ? { grant } : {}),
    ...(disableDht ? { disableDht } : {})
  })

  const cands = new Map() // record id -> record (record ids are unique per session, never reused)
  const bindings = new Map() // config candidate id -> record id it currently desires
  const usedIds = new Set() // every record id ever issued (policy keeps them all)
  let ridSeq = 0
  let probing = false
  const history = [] // history[k] is command seq k+1 (indexed, bounded prefix)
  let overflow = false
  let nextSeq = 1
  let closed = false
  let lastPaintedSeq = 0
  const contributions = new Map() // seq -> sorted contributor ids
  let updateChain = Promise.resolve()
  let configState = { path: configPath ?? null, lastError: null, lastLoadedMs: null, stamp: loadedStamp }
  let timers = []

  const roleOf = slot => tileBySlot.get(slot).role
  const active = () => [...cands.values()].filter(c => c.state === 'active')
  const healthyIn = slot => active().filter(c => c.slot === slot)

  function fail(c, cause) {
    if (c.state === 'failed' || c.state === 'retired') return
    c.state = 'failed'
    c.failure = cause?.message ?? String(cause)
    c.generation++
    policy.failed(c.id, c.failure)
    void closePeer(c)
  }

  async function closePeer(c) {
    const peer = c.peer
    c.peer = null
    if (!peer) return
    try {
      await withTimeout(Promise.resolve().then(() => peer.close()), CLOSE_TIMEOUT_MS, setT, clearT, 'close timed out')
    } catch {
      // A failing close after retirement must not poison the session.
    }
  }

  function retire(c, reason, { adaptive = false } = {}) {
    if (c.state === 'retired') return
    c.state = 'retired'
    c.failure = reason
    c.adaptive = adaptive
    c.generation++
    policy.retire(c.id)
    void closePeer(c)
  }

  // Dispatch one command to one candidate. Resolves {frame, arrivedMs} only
  // after the frame validates against its tile; any failure fails the candidate.
  function dispatch(c, cmd, issuedAt, tile) {
    c.pending++
    const generation = c.generation
    const peer = c.peer
    const p = (async () => {
      try {
        const frame = await peer.step(cmd)
        const arrivedMs = now() - issuedAt
        layoutMod.validateTile(frame, cmd.seq, tile, effectiveScale)
        if (c.generation === generation && c.state === 'active') {
          policy.received(c.id, {
            bytes: frame.indices.length + frame.palette.length,
            arrivedMs,
            rttMs: typeof peer.rttMs === 'number' ? peer.rttMs : null,
            seq: cmd.seq
          })
        }
        return { frame, arrivedMs }
      } catch (error) {
        if (c.generation === generation) fail(c, error)
        throw error
      } finally {
        c.pending--
      }
    })()
    p.catch(() => {}) // losers and inactive rejections are observed, never unhandled
    return p
  }

  // Replay ordered history to a candidate until it has observed every
  // issued command. Only then does it become active; live steps issued
  // during catch-up are picked up from history, never skipped.
  async function catchUp(c) {
    if (players > 1 && typeof c.peer?.sim === 'function') {
      for (;;) {
        if (c.state !== 'catchup' || c.generation !== c.gen) return
        if (c.nextSeq === nextSeq) {
          c.state = 'active'
          c.failure = null
          return
        }
        const targetEnd = Math.min(nextSeq, c.nextSeq + FAST_FORWARD_CHUNK)
        const writes = []
        while (c.nextSeq < targetEnd) {
          const cmd = history[c.nextSeq - 1]
          if (!cmd) {
            fail(c, new Error(`history overflow: cannot replay seq ${c.nextSeq}`))
            return
          }
          c.nextSeq++
          writes.push(c.peer.sim(cmd))
        }
        try {
          await Promise.all(writes)
        } catch (error) {
          if (c.generation === c.gen) fail(c, error)
          return
        }
      }
    }
    const inflight = []
    for (;;) {
      if (c.state !== 'catchup' || c.generation !== c.gen) {
        await Promise.allSettled(inflight)
        return
      }
      if (c.nextSeq < nextSeq && inflight.length < WINDOW) {
        const cmd = history[c.nextSeq - 1]
        if (!cmd) {
          fail(c, new Error(`history overflow: cannot replay seq ${c.nextSeq}`))
          await Promise.allSettled(inflight)
          return
        }
        c.nextSeq++
        const p = dispatch(c, cmd, now(), tileBySlot.get(c.slot))
        inflight.push(p)
        p.catch(() => {})
        continue
      }
      if (inflight.length) {
        try { await inflight.shift() } catch { return }
        continue
      }
      if (c.nextSeq === nextSeq) {
        c.state = 'active'
        c.failure = null
        return
      }
    }
  }

  async function attach(c) {
    if (closed) return
    if (overflow && nextSeq > 1) {
      c.state = 'failed'
      c.failure = 'history overflow: late join refused'
      return
    }
    c.gen = c.generation
    c.state = 'connecting'
    c.nextSeq = 1
    let peer
    try {
      const isMulti = players > 1 || player !== 0 || deathmatch !== 0
      const legacy = effectiveScale === '1' && !c.directAddr && !grant && !seed && !keyPair && !isMulti
      peer = legacy
        ? await client.connect({ key: c.key, role: roleOf(c.slot) })
        : await client.connect({
          key: c.key, role: roleOf(c.slot), scale: effectiveScale, directAddr: c.directAddr ?? null,
          preferDirect, dynamic: true, ...(grant ? { grant } : {}),
          ...(isMulti ? { players, player, deathmatch } : {})
        })
      if (peer?.role !== roleOf(c.slot) || typeof peer.step !== 'function') {
        throw new Error(`expected a ${roleOf(c.slot)} peer`)
      }
    } catch (error) {
      if (c.generation === c.gen && cands.get(c.id) === c) {
        c.state = 'failed'
        c.failure = error.message
        policy.failed(c.id, c.failure)
      } else {
        void closeCandidateQuiet(peer)
      }
      return
    }
    if (closed || cands.get(c.id) !== c || c.generation !== c.gen) {
      void closeCandidateQuiet(peer)
      return
    }
    c.peer = peer
    c.via = peer.via ?? 'dht'
    c.state = 'catchup'
    await catchUp(c)
  }

  async function closeCandidateQuiet(peer) {
    try { await peer?.close?.() } catch { /* best effort */ }
  }

  // Record ids: the first record for a config id uses that id; any replacement
  // (key or slot change, or re-listing after removal) gets a fresh `${id}-${n}`.
  // Policy and contributor attestation therefore never see one id on two slots/keys.
  function freshRid(cfgId) {
    if (!usedIds.has(cfgId)) return cfgId
    let rid
    do { ridSeq++; rid = `${cfgId}-${ridSeq}` } while (usedIds.has(rid))
    return rid
  }

  function addRecord(entry, key, rid) {
    const c = {
      id: rid, cfgId: entry.id, label: entry.label, location: entry.location, slot: entry.slot,
      key, keyFile: entry.keyFile ?? null, directAddr: entry.directAddr ?? null, via: null, state: 'new', peer: null, pending: 0,
      nextSeq: 1, failure: null, generation: 0, gen: 0, adaptive: false
    }
    usedIds.add(rid)
    cands.set(c.id, c)
    bindings.set(entry.id, c.id)
    policy.add(candidateMeta(c))
    return c
  }

  // Retire or forget records that no longer serve a configured candidate. A
  // superseded/removed active record is retired only when a bound active
  // record already serves its slot; otherwise it is retained (last healthy).
  function sweepOrphans() {
    const bound = new Set(bindings.values())
    const retired = []
    const retained = []
    for (const c of [...cands.values()]) {
      if (bound.has(c.id)) continue
      if (c.state === 'connecting' || c.state === 'catchup' || c.state === 'new') continue
      if (c.state === 'active') {
        // Replaced (same config id, new record): retire only once that replacement
        // is active. Removed (config id gone): retire only if a bound active record
        // in the same slot keeps the slot served.
        const replacementId = bindings.get(c.cfgId)
        const safe = replacementId !== undefined
          ? cands.get(replacementId)?.state === 'active'
          : [...cands.values()].some(o => bound.has(o.id) && o.state === 'active' && o.slot === c.slot)
        if (!safe) { retained.push(c.id); continue }
        retire(c, 'superseded or removed from config')
        retired.push(c.id)
      }
      cands.delete(c.id)
    }
    return { retired, retained }
  }

  async function resolveCandidates(list) {
    const out = []
    for (const entry of list) {
      out.push({ entry, key: await resolveKey(entry, readFile) })
    }
    const keys = new Set()
    for (const { entry, key } of out) {
      if (keys.has(key)) throw new Error(`fleet: candidate ${entry.id} duplicates another pinned key`)
      keys.add(key)
    }
    return out
  }

  // Apply a local candidate list idempotently. Validation runs before any
  // change so an invalid list leaves the running pool untouched.
  async function applyCandidates(input) {
    if (closed) throw new Error('session is closed')
    const normalized = normalizeCandidates(input, { strategy, tileCount })
    const resolved = await resolveCandidates(normalized)
    // Make-before-break. Unchanged bound records are kept as they are (retired
    // or failed ones are revived only by reconnect/probe, never silently here).
    // A new or key/slot-changed candidate gets a fresh record id and dials in
    // parallel with the old one. The old record keeps serving its slot until the
    // replacement is active (caught up). Nothing is retired before that point.
    const added = []
    for (const { entry, key } of resolved) {
      const cur = cands.get(bindings.get(entry.id) ?? '')
      if (cur && cur.key === key && cur.slot === entry.slot && cur.directAddr === (entry.directAddr ?? null)) continue
      added.push(addRecord(entry, key, freshRid(entry.id)))
    }
    // Records removed from the list are unbound now; they stay live (retained)
    // until a bound active record serves their slot.
    const keep = new Set(resolved.map(r => r.entry.id))
    for (const id of [...bindings.keys()]) if (!keep.has(id)) bindings.delete(id)
    await Promise.allSettled(added.map(attach))
    const swept = sweepOrphans()
    return {
      added: added.map(c => c.id),
      retired: swept.retired,
      retained: swept.retained,
      total: cands.size
    }
  }

  function updateCandidates(list) {
    const run = updateChain.then(() => applyCandidates(list))
    updateChain = run.catch(() => {})
    return run
  }

  async function reloadConfig() {
    if (!configPath) throw new Error('fleet: no configPath to reload')
    const run = updateChain.then(async () => {
      const info = await statFile(configPath)
      const stamp = `${info.mtimeMs}:${info.size}`
      if (stamp === configState.stamp) return { changed: false }
      const next = parseConfigText(await readFile(configPath, 'utf8'))
      if (next.strategy !== strategy || next.tileCount !== tileCount) {
        throw new Error('fleet config: strategy or tileCount change requires restart')
      }
      await applyCandidates(next.candidates)
      configState = { ...configState, stamp, lastError: null, lastLoadedMs: now() }
      return { changed: true }
    })
    updateChain = run.catch(() => {})
    return run.catch(error => {
      configState = { ...configState, lastError: error.message }
      throw error
    })
  }

  async function reconnectFailed() {
    const targets = [...cands.values()].filter(c => c.state === 'failed' && !c.failure?.startsWith('history overflow'))
    await Promise.allSettled(targets.map(c => attach(c)))
    sweepOrphans()
    return targets.map(c => c.id)
  }

  // Probe one adaptively retired, still-configured record. A failed probe
  // returns it to retired. Cumulative evidence is kept (policy rejoin keeps
  // counters); the evidence window restarts, so it must re-earn its wins.
  async function probeCandidate(c) {
    policy.add(candidateMeta(c))
    await attach(c)
    if (c.state === 'active') return { id: c.id, ok: true }
    const why = c.failure
    if (c.state !== 'retired') {
      c.state = 'retired'
      c.generation++
      policy.retire(c.id)
      c.failure = `probe failed: ${why}`
      c.adaptive = true
      await closePeer(c)
    }
    return { id: c.id, ok: false, reason: why }
  }

  function probeTargets() {
    return [...cands.values()].filter(c => c.state === 'retired' && c.adaptive && bindings.get(c.cfgId) === c.id)
  }

  // Explicit, bounded probe of all adaptively retired candidates still configured.
  async function probeRetired() {
    if (closed) throw new Error('session is closed')
    if (probing) return []
    probing = true
    try {
      const results = []
      for (const c of probeTargets()) results.push(await probeCandidate(c))
      sweepOrphans()
      return results
    } finally {
      probing = false
    }
  }

  // Periodic speculative re-probe: ONE candidate per tick, round-robin, and
  // skipped while a previous probe is in flight or inside the cooldown window.
  // Catch-up of a probed candidate never blocks step(): it is not in the live set
  // until it has replayed history and is active.
  let probeCursor = 0
  async function probeNext() {
    if (closed || probing) return
    const targets = probeTargets()
    if (targets.length === 0) return
    probing = true
    try {
      const c = targets[probeCursor % targets.length]
      probeCursor++
      await probeCandidate(c)
      sweepOrphans()
    } finally {
      probing = false
    }
  }

  // Initial population: each slot needs at least one connected, caught-up candidate.
  for (const { entry, key } of initialResolved) {
    addRecord(entry, key, freshRid(entry.id))
  }
  await Promise.allSettled([...cands.values()].map(attach))
  for (let slot = 0; slot < tileCount; slot++) {
    if (healthyIn(slot).length === 0) {
      const errs = [...cands.values()].filter(c => c.slot === slot).map(c => `${c.id}: ${c.failure}`)
      await closeAll()
      throw new Error(`fleet: slot ${slot} has no connected candidate (${errs.join('; ')})`)
    }
  }

  async function closeAll() {
    closed = true
    for (const t of timers) clearI(t)
    timers = []
    const results = await Promise.allSettled([...cands.values()].map(c => closePeer(c)))
    await Promise.allSettled([Promise.resolve().then(() => client.close())])
    return results
  }

  if (reconnectMs > 0) {
    timers.push(setI(() => { void reconnectFailed().catch(() => {}) }, reconnectMs))
  }
  if (configPath && watchMs > 0) {
    // Failures are recorded in stats().config.lastError (never silently dropped).
    timers.push(setI(() => { void reloadConfig().catch(() => {}) }, watchMs))
  }
  // Only adaptive sessions re-probe automatically; fixed/race never do.
  if (strategy === 'adaptive' && probeMs > 0) {
    timers.push(setI(() => { void probeNext().catch(() => {}) }, probeMs))
  }

  return {
    get strategy() { return strategy },
    get tileCount() { return tileCount },
    get scale() { return effectiveScale },
    get players() { return players },
    get player() { return player },
    get deathmatch() { return deathmatch },

    async step(cmd) {
      if (closed) throw new Error('session is closed')
      const expected = nextSeq
      const command = orderedCommand(cmd, expected, players)
      // Drop candidates that cannot take this command without blocking; they
      // re-enter through catch-up, never by skipping history.
      for (const c of [...cands.values()]) {
        if (c.state === 'active' && c.pending >= WINDOW) {
          c.generation++
          c.state = 'failed'
          c.failure = 'pipeline full'
          policy.failed(c.id, c.failure)
          void closePeer(c)
        }
      }
      const live = active()
      for (let slot = 0; slot < tileCount; slot++) {
        if (!live.some(c => c.slot === slot)) {
          throw new Error(`slot ${slot} has no healthy candidate`)
        }
      }
      const seq = command.seq
      nextSeq++
      if (history.length < historyMax) history.push(command)
      else overflow = true
      const issuedAt = now()
      const offers = []
      for (const c of live) {
        c.nextSeq = seq + 1
        policy.sent(c.id)
        const tile = tileBySlot.get(c.slot)
        offers.push({ tile, id: c.id, result: dispatch(c, command, issuedAt, tile) })
      }
      const winners = await withTimeout(
        Promise.resolve(raceMod.pickTiles(seq, tiles, offers, effectiveScale)),
        deadlineMs, setT, clearT, `seq ${seq}: deadline ${deadlineMs}ms exceeded`
      )
      const frame = layoutMod.assemble(seq, winners, effectiveScale)
      contributions.set(seq, winners.map(w => w.id).sort())
      if (contributions.size > CONTRIB_WINDOW) {
        contributions.delete(contributions.keys().next().value)
      }
      return frame
    },

    async sim(cmd) {
      if (closed) throw new Error('session is closed')
      if (players <= 1) throw new Error('sim requires a multiplayer session')
      const command = orderedCommand(cmd, nextSeq, players)
      const live = active()
      for (let slot = 0; slot < tileCount; slot++) {
        if (!live.some(c => c.slot === slot)) {
          throw new Error(`slot ${slot} has no healthy candidate`)
        }
      }
      const seq = command.seq
      nextSeq++
      if (history.length < historyMax) history.push(command)
      else overflow = true
      const tasks = []
      for (const c of live) {
        const generation = c.generation
        const peer = c.peer
        if (!peer || typeof peer.sim !== 'function') {
          fail(c, new Error('candidate peer does not support sim()'))
          continue
        }
        c.nextSeq = seq + 1
        tasks.push(Promise.resolve().then(() => peer.sim(command)).catch((error) => {
          if (c.generation === generation) fail(c, error)
        }))
      }
      await Promise.all(tasks)
      const remaining = active()
      for (let slot = 0; slot < tileCount; slot++) {
        if (!remaining.some(c => c.slot === slot)) {
          throw new Error(`slot ${slot} has no healthy candidate`)
        }
      }
    },

    async fastForward(entries) {
      if (closed) throw new Error('session is closed')
      if (!Array.isArray(entries)) throw new TypeError('fastForward: entries must be an array')
      if (entries.length === 0) return
      if (players <= 1) throw new Error('fastForward requires a multiplayer session')
      const commands = []
      let seq = nextSeq
      for (const entry of entries) {
        commands.push(orderedCommand(entry, seq, players))
        seq++
      }
      const targets = active()
      for (let slot = 0; slot < tileCount; slot++) {
        if (!targets.some(c => c.slot === slot)) {
          throw new Error(`slot ${slot} has no healthy candidate`)
        }
      }
      for (const command of commands) {
        nextSeq++
        if (history.length < historyMax) history.push(command)
        else overflow = true
      }
      for (let i = 0; i < commands.length; i += FAST_FORWARD_CHUNK) {
        if (closed) throw new Error('session is closed')
        const chunk = commands.slice(i, i + FAST_FORWARD_CHUNK)
        const tasks = []
        for (const c of targets) {
          if (c.state !== 'active') continue
          const generation = c.generation
          const peer = c.peer
          if (!peer || typeof peer.sim !== 'function') {
            fail(c, new Error('candidate peer does not support sim()'))
            continue
          }
          tasks.push((async () => {
            try {
              const writes = []
              for (const command of chunk) {
                if (c.generation !== generation || c.state !== 'active') return
                c.nextSeq = command.seq + 1
                writes.push(peer.sim(command))
              }
              await Promise.all(writes)
            } catch (error) {
              if (c.generation === generation) fail(c, error)
            }
          })())
        }
        await Promise.all(tasks)
        const remaining = active()
        for (let slot = 0; slot < tileCount; slot++) {
          if (!remaining.some(c => c.slot === slot)) {
            throw new Error(`slot ${slot} has no healthy candidate`)
          }
        }
      }
    },

    painted(seq, contributors) {
      if (closed) throw new Error('session is closed')
      // Accept contributor ids as strings or {id} objects; each must be a
      // string id with no duplicates, and the set must equal the recorded one.
      if (!Array.isArray(contributors)) throw new Error(`painted: contributors mismatch for seq ${seq}`)
      const ids = contributors.map(x => (typeof x === 'string' ? x : x !== null && typeof x === 'object' ? x.id : undefined))
      if (ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
        throw new Error(`painted: contributors mismatch for seq ${seq}`)
      }
      const got = ids.sort()
      const expected = contributions.get(seq)
      if (!expected) {
        // Monotonic duplicate ACK for a frame already counted: safe no-op.
        if (seq <= lastPaintedSeq) return
        throw new Error(`painted: no recorded frame ${seq}`)
      }
      if (got.length !== expected.length || got.some((id, i) => id !== expected[i])) {
        throw new Error(`painted: contributors mismatch for seq ${seq}`)
      }
      if (seq <= lastPaintedSeq) return
      lastPaintedSeq = seq
      const retireIds = policy.painted(seq, got) ?? []
      for (const id of retireIds) {
        const c = cands.get(id)
        if (!c || c.state !== 'active') continue
        // Never retire the last healthy candidate for a slot.
        if (healthyIn(c.slot).length <= 1) continue
        retire(c, 'adaptive retirement after rendered ACKs', { adaptive: true })
      }
    },

    async updateCandidates(list) {
      return updateCandidates(list)
    },

    reloadConfig,
    reconnectFailed,
    probeRetired,

    // Public stats: policy snapshot at top level (browser telemetry); the full
    // snapshot stays under `policy` for existing diagnostics. No config path.
    stats() {
      const snap = policy.snapshot()
      return {
        strategy,
        tileCount,
        lastIssuedSeq: nextSeq - 1,
        paintedFrames: snap.paintedFrames,
        lastPaintedSeq: snap.lastPaintedSeq,
        peers: snap.peers,
        history: { length: history.length, max: historyMax, overflow },
        config: { lastError: configState.lastError, lastLoadedMs: configState.lastLoadedMs },
        candidates: [...cands.values()].map(c => ({
          ...candidateMeta(c), via: c.via, state: c.state, pending: c.pending, failure: c.failure
        })),
        policy: snap
      }
    },

    async close() {
      if (closed) return
      await closeAll()
    }
  }
}
