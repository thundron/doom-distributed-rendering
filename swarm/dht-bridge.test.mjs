import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import DHT from 'hyperdht'
import createTestnet from 'hyperdht/testnet.js'
import { createSwarmRoot, encodeToken, issueGrant, keyPairFromSeed } from '../shared/auth.mjs'
import { decodeFrameV2 } from '../client/protocol.mjs'
import { startWorker } from '../transport/worker.mjs'
import { createSwarmGateway } from './gateway.mjs'
import { createDhtBridge, parseBridgeArgs, parseMaxClients, validateHello } from './dht-bridge.mjs'
import { createFrameDecoder, decodeJoinCode, encodeJsonPacket, KIND_BINARY, KIND_JSON } from './dht-wire.mjs'

const staticPalette = fileURLToPath(new URL('./gateway-fixture-engine.mjs', import.meta.url))
const wad = staticPalette

function waitFor(fn, ms = 10_000, what = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      const val = fn()
      if (val) return resolve(val)
      if (Date.now() - start > ms) return reject(new Error(`Timed out waiting for ${what}`))
      setTimeout(check, 20)
    }
    check()
  })
}

test('validateHello forwards mode and rejects bad scale/strategy/mode/oversized invite', () => {
  assert.deepEqual(
    validateHello({ type: 'hello', invite: 'abc', scale: '2x1', strategy: 'tiles', mode: 'coop' }).value,
    { invite: 'abc', scale: '2x1', strategy: 'tiles', mode: 'coop' },
  )
  assert.equal(validateHello({ type: 'hello', scale: '4' }).error, 'scale must be one of 1, 2x1, 2')
  assert.match(validateHello({ type: 'hello', strategy: 'nope' }).error, /strategy must be one of/)
  assert.match(validateHello({ type: 'hello', mode: 'battle' }).error, /mode must be one of solo, coop, deathmatch/)
  assert.match(validateHello({ type: 'hello', invite: 'x'.repeat(4097) }).error, /invite exceeds 4096 characters/)
  assert.equal(validateHello({ type: 'hello', invite: 'x'.repeat(4096) }).error, undefined)
  assert.equal(validateHello({ type: 'ping' }).error, 'First packet must be type "hello"')
})

test('--max-clients is parametrized: default 32, positive integers only', () => {
  assert.equal(parseMaxClients(undefined), 32)
  assert.equal(parseMaxClients('5'), 5)
  for (const bad of ['0', '-1', '2.5', 'abc', '']) {
    assert.throws(() => parseMaxClients(bad), /--max-clients must be a positive integer/)
  }
  assert.equal(parseBridgeArgs(['--max-clients', '8'])['max-clients'], '8')
})

test('bridge.nat carries no WAN host IP: only port, firewalled, holePunchable', { timeout: 20000 }, async () => {
  const testnet = await createTestnet(3)
  const bootstrap = `${testnet.bootstrap[0].host}:${testnet.bootstrap[0].port}`
  const bridge = await createDhtBridge({ targetUrl: 'ws://127.0.0.1:1/play', bootstrap, onError: () => {} })
  try {
    assert.equal('host' in bridge.nat, false)
    assert.deepEqual(Object.keys(bridge.nat).sort(), ['firewalled', 'holePunchable', 'port'])
    assert.equal(typeof bridge.nat.port, 'number')
    assert.equal(/\d+\.\d+\.\d+\.\d+/.test(JSON.stringify(bridge.nat)), false)
  } finally {
    await bridge.close()
    await testnet.destroy()
  }
})

test('oversized (>16 KB) client packets are rejected cleanly; oversized invite rejected with 400', { timeout: 20000 }, async () => {
  const testnet = await createTestnet(3)
  const bootstrap = `${testnet.bootstrap[0].host}:${testnet.bootstrap[0].port}`
  const bridge = await createDhtBridge({ targetUrl: 'ws://127.0.0.1:1/play', bootstrap, onError: () => {} })
  const clientDht = new DHT({ bootstrap: testnet.bootstrap, ephemeral: true, firewalled: false })
  await clientDht.ready()
  try {
    const connect = (packet) => {
      const msgs = []
      const sock = clientDht.connect(Buffer.from(bridge.dhtKey, 'hex'))
      sock.on('error', () => {})
      const closed = new Promise((r) => sock.once('close', r))
      const dec = createFrameDecoder((pkt) => { if (pkt.kind === KIND_JSON) msgs.push(JSON.parse(pkt.text)) })
      sock.on('data', (c) => dec.push(c))
      sock.write(encodeJsonPacket(packet))
      return { msgs, closed }
    }

    const big = connect({ type: 'hello', pad: 'x'.repeat(17 * 1024) })
    await big.closed
    assert.ok(big.msgs.some((m) => m.type === 'bridge-error' && m.code === 400), `expected 400, got ${JSON.stringify(big.msgs)}`)

    const longInvite = connect({ type: 'hello', invite: 'y'.repeat(4097) })
    await longInvite.closed
    assert.ok(longInvite.msgs.some((m) => m.type === 'bridge-error' && m.code === 400 && /invite exceeds 4096/.test(m.message)), JSON.stringify(longInvite.msgs))
    await waitFor(() => bridge.activeClients() === 0, 5000, 'oversized clients released')
  } finally {
    await clientDht.destroy({ force: true })
    await bridge.close()
    await testnet.destroy()
  }
})

