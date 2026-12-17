import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEngine } from '../transport/engine.mjs'
import { scriptCommand } from '../session/bench.mjs'
import {
  QuorumUnavailableError, StaleEpochError, createQuorumClient, decodeTicPayload, encodeTicPayload, startQuorumVoter,
} from '../session/quorum.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CONTROLLER = resolve(ROOT, 'session/quorum-controller.mjs')
const VOTER = resolve(ROOT, 'session/quorum.mjs')
const BINARY = resolve(ROOT, 'build/doom-worker')
const WAD = resolve(ROOT, 'build/freedoom1.wad')
const FRAMES = 120
const KILL_AT = 60

const children = []
const tempDirs = []
const voters = []

after(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const v of voters) await v.close().catch(() => {})
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'quorum-test-'))
  tempDirs.push(dir)
  return dir
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function jsonLines(child, label) {
  const lines = []
  let buf = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line) {
        try { lines.push(JSON.parse(line)) } catch { lines.push({ raw: line }) }
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  return {
    lines,
    stderrTail: () => stderr,
    async until(predicate, ms = 60000) {
      const deadline = Date.now() + ms
      for (;;) {
        const hit = lines.find(predicate)
        if (hit) return hit
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`${label} exited before expected output; stderr tail: ${stderr}`)
        }
        if (Date.now() > deadline) throw new Error(`${label}: timed out; stderr tail: ${stderr}`)
        await sleep(20)
      }
    },
  }
}

function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((r) => child.once('exit', r))
}

function spawnVoter(id, dbPath) {
  const child = spawn(process.execPath, [VOTER, '--port', '0', '--db', dbPath, '--voter-id', id], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  const sink = jsonLines(child, `voter ${id}`)
  return sink.until((l) => l.ready === true, 15000).then((ready) => ({ id, child, endpoint: ready.endpoint }))
}

function sha256Frame(frame) {
  return createHash('sha256').update(frame.palette).update(frame.indices).digest('hex')
}

async function startLocalVoter(dir, id, extra = {}) {
  const v = await startQuorumVoter({ dbPath: join(dir, `${id}.db`), voterId: id, ...extra })
  voters.push(v)
  return v
}

async function httpGetJson(url, token = null) {
  const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} })
  return { status: res.status, body: await res.json() }
}

// ---- a) Binary codec -----------------------------------------------------

test('1P tic payload is exactly 9 bytes and round-trips', () => {
  const cmd = { seq: 4242, forward: -127, side: 127, turn: -32768, buttons: 127 }
  const buf = encodeTicPayload(cmd)
  assert.equal(buf.length, 9)
  assert.equal(buf.readUInt32BE(0), 4242)
  assert.deepEqual(decodeTicPayload(buf), cmd)
  const again = { seq: 1, forward: 28, side: -12, turn: 384, buttons: 3 }
  assert.deepEqual(decodeTicPayload(encodeTicPayload(again)), again)
})

test('4P tic payload is exactly 26 bytes and round-trips', () => {
  const cmd = {
    seq: 77,
    cmds: [
      { forward: 1, side: -1, turn: 100, buttons: 0 },
      { forward: -127, side: 127, turn: -32768, buttons: 127 },
      { forward: 0, side: 0, turn: 32767, buttons: 1 },
      { forward: 28, side: 24, turn: -192, buttons: 2 },
    ],
  }
  const buf = encodeTicPayload(cmd)
  assert.equal(buf.length, 26)
  assert.equal(buf.readUInt32BE(0), 77)
  assert.equal(buf[4], 0)
  assert.equal(buf[5], 4)
  assert.deepEqual(decodeTicPayload(buf), cmd)
})

test('malformed tic payloads are rejected', () => {
  assert.throws(() => decodeTicPayload(Buffer.alloc(10)))
  assert.throws(() => decodeTicPayload(Buffer.from([0, 0, 0, 1, 0, 5, 0, 0, 0, 0, 0])))
  assert.throws(() => encodeTicPayload({ seq: 1, forward: 200, side: 0, turn: 0, buttons: 0 }))
})

// ---- b) Quorum availability ----------------------------------------------

