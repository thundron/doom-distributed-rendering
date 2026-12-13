// Portable Ed25519 player identity + signed game-transfer tokens (DoomSwarm <-> pear-snake crossover).
// Zero external dependencies: node:crypto via ./auth.mjs. Private seeds never leave the identity object
// and are never included in transfer tokens or URIs.
//
// Optional Keet linkage (keet-identity-key v1 proof chain, see ./keet-identity.mjs): a player may carry
// keetId / keetPublicKey / keetDeviceProof. Keet mnemonics and Keet master seeds are only ever held in
// memory during linking and are zeroed immediately; they are never stored on the identity or in tokens.
import { canonicalJson, keyPairFromSeed, signBytes, verifyBytes } from './auth.mjs'
import {
  attestKeetData,
  attestKeetDevice,
  bootstrapKeetDevice,
  decodeKeetProof,
  decodeKeetProofInput,
  deriveKeetIdentityKeyPair,
  deriveKeetSeed,
  encodeZ32,
  parseKey32,
  verifyKeetProof,
} from './keet-identity.mjs'

export const IDENTITY_SCHEMA = 'pear-player-identity/1'
export const TRANSFER_SCHEMA = 'pear-game-transfer/1'
export const DOMAIN_PLAYER_ID = 'doom-player-id/v1\n'
export const DOMAIN_TRANSFER = 'pear-game-transfer/v1\n'
export const ATTEST_SCHEMA = 'pear-device-attest/1'