test('HyperDHT bridge authenticates via gateway invite, streams v2 frames, rejects bad invite, and frees slots', async () => {
  const testnet = await createTestnet(3)
  const bootstrap = `${testnet.bootstrap[0].host}:${testnet.bootstrap[0].port}`
  const root = createSwarmRoot()
  const other = createSwarmRoot()
  const gwKp = keyPairFromSeed()
  const gwGrant = issueGrant(root, { kind: 'gateway', subject: gwKp.publicKeyHex })
  const validInvite = encodeToken(issueGrant(root, { kind: 'client', subject: '*' }))
  const bogusInvite = encodeToken(issueGrant(other, { kind: 'client', subject: '*' }))

  const w0 = await startWorker({ role: 'any', swarmId: root.swarmId, maxSlots: 2, directHost: '127.0.0.1', disableDht: true, binary: staticPalette, wad })
  const w1 = await startWorker({ role: 'any', swarmId: root.swarmId, maxSlots: 2, directHost: '127.0.0.1', disableDht: true, binary: staticPalette, wad })
  const gw = createSwarmGateway({
    root, keyPair: gwKp, grant: gwGrant, disableDht: true, host: '127.0.0.1', port: 0,
    workers: [
      { id: 'worker-0', key: w0.key, directAddr: w0.directAddr, roles: ['*'], maxSlots: 2, layerId: 'layer-0' },
      { id: 'worker-1', key: w1.key, directAddr: w1.directAddr, roles: ['*'], maxSlots: 2, layerId: 'layer-0' },
    ],
    onError: () => {},
  })
  await gw.listen()

  const targetUrl = `ws://127.0.0.1:${gw.port()}/play`
  const bridge = await createDhtBridge({
    targetUrl,
    bootstrap,
    endpoints: [targetUrl],
    invite: validInvite,
    scale: '2',
    strategy: 'split',
    onError: () => {},
  })

  const parsed = decodeJoinCode(bridge.joinCode)
  assert.equal(parsed.dhtKey, bridge.dhtKey)
  assert.equal(parsed.invite, validInvite)
  assert.equal(parsed.bootstrap, bootstrap)

  const clientDht = new DHT({ bootstrap: testnet.bootstrap, ephemeral: true, firewalled: false })
  await clientDht.ready()

  try {
    // 1. Unauthorized invite is rejected cleanly with 403 bridge-error.
    const badMsgs = []
    const badSock = clientDht.connect(Buffer.from(bridge.dhtKey, 'hex'))
    badSock.on('error', () => {})
    const badClosed = new Promise((r) => badSock.once('close', r))
    const badDec = createFrameDecoder((pkt) => {
      if (pkt.kind === KIND_JSON) badMsgs.push(JSON.parse(pkt.text))
    })
    badSock.on('data', (c) => badDec.push(c))
    badSock.write(encodeJsonPacket({ type: 'hello', invite: bogusInvite }))
    await badClosed
    assert.ok(badMsgs.some((m) => m.type === 'bridge-error' && m.code === 403), `expected 403 error, got ${JSON.stringify(badMsgs)}`)
    assert.equal(gw.activeUsers(), 0)

    // 2. Authorized invite streams real 160x100 Doom v2 frames over HyperDHT and releases slots on close.
    const frames = []
    const jsonMsgs = []
    let cachedPalette = null
    let lastSeq = -1
    const sock = clientDht.connect(Buffer.from(bridge.dhtKey, 'hex'))
    sock.on('error', () => {})
    const dec = createFrameDecoder((pkt) => {
      if (pkt.kind === KIND_JSON) {
        jsonMsgs.push(JSON.parse(pkt.text))
      } else if (pkt.kind === KIND_BINARY) {
        const frame = decodeFrameV2(pkt.payload, { lastSeq, cachedPalette })
        if (frame) {
          lastSeq = frame.seq
          cachedPalette = frame.palette
          frames.push(frame)
          sock.write(encodeJsonPacket({ type: 'painted', seq: frame.seq }))
        }
      }
    })
    sock.on('data', (c) => dec.push(c))
    sock.write(encodeJsonPacket({ type: 'hello', invite: validInvite, scale: '2', strategy: 'split' }))

    await waitFor(() => frames.length >= 3, 10_000, '3 bridged v2 frames over HyperDHT')
    assert.ok(jsonMsgs.some((m) => m.type === 'bridge-ready' && m.via === 'dht'))
    assert.equal(frames[0].width, 160)
    assert.equal(frames[0].height, 100)
    assert.equal(frames[0].hadPalette, true)
    assert.equal(frames[1].hadPalette, false)
    assert.equal(gw.activeUsers(), 1)

    // Crossover/telemetry messages pass through the bridge untouched.
    sock.write(encodeJsonPacket({ type: 'ping', t: 7, rtt: 9.5 }))
    sock.write(encodeJsonPacket({ type: 'transfer', target: 'pear-snake' }))
    await waitFor(() => jsonMsgs.some((m) => m.type === 'pong' && m.t === 7), 5000, 'pong over DHT')
    await waitFor(() => jsonMsgs.some((m) => m.type === 'transfer-ack' && m.target === 'pear-snake'), 5000, 'transfer-ack over DHT')
    const pub = await (await fetch(`http://127.0.0.1:${gw.port()}/status.json`)).json()
    assert.equal(pub.players.length, 1)
    assert.equal(pub.players[0].via, 'dht', 'bridge upstream must be tagged via dht')
    assert.equal(pub.players[0].rttMs, 9.5)
    assert.equal(pub.totals.transfers, 1)
    assert.ok(!JSON.stringify(pub).includes('127.0.0.1'), 'status.json must not expose loopback/client addresses')

    sock.destroy()
    await waitFor(() => gw.activeUsers() === 0 && bridge.activeClients() === 0, 5000, 'slot release after DHT disconnect')
  } finally {
    await clientDht.destroy({ force: true })
    await bridge.close()
    await gw.close()
    await w0.close()
    await w1.close()
    await testnet.destroy()
  }
})
