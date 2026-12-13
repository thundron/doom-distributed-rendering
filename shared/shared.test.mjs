import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import DHT from 'hyperdht'
import {
  HEIGHT, PALETTE_BYTES, WIDTH, frameDims, layout, parseRole, parseScale,
  pixelBytes, roleAllowed, roleFor, scaleFromCode, tileDims,
} from './tiles.mjs'
import {
  createNodeBundle, createSwarmRoot, decodeToken, encodeToken,
  issueGrant, keyPairFromSeed, signChallenge, verifyChallenge, verifyGrant,
} from './auth.mjs'
import {
  ATTEST_SCHEMA, createPlayerIdentity, createTransferToken, decodeAttestResponseUri, decodeTransferUri,
  delegateKeetDeviceProof, encodeAttestRequestUri, encodeAttestResponseUri, encodeTransferUri, sanitizeGameId,
  sanitizePlayerName, signPlayerChallenge, verifyPlayerChallenge, verifyTransferToken, DOMAIN_PLAYER_ID,
  DOMAIN_TRANSFER, IDENTITY_SCHEMA, TRANSFER_SCHEMA,
  linkKeetMnemonic, linkKeetDeviceProof, signPlayerChallengeKeet, verifyPlayerChallengeKeet,
} from './identity.mjs'
import {
  attestKeetData, attestKeetDevice, blake2b256, bootstrapKeetDevice, decodeKeetProof, decodeZ32,
  deriveKeetDiscoveryKeyPair, deriveKeetIdentityKeyPair, deriveKeetSeed, encodeZ32, getKeetProofChainDepth,
  parseKey32, verifyKeetProof,
} from './keet-identity.mjs'
import { signBytes, verifyBytes } from './auth.mjs'

test('tiles: canonical roles and N-way partition sums across all render scales', () => {
  assert.equal(roleFor(0, 320), 'full')
  assert.equal(roleFor(0, 160), 'left')
  assert.equal(roleFor(160, 320), 'right')
  assert.equal(roleFor(0, 106), 'x0-106')
  assert.deepEqual(parseRole('x106-213'), { role: 'x106-213', start: 106, end: 213, x0: 106, x1: 213, width: 107 })
  assert.throws(() => parseRole('x00-100'))
  assert.throws(() => parseRole('x160-160'))
  assert.throws(() => parseRole('x0-321'))

  for (const scale of ['1', '2x1', '2']) {
    const full = frameDims(scale)
    assert.equal(full.bytes, full.width * full.height)
    assert.equal(pixelBytes('full', scale), full.bytes)
    for (let n = 1; n <= 16; n++) {
      const slots = layout(n)
      let totalWidth = 0
      let cursor = 0
      for (const s of slots) {
        const d = tileDims(s, scale)
        assert.equal(d.sx0, cursor, `gap/overlap at n=${n} scale=${scale}`)
        cursor = d.sx1
        totalWidth += d.width
        assert.equal(d.bytes, d.width * d.height)
      }
      assert.equal(totalWidth, full.width, `sum width mismatch for n=${n} scale=${scale}`)
    }
  }
  assert.equal(pixelBytes('full', '2'), 160 * 100)
  assert.equal(pixelBytes('left', '2'), 80 * 100)
  assert.equal(pixelBytes('right', '2'), 80 * 100)
  assert.equal(pixelBytes('x0-106', '2'), 53 * 100)
  assert.equal(pixelBytes('x106-213', '2'), 54 * 100)
  assert.equal(pixelBytes('x213-320', '2'), 53 * 100)
  assert.equal(parseScale('2').code, 2)
  assert.equal(scaleFromCode(2).id, '2')
  assert.equal(WIDTH, 320)
  assert.equal(HEIGHT, 200)
  assert.equal(PALETTE_BYTES, 768)
})

test('tiles: roleAllowed checks wildcards and exact roles', () => {
  assert.equal(roleAllowed(['*'], 'x0-106'), true)
  assert.equal(roleAllowed(['x*'], 'x0-106'), true)
  assert.equal(roleAllowed(['x*'], 'left'), false)
  assert.equal(roleAllowed(['left', 'right'], 'right'), true)
  assert.equal(roleAllowed(['left'], 'right'), false)
})