const GAME_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/
const HEX64 = /^[0-9a-f]{64}$/i
const HEX128 = /^[0-9a-f]{128}$/i
const MAX_NAME = 24
const MAX_TRANSFER_URI = 16 * 1024
const TRANSFER_SCHEMES = Object.freeze(['pearsnake', 'doomswarm'])
export const ATTEST_SCHEMES = Object.freeze(['doomswarm', 'pearsnake'])
const ATTEST_CALLBACK_RE = /^(?:doomswarm|pearsnake):\/\/attest(?:[/?#][\x21-\x7e]*)?$/
const ATTEST_HASH_RE = /^([a-z]+):\/\/attest#([A-Za-z0-9_-]+)$/
const ATTEST_QUERY_RE = /^([a-z]+):\/\/attest\?proof=([A-Za-z0-9_-]+)$/
const HEX_PAYLOAD_RE = /^(?:[0-9a-f]{2})+$/i
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const FUTURE_SKEW_MS = 60_000

// Removes ASCII control characters (whitespace-like controls become spaces), collapses runs of
// whitespace, trims, and caps the result at 24 code points. Returns `fallback` when nothing is left.
export function sanitizePlayerName(raw, fallback = 'Player') {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, (ch) => (/[\t\n\r\x0b\x0c]/.test(ch) ? ' ' : ''))
    .replace(/\s+/g, ' ')
    .trim()
  const name = [...cleaned].slice(0, MAX_NAME).join('').trim()
  return name || fallback
}

// Lowercase slug for game identifiers (e.g. "pear-snake"). Returns null when invalid.
export function sanitizeGameId(raw) {
  if (typeof raw !== 'string') return null
  const id = raw.trim().toLowerCase()
  return GAME_ID_RE.test(id) ? id : null
}

export function createPlayerIdentity({ name, seed } = {}) {
  const kp = keyPairFromSeed(seed)
  return {
    schema: IDENTITY_SCHEMA,
    name: sanitizePlayerName(name, `Player-${kp.publicKeyHex.slice(0, 4)}`),
    publicKey: kp.publicKeyHex,
    shortId: kp.publicKeyHex.slice(0, 8),
    seed: kp.seedHex,
    keetId: null,
    keetPublicKey: null,
    keetDeviceProof: null,
  }
}

function challengeMessage({ challenge, name, sourceGame = null }) {
  return Buffer.from(DOMAIN_PLAYER_ID + canonicalJson({ challenge, name, sourceGame: sourceGame ?? null }), 'utf8')
}

export function signPlayerChallenge({ challenge, name, sourceGame = null, seed }) {
  return signBytes(challengeMessage({ challenge, name, sourceGame }), seed).toString('hex')
}

export function verifyPlayerChallenge({ challenge, name, sourceGame = null, publicKey, sig }) {
  if (typeof publicKey !== 'string' || !HEX64.test(publicKey)) return false
  if (typeof sig !== 'string' || !HEX128.test(sig)) return false
  return verifyBytes(challengeMessage({ challenge, name, sourceGame }), sig, publicKey)
}

// Links a Keet identity derived from a BIP-39 mnemonic to this player's device key.
// The mnemonic and all derived secret material are zeroed before returning; only public data persists.
export function linkKeetMnemonic(identity, mnemonic, { epoch } = {}) {
  if (!identity?.publicKey) throw new TypeError('identity with publicKey is required')
  const seed = deriveKeetSeed(mnemonic)
  const kp = deriveKeetIdentityKeyPair({ seed })
  try {
    const keetPublicKey = Buffer.from(kp.publicKey).toString('hex')
    const keetId = kp.keetId
    const proofBuf = bootstrapKeetDevice({ identityKeyPair: kp }, identity.publicKey, { epoch })
    return {
      ...identity,
      keetPublicKey,
      keetId,
      keetDeviceProof: proofBuf.toString('base64url'),
      keetChainDepth: 1,
    }
  } finally {
    seed.fill(0)
    kp.seed.fill(0)
    kp.secretKey.fill(0)
  }
}

// Canonical attest request URI for a device key (keet://attest?device=...&app=...&callback=...).
export function encodeAttestRequestUri({ publicKey, app = 'doomswarm', callback = 'doomswarm://attest' } = {}) {
  const device = parseKey32(publicKey, 'publicKey').toString('hex')
  const appId = sanitizeGameId(app)
  if (!appId) throw new TypeError('invalid app id')
  if (typeof callback !== 'string' || callback.length > 512 || !ATTEST_CALLBACK_RE.test(callback)) {
    throw new TypeError('callback must start with doomswarm://attest or pearsnake://attest')
  }
  return `keet://attest?${new URLSearchParams({ device, app: appId, callback }).toString()}`
}

// Attest response URI carrying a verified proof: <scheme>://attest#<base64url-proof>.
export function encodeAttestResponseUri(proof, scheme = 'doomswarm') {
  if (!ATTEST_SCHEMES.includes(scheme)) throw new TypeError(`unsupported attest scheme: ${scheme}`)
  const buf = decodeKeetProofInput(proof)
  if (!verifyKeetProof(buf)) throw new TypeError('keet device proof is invalid')
  return `${scheme}://attest#${buf.toString('base64url')}`
}

// Hash payload may be a raw proof or a JSON envelope { schema, deviceProof }. Returns the proof text or null.
function attestEnvelopeProof(payload) {
  if (HEX_PAYLOAD_RE.test(payload)) return payload
  const text = Buffer.from(payload, 'base64url').toString('utf8')
  if (!text.startsWith('{')) return payload
  const env = JSON.parse(text)
  if (!env || env.schema !== ATTEST_SCHEMA || typeof env.deviceProof !== 'string') return null
  return env.deviceProof
}

// Parses an attest response in any supported form and returns { proof, proofBase64Url, scheme } or null.
// scheme is null for bare proof strings. Every form is verified with verifyKeetProof.
export function decodeAttestResponseUri(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_TRANSFER_URI) return null
  const text = raw.trim()
  if (!text || CONTROL_CHARS_RE.test(text)) return null
  try {
    const hashForm = ATTEST_HASH_RE.exec(text)
    const m = hashForm ?? ATTEST_QUERY_RE.exec(text)
    let scheme = null
    let proofInput
    if (m) {
      if (!ATTEST_SCHEMES.includes(m[1])) return null
      scheme = m[1]
      proofInput = hashForm ? attestEnvelopeProof(m[2]) : m[2]
    } else if (/^[A-Za-z0-9_-]+$/.test(text)) {
      proofInput = text
    } else {
      return null
    }
    if (proofInput == null) return null
    const buf = decodeKeetProofInput(proofInput)
    if (!verifyKeetProof(buf)) return null
    return { proof: buf, proofBase64Url: buf.toString('base64url'), scheme }
  } catch {
    return null
  }
}

