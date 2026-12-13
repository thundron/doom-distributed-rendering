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
