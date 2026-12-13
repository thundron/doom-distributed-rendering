// Keet-compatible identity (keet-identity-key@3.2.0 protocol, v1 proof chain).
// Zero external dependencies: pure Node 22 ESM using node:crypto plus ./auth.mjs.
//
// - blake2b256: pure-JS RFC 7693 unkeyed BLAKE2b-256 (BigInt 64-bit math).
// - z32: z-base-32 (Holepunch alphabet) for 32-byte public keys -> 52 chars.
// - SLIP-10/SLIP-48 Ed25519 derivation from a BIP-39 seed (hardened steps only).
// - Compact-encoding ProofEncoding v1 wire format; verification walks the whole chain.
//
// Secrets (mnemonic, BIP-39 seed, derived seeds) are never returned by the APIs below except
// the explicit keyPair helpers; callers are responsible for not persisting them.
import { createHmac, pbkdf2Sync } from 'node:crypto'
import { keyPairFromSeed, signBytes, verifyBytes } from './auth.mjs'

// ---------------------------------------------------------------------------
// BLAKE2b-256 (RFC 7693)
// ---------------------------------------------------------------------------
const M64 = (1n << 64n) - 1n
const IV = Object.freeze([
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
])
const SIGMA = Object.freeze([
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
])

function rotr64(x, n) {
  return ((x >> n) | (x << (64n - n))) & M64
}

function mixG(v, a, b, c, d, x, y) {
  v[a] = (v[a] + v[b] + x) & M64
  v[d] = rotr64(v[d] ^ v[a], 32n)
  v[c] = (v[c] + v[d]) & M64
  v[b] = rotr64(v[b] ^ v[c], 24n)
  v[a] = (v[a] + v[b] + y) & M64
  v[d] = rotr64(v[d] ^ v[a], 16n)
  v[c] = (v[c] + v[d]) & M64
  v[b] = rotr64(v[b] ^ v[c], 63n)
}

function blakeCompress(h, block, t, last) {
  const m = new Array(16)
  for (let i = 0; i < 16; i++) m[i] = block.readBigUInt64LE(i * 8)
  const v = [...h, ...IV]
  v[12] ^= BigInt(t) & M64
  // High 64 bits of the 128-bit counter are always zero for our inputs.
  if (last) v[14] = (~v[14]) & M64
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10]
    mixG(v, 0, 4, 8, 12, m[s[0]], m[s[1]])
    mixG(v, 1, 5, 9, 13, m[s[2]], m[s[3]])
    mixG(v, 2, 6, 10, 14, m[s[4]], m[s[5]])
    mixG(v, 3, 7, 11, 15, m[s[6]], m[s[7]])
    mixG(v, 0, 5, 10, 15, m[s[8]], m[s[9]])
    mixG(v, 1, 6, 11, 12, m[s[10]], m[s[11]])
    mixG(v, 2, 7, 8, 13, m[s[12]], m[s[13]])
    mixG(v, 3, 4, 9, 14, m[s[14]], m[s[15]])
  }
  for (let i = 0; i < 8; i++) h[i] = h[i] ^ v[i] ^ v[i + 8]
}

// Unkeyed BLAKE2b with 32-byte output. Equivalent to sodium.crypto_generichash(32, data).
export function blake2b256(data) {
  const buf = Buffer.from(data)
  const h = IV.slice()
  h[0] ^= 0x01010020n // digest length 32, key length 0, fanout 1, depth 1
  const len = buf.length
  if (len === 0) {
    blakeCompress(h, Buffer.alloc(128), 0, true)
  } else {
    let offset = 0
    while (len - offset > 128) {
      blakeCompress(h, buf.subarray(offset, offset + 128), offset + 128, false)
      offset += 128
    }
    const block = Buffer.alloc(128)
    buf.copy(block, 0, offset)
    blakeCompress(h, block, len, true)
  }
  const out = Buffer.alloc(32)
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(h[i], i * 8)
  return out
}

// ---------------------------------------------------------------------------
// z-base-32 (Holepunch alphabet)
// ---------------------------------------------------------------------------
const Z32 = 'ybndrfg8ejkmcpqxot1uwisza345h769'

export function encodeZ32(buf) {
  const bytes = Buffer.from(buf)
  let out = ''
  let bits = 0
  let acc = 0
  for (const byte of bytes) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += Z32[(acc >> (bits - 5)) & 31]
      bits -= 5
    }
    acc &= (1 << bits) - 1
  }
  if (bits > 0) out += Z32[(acc << (5 - bits)) & 31]
  return out
}