// Attaches a Keet device proof for this identity. Accepts a proof Buffer/Uint8Array, a raw base64url/hex
// proof string, or an attest response URI (doomswarm://attest#..., pearsnake://attest?proof=...).
export function linkKeetDeviceProof(identity, proofOrAttestUri) {
  if (!identity?.publicKey) throw new TypeError('identity with publicKey is required')
  const buf = typeof proofOrAttestUri === 'string'
    ? decodeAttestResponseUri(proofOrAttestUri)?.proof
    : decodeKeetProofInput(proofOrAttestUri)
  const res = buf && verifyKeetProof(buf, null, { expectedDevice: identity.publicKey })
  if (!res) throw new TypeError('keet device proof is invalid or not issued for this identity')
  return {
    ...identity,
    keetPublicKey: res.identityHex,
    keetId: res.keetId,
    keetDeviceProof: buf.toString('base64url'),
    keetChainDepth: res.chainLength,
  }
}

// Mints the next-hop delegated proof: the current device of `identity` attests `targetDevicePublicKey`.
// The target may be 64-hex, 52-char z32, or a 32-byte Buffer. Returns the proof and its attest URI.
export function delegateKeetDeviceProof(identity, targetDevicePublicKey, { scheme = 'doomswarm' } = {}) {
  if (!identity?.seed || !identity?.publicKey || !identity?.keetDeviceProof) {
    throw new TypeError('identity with seed, publicKey and keetDeviceProof is required')
  }
  if (!ATTEST_SCHEMES.includes(scheme)) throw new TypeError(`unsupported attest scheme: ${scheme}`)
  const target = parseKey32(targetDevicePublicKey, 'targetDevicePublicKey')
  const deviceKp = keyPairFromSeed(identity.seed)
  const proofBuf = attestKeetDevice(target, deviceKp, identity.keetDeviceProof)
  const res = verifyKeetProof(proofBuf, null, { expectedDevice: target })
  if (!res) throw new Error('delegated keet proof failed verification')
  return {
    deviceProof: proofBuf.toString('base64url'),
    attestUri: encodeAttestResponseUri(proofBuf, scheme),
    keetId: res.keetId,
    keetPublicKey: res.identityHex,
    targetDeviceHex: target.toString('hex'),
    targetDeviceZ32: encodeZ32(target),
    chainDepth: res.chainLength,
  }
}

// Produces a Keet v1 attestKeetData proof (base64url) over the player-challenge message.
export function signPlayerChallengeKeet({ challenge, name, sourceGame = null, seed, keetDeviceProof }) {
  const proof = decodeKeetProof(decodeKeetProofInput(keetDeviceProof))
  const device = keyPairFromSeed(seed)
  return attestKeetData(challengeMessage({ challenge, name, sourceGame }), device, proof).toString('base64url')
}

// Verifies a Keet v1 player-challenge proof. Returns { ok: true, keetId, keetPublicKey, devicePublicKey } or { ok: false }.
export function verifyPlayerChallengeKeet({ challenge, name, sourceGame = null, keetProof }) {
  try {
    const buf = decodeKeetProofInput(keetProof)
    const res = verifyKeetProof(buf, challengeMessage({ challenge, name, sourceGame }))
    if (!res) return { ok: false }
    return { ok: true, keetId: res.keetId, keetPublicKey: res.identityHex, devicePublicKey: res.deviceHex }
  } catch {
    return { ok: false }
  }
}

function transferMessage(body) {
  return Buffer.from(DOMAIN_TRANSFER + canonicalJson(body), 'utf8')
}

