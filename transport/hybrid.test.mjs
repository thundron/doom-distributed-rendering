import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import net from 'node:net'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createSwarmRoot, issueGrant, keyPairFromSeed } from '../shared/auth.mjs'
import { tileDims } from '../shared/tiles.mjs'
import { startBootstrap } from './bootstrap.mjs'
import { createClient } from './client.mjs'
import { isPublicBootstrap } from './dht.mjs'
import { connectDirect } from './direct.mjs'
import { createEngine } from './engine.mjs'
import {
  CHALLENGE, MAX_PLAYERS, MSTEP, MSTEP_FLAG_NO_RENDER, READY, checkReady, decodeChallenge, decodeMStep, decodeOpen,
  decodeStatus, encodeChallenge, encodeMStep, encodeOpen, encodeReady, encodeStatus, readRecords, validateMultiCommand,
} from './protocol.mjs'
import { startWorker } from './worker.mjs'

const binary = fileURLToPath(new URL('./fixtures/stand-in.mjs', import.meta.url))
const cmd = (seq) => ({ seq, forward: seq % 5, side: -(seq % 3), turn: seq * 3, buttons: seq % 4 })
const commands = Array.from({ length: 8 }, (_, i) => cmd(i + 1))

async function router() {
  const probe = createSocket('udp4')
  probe.bind(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')
  return startBootstrap({ host: '127.0.0.1', port })
}

async function deadPort() {
  const srv = net.createServer().listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return `127.0.0.1:${port}`
}

// Stitch tile frames column-wise into a full-width frame at the given scale.
function stitch(tiles, scale) {
  const full = tileDims('full', scale)
  const out = Buffer.alloc(full.bytes)
  for (const { role, frame } of tiles) {
    const d = tileDims(role, scale)
    assert.equal(frame.indices.length, d.bytes)
    for (let r = 0; r < d.height; r++) frame.indices.copy(out, r * full.width + d.sx0, r * d.width, (r + 1) * d.width)
  }
  return out
}

async function runAll(peers) {
  return Promise.all(peers.map((peer) => Promise.all(commands.map(peer.step))))
}

function assertStitched(fullFrames, tileFrames, roles, scale) {
  for (let n = 0; n < commands.length; n++) {
    const got = stitch(roles.map((role, i) => ({ role, frame: tileFrames[i][n] })), scale)
    assert.deepEqual(got, Buffer.from(fullFrames[n].indices), `scale ${scale} frame ${n + 1}`)
  }
}

test('protocol v2: READY scale bytes, OPEN/STATUS/CHALLENGE codecs, dynamic readRecords', () => {
  assert.deepEqual([...encodeReady('left')], [READY, 0, 0, 0, 2, 1, 1])
  assert.deepEqual([...encodeReady('left', '1')], [READY, 0, 0, 0, 2, 1, 1])
  assert.deepEqual([...encodeReady('left', '2')], [READY, 0, 0, 0, 7, 2, 3, 0, 0, 0, 160, 2])
  assert.deepEqual([...encodeReady('x106-213', '2x1')], [READY, 0, 0, 0, 7, 2, 3, 0, 106, 0, 213, 1])
  const body = (role, scale) => encodeReady(role, scale).subarray(5)
  checkReady(body('left', '2'), 'left', '2')
  checkReady(body('x0-160', '2'), 'left', '2')
  assert.throws(() => checkReady(body('left', '2'), 'left', '2x1'), /Expected left@2x1 peer, got left@2/)
  assert.throws(() => checkReady(body('left', '2'), 'left'), /Expected left@1 peer/)
  assert.throws(() => checkReady(body('left'), 'left', '2'), /Expected left@2 peer/)
  assert.throws(() => checkReady(Buffer.from([2, 1]), 'left'), /Unsupported transport version 2/)

  const open = decodeOpen(encodeOpen({ role: 'x0-106', scale: '2' }).subarray(5))
  assert.equal(open.v, 2)
  assert.equal(open.role, 'x0-106')
  assert.throws(() => decodeOpen(encodeOpen({ role: 'x0-0' }).subarray(5)), /Invalid Doom role/)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'left', scale: '3' }).subarray(5)), /Invalid render scale/)
  assert.throws(() => encodeOpen({ role: 'left', pad: 'x'.repeat(5000) }), /exceeds 4096/)
  assert.deepEqual(decodeStatus(encodeStatus({ activeSlots: 1 }).subarray(5)), { activeSlots: 1 })
  const ch = { nonce: Buffer.alloc(32, 1), publicKey: Buffer.alloc(32, 2), sig: Buffer.alloc(64, 3) }
  const enc = encodeChallenge(ch)
  assert.equal(enc[0], CHALLENGE)
  assert.equal(enc.length, 133)
  assert.deepEqual(decodeChallenge(enc.subarray(5)), ch)

  let state = { role: null, scale: '1' }
  const parser = readRecords(() => state, () => true, () => {})
  parser.next()
  // FRAME is invalid until a role is known, then sized by role+scale.
  assert.throws(() => parser.next(Buffer.from([3, 0, 0, 0x41, 0x84])), /Invalid transport record 3/)
  state = { role: 'left', scale: '2' }
  const p2 = readRecords(() => state, () => true, () => {})
  p2.next()
  assert.equal(p2.next(Buffer.from([3, 0, 0, 0x22, 0x44])).value, 4 + 768 + 8000)
})

