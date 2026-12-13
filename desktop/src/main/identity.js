"use strict";

// Electron-main controller for the persistent Keet-compatible Ed25519 player identity.
// Business logic lives in ../../shared/*.mjs (synced into ./shared/ by scripts/sync-client.js);
// this module only owns storage, the in-memory session state and the public snapshot shape.
//
// Persistence rule: identity.json holds ONLY the fields listed in PERSISTED_FIELDS. Keet recovery
// mnemonics and Keet master seeds are never written to disk (linkKeetMnemonic derives and zeroes them in memory).
// Derived fields (deviceZ32, keetChainDepth) live in memory only and are recomputed on every load/save.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_PROFILE_JSON = 64 * 1024;
const MAX_CHALLENGE = 256;
const MAX_PROOF = 8 * 1024;
const MAX_ATTEST_URI = 16 * 1024;
const PROFILE_SCHEMA = "pear-player-identity/1";
const PERSISTED_FIELDS = Object.freeze([
  "schema",
  "name",
  "publicKey",
  "shortId",
  "seed",
  "keetId",
  "keetPublicKey",
  "keetDeviceProof",
]);

const SAFE_TRANSFER_PREFIXES = Object.freeze(["pearsnake://", "pear://"]);
const MAX_SAFE_URI = 4096;

// Strict gate for shell.openExternal on transfer URIs: only pearsnake:// or pear:// with no whitespace/control chars.
function isSafeTransferUri(uri) {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_SAFE_URI) return false;
  if (/[\s\0-\x1f\x7f]/u.test(uri)) return false;
  return SAFE_TRANSFER_PREFIXES.some((prefix) => uri.startsWith(prefix) && uri.length > prefix.length);
}

let sharedPromise = null;
// Lazy, cached dynamic import of the ESM shared modules (CommonJS main cannot statically import ESM).
function loadShared() {
  if (!sharedPromise) {
    sharedPromise = Promise.all([
      import("./shared/identity.mjs"),
      import("./shared/keet-identity.mjs"),
      import("./shared/auth.mjs"),
    ]).then(([identity, keet, auth]) => ({ identity, keet, auth }));
  }
  return sharedPromise;
}

function resolveStoragePath({ storageDir, env = process.env, filePath = null }) {
  const override = filePath ?? env.PEAR_PLAYER_IDENTITY_FILE;
  if (typeof override === "string" && override.length > 0 && !override.includes("\0") && path.isAbsolute(override)) {
    return override;
  }
  if (!storageDir) throw new TypeError("storageDir is required when PEAR_PLAYER_IDENTITY_FILE is not set");
  return path.join(storageDir, "identity.json");
}