test('parallel keep-alive quorum survives one dead voter, fails on two, recovers on restart', async () => {
  const dir = await tempDir()
  const dbs = [join(dir, 'v0.db'), join(dir, 'v1.db'), join(dir, 'v2.db')]
  const v = []
  for (let i = 0; i < 3; i++) v.push(await startLocalVoter(dir, `v${i}`))
  const endpoints = v.map((x) => x.endpoint)
  const client = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const sid = 'avail'
  try {
    await client.createSession(sid, 'ctl1', { players: 1 })
    for (let seq = 1; seq <= 3; seq++) {
      await client.commitTic(sid, 1, seq, encodeTicPayload(scriptCommand(seq)))
    }

    await v[0].close()
    for (let seq = 4; seq <= 5; seq++) {
      await client.commitTic(sid, 1, seq, encodeTicPayload(scriptCommand(seq)))
    }

    await v[1].close()
    await assert.rejects(
      client.commitTic(sid, 1, 6, encodeTicPayload(scriptCommand(6))),
      QuorumUnavailableError,
    )

    // Restart voter 1 on its own port and WAL database; it lags at seq 3 and must be repaired.
    const restarted = await startQuorumVoter({ port: v[1].port, dbPath: dbs[1], voterId: 'v1' })
    voters.push(restarted)
    v[1] = restarted
    await client.commitTic(sid, 1, 6, encodeTicPayload(scriptCommand(6)))
    const repaired = await httpGetJson(`${restarted.endpoint}/sessions/${sid}`)
    assert.equal(repaired.body.tics.at(-1).seq, 6)
    assert.equal(repaired.body.tics.length, 6)
  } finally {
    client.close()
  }
})

test('bearer token gates every voter route', async () => {
  const dir = await tempDir()
  const v = await startLocalVoter(dir, 'tok', { token: 's3cret' })
  const bad = await fetch(`${v.endpoint}/health`, { headers: { authorization: 'Bearer nope' } })
  assert.equal(bad.status, 401)
  const good = await httpGetJson(`${v.endpoint}/health`, 's3cret')
  assert.deepEqual(good.body, { ok: true, voterId: 'tok' })
  const noAuth = createQuorumClient({ endpoints: [v.endpoint], token: null, timeoutMs: 1000 })
  try {
    await assert.rejects(noAuth.createSession('t', 'x'), QuorumUnavailableError)
  } finally {
    noAuth.close()
  }
})

// ---- c) Stale-epoch fencing ----------------------------------------------

test('a fenced controller at epoch 1 is rejected with StaleEpochError', async () => {
  const dir = await tempDir()
  const v = []
  for (let i = 0; i < 3; i++) v.push(await startLocalVoter(dir, `f${i}`))
  const endpoints = v.map((x) => x.endpoint)
  const ctl1 = createQuorumClient({ endpoints })
  const ctl2 = createQuorumClient({ endpoints })
  const sid = 'fence'
  try {
    await ctl1.createSession(sid, 'ctl1')
    for (let seq = 1; seq <= 3; seq++) await ctl1.commitTic(sid, 1, seq, encodeTicPayload(scriptCommand(seq)))

    const acquired = await ctl2.acquireOrFence(sid, 'ctl2')
    assert.equal(acquired.epoch, 2)
    assert.equal(acquired.tics.length, 3)
    assert.deepEqual(acquired.closures.map((c) => [c.epoch, c.lastSeq]), [[1, 3]])

    await assert.rejects(
      ctl1.commitTic(sid, 1, 4, encodeTicPayload(scriptCommand(4))),
      (err) => err instanceof StaleEpochError && err.currentEpoch === 2,
    )
    await ctl2.commitTic(sid, 2, 4, encodeTicPayload(scriptCommand(4)))
  } finally {
    ctl1.close()
    ctl2.close()
  }
})

test('a lagging voter returning at an older epoch does not wedge the new epoch-2 controller', async () => {
  const dir = await tempDir()
  const v0 = await startLocalVoter(dir, 'lag0')
  const v1 = await startLocalVoter(dir, 'lag1')
  const v2 = await startLocalVoter(dir, 'lag2')
  const port0 = new URL(v0.endpoint).port
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl1 = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const ctl2 = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const sid = 'lagging-voter'
  try {
    await ctl1.createSession(sid, 'ctl1')
    await ctl1.commitTic(sid, 1, 1, encodeTicPayload(scriptCommand(1)))

    // v0 misses the fence to epoch 2, then returns still at epoch 1.
    await v0.close()
    const acquired = await ctl2.acquireOrFence(sid, 'ctl2')
    assert.equal(acquired.epoch, 2)
    assert.equal(acquired.tics.length, 1)

    const v0Back = await startLocalVoter(dir, 'lag0', { port: Number(port0) })
    assert.equal(v0Back.endpoint, endpoints[0])

    // v0 answers 409 lagging_epoch (currentEpoch 1 < 2); v1+v2 quorum still succeeds.
    await ctl2.commitTic(sid, 2, 2, encodeTicPayload(scriptCommand(2)))

    // A stale epoch-1 writer is still rejected by v1+v2 with StaleEpochError.
    await assert.rejects(
      ctl1.commitTic(sid, 1, 3, encodeTicPayload(scriptCommand(3))),
      (err) => err instanceof StaleEpochError && err.currentEpoch === 2,
    )

    // Next fence catches v0 up to epoch 3 and repairs tic 2.
    const acquired3 = await ctl2.acquireOrFence(sid, 'ctl3')
    assert.equal(acquired3.epoch, 3)
    assert.equal(acquired3.tics.length, 2)
    await ctl2.commitTic(sid, 3, 3, encodeTicPayload(scriptCommand(3)))
    const v0Snap = await httpGetJson(`${endpoints[0]}/sessions/${sid}`)
    assert.equal(v0Snap.status, 200)
    assert.equal(v0Snap.body.tics.length, 3)
  } finally {
    ctl1.close()
    ctl2.close()
  }
})

