import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFrameDecoder, decodeJoinCode, encodeBinaryPacket, encodeJoinCode, encodeJsonPacket, KIND_BINARY, KIND_JSON,
} from './dht-wire.mjs'

const KEY_A = 'a'.repeat(64)

test('frame encoder/decoder handles JSON and binary across arbitrary chunk splits', () => {
  const received = []
  const dec = createFrameDecoder((pkt) => received.push(pkt))

  const p1 = encodeJsonPacket({ type: 'hello', invite: 'tok123' })
  const bin = new Uint8Array([0x44, 0x32, 1, 2, 3, 4, 255])
  const p2 = encodeBinaryPacket(bin)
  const combined = new Uint8Array(p1.length + p2.length)
  combined.set(p1, 0)
  combined.set(p2, p1.length)

  // Feed 1-3 bytes at a time to stress chunk reassembly.
  for (let i = 0; i < combined.length; i += 2) {
    dec.push(combined.subarray(i, Math.min(i + 2, combined.length)))
  }

  assert.equal(received.length, 2)
  assert.equal(received[0].kind, KIND_JSON)
  assert.deepEqual(JSON.parse(received[0].text), { type: 'hello', invite: 'tok123' })
  assert.equal(received[1].kind, KIND_BINARY)
  assert.deepEqual(received[1].payload, bin)
})

test('frame decoder rejects oversize frames and unknown kinds', () => {
  const dec = createFrameDecoder(() => {}, { maxBytes: 16 })
  const big = encodeBinaryPacket(new Uint8Array(32))
  assert.throws(() => dec.push(big), /max size/)

  const badKind = new Uint8Array([0, 0, 0, 1, 99, 0x00])
  assert.throws(() => dec.push(badKind), /Unknown packet kind/)
})

test('join code round-trips doomswarm://join# URI, JSON, ws URL, and raw DHT key', () => {
  const uri = encodeJoinCode({
    dhtKey: KEY_A.toUpperCase(),
    endpoints: ['ws://192.168.1.10:8081/play', 'ws://127.0.0.1:8081/play'],
    invite: 'signed-token-xyz',
    scale: '2',
    strategy: 'split',
  })
  assert.ok(uri.startsWith('doomswarm://join#'))
  const decoded = decodeJoinCode(uri)
  assert.deepEqual(decoded, {
    dhtKey: KEY_A,
    endpoints: ['ws://192.168.1.10:8081/play', 'ws://127.0.0.1:8081/play'],
    invite: 'signed-token-xyz',
    scale: '2',
    strategy: 'split',
    bootstrap: null,
  })

  const fromWs = decodeJoinCode('wss://doom.example/play?invite=abc123')
  assert.equal(fromWs.dhtKey, null)
  assert.deepEqual(fromWs.endpoints, ['wss://doom.example/play'])
  assert.equal(fromWs.invite, 'abc123')

  const fromHex = decodeJoinCode(KEY_A)
  assert.equal(fromHex.dhtKey, KEY_A)
  assert.deepEqual(fromHex.endpoints, [])

  assert.throws(() => decodeJoinCode('not-a-code'), /Unrecognized join code/)
  assert.throws(() => encodeJoinCode({}), /requires at least/)
})