test('auth: Ed25519 keyPairFromSeed matches DHT.keyPair(seed) byte-for-byte', () => {
  const kp = keyPairFromSeed()
  const dhtKp = DHT.keyPair(kp.seed)
  assert.deepEqual(kp.publicKey, Buffer.from(dhtKp.publicKey))
  assert.deepEqual(kp.secretKey, Buffer.from(dhtKp.secretKey))
})

test('auth: swarm grants verify valid, reject tampered, expired, wrong swarm, wrong subject, wrong role', () => {
  const root = createSwarmRoot()
  const otherRoot = createSwarmRoot()
  const worker = keyPairFromSeed()
  const intruder = keyPairFromSeed()

  const grant = issueGrant(root, {
    subject: worker.publicKeyHex,
    kind: 'worker',
    roles: ['left', 'right', 'x*'],
    maxSlots: 4,
    label: 'box-1',
    ttlMs: 60_000,
    now: 1_000_000,
  })
  assert.equal(verifyGrant(grant, root.swarmId, { now: 1_005_000, expectedKind: 'worker', expectedSubject: worker.publicKeyHex, requestedRole: 'left' }).ok, true)
  assert.equal(verifyGrant(grant, root.swarmId, { now: 1_005_000, expectedKind: 'worker', expectedSubject: worker.publicKeyHex, requestedRole: 'full' }).ok, false)
  assert.equal(verifyGrant(grant, root.swarmId, { now: 1_005_000, expectedKind: 'gateway', expectedSubject: worker.publicKeyHex }).ok, false)
  assert.equal(verifyGrant(grant, root.swarmId, { now: 1_005_000, expectedSubject: intruder.publicKeyHex }).ok, false)
  assert.equal(verifyGrant(grant, otherRoot.swarmId, { now: 1_005_000 }).ok, false)
  assert.equal(verifyGrant(grant, root.swarmId, { now: 1_060_001 }).ok, false)

  const tampered = { ...grant, maxSlots: 99 }
  assert.equal(verifyGrant(tampered, root.swarmId, { now: 1_005_000 }).ok, false)

  // Swarm grant covers gateway and worker roles too.
  const swarmGrant = issueGrant(root, { subject: worker.publicKeyHex, kind: 'swarm', now: 1_000_000 })
  assert.equal(verifyGrant(swarmGrant, root.swarmId, { now: 1_001_000, expectedKind: 'gateway' }).ok, true)
  assert.equal(verifyGrant(swarmGrant, root.swarmId, { now: 1_001_000, expectedKind: 'worker' }).ok, true)

  // Challenge-response binds grant to a live session nonce / handshakeHash.
  const nonce = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
  const sig = signChallenge(nonce, worker.seed)
  assert.equal(verifyChallenge(nonce, sig, worker.publicKey), true)
  assert.equal(verifyChallenge(nonce, sig, intruder.publicKey), false)
  assert.equal(verifyChallenge(Buffer.from('ff', 'hex'), sig, worker.publicKey), false)

  // Token & node bundle round-trip.
  const token = encodeToken(grant)
  assert.deepEqual(decodeToken(token), grant)
  const bundle = createNodeBundle({ root, nodeId: 'w1', kind: 'worker', maxSlots: 4 })
  assert.equal(verifyGrant(bundle.grant, root.swarmId, { expectedKind: 'worker', expectedSubject: bundle.publicKey }).ok, true)
})

test('identity: sanitizers strip controls, collapse whitespace, cap length and validate slugs', () => {
  assert.equal(sanitizePlayerName('  Ada \t  Lovelace\u0007 '), 'Ada Lovelace')
  assert.equal(sanitizePlayerName('x'.repeat(40)).length, 24)
  assert.equal(sanitizePlayerName('   ', 'Fallback'), 'Fallback')
  assert.equal(sanitizePlayerName(undefined), 'Player')
  assert.equal(sanitizeGameId('Pear-Snake'), 'pear-snake')
  assert.equal(sanitizeGameId('-bad'), null)
  assert.equal(sanitizeGameId('has space'), null)
  assert.equal(sanitizeGameId('a'.repeat(33)), null)
})

