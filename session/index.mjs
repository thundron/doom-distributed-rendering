import { readFile as fsReadFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { HEIGHT, PALETTE_BYTES, WIDTH } from '../shared/tiles.mjs'

export { HEIGHT, WIDTH }

const TILE_WIDTH = WIDTH / 2
const LINK_WINDOW = 64 // The minimum pipelining capacity promised by transport.
const MODES = new Set(['local', 'full', 'split', 'recovery'])
const ranges = {
  seq: [1, 0x7fffffff], forward: [-127, 127], side: [-127, 127],
  turn: [-32768, 32767], buttons: [0, 127]
}

function orderedCommand(cmd, expectedSeq) {
  const copy = {}
  for (const [field, [min, max]] of Object.entries(ranges)) {
    const value = cmd?.[field]
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`invalid command ${field}: expected integer ${min}..${max}`)
    }
    copy[field] = value
  }
  if (copy.seq !== expectedSeq) throw new RangeError(`expected command ${expectedSeq}, got ${copy.seq}`)
  return Object.freeze(copy)
}

function validateFrame(frame, seq, role) {
  if (frame?.seq !== seq) throw new Error(`expected frame ${seq}, got ${frame?.seq}`)
  const bytes = (role === 'full' ? WIDTH : TILE_WIDTH) * HEIGHT
  if (!Buffer.isBuffer(frame.indices) || frame.indices.length !== bytes) {
    throw new Error(`frame ${seq}: expected ${bytes} index bytes`)
  }
  if (!Buffer.isBuffer(frame.palette) || frame.palette.length !== PALETTE_BYTES) {
    throw new Error(`frame ${seq}: expected ${PALETTE_BYTES} palette bytes`)
  }
}

function combine(left, right) {
  const indices = Buffer.allocUnsafe(WIDTH * HEIGHT)
  for (let y = 0; y < HEIGHT; y++) {
    const start = y * TILE_WIDTH
    left.copy(indices, y * WIDTH, start, start + TILE_WIDTH)
    right.copy(indices, y * WIDTH + TILE_WIDTH, start, start + TILE_WIDTH)
  }
  return indices
}

function linkError(link, cause) {
  return new Error(`${link}: ${cause?.message ?? String(cause)}`, { cause })
}

function makeLink(name, peer, now) {
  let pending = 0
  let failure
  let closing
  const close = () => (closing ??= Promise.resolve().then(() => peer.close()))
  const fail = cause => {
    if (!failure) {
      failure = linkError(name, cause)
      // A damaged link cannot rejoin this timeline. Its shutdown must not
      // poison a healthy active pair, even if transport close also fails.
      void close().catch(() => {})
    }
    return failure
  }
  return {
    get failure() { return failure },
    get hasRoom() { return pending < LINK_WINDOW },
    fail,
    close,
    async send(cmd) {
      if (failure) throw failure
      if (pending >= LINK_WINDOW) throw fail(new Error(`exceeded ${LINK_WINDOW} outstanding commands`))
      pending++
      try {
        const frame = await peer.step(cmd)
        const receivedAt = now()
        validateFrame(frame, cmd.seq, peer.role)
        return { frame, receivedAt }
      } catch (error) {
        throw fail(error)
      } finally {
        pending--
      }
    }
  }
}

function requirePeer(peer, role) {
  if (peer?.role !== role || typeof peer.step !== 'function' || typeof peer.close !== 'function') {
    throw new Error(`expected a ${role} peer`)
  }
}

