// Zero-dependency Ed25519 swarm authorization & identity module.
// Seed-compatible with HyperDHT's DHT.keyPair(seed) (RFC 8032 Ed25519).
import { createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto'
import { roleAllowed } from './tiles.mjs'

// DER prefixes for raw 32-byte Ed25519 keys (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const HEX64 = /^[0-9a-f]{64}$/i
const HEX128 = /^[0-9a-f]{128}$/i
const DOMAIN_GRANT = 'doom-swarm-grant/v1\n'
const DOMAIN_CHALLENGE = 'doom-swarm-auth/v1\n'
export const GRANT_KINDS = Object.freeze(['worker', 'gateway', 'swarm', 'client'])
export const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

function toBuf32(input, label) {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength === 32) return Buffer.from(input)
    if (input.byteLength === 64) return Buffer.from(input.subarray(0, 32)) // sodium secretKey starts with 32-byte seed
    throw new RangeError(`${label} must be 32 bytes`)
  }
  if (typeof input === 'string' && HEX64.test(input)) return Buffer.from(input, 'hex')
  throw new TypeError(`${label} must be a 32-byte Buffer or 64-hex string`)
}

export function generateSeed() {
  return randomBytes(32)
}

export function keyPairFromSeed(seedInput) {
  const seed = seedInput ? toBuf32(seedInput, 'seed') : generateSeed()
  const privKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' })
  const spki = createPublicKey(privKey).export({ format: 'der', type: 'spki' })
  const publicKey = Buffer.from(spki.subarray(SPKI_PREFIX.length))
  // HyperDHT / sodium layout: secretKey is [32-byte seed || 32-byte publicKey].
  const secretKey = Buffer.concat([seed, publicKey])
  return {
    seed,
    publicKey,
    secretKey,
    seedHex: seed.toString('hex'),
    publicKeyHex: publicKey.toString('hex'),
  }
}

export function signBytes(message, seedOrSecretKey) {
  const seed = toBuf32(seedOrSecretKey, 'secretKey')
  const privKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' })
  return cryptoSign(null, Buffer.isBuffer(message) ? message : Buffer.from(message), privKey)
}

export function verifyBytes(message, signature, publicKeyInput) {
  try {
    const pub = toBuf32(publicKeyInput, 'publicKey')
    const sig = typeof signature === 'string'
      ? (HEX128.test(signature) ? Buffer.from(signature, 'hex') : null)
      : (signature instanceof Uint8Array && signature.byteLength === 64 ? Buffer.from(signature) : null)
    if (!sig) return false
    const pubKey = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: 'der', type: 'spki' })
    return cryptoVerify(null, Buffer.isBuffer(message) ? message : Buffer.from(message), pubKey, sig)
  } catch {
    return false
  }
}

// Deterministic canonical JSON for signing (sorted keys recursively).
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',') + '}'
}

export function createSwarmRoot(seedInput) {
  const kp = keyPairFromSeed(seedInput)
  return {
    v: 1,
    swarmId: kp.publicKeyHex,
    seed: kp.seedHex,
    publicKey: kp.publicKeyHex,
  }
}

function grantPayload(grant) {
  const { sig: _sig, ...body } = grant
  return Buffer.from(DOMAIN_GRANT + canonicalJson(body), 'utf8')
}

export function issueGrant(root, {
  subject = '*',
  kind = 'worker',
  roles = ['*'],
  maxSlots = 8,
  label = '',
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now(),
} = {}) {
  if (!root?.seed) throw new TypeError('root key with seed is required')
  if (!GRANT_KINDS.includes(kind)) throw new TypeError(`invalid grant kind: ${kind}`)
  if (subject !== '*' && !(typeof subject === 'string' && HEX64.test(subject))) {
    throw new TypeError('subject must be "*" or a 64-hex public key')
  }
  const kp = keyPairFromSeed(root.seed)
  const swarmId = kp.publicKeyHex
  if (root.swarmId && root.swarmId.toLowerCase() !== swarmId) {
    throw new Error('root.swarmId does not match root.seed')
  }
  const normalizedSubject = subject === '*' ? '*' : subject.toLowerCase()
  const body = {
    v: 1,
    swarmId,
    subject: normalizedSubject,
    kind,
    roles: roles === null ? null : (Array.isArray(roles) ? [...roles] : [String(roles)]),
    maxSlots: Number.isInteger(maxSlots) && maxSlots > 0 ? maxSlots : 8,
    label: typeof label === 'string' ? label.slice(0, 80) : '',
    issuedAt: Math.trunc(now),
    expiresAt: Math.trunc(now + ttlMs),
  }
  const sig = signBytes(grantPayload(body), kp.seed).toString('hex')
  return { ...body, sig }
}