test('identity: creation is deterministic from seed and exposes no private material beyond the seed holder', () => {
  const seed = '11'.repeat(32)
  const a = createPlayerIdentity({ seed })
  const b = createPlayerIdentity({ seed, name: '  Neo ' })
  assert.equal(a.schema, IDENTITY_SCHEMA)
  assert.equal(a.publicKey, b.publicKey)
  assert.equal(a.shortId, a.publicKey.slice(0, 8))
  assert.equal(a.name, `Player-${a.publicKey.slice(0, 4)}`)
  assert.equal(b.name, 'Neo')
  const fresh = createPlayerIdentity()
  assert.notEqual(fresh.publicKey, a.publicKey)
  assert.match(fresh.seed, /^[0-9a-f]{64}$/)
})

test('identity: challenge sign/verify, tamper rejection and domain separation', () => {
  const id = createPlayerIdentity({ seed: '22'.repeat(32), name: 'Ada' })
  const challenge = 'ab'.repeat(32)
  const sig = signPlayerChallenge({ challenge, name: 'Ada', sourceGame: 'pear-snake', seed: id.seed })
  assert.match(sig, /^[0-9a-f]{128}$/)
  const good = { challenge, name: 'Ada', sourceGame: 'pear-snake', publicKey: id.publicKey, sig }
  assert.equal(verifyPlayerChallenge(good), true)
  assert.equal(verifyPlayerChallenge({ ...good, challenge: 'cd'.repeat(32) }), false)
  assert.equal(verifyPlayerChallenge({ ...good, name: 'Eve' }), false)
  assert.equal(verifyPlayerChallenge({ ...good, sourceGame: 'other' }), false)
  assert.equal(verifyPlayerChallenge({ ...good, sourceGame: null }), false)
  const other = createPlayerIdentity({ seed: '33'.repeat(32) })
  assert.equal(verifyPlayerChallenge({ ...good, publicKey: other.publicKey }), false)
  assert.equal(verifyPlayerChallenge({ ...good, sig: sig.replace(/^./, c => (c === '0' ? '1' : '0')) }), false)
  assert.equal(verifyPlayerChallenge({ ...good, publicKey: 'nothex' }), false)
  // Null sourceGame is the default and round-trips.
  const sig2 = signPlayerChallenge({ challenge, name: 'Ada', seed: id.seed })
  assert.equal(verifyPlayerChallenge({ challenge, name: 'Ada', publicKey: id.publicKey, sig: sig2 }), true)
  assert.ok(DOMAIN_PLAYER_ID.endsWith('\n'))
})

