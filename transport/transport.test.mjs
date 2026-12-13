import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import DHT from 'hyperdht'
import { startBootstrap } from './bootstrap.mjs'
import { createClient } from './client.mjs'
import { within } from './lifecycle.mjs'
import { createEngine } from './engine.mjs'
import { ERROR, READY, STEP, encodeStep, readUnits, readRecords, parseRole } from './protocol.mjs'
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
  assert.equal(frame.seq, seq)
  assert.ok(Buffer.isBuffer(frame.palette))
  assert.ok(Buffer.isBuffer(frame.indices))
  assert.deepEqual(frame.palette, Buffer.from(Array.from({ length: 768 }, (_, i) => i * 3 + seq)))
  const { width, start: x } = parseRole(role)
  const baseline = x + seq + forward - side + turn + buttons
  assert.deepEqual(frame.indices, Buffer.from(Array.from({ length: width * 200 }, (_, i) =>
    Math.floor(i / width) * 7 + (i % width) + baseline)))
}

const ignore = () => {}

test('native pipe adapter fragments binary frames and validates semantics', { timeout: 8000 }, async () => {
  const engine = await createEngine({ role: 'left', binary })
  try {
    await assert.rejects(engine.step(cmd(4)), /Expected command seq 1/)
    await assert.rejects(engine.step({ ...cmd(1), forward: -128 }), /forward/)
    const [frame1, frame2] = await Promise.all([engine.step(cmd(1)), engine.step(cmd(2))])
    checkFrame('left', frame1, cmd(1))
    checkFrame('left', frame2, cmd(2))
    const settled = await Promise.allSettled([engine.step(cmd(3, 125)), engine.step(cmd(4))])
    for (const result of settled) {
      assert.equal(result.status, 'rejected')
      assert.match(result.reason.message, /unexpected frame seq 4/)
    }
  } finally {
    await engine.close()
    await engine.close()
  }
  await assert.rejects(createEngine({ role: 'left', binary: `${binary}.missing` }), /ENOENT/)
})

test('private HyperDHT: full + tiles, authenticated role, 64 pipelined commands, closed peers', { timeout: 20000 }, async () => {
  await assert.rejects(createClient({ bootstrap: [] }), /private DHT/)
  const dht = await router()
  const workers = []
  let client
  try {
    for (const role of ['full', 'left', 'right']) workers.push(await startWorker({ role, bootstrap: dht.address, binary }))
    client = await createClient({ bootstrap: [dht.address] })
    const [full, left, right] = await Promise.all(workers.map(({ key }, i) => client.connect({ key, role: ['full', 'left', 'right'][i] })))
    await assert.rejects(client.connect({ key: workers[1].key, role: 'right' }), /Expected right peer, got left/)
    await assert.rejects(client.connect({ key: 'gg'.repeat(32), role: 'right' }), /hex peer key/)
    const allFrames = await Promise.all([full, left, right].map((peer) => Promise.all(commands.map(peer.step))))
    for (const [i, frames] of allFrames.entries()) {
      for (const [n, frame] of frames.entries()) checkFrame(['full', 'left', 'right'][i], frame, commands[n])
    }
    await full.close()
    await full.close()
    await assert.rejects(full.step(cmd(65)), /closed/)

    const pending = Promise.allSettled([right.step(cmd(65, 127)), right.step(cmd(66))])
    await workers[2].close()
    for (const result of await pending) assert.equal(result.status, 'rejected')
    const halted = await Promise.allSettled([left.step(cmd(65, 126)), left.step(cmd(66))])
    for (const result of halted) {
      assert.equal(result.status, 'rejected')
      assert.match(result.reason.message, /Worker rejected stream: Engine (exited|stdout ended)/)
    }
  } finally {
    await client?.close()
    await Promise.all(workers.map((worker) => worker.close()))
    await dht.close()
  }
})

test('overload rejects the entire pipeline and close kills a hung engine', { timeout: 8000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doom-transport-'))
  const pidFile = join(dir, 'engine.pid')
  let engine
  try {
    engine = await createEngine({ role: 'full', binary, wad: pidFile })
    const pid = Number(await readFile(pidFile, 'utf8'))
    const pending = commands.map(({ seq }) => engine.step(cmd(seq, 127)))
    const settled = await Promise.allSettled([...pending, engine.step(cmd(65, 127))])
    for (const result of settled) {
      assert.equal(result.status, 'rejected')
      assert.match(result.reason.message, /exceeded 64 pending commands/)
    }
    await engine.close()
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally {
    await engine?.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('authenticated raw HyperDHT peer: fragmented STEP and malformed record rejection', { timeout: 10000 }, async () => {
  const dht = await router()
  let worker, node, socket
  try {
    worker = await startWorker({ role: 'left', bootstrap: dht.address, binary })
    node = new DHT({ bootstrap: [dht.address], ephemeral: true, firewalled: false })
    await node.ready()
    socket = node.connect(Buffer.from(worker.key, 'hex'))
    socket.on('error', ignore)
    const ready = Promise.withResolvers()
    const response = Promise.withResolvers()
    readUnits(socket, readRecords('left', () => true, (type, body) => {
      if (type === READY) ready.resolve()
      else response.resolve({ type, body })
    }), response.reject)
    await within(ready.promise, 3000, 'Raw peer READY')
    assert.equal(socket.remotePublicKey.toString('hex'), worker.key)

    // Fragment the header across multiple actual Noise writes, then coalesce
    // the rest of the valid command with an oversized STEP header.
    const step = encodeStep(cmd(1, 127))
    socket.write(step.subarray(0, 2))
    socket.write(step.subarray(2, 6))
    socket.write(Buffer.concat([step.subarray(6), Buffer.from([STEP, 255, 255, 255, 255])]))
    const got = await within(response.promise, 3000, 'Raw peer error reply')
    assert.equal(got.type, ERROR)
    assert.match(got.body.toString(), /Invalid transport record/)
  } finally {
    socket?.destroy()
    await node?.destroy({ force: true })
    await worker?.close()
    await dht.close()
  }
})