export function decodeZ32(str) {
  if (typeof str !== 'string') throw new TypeError('z32 input must be a string')
  const out = []
  let bits = 0
  let acc = 0
  for (const ch of str) {
    const v = Z32.indexOf(ch)
    if (v < 0) throw new TypeError('invalid z32 character')
    acc = (acc << 5) | v
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((acc >> bits) & 0xff)
      acc &= (1 << bits) - 1
    }
  }
  return Buffer.from(out)
}

// ---------------------------------------------------------------------------
// BIP-39 seed + SLIP-10/SLIP-48 Ed25519 derivation
// ---------------------------------------------------------------------------
export function deriveKeetSeed(mnemonic) {
  return pbkdf2Sync(
    String(mnemonic).trim().replace(/\s+/g, ' ').normalize('NFKD'),
    'mnemonic',
    2048,
    64,
    'sha512',
  )
}

// SLIP-10 Ed25519: master = HMAC-SHA512("ed25519 seed", seed); hardened child steps only.
// Returns the final 32-byte private key (caller must zero it).
function slip10Ed25519Key(seed64, path) {
  const I = createHmac('sha512', Buffer.from('ed25519 seed', 'utf8')).update(seed64).digest()
  let key = Buffer.from(I.subarray(0, 32))
  let chain = Buffer.from(I.subarray(32))
  I.fill(0)
  for (const step of path) {
    const index = Buffer.alloc(4)
    index.writeUInt32BE((step | 0x80000000) >>> 0)
    const data = Buffer.concat([Buffer.from([0x00]), key, index])
    const J = createHmac('sha512', chain).update(data).digest()
    key.fill(0)
    chain.fill(0)
    data.fill(0)
    key = Buffer.from(J.subarray(0, 32))
    chain = Buffer.from(J.subarray(32))
    J.fill(0)
  }
  chain.fill(0)
  return key
}

// Resolves the 64-byte BIP-39 seed from either a mnemonic or a caller-supplied seed.
// `owned` is true when the seed was derived here and must be zeroed by the caller.
function resolveSeed({ mnemonic, seed }) {
  if (seed != null) return { s64: seed, owned: false }
  if (mnemonic == null) throw new TypeError('mnemonic or seed is required')
  return { s64: deriveKeetSeed(mnemonic), owned: true }
}

function keetKeyPairAt(input, path) {
  const { s64, owned } = resolveSeed(input)
  try {
    const k = slip10Ed25519Key(s64, path)
    try {
      const kp = keyPairFromSeed(k)
      return { ...kp, keetId: encodeZ32(kp.publicKey) }
    } finally {
      k.fill(0)
    }
  } finally {
    if (owned) s64.fill(0)
  }
}

const IDENTITY_PATH = Object.freeze([48, 5338, 0, 0, 0])
const DISCOVERY_PATH = Object.freeze([48, 5338, 0, 0, 1])

export function deriveKeetIdentityKeyPair({ mnemonic, seed } = {}) {
  return keetKeyPairAt({ mnemonic, seed }, IDENTITY_PATH)
}

export function deriveKeetDiscoveryKeyPair({ mnemonic, seed } = {}) {
  return keetKeyPairAt({ mnemonic, seed }, DISCOVERY_PATH)
}

// ---------------------------------------------------------------------------
// Compact-encoding helpers (keet-identity-key/lib/encoding.js)
// ---------------------------------------------------------------------------
const MAX_CHAIN = 64

function uintBytes(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('uint must be a non-negative safe integer')
  if (n < 0xfd) return Buffer.from([n])
  if (n <= 0xffff) {
    const b = Buffer.alloc(3)
    b[0] = 0xfd
    b.writeUInt16LE(n, 1)
    return b
  }
  if (n <= 0xffffffff) {
    const b = Buffer.alloc(5)
    b[0] = 0xfe
    b.writeUInt32LE(n, 1)
    return b
  }
  const b = Buffer.alloc(9)
  b[0] = 0xff
  b.writeBigUInt64LE(BigInt(n), 1)
  return b
}

function uint64Bytes(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}

function epochBytes(epochMs) {
  return uint64Bytes(Math.floor(Number(epochMs) / 1000))
}

class Reader {
  constructor(buf) {
    this.buf = buf
    this.off = 0
  }