test('unacknowledged lower-epoch minority suffix on one voter is truncated cleanly on reconcile', async () => {
  const dir = await tempDir()
  const v0 = await startLocalVoter(dir, 'suf0')
  const v1 = await startLocalVoter(dir, 'suf1')
  const v2 = await startLocalVoter(dir, 'suf2')
  const port0 = new URL(v0.endpoint).port
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const sid = 'minority-suffix'
  try {
    await ctl.createSession(sid, 'ctl1')
    await ctl.commitTic(sid, 1, 1, encodeTicPayload(scriptCommand(1)))

    // Simulate crashed epoch-1 owner leaving longer unacked tics (seq 2 and 3) on v0 only.
    const orphan2 = encodeTicPayload({ seq: 2, forward: 50, side: 0, turn: 0, buttons: 0 })
    const orphan3 = encodeTicPayload({ seq: 3, forward: 50, side: 0, turn: 0, buttons: 0 })
    for (const [seq, buf] of [[2, orphan2], [3, orphan3]]) {
      const res = await fetch(`${endpoints[0]}/sessions/commit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, epoch: 1, seq, payloadHex: buf.toString('hex') }),
      })
      assert.equal(res.status, 200)
    }

    // v0 crashes; epoch 2 fences v1+v2 and commits authoritative tic 2.
    await v0.close()
    const ep2 = await ctl.acquireOrFence(sid, 'ctl2')
    assert.equal(ep2.epoch, 2)
    const auth2 = encodeTicPayload({ seq: 2, forward: -20, side: 10, turn: 64, buttons: 1 })
    await ctl.commitTic(sid, 2, 2, auth2)

    // v0 returns carrying longer lower-epoch orphan [1, orphan2, orphan3].
    await startLocalVoter(dir, 'suf0', { port: Number(port0) })

    // read() must select epoch-2 authoritative log [1, auth2], not longer orphan.
    const readSnap = await ctl.read(sid)
    assert.equal(readSnap.tics.length, 2)
    assert.equal(readSnap.tics[1].payloadHex, auth2.toString('hex'))

    // Fencing to epoch 3 truncates v0's stale suffix and repairs v0 with auth2.
    const ep3 = await ctl.acquireOrFence(sid, 'ctl3')
    assert.equal(ep3.epoch, 3)
    assert.equal(ep3.tics.length, 2)
    assert.equal(ep3.tics[1].payload.toString('hex'), auth2.toString('hex'))

    // All three voters (including repaired v0) now accept tic 3 cleanly.
    const auth3 = encodeTicPayload(scriptCommand(3))
    await ctl.commitTic(sid, 3, 3, auth3)
    const v0Snap = await httpGetJson(`${endpoints[0]}/sessions/${sid}`)
    assert.equal(v0Snap.status, 200)
    assert.equal(v0Snap.body.tics.length, 3)
    assert.equal(v0Snap.body.tics[1].payloadHex, auth2.toString('hex'))
    assert.equal(v0Snap.body.tics[2].payloadHex, auth3.toString('hex'))
  } finally {
    ctl.close()
  }
})

test('same-epoch payload divergence still fails stop before bumping voter epochs', async () => {
  const dir = await tempDir()
  const v0 = await startLocalVoter(dir, 'cor0')
  const v1 = await startLocalVoter(dir, 'cor1')
  const v2 = await startLocalVoter(dir, 'cor2')
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const sid = 'corrupt-same-epoch'
  try {
    await ctl.createSession(sid, 'ctl1')
    const pA = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
    const pB = encodeTicPayload({ seq: 1, forward: -10, side: 0, turn: 0, buttons: 0 })
    await fetch(`${endpoints[0]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, epoch: 1, seq: 1, payloadHex: pA.toString('hex') }),
    })
    await fetch(`${endpoints[1]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, epoch: 1, seq: 1, payloadHex: pB.toString('hex') }),
    })
    await assert.rejects(ctl.acquireOrFence(sid, 'ctl2'), /divergent committed payload/)
    for (const ep of endpoints) {
      const snap = await httpGetJson(`${ep}/sessions/${sid}`)
      assert.equal(snap.status, 200)
      assert.equal(snap.body.session.epoch, 1)
    }
  } finally {
    ctl.close()
  }
})

test('Raft Figure 8: adopted entry re-stamped at new epoch cannot be overwritten by later quorum', async () => {
  const dir = await tempDir()
  let v0 = await startLocalVoter(dir, 'fig8-0')
  let v1 = await startLocalVoter(dir, 'fig8-1')
  const v2 = await startLocalVoter(dir, 'fig8-2')
  const port0 = Number(new URL(v0.endpoint).port)
  const port1 = Number(new URL(v1.endpoint).port)
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  try {
    // Case 1 (non-empty prefix [a]): g2 re-stamping [a] to epoch 2 supersedes
    // g1's unacked epoch-1 X, so g3 and g4 both return [a] without replacement.
    const sid = 'raft-fig8-nonempty'
    const ticA = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
    const ticX2 = encodeTicPayload({ seq: 2, forward: 25, side: 0, turn: 0, buttons: 1 })
    const ticY2 = encodeTicPayload({ seq: 2, forward: -25, side: 0, turn: 0, buttons: 2 })
    await ctl.createSession(sid, 'g1')
    await ctl.commitTic(sid, 1, 1, ticA)
    const rX = await fetch(`${endpoints[0]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, epoch: 1, seq: 2, payloadHex: ticX2.toString('hex') }),
    })
    assert.equal(rX.status, 200)

    await v0.close()
    const ep2 = await ctl.acquireOrFence(sid, 'g2')
    assert.equal(ep2.epoch, 2)
    assert.equal(ep2.tics.length, 1)
    const rY = await fetch(`${endpoints[1]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, epoch: 2, seq: 2, payloadHex: ticY2.toString('hex') }),
    })
    assert.equal(rY.status, 200)

    v0 = await startLocalVoter(dir, 'fig8-0', { port: port0 })
    await v1.close()
    const ep3 = await ctl.acquireOrFence(sid, 'g3')
    assert.equal(ep3.epoch, 3)
    assert.deepEqual(ep3.tics.map((t) => t.payload.toString('hex')), [ticA.toString('hex')])

    v1 = await startLocalVoter(dir, 'fig8-1', { port: port1 })
    await v0.close()
    const ep4 = await ctl.acquireOrFence(sid, 'g4')
    assert.equal(ep4.epoch, 4)
    assert.deepEqual(ep4.tics.map((t) => t.payload.toString('hex')), [ticA.toString('hex')])

    // Case 2 (empty-prefix adoption, exact Raft Figure 8): g3 genuinely adopts
    // unacked epoch-1 X from v0 onto {v0, v2} and re-stamps BOTH to epoch 3,
    // so g4 fencing {v1, v2} MUST preserve X and truncate v1's epoch-2 Y.
    v0 = await startLocalVoter(dir, 'fig8-0', { port: port0 })
    const sid2 = 'raft-fig8-adopt'
    const ticX1 = encodeTicPayload({ seq: 1, forward: 25, side: 0, turn: 0, buttons: 1 })
    const ticY1 = encodeTicPayload({ seq: 1, forward: -25, side: 0, turn: 0, buttons: 2 })
    await ctl.createSession(sid2, 'g1')
    const rX1 = await fetch(`${endpoints[0]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid2, epoch: 1, seq: 1, payloadHex: ticX1.toString('hex') }),
    })
    assert.equal(rX1.status, 200)

    await v0.close()
    const ep2b = await ctl.acquireOrFence(sid2, 'g2')
    assert.equal(ep2b.epoch, 2)
    assert.equal(ep2b.tics.length, 0)
    const rY1 = await fetch(`${endpoints[1]}/sessions/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid2, epoch: 2, seq: 1, payloadHex: ticY1.toString('hex') }),
    })
    assert.equal(rY1.status, 200)

    v0 = await startLocalVoter(dir, 'fig8-0', { port: port0 })
    await v1.close()
    const ep3b = await ctl.acquireOrFence(sid2, 'g3')
    assert.equal(ep3b.epoch, 3)
    assert.deepEqual(ep3b.tics.map((t) => t.payload.toString('hex')), [ticX1.toString('hex')])
    assert.deepEqual(ep3b.tics.map((t) => t.epoch), [3])

    v1 = await startLocalVoter(dir, 'fig8-1', { port: port1 })
    await v0.close()
    const ep4b = await ctl.acquireOrFence(sid2, 'g4')
    assert.equal(ep4b.epoch, 4)
    assert.deepEqual(ep4b.tics.map((t) => t.payload.toString('hex')), [ticX1.toString('hex')])
    assert.deepEqual(ep4b.tics.map((t) => t.epoch), [4])

    const v1Snap = await httpGetJson(`${endpoints[1]}/sessions/${sid2}`)
    assert.equal(v1Snap.status, 200)
    assert.deepEqual(v1Snap.body.tics.map((t) => t.payloadHex), [ticX1.toString('hex')])
    assert.deepEqual(v1Snap.body.tics.map((t) => t.epoch), [4])
  } finally {
    ctl.close()
  }
})

test('Bug D: unsynced voter from fence race or lost sync refuses commits and preserves acked tic', async () => {
  const dir = await tempDir()
  const v0 = await startLocalVoter(dir, 'bugd-0')
  const v1 = await startLocalVoter(dir, 'bugd-1')
  const v2 = await startLocalVoter(dir, 'bugd-2')
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const post = async (ep, path, body) => {
    const res = await fetch(`${ep}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const ticA = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
  const ticX = encodeTicPayload({ seq: 2, forward: 25, side: 0, turn: 0, buttons: 1 })
  const ticY = encodeTicPayload({ seq: 2, forward: -25, side: 0, turn: 0, buttons: 2 })
  const ticZ = encodeTicPayload({ seq: 3, forward: 5, side: 5, turn: 0, buttons: 0 })
  try {
    // Variant D1: same-epoch fence race (no message loss).
    const sid1 = 'bug-d1-fence-race'
    await ctl.createSession(sid1, 'g1')
    await ctl.commitTic(sid1, 1, 1, ticA)
    assert.equal((await post(endpoints[0], '/sessions/commit', {
      sessionId: sid1, epoch: 1, seq: 2, payloadHex: ticX.toString('hex'),
    })).status, 200)

    // Concurrent epoch-2 race: g1_loser fences ONLY v0 (unsynced); g2 fences+syncs v1, v2.
    assert.equal((await post(endpoints[0], '/sessions/fence', {
      sessionId: sid1, newOwnerId: 'g1_loser', proposedEpoch: 2,
    })).status, 200)
    for (const ep of endpoints.slice(1)) {
      assert.equal((await post(ep, '/sessions/fence', {
        sessionId: sid1, newOwnerId: 'g2', proposedEpoch: 2,
      })).status, 200)
      assert.equal((await post(ep, '/sessions/sync', {
        sessionId: sid1, epoch: 2, ownerId: 'g2', tics: [{ seq: 1, payloadHex: ticA.toString('hex') }],
      })).status, 200)
    }
    const mis = await post(endpoints[0], '/sessions/sync', {
      sessionId: sid1, epoch: 2, ownerId: 'g2', tics: [{ seq: 1, payloadHex: ticA.toString('hex') }],
    })
    assert.equal(mis.status, 409)
    assert.equal(mis.body.error, 'owner_mismatch')

    // g2 commits Y (seq 2) and Z (seq 3); v0 must reject with unsynced_epoch and stay at [a, X].
    await ctl.commitTic(sid1, 2, 2, ticY)
    await ctl.commitTic(sid1, 2, 3, ticZ)
    const v0Snap = await httpGetJson(`${endpoints[0]}/sessions/${sid1}`)
    assert.equal(v0Snap.status, 200)
    assert.equal(v0Snap.body.session.syncedEpoch, 1)
    assert.deepEqual(v0Snap.body.tics.map((t) => t.payloadHex), [ticA.toString('hex'), ticX.toString('hex')])

    // Next takeover touching all 3 voters preserves acknowledged Y: [a, Y, Z].
    const ep3 = await ctl.acquireOrFence(sid1, 'g3')
    assert.equal(ep3.epoch, 3)
    assert.deepEqual(
      ep3.tics.map((t) => t.payload.toString('hex')),
      [ticA.toString('hex'), ticY.toString('hex'), ticZ.toString('hex')],
    )

    // Variant D2: lost /sessions/sync to v0 after v0 was fenced by g2.
    const sid2 = 'bug-d2-lost-sync'
    await ctl.createSession(sid2, 'g1')
    await ctl.commitTic(sid2, 1, 1, ticA)
    assert.equal((await post(endpoints[0], '/sessions/commit', {
      sessionId: sid2, epoch: 1, seq: 2, payloadHex: ticX.toString('hex'),
    })).status, 200)
    for (const ep of endpoints) {
      assert.equal((await post(ep, '/sessions/fence', {
        sessionId: sid2, newOwnerId: 'g2', proposedEpoch: 2,
      })).status, 200)
    }
    for (const ep of endpoints.slice(1)) {
      assert.equal((await post(ep, '/sessions/sync', {
        sessionId: sid2, epoch: 2, ownerId: 'g2', tics: [{ seq: 1, payloadHex: ticA.toString('hex') }],
      })).status, 200)
    }
    await ctl.commitTic(sid2, 2, 2, ticY)
    await ctl.commitTic(sid2, 2, 3, ticZ)
    const rej = await post(endpoints[0], '/sessions/commit', {
      sessionId: sid2, epoch: 2, seq: 3, payloadHex: ticZ.toString('hex'),
    })
    assert.equal(rej.status, 409)
    assert.equal(rej.body.error, 'unsynced_epoch')

    const ep3b = await ctl.acquireOrFence(sid2, 'g3')
    assert.equal(ep3b.epoch, 3)
    assert.deepEqual(
      ep3b.tics.map((t) => t.payload.toString('hex')),
      [ticA.toString('hex'), ticY.toString('hex'), ticZ.toString('hex')],
    )
  } finally {
    ctl.close()
  }
})