test('isPublicBootstrap', () => {
  for (const v of [undefined, null, '', 'public']) assert.equal(isPublicBootstrap(v), true)
  for (const v of ['127.0.0.1:1', ['a:1'], [], 'Public', 0]) assert.equal(isPublicBootstrap(v), false)
})

test('stand-in scaled engine frames stitch to full at every scale', { timeout: 15000 }, async () => {
  for (const scale of ['2', '2x1']) {
    const roles = ['x0-106', 'x106-213', 'x213-320']
    const engines = await Promise.all(['full', ...roles].map((role) => createEngine({ role, scale, binary })))
    try {
      assert.equal(engines[0].scale, scale)
      const [full, ...tiles] = await runAll(engines)
      assert.equal(full[0].indices.length, scale === '2' ? 160 * 100 : 160 * 200)
      assertStitched(full, tiles, roles, scale)
    } finally {
      await Promise.all(engines.map((e) => e.close()))
    }
  }
})

test('direct TCP bypass with Ed25519 identity; scaled frames match full; dead direct falls back to DHT', { timeout: 30000 }, async () => {
  const dht = await router()
  let worker, client, dhtClient
  try {
    worker = await startWorker({ role: 'any', bootstrap: dht.address, directHost: '127.0.0.1', binary })
    assert.match(worker.directAddr, /^127\.0\.0\.1:\d+$/)
    // Zero DHT on the client side.
    client = await createClient({ disableDht: true, seed: keyPairFromSeed().seed })
    for (const scale of ['2', '2x1']) {
      const peers = await Promise.all(['full', 'left', 'right'].map((role) =>
        client.connect({ key: worker.key, directAddr: worker.directAddr, role, scale })))
      for (const peer of peers) {
        assert.equal(peer.via, 'direct')
        assert.equal(peer.scale, scale)
        assert.ok(Number.isFinite(peer.rttMs))
      }
      const [full, ...tiles] = await runAll(peers)
      assertStitched(full, tiles, ['left', 'right'], scale)
      await Promise.all(peers.map((p) => p.close()))
    }
    // Wrong expected identity is rejected (server signature binds its key).
    await assert.rejects(client.connect({ key: 'ab'.repeat(32), directAddr: worker.directAddr, role: 'left' }), /identity mismatch/)
    await assert.rejects(connectDirect({ address: worker.directAddr, expectedKey: worker.key, role: 'x0-0' }), /Invalid Doom role/)
    // DHT disabled + dead direct address fails cleanly.
    await assert.rejects(client.connect({ key: worker.key, directAddr: await deadPort(), role: 'left' }), /ECONNREFUSED/)

    // Fallback to private HyperDHT when the direct address is dead; scaled over DHT too.
    dhtClient = await createClient({ bootstrap: [dht.address] })
    for (const scale of ['2', '2x1']) {
      const peers = await Promise.all(['full', 'x0-106', 'x106-213', 'x213-320'].map(async (role) =>
        dhtClient.connect({ key: worker.key, directAddr: await deadPort(), role, scale })))
      for (const peer of peers) assert.equal(peer.via, 'dht')
      const [full, ...tiles] = await runAll(peers)
      assertStitched(full, tiles, ['x0-106', 'x106-213', 'x213-320'], scale)
      await Promise.all(peers.map((p) => p.close()))
    }
    // preferDirect: false skips a live direct address.
    const viaDht = await dhtClient.connect({ key: worker.key, directAddr: worker.directAddr, preferDirect: false, role: 'left', dynamic: true })
    assert.equal(viaDht.via, 'dht')
    await viaDht.close()

    // Lazy DHT: direct TCP bypasses DHT completely even when bootstrap points at an unreachable address.
    const lazyClient = await createClient({ bootstrap: await deadPort() })
    try {
      const t0 = performance.now()
      const fastPeer = await lazyClient.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left', scale: '2' })
      assert.equal(fastPeer.via, 'direct')
      assert.ok(performance.now() - t0 < 2000, 'direct TCP must never wait for DHT bootstrap')
      await fastPeer.close()
    } finally {
      await lazyClient.close()
    }
  } finally {
    await client?.close()
    await dhtClient?.close()
    await worker?.close()
    await dht.close()
  }
})