// Atomic write: temp file (0600, exclusive) in the same directory, then rename over the target.
function writeSecureJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const body = `${JSON.stringify(value, null, 2)}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", FILE_MODE);
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    fs.chmodSync(file, FILE_MODE);
  } catch (err) {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function pickPersisted(identity) {
  const out = {};
  for (const key of PERSISTED_FIELDS) out[key] = identity[key] ?? null;
  return out;
}

// Adds the in-memory derived fields. keetChainDepth is 0 when unlinked or when the proof does not verify.
function deriveState(identity, keet) {
  const deviceZ32 = keet.encodeZ32(Buffer.from(identity.publicKey, "hex"));
  const keetChainDepth = identity.keetDeviceProof ? keet.getKeetProofChainDepth(identity.keetDeviceProof) : 0;
  return { ...identity, deviceZ32, keetChainDepth };
}

function requireString(value, label, max = 4096) {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new TypeError(`${label} must be a non-empty string (max ${max} chars)`);
  }
  return value;
}

const ATTEST_INVALID_REASON = "invalid deviceProof or not issued for this device";
const ATTEST_ALREADY_LINKED_REASON = "already linked to another Keet identity; unlink first";

function createIdentityController({ storageDir, env = process.env, filePath = null, sourceGame = null } = {}) {
  const storagePath = resolveStoragePath({ storageDir, env, filePath });
  const state = { identity: null, sourceGame: sourceGame ?? null, mods: null };

  function requireLoaded() {
    if (!state.identity) throw new Error("identity not initialised; call init() first");
    return state.identity;
  }

  // Loads the shared ESM modules once and caches them for synchronous derivation in save().
  async function loadMods() {
    if (!state.mods) state.mods = await loadShared();
    return state.mods;
  }

  function save(identity) {
    if (!state.mods) throw new Error("shared modules not loaded");
    writeSecureJson(storagePath, pickPersisted(identity));
    state.identity = deriveState(identity, state.mods.keet);
    return publicSnapshot();
  }

  function publicSnapshot() {
    const id = requireLoaded();
    return {
      name: id.name,
      publicKey: id.publicKey,
      shortId: id.shortId,
      deviceZ32: id.deviceZ32,
      keetId: id.keetId ?? null,
      keetShort: id.keetId ? id.keetId.slice(0, 8) : null,
      keetChainDepth: id.keetChainDepth ?? 0,
      authKind: id.keetDeviceProof ? "keet" : "ed25519",
      sourceGame: state.sourceGame,
      storagePath,
    };
  }

  function getPublicIdentity() {
    return publicSnapshot();
  }

  async function init() {
    if (state.identity) return publicSnapshot();
    const { identity: shared, auth, keet } = await loadMods();
    if (fs.existsSync(storagePath)) {
      const raw = JSON.parse(fs.readFileSync(storagePath, "utf8"));
      if (!raw || raw.schema !== PROFILE_SCHEMA) throw new Error("identity.json has an unsupported schema");
      const kp = auth.keyPairFromSeed(raw.seed);
      if (kp.publicKeyHex !== raw.publicKey) throw new Error("identity.json seed does not match publicKey");
      const loaded = { ...pickPersisted(raw), shortId: kp.publicKeyHex.slice(0, 8) };
      loaded.name = shared.sanitizePlayerName(raw.name, `Player-${kp.publicKeyHex.slice(0, 4)}`);
      state.identity = deriveState(loaded, keet);
      return publicSnapshot();
    }
    const fresh = shared.createPlayerIdentity({});
    return save({ ...fresh, ...pickPersisted(fresh) });
  }

  async function setName(name) {
    const id = requireLoaded();
    const { identity: shared } = await loadMods();
    return save({ ...id, name: shared.sanitizePlayerName(name, id.name) });
  }

  async function linkKeetMnemonic(mnemonic) {
    const id = requireLoaded();
    requireString(mnemonic, "mnemonic", 1024);
    const { identity: shared } = await loadMods();
    // Derives the Keet key in memory, signs the device proof, zeroes temp buffers. Mnemonic is never returned or stored.
    const linked = shared.linkKeetMnemonic(id, mnemonic);
    return save({
      ...id,
      keetId: linked.keetId,
      keetPublicKey: linked.keetPublicKey,
      keetDeviceProof: linked.keetDeviceProof,
    });
  }

  async function linkKeetDeviceProof(proofStr) {
    const id = requireLoaded();
    requireString(proofStr, "deviceProof", MAX_PROOF);
    const { identity: shared } = await loadMods();
    const linked = shared.linkKeetDeviceProof(id, proofStr);
    return save({
      ...id,
      keetId: linked.keetId,
      keetPublicKey: linked.keetPublicKey,
      keetDeviceProof: linked.keetDeviceProof,
    });
  }

  async function unlinkKeet() {
    const id = requireLoaded();
    await loadMods();
    return save({ ...id, keetId: null, keetPublicKey: null, keetDeviceProof: null });
  }

  // Attest request for this device: the app returns a delegated proof to the callback URI.
  async function getAttestRequest({ app = "doomswarm", callback = "doomswarm://attest" } = {}) {
    const id = requireLoaded();
    const { identity: shared } = await loadMods();
    return {
      devicePublicKey: id.publicKey,
      devicePublicKeyZ32: id.deviceZ32,
      requestUri: shared.encodeAttestRequestUri({ publicKey: id.publicKey, app, callback }),
    };
  }

  // Verifies a delegated proof (doomswarm://attest#... / pearsnake://attest?proof=... / bare base64url)
  // issued for this device. Refuses to silently swap to a different Keet identity unless allowReplace is set.
  async function receiveAttest(raw, { allowReplace = false } = {}) {
    const id = requireLoaded();
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ATTEST_URI) {
      return { ok: false, reason: "attest response must be a non-empty string (max 16384 chars)" };
    }
    const { identity: shared, keet } = await loadMods();
    const parsed = shared.decodeAttestResponseUri(raw);
    const verified = parsed ? keet.verifyKeetProof(parsed.proof, null, { expectedDevice: id.publicKey }) : null;
    if (!verified) return { ok: false, reason: ATTEST_INVALID_REASON };
    if (!allowReplace && id.keetId && id.keetId !== verified.keetId) {
      return { ok: false, reason: ATTEST_ALREADY_LINKED_REASON };
    }
    const snap = await linkKeetDeviceProof(parsed.proofBase64Url);
    return { ok: true, identity: snap, chainDepth: verified.chainLength };
  }

  // Mints the next-hop delegated proof for another device (64-hex or z32 public key).
  async function delegateDeviceProof({ targetDevicePublicKey, scheme = "doomswarm" } = {}) {
    const id = requireLoaded();
    const { identity: shared } = await loadMods();
    return shared.delegateKeetDeviceProof(id, targetDevicePublicKey, { scheme });
  }

  async function signChallenge({ challenge, sourceGame: gameOverride } = {}) {
    const id = requireLoaded();
    requireString(challenge, "challenge", MAX_CHALLENGE);
    const game = gameOverride ?? state.sourceGame ?? null;
    const { identity: shared } = await loadMods();
    if (id.keetDeviceProof) {
      return {
        name: id.name,
        publicKey: id.publicKey,
        sourceGame: game,
        keetProof: shared.signPlayerChallengeKeet({
          challenge,
          name: id.name,
          sourceGame: game,
          seed: id.seed,
          keetDeviceProof: id.keetDeviceProof,
        }),
      };
    }
    return {
      name: id.name,
      publicKey: id.publicKey,
      sourceGame: game,
      sig: shared.signPlayerChallenge({ challenge, name: id.name, sourceGame: game, seed: id.seed }),
    };
  }

  async function createTransfer({ to = "pear-snake", scheme = "pearsnake", session = {} } = {}) {
    const id = requireLoaded();
    const { identity: shared } = await loadMods();
    const token = shared.createTransferToken({ identity: id, from: "doomswarm", to, session });
    const uri = shared.encodeTransferUri(token, scheme);
    return { token, uri, keetVerified: Boolean(token.keetProof) };
  }

  async function receiveTransfer(raw) {
    requireLoaded();
    const { identity: shared } = await loadMods();
    const token = shared.decodeTransferUri(raw);
    if (!token) return { ok: false, keetVerified: false, reason: "malformed transfer URI" };
    const res = shared.verifyTransferToken(token);
    if (!res.ok) return { ok: false, keetVerified: false, reason: res.reason };
    state.sourceGame = typeof token.from === "string" ? token.from : null;
    return { ok: true, token: res.token, keetVerified: Boolean(res.keetVerified) };
  }

  function exportPortableProfile() {
    const id = requireLoaded();
    return {
      schema: PROFILE_SCHEMA,
      name: id.name,
      publicKey: id.publicKey,
      shortId: id.shortId,
      seed: id.seed,
      keetId: id.keetId ?? null,
      keetPublicKey: id.keetPublicKey ?? null,
      keetDeviceProof: id.keetDeviceProof ?? null,
    };
  }

  async function importPortableProfile(rawJson) {
    requireLoaded();
    requireString(rawJson, "profile JSON", MAX_PROFILE_JSON);
    const { identity: shared, auth } = await loadMods();
    const p = JSON.parse(rawJson);
    if (!p || typeof p !== "object" || p.schema !== PROFILE_SCHEMA) throw new Error("unsupported profile schema");
    const kp = auth.keyPairFromSeed(p.seed);
    if (kp.publicKeyHex !== p.publicKey) throw new Error("profile seed does not match publicKey");
    let candidate = {
      schema: PROFILE_SCHEMA,
      name: shared.sanitizePlayerName(p.name, `Player-${kp.publicKeyHex.slice(0, 4)}`),
      publicKey: kp.publicKeyHex,
      shortId: kp.publicKeyHex.slice(0, 8),
      seed: kp.seedHex,
      keetId: null,
      keetPublicKey: null,
      keetDeviceProof: null,
    };
    if (p.keetDeviceProof != null) {
      requireString(p.keetDeviceProof, "keetDeviceProof", MAX_PROOF);
      candidate = shared.linkKeetDeviceProof(candidate, p.keetDeviceProof);
      if (p.keetId != null && p.keetId !== candidate.keetId) throw new Error("profile keetId does not match its proof");
    }
    return save(candidate);
  }

  return {
    storagePath,
    init,
    getPublicIdentity,
    setName,
    linkKeetMnemonic,
    linkKeetDeviceProof,
    unlinkKeet,
    getAttestRequest,
    receiveAttest,
    delegateDeviceProof,
    signChallenge,
    createTransfer,
    receiveTransfer,
    exportPortableProfile,
    importPortableProfile,
  };
}

module.exports = {
  createIdentityController,
  resolveStoragePath,
  isSafeTransferUri,
  PROFILE_SCHEMA,
  PERSISTED_FIELDS,
};