test('Bug E: duplicate or delayed sync does not roll back post-sync committed tics', async () => {
  const dir = await tempDir()
  const v0 = await startLocalVoter(dir, 'buge-0')
  let v1 = await startLocalVoter(dir, 'buge-1')
  let v2 = await startLocalVoter(dir, 'buge-2')
  const port1 = Number(new URL(v1.endpoint).port)
  const port2 = Number(new URL(v2.endpoint).port)
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const post = async (ep, path, body) => {
    const res = await fetch(`${ep}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const sid = 'bug-e-duplicate-sync'
  const ticA = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
  const ticY = encodeTicPayload({ seq: 2, forward: -25, side: 0, turn: 0, buttons: 2 })
  const ticZ = encodeTicPayload({ seq: 1, forward: 40, side: 0, turn: 0, buttons: 1 })
  try {
    await ctl.createSession(sid, 'g1')
    await ctl.commitTic(sid, 1, 1, ticA)

    // Step 1: g2 takes over at epoch 2 and syncs all 3 voters to [a].
    const ep2 = await ctl.acquireOrFence(sid, 'g2')
    assert.equal(ep2.epoch, 2)
    assert.deepEqual(ep2.tics.map((t) => t.payload.toString('hex')), [ticA.toString('hex')])

    // Step 2: v2 goes down; g2 commits Y (seq 2), acked by v0 and v1.
    await v2.close()
    await ctl.commitTic(sid, 2, 2, ticY)

    // Step 3: A delayed/duplicated copy of g2's original epoch-2 sync reaches v0.
    // It must return 200 idempotently WITHOUT wiping Y from v0.
    const dup = await post(endpoints[0], '/sessions/sync', {
      sessionId: sid, epoch: 2, ownerId: 'g2', tics: [{ seq: 1, payloadHex: ticA.toString('hex') }],
    })
    assert.equal(dup.status, 200)
    assert.equal(dup.body.idempotent, true)
    assert.equal(dup.body.lastSeq, 2)

    // A conflicting same-epoch sync payload must be rejected with 409 already_synced.
    const conflict = await post(endpoints[0], '/sessions/sync', {
      sessionId: sid, epoch: 2, ownerId: 'g2', tics: [{ seq: 1, payloadHex: ticZ.toString('hex') }],
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.body.error, 'already_synced')

    // Step 4: v1 goes down, v2 returns; g3 fences {v0, v2} and MUST keep Y.
    await v1.close()
    v2 = await startLocalVoter(dir, 'buge-2', { port: port2 })
    const ep3 = await ctl.acquireOrFence(sid, 'g3')
    assert.equal(ep3.epoch, 3)
    assert.equal(ep3.session.syncedEpoch, 3)
    assert.deepEqual(
      ep3.tics.map((t) => t.payload.toString('hex')),
      [ticA.toString('hex'), ticY.toString('hex')],
    )
    void port1
  } finally {
    ctl.close()
  }
})

test('2-of-3 createSession bootstraps recovered 3rd voter on takeover and hardens voter routes', async () => {
  const dir = await tempDir()
  let v0 = await startLocalVoter(dir, 'boot-0')
  let v1 = await startLocalVoter(dir, 'boot-1')
  const v2 = await startLocalVoter(dir, 'boot-2')
  const port0 = Number(new URL(v0.endpoint).port)
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const post = async (ep, path, body) => {
    const res = await fetch(`${ep}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const sid = 'partial-create-bootstrap'
  const tic1 = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
  const tic2 = encodeTicPayload({ seq: 2, forward: 20, side: 0, turn: 0, buttons: 0 })
  try {
    // v0 down during createSession (2-of-3 succeeds on {v1, v2}).
    await v0.close()
    await ctl.createSession(sid, 'g1', { players: 1 })
    await ctl.commitTic(sid, 1, 1, tic1)

    // v0 recovers (404); takeover bootstraps v0 and syncs all 3 voters to epoch 2.
    v0 = await startLocalVoter(dir, 'boot-0', { port: port0 })
    const ep2 = await ctl.acquireOrFence(sid, 'g2')
    assert.equal(ep2.epoch, 2)
    assert.equal(ep2.session.syncedEpoch, 2)
    assert.deepEqual(ep2.tics.map((t) => t.payload.toString('hex')), [tic1.toString('hex')])

    // Legacy /sessions/truncate must be removed (404).
    const tr = await post(endpoints[0], '/sessions/truncate', { sessionId: sid, epoch: 2, keepSeq: 0 })
    assert.equal(tr.status, 404)

    // Forged lower entryEpoch and ownerless sync must be rejected (400).
    const badEpoch = await post(endpoints[0], '/sessions/commit', {
      sessionId: sid, epoch: 2, entryEpoch: 1, seq: 2, payloadHex: tic2.toString('hex'),
    })
    assert.equal(badEpoch.status, 400)
    const noOwner = await post(endpoints[0], '/sessions/sync', {
      sessionId: sid, epoch: 2, tics: [{ seq: 1, payloadHex: tic1.toString('hex') }],
    })
    assert.equal(noOwner.status, 400)

    // Kill v1: {v0, v2} MUST still form a working quorum with f=1 restored!
    await v1.close()
    await ctl.commitTic(sid, 2, 2, tic2)
    const ep3 = await ctl.acquireOrFence(sid, 'g3')
    assert.equal(ep3.epoch, 3)
    assert.deepEqual(ep3.tics.map((t) => t.payload.toString('hex')), [tic1.toString('hex'), tic2.toString('hex')])
  } finally {
    ctl.close()
  }
})

test('Bug F: wiped/empty 404 voter cannot join fence quorum and lose acknowledged tic', async () => {
  const dir = await tempDir()
  let v0 = await startLocalVoter(dir, 'bugf-0')
  let v1 = await startLocalVoter(dir, 'bugf-1')
  let v2 = await startLocalVoter(dir, 'bugf-2')
  const port0 = Number(new URL(v0.endpoint).port)
  const port1 = Number(new URL(v1.endpoint).port)
  const port2 = Number(new URL(v2.endpoint).port)
  const endpoints = [v0.endpoint, v1.endpoint, v2.endpoint]
  const ctl = createQuorumClient({ endpoints, timeoutMs: 2000 })
  const sid = 'bug-f-wiped-voter'
  const ticA = encodeTicPayload({ seq: 1, forward: 10, side: 0, turn: 0, buttons: 0 })
  const ticY = encodeTicPayload({ seq: 2, forward: -20, side: 5, turn: 0, buttons: 1 })
  try {
    await ctl.createSession(sid, 'g1', { players: 1 })
    await ctl.commitTic(sid, 1, 1, ticA)

    // Step 1: v2 down; commit Y acked by {v0, v1}.
    await v2.close()
    await ctl.commitTic(sid, 1, 2, ticY)

    // Step 2: v1 loses its disk (DB wiped, restarted empty -> 404). v0 down, v2 up.
    await v1.close()
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(join(dir, `bugf-1.db${suffix}`), { force: true })
    }
    v1 = await startLocalVoter(dir, 'bugf-1', { port: port1 })
    await v0.close()
    v2 = await startLocalVoter(dir, 'bugf-2', { port: port2 })

    // Step 3: Takeover MUST refuse safely (only v2 holds session; wiped v1 cannot join fence).
    await assert.rejects(ctl.acquireOrFence(sid, 'g2'), QuorumUnavailableError)
    const v1SnapBefore = await httpGetJson(`${endpoints[1]}/sessions/${sid}`)
    assert.equal(v1SnapBefore.status, 404)

    // Step 4: Once v0 returns, existing majority {v0, v2} reconciles [a, Y] and
    // ONLY THEN re-syncs wiped v1 to epoch 2 with [a, Y].
    v0 = await startLocalVoter(dir, 'bugf-0', { port: port0 })
    const ep2 = await ctl.acquireOrFence(sid, 'g2')
    assert.equal(ep2.epoch, 2)
    assert.deepEqual(
      ep2.tics.map((t) => t.payload.toString('hex')),
      [ticA.toString('hex'), ticY.toString('hex')],
    )
    const v1SnapAfter = await httpGetJson(`${endpoints[1]}/sessions/${sid}`)
    assert.equal(v1SnapAfter.status, 200)
    assert.equal(v1SnapAfter.body.session.syncedEpoch, 2)
    assert.deepEqual(
      v1SnapAfter.body.tics.map((t) => t.payloadHex),
      [ticA.toString('hex'), ticY.toString('hex')],
    )
  } finally {
    ctl.close()
  }
})

// ---- d) Live SIGKILL failover --------------------------------------------

test('SIGKILL of controller, its worker and voter 0 loses no tics and keeps 120/120 frame hashes', { timeout: 240000 }, async () => {
  const dir = await tempDir()
  const pool = []
  for (const id of ['v0', 'v1', 'v2']) pool.push(await spawnVoter(id, join(dir, `${id}.db`)))
  const endpoints = pool.map((p) => p.endpoint)
  const eps = endpoints.join(',')
  const sid = `live-${process.pid}`

  // Uninterrupted local reference, computed before the failover so timing is unaffected.
  const reference = await createEngine({ role: 'full', players: 1, binary: BINARY, wad: WAD })
  const expected = []
  try {
    for (let seq = 1; seq <= FRAMES; seq++) expected.push(sha256Frame(await reference.step(scriptCommand(seq))))
  } finally {
    await reference.close()
  }

  // Controller #1 runs 60 tics, then parks (holding its worker) until SIGKILL.
  const ctl1 = spawn(process.execPath, [CONTROLLER, '--endpoints', eps, '--session', sid, '--owner', 'controller-1',
    '--to', String(KILL_AT), '--paced', '--hold', '--binary', BINARY, '--wad', WAD],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  children.push(ctl1)
  const sink1 = jsonLines(ctl1, 'controller 1')
  await sink1.until((l) => l.ready === true, 30000)
  await sink1.until((l) => l.done === true, 120000)
  const frames1 = sink1.lines.filter((l) => Number.isInteger(l.seq))
  assert.equal(frames1.length, KILL_AT)

  // Simultaneous SIGKILL: controller process group (controller + doom-worker) and voter 0.
  const killedAt = performance.now()
  process.kill(-ctl1.pid, 'SIGKILL')
  pool[0].child.kill('SIGKILL')
  await Promise.all([exited(ctl1), exited(pool[0].child)])

  // Controller #2 fences the survivors, replays 1..60 silently, renders 61..120 at 35 Hz.
  const ctl2 = spawn(process.execPath, [CONTROLLER, '--endpoints', eps, '--session', sid, '--owner', 'controller-2',
    '--to', String(FRAMES), '--resume', '--paced', '--binary', BINARY, '--wad', WAD],
  { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(ctl2)
  const sink2 = jsonLines(ctl2, 'controller 2')
  const ready2 = await sink2.until((l) => l.ready === true, 60000)
  await sink2.until((l) => l.done === true, 120000)
  const frames2 = sink2.lines.filter((l) => Number.isInteger(l.seq))
  assert.equal(ready2.epoch, 2)
  assert.equal(ready2.lastCommittedSeq, KILL_AT)
  assert.equal(ready2.recoveryStats.replayedTics, KILL_AT)
  assert.equal(ready2.recoveryStats.replayedBytes, KILL_AT * 9)
  assert.ok(frames2.length > 0 && frames2[0].seq === KILL_AT + 1, 'controller 2 must render from tic 61')
  assert.ok(performance.now() > killedAt)

  const frames = [...frames1, ...frames2]
  assert.equal(frames.length, FRAMES)
  const mismatches = frames.filter((f) => f.sha256 !== expected[f.seq - 1]).map((f) => f.seq)
  assert.deepEqual(mismatches, [], 'every frame must match the uninterrupted reference')

  // Zero lost tics and an epoch-1 closure certificate at tic 60; stale epoch-1 commits are rejected.
  const survivors = createQuorumClient({ endpoints: endpoints.slice(1) })
  try {
    const log = await survivors.read(sid)
    assert.equal(log.session.epoch, 2)
    assert.deepEqual(log.tics.map((t) => t.seq), Array.from({ length: FRAMES }, (_, i) => i + 1))
    assert.deepEqual(log.closures.map((c) => [c.epoch, c.lastSeq]), [[1, KILL_AT]])
    await assert.rejects(
      survivors.commitTic(sid, 1, FRAMES + 1, encodeTicPayload(scriptCommand(FRAMES + 1))),
      StaleEpochError,
    )
  } finally {
    survivors.close()
  }

  ctl2.kill('SIGTERM')
  for (const p of pool.slice(1)) p.child.kill('SIGTERM')
})