test('swarm grants: valid passes; forged/wrong-swarm/wrong-role/expired/subject-mismatch reject on direct and DHT', { timeout: 40000 }, async () => {
  const root = createSwarmRoot()
  const other = createSwarmRoot()
  const me = keyPairFromSeed()
  const stranger = keyPairFromSeed()
  const good = issueGrant(root, { kind: 'client', subject: me.publicKeyHex, roles: ['left', 'right', 'full'] })
  const wildcard = issueGrant(root, { kind: 'client', roles: ['*'] })
  const forged = { ...good, roles: ['*'] }
  const wrongSwarm = issueGrant(other, { kind: 'client', subject: me.publicKeyHex })
  const leftOnly = issueGrant(root, { kind: 'client', subject: me.publicKeyHex, roles: ['left'] })
  const expired = issueGrant(root, { kind: 'client', subject: me.publicKeyHex, ttlMs: 1000, now: Date.now() - 60_000 })
  const dht = await router()
  let worker
  const clients = []
  const mk = async (opts) => {
    const c = await createClient({ bootstrap: [dht.address], ...opts })
    clients.push(c)
    return c
  }
  try {
    worker = await startWorker({ role: 'any', swarmId: root.swarmId, bootstrap: dht.address, directHost: '127.0.0.1', binary })
    const mine = await mk({ seed: me.seed })
    const theirs = await mk({ seed: stranger.seed })
    const anon = await mk({})
    for (const path of ['direct', 'dht']) {
      const at = (o) => ({ key: worker.key, role: 'left', ...(path === 'direct' ? { directAddr: worker.directAddr } : {}), ...o })
      const ok = await mine.connect(at({ grant: good }))
      assert.equal(ok.via, path)
      assert.equal((await ok.step(cmd(1))).seq, 1)
      await ok.close()
      const ok2 = await anon.connect(at({ grant: wildcard, scale: '2' }))
      assert.equal(ok2.via, path)
      await ok2.close()
      const cases = [
        [mine, { }, /swarm grant required/],
        [mine, { grant: forged }, /invalid grant signature/],
        [mine, { grant: wrongSwarm }, /wrong swarm/],
        [mine, { grant: leftOnly, role: 'right' }, /role right not allowed/],
        [mine, { grant: expired }, /grant expired/],
        [theirs, { grant: good }, /subject does not match/],
        [anon, { grant: good }, /requires signed identity/],
      ]
      for (const [client, opts, pattern] of cases) {
        await assert.rejects(client.connect(at({ dynamic: true, ...opts })), (err) => {
          assert.match(err.message, /Worker rejected stream: Unauthorized/, `${path}: ${pattern}`)
          assert.match(err.message, pattern)
          return true
        })
      }
    }
    assert.equal(worker.stats().activeSlots, 0)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await worker?.close()
    await dht.close()
  }
})

test('capacity: maxSlots 2 admits two streams, rejects the third, admits again after close', { timeout: 30000 }, async () => {
  const dht = await router()
  let worker, client
  try {
    worker = await startWorker({ role: 'any', roles: ['left', 'right'], maxSlots: 2, bootstrap: dht.address, directHost: '127.0.0.1', binary })
    client = await createClient({ bootstrap: [dht.address] })
    const a = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left' })
    const b = await client.connect({ key: worker.key, role: 'right', dynamic: true })
    assert.equal(a.via, 'direct')
    assert.equal(b.via, 'dht')
    assert.equal(worker.stats().activeSlots, 2)
    await assert.rejects(client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left' }), /Worker capacity full/)
    await assert.rejects(client.connect({ key: worker.key, role: 'left', dynamic: true }), /Worker capacity full/)
    await assert.rejects(client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'full' }), /not offered/)
    await (await Promise.all([a.step(cmd(1)), b.step(cmd(1))]))
    assert.ok(worker.stats().meanRenderMs > 0)
    await a.close()
    for (let i = 0; i < 100 && worker.stats().activeSlots !== 1; i++) await sleep(10)
    assert.equal(worker.stats().activeSlots, 1)
    const c = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left' })
    assert.equal((await c.step(cmd(1))).seq, 1)
    assert.equal(worker.stats().maxSlots, 2)
    assert.ok(worker.stats().rejected >= 2)
  } finally {
    await client?.close()
    await worker?.close()
    await dht.close()
  }
})

