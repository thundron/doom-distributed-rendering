import { MAX_PENDING, validateCommand, validateMultiCommand } from './protocol.mjs'
import { REPLY_MS, ignore, send } from './lifecycle.mjs'

// Common adapter for native pipes and a HyperDHT stream. The queue includes
// both unsent commands and commands awaiting a reply; neither can grow without
// bound. One deadline timer suffices because the order of deadlines is FIFO.
export function orderedPeer({ role, label, writable, stop, encode, encodeSim = null, players = 1 }) {
  let cause = null
  let closing
  let nextSeq = 1
  let isReady = false
  let timer
  let sending = false
  const pending = []
  const unsent = []
  const startup = Promise.withResolvers()
  startup.promise.catch(ignore)

  function abort(err) {
    if (cause) return closing
    cause = err
    clearTimeout(timer)
    startup.reject(err)
    for (const entry of pending.splice(0)) entry.reject(err)
    for (const entry of unsent.splice(0)) {
      if (entry.isSim) entry.reject(err)
    }
    closing = Promise.resolve().then(stop)
    closing.catch(ignore) // Error handlers initiate teardown without awaiting it.
    return closing
  }

  function armDeadline() {
    clearTimeout(timer)
    if (pending.length === 0) return
    const entry = pending[0]
    timer = setTimeout(() => abort(new Error(`${label}: reply ${entry.seq} timed out`)),
      Math.max(0, Math.ceil(entry.deadline - performance.now())))
  }

  function markReady() {
    if (cause) throw cause
    if (isReady) throw new Error(`${label}: duplicate READY`)
    isReady = true
    startup.resolve()
  }

  function reply(frame) {
    const entry = pending[0]
    if (!isReady || !entry?.sent || frame.seq !== entry.seq) {
      throw new Error(`${label}: unexpected frame seq ${frame.seq} (expected ${entry?.seq ?? 'none'})`)
    }
    if (performance.now() > entry.deadline) throw new Error(`${label}: reply ${entry.seq} timed out`)
    pending.shift()
    entry.resolve(frame)
    armDeadline()
  }

  async function pump() {
    sending = true
    let current = null
    try {
      while (!cause && unsent.length > 0) {
        current = unsent.shift()
        current.sent = true
        await send(writable, current.bytes)
        if (current.isSim) current.resolve()
        current = null
      }
    } catch (err) {
      if (current?.isSim) current.reject(err)
      abort(err)
    } finally {
      sending = false
    }
  }

  async function step(cmd) {
    if (cause) throw cause
    if (!isReady) throw new Error(`${label}: not ready`)
    const isMulti = Boolean(cmd && Array.isArray(cmd.cmds))
    if (isMulti) {
      validateMultiCommand(cmd, nextSeq, players > 1 ? players : undefined)
    } else {
      if (players > 1) throw new Error(`${label}: multiplayer peer requires cmds array`)
      validateCommand(cmd, nextSeq)
    }
    if (pending.length >= MAX_PENDING) {
      const err = new Error(`${label}: exceeded ${MAX_PENDING} pending commands`)
      abort(err)
      throw err
    }
    const bytes = encode(cmd)
    const { promise, resolve, reject } = Promise.withResolvers()
    const entry = { seq: nextSeq++, bytes, resolve, reject, deadline: performance.now() + REPLY_MS, sent: false, isSim: false }
    pending.push(entry)
    unsent.push(entry)
    if (pending.length === 1) armDeadline()
    if (!sending) void pump()
    return promise
  }

  async function sim(cmd) {
    if (cause) throw cause
    if (!isReady) throw new Error(`${label}: not ready`)
    if (!encodeSim) throw new Error(`${label}: sim not supported`)
    validateMultiCommand(cmd, nextSeq, players > 1 ? players : undefined)
    const bytes = encodeSim(cmd)
    const { promise, resolve, reject } = Promise.withResolvers()
    const entry = { seq: nextSeq++, bytes, resolve, reject, sent: false, isSim: true }
    unsent.push(entry)
    if (!sending) void pump()
    return promise
  }

  const peer = { role, step, sim, close: () => abort(new Error(`${label}: closed`)) }
  return { peer, ready: startup.promise, markReady, reply, abort }
}