export function verifyGrant(grant, expectedSwarmId, {
  now = Date.now(),
  expectedKind = null,
  expectedSubject = null,
  requestedRole = null,
} = {}) {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    return { ok: false, reason: 'malformed grant' }
  }
  if (grant.v !== 1) return { ok: false, reason: 'unsupported grant version' }
  if (typeof grant.swarmId !== 'string' || !HEX64.test(grant.swarmId)) {
    return { ok: false, reason: 'invalid swarmId' }
  }
  if (expectedSwarmId && grant.swarmId.toLowerCase() !== expectedSwarmId.toLowerCase()) {
    return { ok: false, reason: 'wrong swarm' }
  }
  if (!GRANT_KINDS.includes(grant.kind)) return { ok: false, reason: 'unknown grant kind' }
  if (expectedKind) {
    const allowedKinds = Array.isArray(expectedKind) ? expectedKind : [expectedKind]
    // A 'swarm' grant can also act as gateway or worker.
    const matches = allowedKinds.includes(grant.kind) ||
      (grant.kind === 'swarm' && (allowedKinds.includes('gateway') || allowedKinds.includes('worker')))
    if (!matches) return { ok: false, reason: `grant kind ${grant.kind} not permitted` }
  }
  if (grant.subject !== '*' && !(typeof grant.subject === 'string' && HEX64.test(grant.subject))) {
    return { ok: false, reason: 'invalid subject' }
  }
  if (expectedSubject) {
    if (grant.subject !== '*' && grant.subject.toLowerCase() !== expectedSubject.toLowerCase()) {
      return { ok: false, reason: 'grant subject does not match peer identity' }
    }
  }
  if (typeof grant.expiresAt !== 'number' || !Number.isFinite(grant.expiresAt) || now > grant.expiresAt) {
    return { ok: false, reason: 'grant expired' }
  }
  if (typeof grant.issuedAt !== 'number' || !Number.isFinite(grant.issuedAt) || grant.issuedAt > now + 60_000) {
    return { ok: false, reason: 'grant issued in the future' }
  }
  if (typeof grant.sig !== 'string' || !HEX128.test(grant.sig)) {
    return { ok: false, reason: 'missing or malformed signature' }
  }
  if (!verifyBytes(grantPayload(grant), grant.sig, grant.swarmId)) {
    return { ok: false, reason: 'invalid grant signature' }
  }
  if (requestedRole && !roleAllowed(grant.roles, requestedRole)) {
    return { ok: false, reason: `role ${requestedRole} not allowed by grant` }
  }
  return { ok: true, grant }
}

// Bind a peer's grant to a live session handshakeHash or fresh random nonce.
export function signChallenge(contextBuf, seedOrSecretKey) {
  const payload = Buffer.concat([Buffer.from(DOMAIN_CHALLENGE, 'utf8'), Buffer.from(contextBuf)])
  return signBytes(payload, seedOrSecretKey)
}

export function verifyChallenge(contextBuf, sigBuf, publicKey) {
  const payload = Buffer.concat([Buffer.from(DOMAIN_CHALLENGE, 'utf8'), Buffer.from(contextBuf)])
  return verifyBytes(payload, sigBuf, publicKey)
}

export function encodeToken(grant) {
  return Buffer.from(JSON.stringify(grant), 'utf8').toString('base64url')
}

export function decodeToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 4096) return null
  try {
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

export function createNodeBundle({
  root,
  nodeId,
  kind = 'worker',
  roles = ['*'],
  maxSlots = 4,
  bootstrap = 'public',
  coordinatorKey = null,
  directEndpoints = [],
  label = '',
  ttlMs = DEFAULT_TTL_MS,
  seed = null,
} = {}) {
  const kp = keyPairFromSeed(seed)
  const grant = issueGrant(root, {
    subject: kp.publicKeyHex,
    kind,
    roles,
    maxSlots,
    label: label || nodeId || kp.publicKeyHex.slice(0, 12),
    ttlMs,
  })
  return {
    schema: 'doom-node-keys/1',
    nodeId: nodeId || `node-${kp.publicKeyHex.slice(0, 8)}`,
    swarmId: grant.swarmId,
    kind,
    bootstrap,
    seed: kp.seedHex,
    publicKey: kp.publicKeyHex,
    grant,
    coordinatorKey: coordinatorKey ?? null,
    directEndpoints: Array.isArray(directEndpoints) ? [...directEndpoints] : [],
  }
}