  take(n) {
    if (this.off + n > this.buf.length) throw new RangeError('truncated keet proof')
    const out = this.buf.subarray(this.off, this.off + n)
    this.off += n
    return out
  }

  uint() {
    const first = this.take(1)[0]
    if (first < 0xfd) return first
    if (first === 0xfd) return this.take(2).readUInt16LE(0)
    if (first === 0xfe) return this.take(4).readUInt32LE(0)
    const v = this.take(8).readBigUInt64LE(0)
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('uint out of range')
    return Number(v)
  }

  uint64() {
    const v = this.take(8).readBigUInt64LE(0)
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('uint64 out of range')
    return Number(v)
  }

  fixed(n) {
    return Buffer.from(this.take(n))
  }

  epoch() {
    return this.uint64() * 1000
  }
}

function attestedDeviceBytes(epochMs, identity, device) {
  return Buffer.concat([Buffer.from([0]), epochBytes(epochMs), identity, device])
}

function attestedDataBytes(epochMs, identity, dataHash) {
  return Buffer.concat([Buffer.from([1]), epochBytes(epochMs), identity, dataHash])
}

function encodeProof(proof) {
  const parts = [
    uintBytes(1),
    epochBytes(proof.epoch),
    proof.identityPublicKey,
    uintBytes(proof.chain.length),
  ]
  for (const link of proof.chain) parts.push(link.publicKey, link.signature)
  if (proof.data) {
    parts.push(uintBytes(1), proof.data.signature)
  } else {
    parts.push(uintBytes(0))
  }
  return Buffer.concat(parts)
}

export function decodeKeetProof(buf) {
  const r = new Reader(Buffer.from(buf))
  const version = r.uint()
  const epoch = r.epoch()
  const identityPublicKey = r.fixed(32)
  const chainLength = r.uint()
  if (chainLength > MAX_CHAIN) throw new RangeError('keet proof chain too long')
  const chain = []
  for (let i = 0; i < chainLength; i++) {
    chain.push({ publicKey: r.fixed(32), signature: r.fixed(64) })
  }
  const flags = r.uint()
  let data = null
  if (flags === 1) data = { signature: r.fixed(64) }
  else if (flags !== 0) throw new RangeError('invalid keet proof flags')
  if (r.off !== r.buf.length) throw new RangeError('trailing bytes in keet proof')
  return { version, epoch, identityPublicKey, chain, data }
}

// ---------------------------------------------------------------------------
// Input normalization
// ---------------------------------------------------------------------------
const HEX_RE = /^(?:[0-9a-f]{2})+$/i
const B64URL_RE = /^[A-Za-z0-9_-]+$/
const Z32_RE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/
const CONTROL_RE = /[\x00-\x1f\x7f]/

// Normalizes a 32-byte public key from a Buffer/Uint8Array, a 64-char hex string, or a 52-char z32 string.
// Strings are trimmed first. Anything else (wrong length, non-z32 characters) throws.
export function parseKey32(input, label = 'key') {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength !== 32) throw new RangeError(`${label} must be 32 bytes`)
    return Buffer.from(input)
  }
  if (typeof input === 'string') {
    const s = input.trim()
    if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex')
    if (Z32_RE.test(s)) {
      const buf = decodeZ32(s)
      if (buf.length === 32) return buf
    }
  }
  throw new TypeError(`${label} must be a 32-byte Buffer, 64-hex, or 52-char z32 string`)
}

// Strict proof decoder: accepts Buffer/Uint8Array, hex, or base64url. Outer whitespace is trimmed;
// control characters and any other non-alphabet characters are rejected.
export function decodeKeetProofInput(input) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) return Buffer.from(input)
  if (typeof input !== 'string') throw new TypeError('keet proof must be a Buffer or string')
  const s = input.trim()
  if (!s || CONTROL_RE.test(s)) throw new TypeError('keet proof must be non-empty printable text')
  if (HEX_RE.test(s)) return Buffer.from(s, 'hex')
  if (!B64URL_RE.test(s)) throw new TypeError('keet proof must be hex or base64url')
  return Buffer.from(s, 'base64url')
}

