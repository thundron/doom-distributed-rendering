import assert from 'node:assert/strict'
import { basename } from 'node:path'
import { test } from 'node:test'
import { HEIGHT, WIDTH, openSession } from './index.mjs'

const cmd = seq => ({ seq, forward: 10, side: -4, turn: 71, buttons: 3 })
const key = name => ({ full: 'a', left: 'b', right: 'c', spare: 'd' })[name].repeat(64)

function render(role, seq, delta = 0) {
  const width = role === 'full' ? WIDTH : WIDTH / 2
  const origin = role === 'right' ? WIDTH / 2 : 0
  const indices = Buffer.alloc(width * HEIGHT)
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < width; x++) indices[y * width + x] = (x + origin + y * 3 + seq + delta) % 256
  }
  return { seq, indices, palette: Buffer.alloc(768, seq % 256) }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((ok, err) => { resolve = ok; reject = err })
  return { resolve, reject, promise }
}

function rig({ step, connect, now } = {}) {
  const calls = []
  const closed = []
  const create = (name, role) => ({
    role,
    step(command) {
      calls.push([name, command])
      return step ? step(name, role, command) : render(role, command.seq)
    },
    async close() { closed.push(name) }
  })
  const deps = {
    now,
    async readFile(file, encoding) {
      assert.equal(encoding, 'utf8')
      assert.match(file, /^\/state-test\//)
      return key(basename(file, '.key')) + '\n'
    },
    async createEngine(options) {
      assert.deepEqual(options, { role: 'full', binary: '/doom', wad: '/wad' })
      return create('local', 'full')
    },
    async createClient(options) {
      assert.deepEqual(options, { bootstrap: 'test:1234' })
      return {
        async connect({ key: publicKey, role }) {
          const name = ['full', 'left', 'right', 'spare'].find(name => key(name) === publicKey)
          assert.equal(role, name === 'spare' ? 'right' : name)
          await connect?.(name)
          return create(name, role)
        },
        async close() { closed.push('client') }
      }
    }
  }
  const open = mode => openSession({
    mode, bootstrap: 'test:1234', stateDir: '/state-test', binary: '/doom', wad: '/wad'
  }, deps)
  return { open, calls, closed }
}

for (const mode of ['local', 'full', 'split']) {
  test(`${mode} drives the same ordered inputs and renders a full frame`, async t => {
    const { open, calls, closed } = rig()
    const session = await open(mode)
    t.after(() => session.close())
    const first = session.step(cmd(1))
    const second = session.step(cmd(2))
    assert.deepEqual(calls.map(([name, command]) => [name, command.seq]), mode === 'split'
      ? [['left', 1], ['right', 1], ['left', 2], ['right', 2]] : [[mode, 1], [mode, 2]])
    for (const [i, frame] of (await Promise.all([first, second])).entries()) {
      const { timing, ...data } = frame
      assert.deepEqual(data, render('full', i + 1))
      assert.equal(timing.source, mode)
      assert.ok(timing.elapsedMs >= 0)
      assert.equal(timing.leftMs === null, mode !== 'split')
      assert.equal(timing.rightMs === null, mode !== 'split')
    }
    assert.throws(() => session.useSpare(), /requires recovery/)
    await Promise.all([session.close(), session.close()])
    assert.equal(new Set(closed).size, closed.length)
    await assert.rejects(session.step(cmd(3)), /closed/)
  })
}

test('measures both tile responses from one monotonic issue instant and includes composition in elapsed', async t => {
  let time = 20
  const left = deferred()
  const right = deferred()
  const { open } = rig({ now: () => time, step: name => name === 'left' ? left.promise : right.promise })
  const session = await open('split')
  t.after(() => session.close())
  const pending = session.step(cmd(1))
  time = 23
  right.resolve(render('right', 1))
  await Promise.resolve()
  time = 30
  left.resolve(render('left', 1))
  const { timing } = await pending
  assert.deepEqual(timing, { source: 'split', elapsedMs: 10, responseMs: null, leftMs: 10, rightMs: 3, skewMs: 7 })
})

test('invalid commands never reach peers or consume sequence positions', async t => {
  const { open, calls } = rig()
  const session = await open('local')
  t.after(() => session.close())
  for (const [field, value] of Object.entries({ seq: 0, forward: 128, side: -128, turn: -32769, buttons: 1.5 })) {
    await assert.rejects(session.step({ ...cmd(1), [field]: value }), new RegExp(`invalid command ${field}`))
  }
  await assert.rejects(session.step(cmd(2)), /expected command 1, got 2/)
  assert.deepEqual(calls, [])
  await session.step(cmd(1))
  await assert.rejects(session.step(cmd(1)), /expected command 2, got 1/)
  await session.step(cmd(2))
  assert.deepEqual(calls, [['local', cmd(1)], ['local', cmd(2)]])
})

for (const [fault, pattern] of [
  [frame => { frame.seq = '1' }, /expected frame 1/],
  [frame => { frame.indices = Buffer.alloc(64000) }, /expected 32000 index bytes/],
  [frame => { frame.palette = new Uint8Array(768) }, /expected 768 palette bytes/],
  [frame => { frame.palette[0] ^= 1 }, /palette mismatch/]
]) {
  test(`rejects invalid active tile: ${pattern.source}`, async t => {
    const { open } = rig({ step(name, role, { seq }) {
      const frame = render(role, seq)
      if (name === 'right') fault(frame)
      return frame
    } })
    const session = await open('split')
    t.after(() => session.close())
    await assert.rejects(session.step(cmd(1)), pattern)
  })
}

test('cutover snapshots assignment for each overlapping frame, with both right peers still fed', async t => {
  const shadowFirst = deferred()
  const rightSecond = deferred()
  const { open, calls } = rig({ step(name, role, { seq }) {
    if (name === 'spare' && seq === 1) return shadowFirst.promise
    if (name === 'right' && seq === 2) return rightSecond.promise
    return render(role, seq, name === 'spare' ? 13 : 0)
  } })
  const session = await open('recovery')
  t.after(() => session.close())
  assert.equal(session.spareReady, false)
  assert.throws(() => session.useSpare(), /not ready/)
  const initial = await session.step(cmd(1))
  assert.equal(initial.timing.source, 'split')
  assert.equal(session.spareReady, false, 'a connected but unanswered shadow is not ready')
  initial.palette.fill(255) // Consumers cannot mutate the still-pending shadow check.
  shadowFirst.resolve(render('right', 1))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session.spareReady, true)
  const old = session.step(cmd(2))
  session.useSpare()
  session.useSpare()
  const next = await session.step(cmd(3))
  assert.equal(next.timing.source, 'spare')
  assert.equal(next.indices[0], 3)
  assert.equal(next.indices[160], 160 + 3 + 13)
  rightSecond.resolve(render('right', 2))
  const previous = await old
  assert.equal(previous.timing.source, 'split')
  assert.equal(previous.indices[160], 162)
  assert.deepEqual(calls, [1, 2, 3].flatMap(seq => ['left', 'right', 'spare'].map(name => [name, cmd(seq)])))
})