/** Open one ordered renderer timeline. The optional second argument is a test seam. */
export async function openSession({
  mode = process.env.MODE ?? 'local',
  bootstrap = process.env.DHT_BOOTSTRAP,
  stateDir = process.env.STATE_DIR ?? '/state',
  binary = process.env.DOOM_ENGINE,
  wad = process.env.DOOM_WAD
} = {}, deps = {}) {
  if (!MODES.has(mode)) throw new Error(`invalid MODE ${mode}; expected local, full, split or recovery`)
  const now = deps.now ?? (() => performance.now())
  const readFile = deps.readFile ?? fsReadFile
  const links = {}
  let client
  let closed = false
  let closing
  const close = () => {
    closed = true
    return (closing ??= (async () => {
      const owned = Object.values(links)
      const results = await Promise.allSettled(owned.map(link => link.close()))
      if (client) await client.close()
      // Do not retroactively fail a healthy run on teardown of a quarantined link.
      const failures = results.flatMap((result, i) =>
        result.status === 'rejected' && !owned[i].failure ? [result.reason] : [])
      if (failures.length) throw new AggregateError(failures, 'failed to close renderer links')
    })())
  }

  let spareUnavailable
  try {
    if (mode === 'local') {
      const createEngine = deps.createEngine ?? (await import('../transport/engine.mjs')).createEngine
      const peer = await createEngine({ role: 'full', binary, wad })
      links.local = makeLink('local', peer, now)
      requirePeer(peer, 'full')
    } else {
      if (!bootstrap || (Array.isArray(bootstrap) && bootstrap.length === 0)) {
        throw new Error('DHT_BOOTSTRAP is required for remote modes')
      }
      const createClient = deps.createClient ?? (await import('../transport/client.mjs')).createClient
      client = await createClient({ bootstrap })
      const names = mode === 'full' ? ['full'] : mode === 'split' ? ['left', 'right'] : ['left', 'right', 'spare']
      // Settle all opens before cleanup so a late successful connect cannot
      // escape the session's ownership on an earlier startup error.
      const results = await Promise.allSettled(names.map(async name => {
        const file = join(stateDir, `${name}.key`)
        const key = (await readFile(file, 'utf8')).trim()
        if (!/^[\da-f]{64}$/i.test(key)) throw new Error(`invalid public key in ${file}`)
        const role = name === 'spare' ? 'right' : name
        const peer = await client.connect({ key, role })
        links[name] = makeLink(name, peer, now)
        requirePeer(peer, role)
      }))
      for (const [i, result] of results.entries()) {
        if (result.status === 'fulfilled') continue
        const name = names[i]
        if (name !== 'spare') throw linkError(name, result.reason)
        spareUnavailable = links.spare?.fail(result.reason) ?? linkError('spare', result.reason)
      }
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }

  let nextSeq = 1
  let spareSelected = false
  let spareVerified = false
  const spareReady = () => !closed && !!links.spare && !spareUnavailable && spareVerified &&
    !links.spare.failure && links.spare.hasRoom && !links.left.failure && links.left.hasRoom

  return {
    get spareReady() { return spareReady() },
    useSpare() {
      if (closed) throw new Error('session is closed')
      if (mode !== 'recovery') throw new Error('spare selection requires recovery mode')
      if (spareSelected) return
      if (!spareReady()) {
        const failure = spareUnavailable ?? links.spare?.failure ?? links.left.failure
        if (failure) throw new Error(`spare unavailable: ${failure.message}`, { cause: failure })
        throw new Error('spare not ready: requires a validated shadow frame and pipeline capacity')
      }
      spareSelected = true
    },
    async step(cmd) {
      if (closed) throw new Error('session is closed')
      const command = orderedCommand(cmd, nextSeq)
      const { seq } = command
      nextSeq++
      const source = mode === 'recovery' ? (spareSelected ? 'spare' : 'split') : mode
      const issuedAt = now()
      if (source === 'local' || source === 'full') {
        const { frame, receivedAt } = await links[source].send(command)
        return { ...frame, timing: {
          source, responseMs: receivedAt - issuedAt, elapsedMs: now() - issuedAt,
          leftMs: null, rightMs: null, skewMs: null
        } }
      }

      const left = links.left.send(command)
      const right = links.right.send(command)
      const spare = links.spare?.send(command)
      // This command's assignment is immutable; selection while it is
      // in flight affects only the next call. Observe all inactive rejections.
      if (source === 'spare') {
        void right.catch(() => {})
      } else if (spare) {
        void Promise.all([left, spare]).then(([l, s]) => {
          if (!l.frame.palette.equals(s.frame.palette)) {
            links.spare.fail(new Error(`frame ${seq}: shadow palette mismatch`))
          } else {
            spareVerified = true
          }
        }, () => {})
      }
      const [l, r] = await Promise.all([left, source === 'spare' ? spare : right])
      if (!l.frame.palette.equals(r.frame.palette)) {
        if (source === 'spare') throw links.spare.fail(new Error(`frame ${seq}: active palette mismatch`))
        throw new Error(`frame ${seq}: active left/right palette mismatch`)
      }
      const indices = combine(l.frame.indices, r.frame.indices)
      // The slow shadow check may still need the left palette; do not expose
      // its backing bytes to consumers until that check settles.
      return { seq, indices, palette: Buffer.from(l.frame.palette), timing: {
        source, elapsedMs: now() - issuedAt, responseMs: null,
        leftMs: l.receivedAt - issuedAt, rightMs: r.receivedAt - issuedAt,
        skewMs: Math.abs(r.receivedAt - l.receivedAt)
      } }
    },
    close
  }
}