// ---------------------------------------------------------------------------
// Protocol operations
// ---------------------------------------------------------------------------
// Bootstraps a device key under the identity: identity signs AttestedDevice(epoch, identity, device).
// Returns the encoded v1 ProofEncoding Buffer.
export function bootstrapKeetDevice({ mnemonic, seed, identityKeyPair } = {}, devicePublicKey, { epoch = Date.now() } = {}) {
  const device = parseKey32(devicePublicKey, 'devicePublicKey')
  const epochMs = Math.floor(Number(epoch))
  // Caller-supplied identityKeyPair is never zeroed; keys derived here are zeroed before returning.
  let kp = identityKeyPair
  let ownKp = false
  if (!kp) {
    kp = deriveKeetIdentityKeyPair({ mnemonic, seed })
    ownKp = true
  }
  try {
    const sig = signBytes(attestedDeviceBytes(epochMs, kp.publicKey, device), kp.seed)
    return encodeProof({
      epoch: epochMs,
      identityPublicKey: Buffer.from(kp.publicKey),
      chain: [{ publicKey: device, signature: sig }],
      data: null,
    })
  } finally {
    if (ownKp) {
      kp.seed.fill(0)
      kp.secretKey.fill(0)
    }
  }
}

// Extends the chain: the current last device key signs AttestedDevice for the new device.
export function attestKeetDevice(devicePublicKey, parentKeyPair, parentProof) {
  const device = parseKey32(devicePublicKey, 'devicePublicKey')
  const buf = decodeKeetProofInput(parentProof)
  if (!verifyKeetProof(buf)) throw new Error('parent keet proof is invalid')
  const proof = decodeKeetProof(buf)
  const last = proof.chain.length ? proof.chain[proof.chain.length - 1].publicKey : proof.identityPublicKey
  if (!parentKeyPair?.publicKey || !Buffer.from(parentKeyPair.publicKey).equals(last)) {
    throw new Error('parent key pair is not the current device of this proof')
  }
  const sig = signBytes(attestedDeviceBytes(proof.epoch, proof.identityPublicKey, device), parentKeyPair.secretKey ?? parentKeyPair.seed)
  return encodeProof({ ...proof, chain: [...proof.chain, { publicKey: device, signature: sig }] })
}

// Signs AttestedData with the device key and attaches it to the (decoded) proof object.
export function attestKeetData(attestedData, keyPair, proof = null) {
  const p = Buffer.isBuffer(proof) || proof instanceof Uint8Array ? decodeKeetProof(proof) : proof
  if (!p || typeof p !== 'object') throw new TypeError('proof is required')
  if (!p.chain.length) throw new Error('proof has no device chain')
  const device = p.chain[p.chain.length - 1].publicKey
  if (!keyPair?.publicKey || !Buffer.from(keyPair.publicKey).equals(device)) {
    throw new Error('signing key pair is not the current device of this proof')
  }
  const msg = attestedDataBytes(p.epoch, p.identityPublicKey, blake2b256(attestedData))
  const signature = signBytes(msg, keyPair.secretKey ?? keyPair.seed)
  p.data = { signature }
  return encodeProof(p)
}

export function verifyKeetProof(proofBuf, attestedData = null, { expectedIdentity = null, expectedDevice = null } = {}) {
  try {
    const proof = decodeKeetProof(decodeKeetProofInput(proofBuf))
    if (proof.version !== 1) return null
    if (proof.chain.length === 0) return null
    let prev = proof.identityPublicKey
    for (const link of proof.chain) {
      if (!verifyBytes(attestedDeviceBytes(proof.epoch, proof.identityPublicKey, link.publicKey), link.signature, prev)) {
        return null
      }
      prev = link.publicKey
    }
    const device = prev
    if (attestedData != null) {
      if (!proof.data) return null
      const msg = attestedDataBytes(proof.epoch, proof.identityPublicKey, blake2b256(attestedData))
      if (!verifyBytes(msg, proof.data.signature, device)) return null
    }
    if (expectedIdentity != null && !proof.identityPublicKey.equals(parseKey32(expectedIdentity, 'expectedIdentity'))) return null
    if (expectedDevice != null && !device.equals(parseKey32(expectedDevice, 'expectedDevice'))) return null
    return {
      epoch: proof.epoch,
      identityPublicKey: proof.identityPublicKey,
      identityHex: proof.identityPublicKey.toString('hex'),
      keetId: encodeZ32(proof.identityPublicKey),
      devicePublicKey: device,
      deviceHex: device.toString('hex'),
      chainLength: proof.chain.length,
    }
  } catch {
    return null
  }
}

// Number of device links in a verified proof (1 = direct bootstrap, 2+ = delegated). Returns 0 when invalid.
export function getKeetProofChainDepth(proofBufOrStr) {
  const res = verifyKeetProof(proofBufOrStr)
  return res ? res.chainLength : 0
}