test('warm spare is quarantined on mismatched palette without hurting the active pair', async t => {
  const { open, calls } = rig({ step(name, role, { seq }) {
    const frame = render(role, seq)
    if (name === 'spare') frame.palette[0] ^= 1
    return frame
  } })
  const session = await open('recovery')
  t.after(() => session.close())
  assert.equal((await session.step(cmd(1))).timing.source, 'split')
  assert.equal(session.spareReady, false)
  assert.throws(() => session.useSpare(), /shadow palette mismatch/)
  assert.equal((await session.step(cmd(2))).timing.source, 'split')
  assert.equal(calls.filter(([name]) => name === 'spare').length, 1)
})

test('unavailable spare does not prevent startup; an active startup failure closes siblings', async t => {
  const missing = rig({ connect(name) { if (name === 'spare') throw new Error('offline') } })
  const session = await missing.open('recovery')
  t.after(() => session.close())
  assert.equal((await session.step(cmd(1))).timing.source, 'split')
  assert.equal(session.spareReady, false)
  assert.throws(() => session.useSpare(), /spare: offline/)

  const broken = rig({ connect(name) { if (name === 'left') throw new Error('offline') } })
  await assert.rejects(broken.open('recovery'), /left: offline/)
  assert.deepEqual(broken.closed.sort(), ['client', 'right', 'spare'])
})

test('a rejected active right can be replaced; an inactive right rejection cannot poison the spare pair', async t => {
  for (const badSeq of [1, 2]) {
    const { open } = rig({ step(name, role, { seq }) {
      if (name === 'right' && seq === badSeq) return Promise.reject(new Error('offline'))
      return render(role, seq)
    } })
    const session = await open('recovery')
    t.after(() => session.close())
    if (badSeq === 1) await assert.rejects(session.step(cmd(1)), /right: offline/)
    else await session.step(cmd(1))
    await new Promise(resolve => setImmediate(resolve))
    session.useSpare()
    assert.equal((await session.step(cmd(2))).timing.source, 'spare')
  }
})

test('disconnects a stalled inactive link at the window limit without dropping active commands', async t => {
  const stalled = deferred()
  const { open, calls, closed } = rig({ step(name, role, { seq }) {
    if (name === 'spare') return stalled.promise
    return render(role, seq)
  } })
  const session = await open('recovery')
  t.after(async () => {
    stalled.reject(new Error('disconnected'))
    await session.close()
  })
  for (let seq = 1; seq <= 66; seq++) assert.equal((await session.step(cmd(seq))).seq, seq)
  assert.equal(calls.filter(([name]) => name === 'spare').length, 64)
  assert.equal(calls.filter(([name]) => name === 'right').length, 66)
  assert.equal(session.spareReady, false)
  assert.throws(() => session.useSpare(), /64 outstanding/)
  assert.deepEqual(closed, ['spare'])
})