test('direct-only worker (disableDht) needs no DHT at all', { timeout: 10000 }, async () => {
  const worker = await startWorker({ role: 'left', directHost: '127.0.0.1', disableDht: true, binary })
  let client
  try {
    assert.equal(worker.stats().dht, false)
    client = await createClient({ disableDht: true })
    const peer = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left' })
    assert.equal(peer.via, 'direct')
    assert.equal((await peer.step(cmd(1))).indices.length, 32000)
    await assert.rejects(client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'right' }), /not offered/)
    await assert.rejects(client.connect({ key: worker.key, role: 'left' }), /DHT disabled/)
  } finally {
    await client?.close()
    await worker.close()
  }
})

test('protocol multiplayer: OPEN players/player/deathmatch, MSTEP encode/decode, readRecords', () => {
  assert.equal(MSTEP, 8)
  assert.equal(MAX_PLAYERS, 4)
  assert.equal(MSTEP_FLAG_NO_RENDER, 1)

  // Default solo OPEN omits multiplayer fields from JSON for backwards compatibility.
  const soloOpenRaw = JSON.parse(encodeOpen({ role: 'left', scale: '2', players: 1, player: 0, deathmatch: 0 }).subarray(5).toString('utf8'))
  assert.equal('players' in soloOpenRaw, false)
  assert.equal('player' in soloOpenRaw, false)
  assert.equal('deathmatch' in soloOpenRaw, false)
  const soloDecoded = decodeOpen(encodeOpen({ role: 'left', scale: '2' }).subarray(5))
  assert.equal(soloDecoded.players, 1)
  assert.equal(soloDecoded.player, 0)
  assert.equal(soloDecoded.deathmatch, 0)

  // Multiplayer OPEN preserves and validates fields.
  const mpEncoded = encodeOpen({ role: 'full', scale: '2', players: 4, player: 2, deathmatch: 2 })
  const mpDecoded = decodeOpen(mpEncoded.subarray(5))
  assert.equal(mpDecoded.players, 4)
  assert.equal(mpDecoded.player, 2)
  assert.equal(mpDecoded.deathmatch, 2)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'full', players: 0 }).subarray(5)), /Invalid OPEN players/)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'full', players: 5 }).subarray(5)), /Invalid OPEN players/)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'full', players: 2, player: 2 }).subarray(5)), /Invalid OPEN player/)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'full', players: 2, player: -1 }).subarray(5)), /Invalid OPEN player/)
  assert.throws(() => decodeOpen(encodeOpen({ role: 'full', players: 2, deathmatch: 3 }).subarray(5)), /Invalid OPEN deathmatch/)

  // MSTEP round-trip with and without noRender across boundary values.
  const cmds = [
    { forward: 50, side: -40, turn: 640, buttons: 3 },
    { forward: -127, side: 127, turn: -32768, buttons: 127 },
    { forward: 127, side: -127, turn: 32767, buttons: 0 },
    { forward: 0, side: 0, turn: 0, buttons: 1 },
  ]
  for (const noRender of [false, true]) {
    for (let n = 1; n <= 4; n++) {
      const slice = cmds.slice(0, n)
      const wire = encodeMStep({ seq: 42 + n, cmds: slice, noRender })
      assert.equal(wire[0], MSTEP)
      assert.equal(wire.readUInt32BE(1), 6 + n * 5)
      const body = wire.subarray(5)
      assert.equal(body[4], n)
      assert.equal(body[5], noRender ? MSTEP_FLAG_NO_RENDER : 0)
      assert.deepEqual(decodeMStep(body), { seq: 42 + n, cmds: slice, noRender })
    }
  }
  assert.throws(() => encodeMStep({ seq: 1, cmds: [] }), /Invalid MSTEP/)
  assert.throws(() => encodeMStep({ seq: 1, cmds: [...cmds, cmds[0]] }), /Invalid MSTEP/)
  assert.throws(() => decodeMStep(Buffer.alloc(10)), /Malformed MSTEP/)
  const badFlags = encodeMStep({ seq: 1, cmds: cmds.slice(0, 1) }).subarray(5)
  badFlags[5] = 2
  assert.throws(() => decodeMStep(badFlags), /Malformed MSTEP flags/)

  // validateMultiCommand checks seq, expectedPlayers, and ranges.
  validateMultiCommand({ seq: 1, cmds }, 1, 4)
  assert.throws(() => validateMultiCommand({ seq: 2, cmds }, 1, 4), /Expected command seq 1/)
  assert.throws(() => validateMultiCommand({ seq: 1, cmds: cmds.slice(0, 2) }, 1, 4), /Expected 4 player commands/)
  assert.throws(() => validateMultiCommand({ seq: 1, cmds: [{ forward: 128, side: 0, turn: 0, buttons: 0 }] }, 1, 1), /forward/)

  // readRecords accepts MSTEP lengths 11..26 and rejects out-of-range lengths.
  const p = readRecords(() => ({ role: 'full', scale: '1' }), () => true, () => {})
  p.next()
  assert.equal(p.next(Buffer.from([MSTEP, 0, 0, 0, 11])).value, 11)
  p.next(Buffer.alloc(11))
  assert.equal(p.next(Buffer.from([MSTEP, 0, 0, 0, 26])).value, 26)
  p.next(Buffer.alloc(26))
  assert.throws(() => p.next(Buffer.from([MSTEP, 0, 0, 0, 10])), /Invalid transport record 8/)
  const p2 = readRecords(() => ({ role: 'full', scale: '1' }), () => true, () => {})
  p2.next()
  assert.throws(() => p2.next(Buffer.from([MSTEP, 0, 0, 0, 27])), /Invalid transport record 8/)
})