export function createTransferToken({ identity, from = 'doomswarm', to = 'pear-snake', session = {}, now = Date.now() } = {}) {
  if (!identity?.seed || !identity?.publicKey) throw new TypeError('identity with seed and publicKey is required')
  const s = session ?? {}
  const player = { name: identity.name, publicKey: identity.publicKey, shortId: identity.shortId }
  const keetLinked = Boolean(identity.keetDeviceProof)
  if (keetLinked) {
    player.keetId = identity.keetId ?? null
    player.keetPublicKey = identity.keetPublicKey ?? null
  }
  const body = {
    schema: TRANSFER_SCHEMA,
    from,
    to,
    ts: Math.trunc(now),
    player,
    session: {
      mode: s.mode ?? null,
      roomId: s.roomId ?? null,
      playerSlot: s.playerSlot ?? null,
      framesPlayed: s.framesPlayed ?? 0,
    },
  }
  const sig = signBytes(transferMessage(body), identity.seed).toString('hex')
  const token = { ...body, sig }
  if (keetLinked) {
    const proof = decodeKeetProof(decodeKeetProofInput(identity.keetDeviceProof))
    const device = keyPairFromSeed(identity.seed)
    token.keetProof = attestKeetData(transferMessage(body), device, proof).toString('base64url')
  }
  return token
}

export function encodeTransferUri(token, scheme = 'pearsnake') {
  if (!TRANSFER_SCHEMES.includes(scheme)) throw new TypeError(`unsupported transfer scheme: ${scheme}`)
  return `${scheme}://transfer#${Buffer.from(JSON.stringify(token), 'utf8').toString('base64url')}`
}

// Accepts pearsnake://transfer#..., doomswarm://transfer#..., or raw token JSON. Returns the token or null.
export function decodeTransferUri(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text || text.length > MAX_TRANSFER_URI) return null
  let json
  if (text.startsWith('{')) {
    json = text
  } else {
    const m = /^([a-z]+):\/\/transfer#([A-Za-z0-9_-]+)$/.exec(text)
    if (!m || !TRANSFER_SCHEMES.includes(m[1])) return null
    json = Buffer.from(m[2], 'base64url').toString('utf8')
  }
  try {
    const token = JSON.parse(json)
    return token && typeof token === 'object' && !Array.isArray(token) ? token : null
  } catch {
    return null
  }
}

export function verifyTransferToken(token, { now = Date.now(), maxAgeMs = 15 * 60_000 } = {}) {
  if (!token || typeof token !== 'object' || Array.isArray(token)) return { ok: false, reason: 'malformed token' }
  if (token.schema !== TRANSFER_SCHEMA) return { ok: false, reason: 'unsupported schema' }
  const { sig, keetProof, ...body } = token
  if (typeof sig !== 'string' || !HEX128.test(sig)) return { ok: false, reason: 'missing or malformed signature' }
  const player = body.player
  if (!player || typeof player !== 'object' || typeof player.publicKey !== 'string' || !HEX64.test(player.publicKey)) {
    return { ok: false, reason: 'invalid player key' }
  }
  if (typeof body.ts !== 'number' || !Number.isFinite(body.ts)) return { ok: false, reason: 'invalid timestamp' }
  if (body.ts > now + FUTURE_SKEW_MS) return { ok: false, reason: 'issued in the future' }
  if (now - body.ts > maxAgeMs) return { ok: false, reason: 'token expired' }
  if (!verifyBytes(transferMessage(body), sig, player.publicKey)) return { ok: false, reason: 'invalid signature' }
  if (keetProof != null) {
    if (typeof keetProof !== 'string') return { ok: false, reason: 'malformed keet proof' }
    const res = verifyKeetProof(decodeKeetProofInput(keetProof), transferMessage(body), {
      expectedDevice: player.publicKey,
      expectedIdentity: player.keetPublicKey ?? null,
    })
    if (!res) return { ok: false, reason: 'invalid keet proof' }
    if (player.keetId != null && player.keetId !== res.keetId) return { ok: false, reason: 'keet id mismatch' }
    return { ok: true, token, keetVerified: true, keetId: res.keetId, chainDepth: res.chainLength }
  }
  return { ok: true, token }
}
