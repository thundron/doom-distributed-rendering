import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startBootstrap } from './bootstrap.mjs'
import { MAX_CONNECTIONS, createClient } from './client.mjs'
import { createEngine } from './engine.mjs'
import { checkReady, encodeReady, parseRole, pixelBytes, readRecords, READY } from './protocol.mjs'
import { startWorker } from './worker.mjs'

const binary = fileURLToPath(new URL('./fixtures/stand-in.mjs', import.meta.url))
const cmd = (seq, buttons = seq % 4) => ({ seq, forward: -127 + seq, side: 127 - seq, turn: -32768 + seq, buttons })
const commands = Array.from({ length: 64 }, (_, i) => cmd(i + 1))

async function router() {
  const probe = createSocket('udp4')
  probe.bind(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')
  return startBootstrap({ host: '127.0.0.1', port })
}

function checkFrame(role, frame, command) {
  const { seq, forward, side, turn, buttons } = command
  const { start, width } = parseRole(role)
  assert.equal(frame.seq, seq)
  assert.equal(frame.indices.length, width * 200)
  assert.deepEqual(frame.palette, Buffer.from(Array.from({ length: 768 }, (_, i) => i * 3 + seq)))
  const baseline = start + seq + forward - side + turn + buttons
  assert.deepEqual(frame.indices, Buffer.from(Array.from({ length: width * 200 }, (_, i) =>
    Math.floor(i / width) * 7 + (i % width) + baseline)))
}

test('canonical role grammar accepts only x<start>-<end> with 0<=start<end<=320', () => {
  for (const role of ['full', 'left', 'right', 'x0-320', 'x0-1', 'x319-320', 'x106-213', 'x0-160']) {
    assert.equal(parseRole(role).role, role)
  }
  assert.deepEqual(parseRole('x106-213'), { role: 'x106-213', start: 106, end: 213, x0: 106, x1: 213, width: 107 })
  for (const role of ['x00-1', 'x01-2', 'x-1-2', 'x0-0', 'x5-4', 'x0-321', 'x1000-1001', 'X0-1',
    ' x0-1', 'x0-1 ', 'x+1-2', 'x0_1', 'x1.5-2', 'x', '', 'constructor', 'toString', 'x0-160\n', 'Left', undefined, null, 7]) {
    assert.throws(() => parseRole(role), /Invalid Doom role/, String(role))
  }
})

test('pixel bytes follow exact stripe width (height 200)', () => {
  assert.equal(pixelBytes('full'), 64000)
  assert.equal(pixelBytes('left'), 32000)
  assert.equal(pixelBytes('right'), 32000)
  assert.equal(pixelBytes('x0-106'), 21200)
  assert.equal(pixelBytes('x213-320'), 21400)
  assert.throws(() => pixelBytes('x0-0'), /Invalid Doom role/)
})

test('legacy READY bytes are unchanged; x roles carry exact bounds', () => {
  assert.deepEqual([...encodeReady('full')], [READY, 0, 0, 0, 2, 1, 0])
  assert.deepEqual([...encodeReady('left')], [READY, 0, 0, 0, 2, 1, 1])
  assert.deepEqual([...encodeReady('right')], [READY, 0, 0, 0, 2, 1, 2])
  assert.deepEqual([...encodeReady('x0-160')], [READY, 0, 0, 0, 6, 1, 3, 0, 0, 0, 160])
  assert.deepEqual([...encodeReady('x106-213')], [READY, 0, 0, 0, 6, 1, 3, 0, 106, 0, 213])
})

test('checkReady requires the exact role: same width or wrong bounds reject', () => {
  const body = (role) => encodeReady(role).subarray(5)
  checkReady(body('left'), 'left')
  checkReady(body('x0-160'), 'x0-160')
  checkReady(body('x106-213'), 'x106-213')
  assert.throws(() => checkReady(body('left'), 'right'), /Expected right peer, got left/)
  assert.throws(() => checkReady(body('left'), 'x0-160'), /Expected x0-160 peer, got left/)
  assert.throws(() => checkReady(body('x0-160'), 'left'), /Expected left peer, got x0-160/)
  assert.throws(() => checkReady(body('x0-160'), 'x1-161'), /Expected x1-161 peer, got x0-160/)
  assert.throws(() => checkReady(body('x0-160'), 'x0-161'), /Expected x0-161 peer, got x0-160/)
  assert.throws(() => checkReady(body('x0-160'), 'x160-320'), /Expected x160-320 peer, got x0-160/)
  assert.throws(() => checkReady(Buffer.from([1, 3, 0, 200, 0, 100]), 'x100-200'), /Expected x100-200 peer, got invalid role/)
  assert.throws(() => checkReady(Buffer.from([1, 3, 0, 0, 1, 65]), 'x0-160'), /Expected x0-160 peer, got invalid role/)
  assert.throws(() => checkReady(Buffer.from([1, 3, 0, 0, 1, 65]), 'x0-321'), /Invalid Doom role: x0-321/)
  assert.throws(() => checkReady(Buffer.from([2, 1]), 'left'), /Unsupported transport version 2/)
})

test('READY record lengths: only legacy (2) or range (6) bodies parse', () => {
  const parser = readRecords('left', () => true, () => {})
  assert.equal(parser.next().value, 5)
  assert.throws(() => parser.next(Buffer.from([READY, 0, 0, 0, 3])), /Invalid transport record 1 \(length 3\)/)
})

test('private HyperDHT: x stripes authenticate exact bounds; same-width mismatches reject', { timeout: 30000 }, async () => {
  const dht = await router()
  const workers = []
  let client
  const spawn = async (role) => {
    const worker = await startWorker({ role, bootstrap: dht.address, binary })
    workers.push(worker)
    return worker
  }
  try {
    // Three stand-in stripes of uneven width (floor(i*320/3) boundaries), plus a
    // same-width decoy and a legacy left tile of the same 160-column width as x0-160.
    const stripes = [
      { role: 'x0-106', worker: await spawn('x0-106') },
      { role: 'x106-213', worker: await spawn('x106-213') },
      { role: 'x213-320', worker: await spawn('x213-320') },
    ]
    const sameWidth = await spawn('x0-107')
    const legacyLeft = await spawn('left')
    const flipped = await spawn('x0-160')
    client = await createClient({ bootstrap: [dht.address] })

    // Exact-bounds peers stream correct frames at their stripe offsets.
    const peers = await Promise.all(stripes.map(({ role, worker }) => client.connect({ key: worker.key, role })))
    const all = await Promise.all(peers.map((peer) => Promise.all(commands.map(peer.step))))
    for (const [i, frames] of all.entries()) {
      for (const [n, frame] of frames.entries()) checkFrame(stripes[i].role, frame, commands[n])
    }
    assert.equal(peers.reduce((sum, peer) => sum + parseRole(peer.role).width, 0), 320)

    // Same width (107) but different bounds must reject.
    await assert.rejects(client.connect({ key: sameWidth.key, role: 'x106-213' }), /Expected x106-213 peer, got x0-107/)
    await assert.rejects(client.connect({ key: stripes[1].worker.key, role: 'x107-214' }), /Expected x107-214 peer, got x106-213/)
    // Legacy left and exact x0-160 are both width 160 but not the same identity.
    await assert.rejects(client.connect({ key: legacyLeft.key, role: 'x0-160' }), /Expected x0-160 peer, got left/)
    await assert.rejects(client.connect({ key: flipped.key, role: 'left' }), /Expected left peer, got x0-160/)
    await assert.rejects(client.connect({ key: flipped.key, role: 'x1-161' }), /Expected x1-161 peer, got x0-160/)
    await assert.rejects(client.connect({ key: flipped.key, role: 'x00-160' }), /Invalid Doom role/)
  } finally {
    await client?.close()
    await Promise.all(workers.map((worker) => worker.close()))
    await dht.close()
  }
})

test('client caps total connections at 64 and frees slots on close', { timeout: 30000 }, async () => {
  assert.equal(MAX_CONNECTIONS, 64)
  const dht = await router()
  let client
  try {
    client = await createClient({ bootstrap: [dht.address] })
    // Unreachable keys stay pending until closed; each still occupies a slot.
    const pending = Array.from({ length: MAX_CONNECTIONS }, (_, i) =>
      client.connect({ key: (i + 1).toString(16).padStart(64, '0'), role: 'full' }).catch((err) => err))
    await assert.rejects(client.connect({ key: 'ab'.repeat(32), role: 'full' }), /Too many DHT peer connections/)
    await client.close()
    const settled = await Promise.all(pending)
    for (const result of settled) assert.ok(result instanceof Error)
  } finally {
    await client?.close()
    await dht.close()
  }
})

test('stand-in engine accepts x roles and rejects bad canonical roles', async () => {
  const engine = await createEngine({ role: 'x213-320', binary })
  try {
    const frame = await engine.step(cmd(1))
    checkFrame('x213-320', frame, cmd(1))
  } finally {
    await engine.close()
  }
  await assert.rejects(createEngine({ role: 'x0-0', binary }), /Invalid Doom role/)
})