test('multiplayer MSTEP + MSIM (>64 catch-up burst) over direct TCP and HyperDHT stitches & syncs bit-identically', { timeout: 30000 }, async () => {
  const dht = await router()
  let worker, client
  const mcmd = (seq, p1Forward = 0) => ({
    seq,
    cmds: [
      { forward: seq % 5, side: -(seq % 3), turn: seq * 2, buttons: seq % 2 },
      { forward: p1Forward, side: 0, turn: -(seq % 4), buttons: 0 },
      { forward: 0, side: 0, turn: 0, buttons: 0 },
      { forward: 0, side: 0, turn: 0, buttons: 0 },
    ],
  })
  try {
    worker = await startWorker({ role: 'any', maxSlots: 8, bootstrap: dht.address, directHost: '127.0.0.1', binary })
    client = await createClient({ bootstrap: [dht.address] })
    const p0Full = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'full', scale: '2', players: 4, player: 0, deathmatch: 0 })
    const p0Left = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'left', scale: '2', players: 4, player: 0, deathmatch: 0 })
    const p0Right = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'right', scale: '2', players: 4, player: 0, deathmatch: 0 })
    const p1Full = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'full', scale: '2', players: 4, player: 1, deathmatch: 0 })
    const p0DmDht = await client.connect({ key: worker.key, directAddr: worker.directAddr, preferDirect: false, role: 'full', scale: '2', players: 4, player: 0, deathmatch: 2 })
    assert.equal(p0DmDht.via, 'dht')
    assert.equal(p0DmDht.deathmatch, 2)

    // Step 80 tics (> MAX_PENDING=64) so we can verify MSIM catch-up exceeds MAX_PENDING cleanly.
    const history = Array.from({ length: 80 }, (_, i) => mcmd(i + 1, i >= 40 ? 50 : 0))
    let fFull, fLeft, fRight, fP1, fDm
    for (const c of history) {
      ;[fFull, fLeft, fRight, fP1, fDm] = await Promise.all([
        p0Full.step(c), p0Left.step(c), p0Right.step(c), p1Full.step(c), p0DmDht.step(c),
      ])
    }
    // Left + right stitch identically to full for player 0.
    assert.deepEqual(stitch([{ role: 'left', frame: fLeft }, { role: 'right', frame: fRight }], '2'), Buffer.from(fFull.indices))
    // Player 1 POV differs deterministically from Player 0, and deathmatch differs from coop.
    assert.notDeepEqual(fP1.indices, fFull.indices)
    assert.notDeepEqual(fDm.indices, fFull.indices)

    // Late-joining peer catches up all 80 tics via MSIM (noRender) without hitting MAX_PENDING,
    // then renders tic 81 bit-for-bit identical to the live peer!
    const lateJoin = await client.connect({ key: worker.key, directAddr: worker.directAddr, role: 'full', scale: '2', players: 4, player: 0, deathmatch: 0 })
    await Promise.all(history.map((c) => lateJoin.sim(c)))
    const tic81 = mcmd(81, 50)
    const [live81, late81] = await Promise.all([p0Full.step(tic81), lateJoin.step(tic81)])
    assert.equal(late81.seq, 81)
    assert.deepEqual(late81.palette, live81.palette)
    assert.deepEqual(late81.indices, live81.indices)

    await Promise.all([p0Full, p0Left, p0Right, p1Full, p0DmDht, lateJoin].map((p) => p.close()))
  } finally {
    await client?.close()
    await worker?.close()
    await dht.close()
  }
})