test('identity: transfer URI round-trip, signature verification, expiry and seed never present', () => {
  const id = createPlayerIdentity({ seed: '44'.repeat(32), name: 'Ada' })
  const now = 1_700_000_000_000
  const token = createTransferToken({ identity: id, session: { mode: 'coop', roomId: 'coop-0', playerSlot: 1, framesPlayed: 420 }, now })
  assert.equal(token.schema, TRANSFER_SCHEMA)
  assert.equal(token.from, 'doomswarm')
  assert.equal(token.to, 'pear-snake')
  assert.equal(token.ts, now)
  assert.deepEqual(token.player, { name: 'Ada', publicKey: id.publicKey, shortId: id.shortId })
  assert.deepEqual(token.session, { mode: 'coop', roomId: 'coop-0', playerSlot: 1, framesPlayed: 420 })
  assert.equal(JSON.stringify(token).includes(id.seed), false)

  const uri = encodeTransferUri(token)
  assert.match(uri, /^pearsnake:\/\/transfer#[A-Za-z0-9_-]+$/)
  assert.equal(uri.includes(id.seed), false)
  assert.equal(Buffer.from(uri.split('#')[1], 'base64url').toString('utf8').includes(id.seed), false)
  assert.match(encodeTransferUri(token, 'doomswarm'), /^doomswarm:\/\/transfer#/)
  assert.throws(() => encodeTransferUri(token, 'evil'))

  assert.deepEqual(decodeTransferUri(uri), token)
  assert.deepEqual(decodeTransferUri(JSON.stringify(token)), token)
  assert.equal(decodeTransferUri('https://example.com/#transfer=x'), null)
  assert.equal(decodeTransferUri('pearsnake://transfer#%%%'), null)
  assert.equal(decodeTransferUri(''), null)

  assert.deepEqual(verifyTransferToken(decodeTransferUri(uri), { now: now + 1000 }), { ok: true, token })
  assert.equal(verifyTransferToken(token, { now: now + 15 * 60_000 + 1 }).reason, 'token expired')
  assert.equal(verifyTransferToken(token, { now: now - 120_000 }).reason, 'issued in the future')
  assert.equal(verifyTransferToken({ ...token, player: { ...token.player, name: 'Eve' } }, { now }).reason, 'invalid signature')
  assert.equal(verifyTransferToken({ ...token, session: { ...token.session, framesPlayed: 1 } }, { now }).ok, false)
  assert.equal(verifyTransferToken({ ...token, schema: 'x' }, { now }).ok, false)
  assert.equal(verifyTransferToken(null, { now }).ok, false)
  const forged = createTransferToken({ identity: createPlayerIdentity({ seed: '55'.repeat(32) }), now })
  assert.equal(verifyTransferToken({ ...forged, player: token.player }, { now }).ok, false)
  assert.ok(DOMAIN_TRANSFER.endsWith('\n'))
})

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const KEET_NOW = 1_700_000_000_000

test('keet: blake2b256 matches RFC 7693 vector and z32 round-trips 32 bytes to 52 chars', () => {
  assert.equal(blake2b256(Buffer.alloc(0)).toString('hex'), '0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8')
  const raw = Buffer.alloc(32, 7)
  const z = encodeZ32(raw)
  assert.equal(z.length, 52)
  assert.ok(decodeZ32(z).equals(raw))
})

test('keet: BIP-39 test mnemonic derives a deterministic Ed25519 identity with a 52-char z32 keetId', () => {
  const a = deriveKeetIdentityKeyPair({ mnemonic: ABANDON })
  const b = deriveKeetIdentityKeyPair({ mnemonic: `  ${ABANDON}  ` })
  assert.equal(a.publicKey.length, 32)
  assert.ok(a.publicKey.equals(b.publicKey))
  assert.equal(a.keetId.length, 52)
  assert.ok(decodeZ32(a.keetId).equals(a.publicKey))
  assert.equal(verifyBytes(Buffer.from('x'), signBytes(Buffer.from('x'), a.seed), a.publicKey), true)
  assert.equal(deriveKeetSeed(ABANDON).length, 64)
  assert.notEqual(deriveKeetDiscoveryKeyPair({ mnemonic: ABANDON }).keetId, a.keetId)
})

test('keet: bootstrap -> attest -> verify succeeds and rejects tampered data, device and chain', () => {
  const identityKp = deriveKeetIdentityKeyPair({ mnemonic: ABANDON })
  const device = keyPairFromSeed('77'.repeat(32))
  const boot = bootstrapKeetDevice({ identityKeyPair: identityKp }, device.publicKeyHex, { epoch: KEET_NOW })
  const data = Buffer.from('hello keet')
  const signed = attestKeetData(data, device, decodeKeetProof(boot))
  const ok = verifyKeetProof(signed, data, { expectedIdentity: identityKp.publicKey, expectedDevice: device.publicKey })
  assert.equal(ok.keetId, identityKp.keetId)
  assert.equal(ok.epoch, KEET_NOW)
  assert.equal(ok.chainLength, 1)
  assert.equal(ok.deviceHex, device.publicKeyHex)
  assert.equal(verifyKeetProof(signed, Buffer.from('hello keer')), null)
  assert.equal(verifyKeetProof(signed, data, { expectedDevice: keyPairFromSeed('88'.repeat(32)).publicKey }), null)
  assert.equal(verifyKeetProof(boot, data), null)
  const badChain = Buffer.from(signed)
  badChain[80] ^= 0x01
  assert.equal(verifyKeetProof(badChain, data), null)
  const badVersion = Buffer.from(signed)
  badVersion[0] = 2
  assert.equal(verifyKeetProof(badVersion, data), null)
})

test('keet: linkKeetMnemonic persists only public Keet fields; transfer keetProof verifies and tampering is rejected', () => {
  const id = createPlayerIdentity({ seed: '99'.repeat(32), name: 'Ada' })
  const linked = linkKeetMnemonic(id, ABANDON, { epoch: KEET_NOW })
  const json = JSON.stringify(linked)
  assert.equal(json.includes(ABANDON), false)
  assert.equal(json.includes(deriveKeetSeed(ABANDON).toString('hex')), false)
  assert.equal(linked.keetId, deriveKeetIdentityKeyPair({ mnemonic: ABANDON }).keetId)
  assert.equal(linked.keetPublicKey.length, 64)

  const again = linkKeetDeviceProof(createPlayerIdentity({ seed: '99'.repeat(32), name: 'Ada' }), linked.keetDeviceProof)
  assert.equal(again.keetId, linked.keetId)
  assert.throws(() => linkKeetDeviceProof(createPlayerIdentity({ seed: '98'.repeat(32) }), linked.keetDeviceProof))

  const token = createTransferToken({ identity: linked, now: KEET_NOW })
  assert.equal(token.player.keetId, linked.keetId)
  assert.equal(JSON.stringify(token).includes(id.seed), false)
  const res = verifyTransferToken(token, { now: KEET_NOW })
  assert.equal(res.ok, true)
  assert.equal(res.keetVerified, true)
  assert.equal(res.keetId, linked.keetId)

  const buf = Buffer.from(token.keetProof, 'base64url')
  buf[buf.length - 1] ^= 1
  const tampered = { ...token, keetProof: buf.toString('base64url') }
  assert.equal(verifyTransferToken(tampered, { now: KEET_NOW }).ok, false)

  const plain = createTransferToken({ identity: id, now: KEET_NOW })
  assert.equal(plain.keetProof, undefined)
  assert.equal(plain.player.keetId, undefined)
  assert.equal(verifyTransferToken(plain, { now: KEET_NOW }).ok, true)
})

test('keet: player challenge proofs sign and verify over the identify message only', () => {
  const challenge = 'ab'.repeat(32)
  const linked = linkKeetMnemonic(createPlayerIdentity({ seed: 'aa'.repeat(32), name: 'Keet' }), ABANDON, { epoch: KEET_NOW })
  const keetProof = signPlayerChallengeKeet({ challenge, name: 'Keet', sourceGame: 'pear-snake', seed: 'aa'.repeat(32), keetDeviceProof: linked.keetDeviceProof })
  assert.deepEqual(verifyPlayerChallengeKeet({ challenge, name: 'Keet', sourceGame: 'pear-snake', keetProof }), {
    ok: true, keetId: linked.keetId, keetPublicKey: linked.keetPublicKey, devicePublicKey: linked.publicKey,
  })
  assert.deepEqual(verifyPlayerChallengeKeet({ challenge, name: 'Mallory', sourceGame: 'pear-snake', keetProof }), { ok: false })
  assert.deepEqual(verifyPlayerChallengeKeet({ challenge: 'cd'.repeat(32), name: 'Keet', sourceGame: 'pear-snake', keetProof }), { ok: false })
})

test('keet: parseKey32 accepts Buffer, 64-hex, and 52-char z32 across bootstrap, attest, and verify', () => {
  const dev1 = keyPairFromSeed('b1'.repeat(32))
  const dev2 = keyPairFromSeed('b2'.repeat(32))
  const dev1Z32 = encodeZ32(dev1.publicKey)
  const dev2Z32 = encodeZ32(dev2.publicKey)
  assert.equal(dev1Z32.length, 52)
  assert.deepEqual(parseKey32(dev1.publicKey), dev1.publicKey)
  assert.deepEqual(parseKey32(`  ${dev1.publicKeyHex}  `), dev1.publicKey)
  assert.deepEqual(parseKey32(`  ${dev1Z32}  `), dev1.publicKey)
  assert.throws(() => parseKey32('not-a-key'))
  assert.throws(() => parseKey32('l'.repeat(52))) // invalid z32 character
  assert.throws(() => parseKey32(Buffer.alloc(16)))

  const p1 = bootstrapKeetDevice({ mnemonic: ABANDON }, dev1Z32, { epoch: KEET_NOW })
  assert.equal(getKeetProofChainDepth(p1), 1)
  const v1 = verifyKeetProof(p1, null, { expectedDevice: dev1Z32 })
  assert.equal(v1.deviceHex, dev1.publicKeyHex)
  assert.equal(v1.chainLength, 1)

  const p2 = attestKeetDevice(dev2Z32, dev1, p1)
  assert.equal(getKeetProofChainDepth(p2), 2)
  assert.equal(getKeetProofChainDepth('garbage'), 0)
  const v2 = verifyKeetProof(p2, null, { expectedIdentity: v1.keetId, expectedDevice: dev2Z32 })
  assert.equal(v2.keetId, v1.keetId)
  assert.equal(v2.deviceHex, dev2.publicKeyHex)
  assert.equal(v2.chainLength, 2)
})

test('keet: attest request/response URIs and 3-hop delegation chain verify end-to-end', () => {
  const d1 = createPlayerIdentity({ seed: 'c1'.repeat(32), name: 'Mac' })
  const d2 = createPlayerIdentity({ seed: 'c2'.repeat(32), name: 'Snake' })
  const d3 = createPlayerIdentity({ seed: 'c3'.repeat(32), name: 'Phone' })

  const req = encodeAttestRequestUri({ publicKey: encodeZ32(Buffer.from(d2.publicKey, 'hex')), app: 'doomswarm' })
  assert.equal(req, `keet://attest?device=${d2.publicKey}&app=doomswarm&callback=doomswarm%3A%2F%2Fattest`)
  assert.throws(() => encodeAttestRequestUri({ publicKey: d2.publicKey, callback: 'https://evil.example/attest' }))
  assert.throws(() => encodeAttestRequestUri({ publicKey: d2.publicKey, app: 'BAD APP!' }))

  const hop1 = linkKeetMnemonic(d1, ABANDON, { epoch: KEET_NOW })
  assert.equal(hop1.keetChainDepth, 1)

  // Hop 2: Mac delegates to Snake via z32 key -> doomswarm://attest#...
  const del2 = delegateKeetDeviceProof(hop1, encodeZ32(Buffer.from(d2.publicKey, 'hex')), { scheme: 'doomswarm' })
  assert.equal(del2.chainDepth, 2)
  assert.equal(del2.keetId, hop1.keetId)
  assert.equal(del2.targetDeviceHex, d2.publicKey)
  assert.ok(del2.attestUri.startsWith('doomswarm://attest#'))

  // All 4 decodeAttestResponseUri formats round-trip cleanly.
  const decodedHash = decodeAttestResponseUri(del2.attestUri)
  assert.equal(decodedHash.scheme, 'doomswarm')
  assert.equal(decodedHash.proofBase64Url, del2.deviceProof)

  const envPayload = Buffer.from(JSON.stringify({ schema: ATTEST_SCHEMA, deviceProof: del2.deviceProof }), 'utf8').toString('base64url')
  const decodedEnv = decodeAttestResponseUri(`pearsnake://attest#${envPayload}`)
  assert.equal(decodedEnv.scheme, 'pearsnake')
  assert.equal(decodedEnv.proofBase64Url, del2.deviceProof)

  const decodedQuery = decodeAttestResponseUri(`doomswarm://attest?proof=${del2.deviceProof}`)
  assert.equal(decodedQuery.scheme, 'doomswarm')
  assert.equal(decodedQuery.proofBase64Url, del2.deviceProof)

  const decodedRaw = decodeAttestResponseUri(del2.deviceProof)
  assert.equal(decodedRaw.scheme, null)
  assert.equal(decodedRaw.proofBase64Url, del2.deviceProof)

  const decodedHex = decodeAttestResponseUri(Buffer.from(del2.deviceProof, 'base64url').toString('hex'))
  assert.equal(decodedHex.scheme, null)
  assert.equal(decodedHex.proofBase64Url, del2.deviceProof)

  // Invalid / hostile inputs are rejected.
  assert.equal(decodeAttestResponseUri('https://evil.example/attest#abc'), null)
  assert.equal(decodeAttestResponseUri(`doomswarm://attest#${del2.deviceProof}\x00`), null)
  assert.equal(decodeAttestResponseUri('doomswarm://attest#not-a-valid-proof'), null)
  assert.equal(decodeAttestResponseUri('x'.repeat(20_000)), null)
  assert.throws(() => encodeAttestResponseUri(del2.deviceProof, 'https'))

  // Link d2 via the attest URI, then delegate a 3rd hop to d3.
  const hop2 = linkKeetDeviceProof(d2, del2.attestUri)
  assert.equal(hop2.keetId, hop1.keetId)
  assert.equal(hop2.keetChainDepth, 2)
  assert.throws(() => linkKeetDeviceProof(d3, del2.attestUri))

  const del3 = delegateKeetDeviceProof(hop2, d3.publicKey, { scheme: 'pearsnake' })
  assert.equal(del3.chainDepth, 3)
  assert.ok(del3.attestUri.startsWith('pearsnake://attest#'))
  const hop3 = linkKeetDeviceProof(d3, del3.attestUri)
  assert.equal(hop3.keetId, hop1.keetId)
  assert.equal(hop3.keetChainDepth, 3)

  // 3-hop challenge and transfer proofs both verify under the original root keetId.
  const challenge = 'ef'.repeat(32)
  const chalProof = signPlayerChallengeKeet({
    challenge, name: hop3.name, sourceGame: 'pear-snake', seed: hop3.seed, keetDeviceProof: hop3.keetDeviceProof,
  })
  assert.deepEqual(verifyPlayerChallengeKeet({ challenge, name: hop3.name, sourceGame: 'pear-snake', keetProof: chalProof }), {
    ok: true, keetId: hop1.keetId, keetPublicKey: hop1.keetPublicKey, devicePublicKey: hop3.publicKey,
  })

  const token = createTransferToken({ identity: hop3, now: KEET_NOW })
  const vTok = verifyTransferToken(token, { now: KEET_NOW })
  assert.equal(vTok.ok, true)
  assert.equal(vTok.keetVerified, true)
  assert.equal(vTok.keetId, hop1.keetId)
})

test('keet: scripts/keet-attest.mjs CLI bootstraps, delegates, and verifies multi-hop proofs', () => {
  const cli = path.resolve('scripts/keet-attest.mjs')
  const d1 = createPlayerIdentity({ seed: 'd1'.repeat(32), name: 'Host' })
  const d2 = createPlayerIdentity({ seed: 'd2'.repeat(32), name: 'Guest' })

  const bootOut = JSON.parse(execFileSync(process.execPath, [
    cli, '--bootstrap', '--device', encodeZ32(Buffer.from(d1.publicKey, 'hex')), '--generate-test',
  ], { encoding: 'utf8' }))
  assert.equal(bootOut.disposable, true)
  assert.equal(bootOut.chainDepth, 1)
  assert.equal(bootOut.deviceHex, d1.publicKey)
  assert.ok(bootOut.attestUri.startsWith('doomswarm://attest#'))

  const v1 = JSON.parse(execFileSync(process.execPath, [
    cli, '--verify', bootOut.attestUri, '--device', d1.publicKey,
  ], { encoding: 'utf8' }))
  assert.equal(v1.ok, true)
  assert.equal(v1.keetId, bootOut.keetId)
  assert.equal(v1.chainDepth, 1)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doomswarm-attest-cli-'))
  try {
    const parentFile = path.join(tmpDir, 'identity.json')
    const linked = linkKeetDeviceProof(d1, bootOut.attestUri)
    fs.writeFileSync(parentFile, JSON.stringify(linked), { mode: 0o600 })

    const delOut = JSON.parse(execFileSync(process.execPath, [
      cli, '--delegate', '--parent-profile', parentFile, '--device', d2.publicKey, '--scheme', 'pearsnake',
    ], { encoding: 'utf8' }))
    assert.equal(delOut.keetId, bootOut.keetId)
    assert.equal(delOut.chainDepth, 2)
    assert.equal(delOut.deviceHex, d2.publicKey)
    assert.ok(delOut.attestUri.startsWith('pearsnake://attest#'))
    assert.equal(JSON.stringify(delOut).includes(d1.seed), false)

    const v2 = JSON.parse(execFileSync(process.execPath, [
      cli, '--verify', delOut.attestUri, '--device', encodeZ32(Buffer.from(d2.publicKey, 'hex')),
    ], { encoding: 'utf8' }))
    assert.equal(v2.ok, true)
    assert.equal(v2.keetId, bootOut.keetId)
    assert.equal(v2.chainDepth, 2)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  assert.throws(() => execFileSync(process.execPath, [cli, '--verify', 'doomswarm://attest#bogus'], { stdio: 'pipe' }))
})
