#!/usr/bin/env node
// Zero-dependency Keet device attestation helper (Node 22 ESM).
// Uses only ../shared/keet-identity.mjs, ../shared/identity.mjs and Node built-ins.
// Mnemonics are read from stdin only (never argv); seeds and secret keys are never printed.
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import {
  ATTEST_SCHEMES, IDENTITY_SCHEMA, decodeAttestResponseUri, delegateKeetDeviceProof, encodeAttestResponseUri,
} from '../shared/identity.mjs'
import {
  bootstrapKeetDevice, deriveKeetIdentityKeyPair, encodeZ32, parseKey32, verifyKeetProof,
} from '../shared/keet-identity.mjs'

const USAGE = `Usage:
  keet-attest.mjs --bootstrap --device <hex|z32> (--mnemonic-stdin | --generate-test) [--scheme doomswarm|pearsnake]
  keet-attest.mjs --delegate --parent-profile <identity.json> --device <hex|z32> [--scheme doomswarm|pearsnake]
  keet-attest.mjs --verify <proof-or-attest-uri> [--device <hex|z32>]
  keet-attest.mjs --help

--mnemonic-stdin  read a 24-word BIP-39 phrase from stdin
--generate-test   random disposable test identity (NOT a real Keet account)
`

const VALUE_FLAGS = new Set(['--device', '--scheme', '--parent-profile', '--verify'])
const BOOL_FLAGS = new Set(['--help', '-h', '--bootstrap', '--delegate', '--mnemonic-stdin', '--generate-test'])
const MAX_STDIN = 4096

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (BOOL_FLAGS.has(a)) {
      opts[a.replace(/^-+/, '')] = true
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} requires a value`)
      opts[a.slice(2)] = v
    } else {
      throw new UsageError(`unknown argument: ${a}`)
    }
  }
  return opts
}

function pickScheme(scheme = 'doomswarm') {
  if (!ATTEST_SCHEMES.includes(scheme)) throw new UsageError(`--scheme must be one of ${ATTEST_SCHEMES.join(', ')}`)
  return scheme
}

function deviceFields(key) {
  const buf = parseKey32(key, 'device')
  return { deviceHex: buf.toString('hex'), deviceZ32: encodeZ32(buf) }
}

function print(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`)
}

// Reads exactly one 24-word phrase from stdin. The phrase is never accepted on argv.
async function readMnemonicFromStdin() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let text = ''
  for await (const line of rl) {
    text += `${line} `
    if (text.length > MAX_STDIN) {
      rl.close()
      throw new UsageError('stdin phrase is too long')
    }
  }
  const words = text.trim().split(/\s+/)
  if (words.length !== 24 || words.some((w) => !/^[a-z]+$/.test(w))) {
    throw new UsageError('expected a 24-word lowercase BIP-39 phrase on stdin')
  }
  return words.join(' ')
}

async function runBootstrap(opts) {
  if (!opts.device) throw new UsageError('--bootstrap requires --device')
  if (!opts['mnemonic-stdin'] === !opts['generate-test']) {
    throw new UsageError('use exactly one of --mnemonic-stdin or --generate-test')
  }
  const scheme = pickScheme(opts.scheme)
  const device = parseKey32(opts.device, 'device')
  const testMode = Boolean(opts['generate-test'])
  let kp
  try {
    kp = testMode
      ? deriveKeetIdentityKeyPair({ seed: randomBytes(32) })
      : deriveKeetIdentityKeyPair({ mnemonic: await readMnemonicFromStdin() })
    const proof = bootstrapKeetDevice({ identityKeyPair: kp }, device, { epoch: Date.now() })
    const res = verifyKeetProof(proof, null, { expectedDevice: device })
    print({
      ...(testMode ? { disposable: true, note: 'disposable test identity - NOT a real Keet account' } : {}),
      keetId: res.keetId,
      keetPublicKey: res.identityHex,
      ...deviceFields(device),
      chainDepth: res.chainLength,
      deviceProof: proof.toString('base64url'),
      attestUri: encodeAttestResponseUri(proof, scheme),
    })
  } finally {
    kp?.seed.fill(0)
    kp?.secretKey.fill(0)
  }
}

async function runDelegate(opts) {
  if (!opts['parent-profile'] || !opts.device) throw new UsageError('--delegate requires --parent-profile and --device')
  const scheme = pickScheme(opts.scheme)
  const profile = JSON.parse(await readFile(opts['parent-profile'], 'utf8'))
  if (profile?.schema !== IDENTITY_SCHEMA || typeof profile.seed !== 'string' || !profile.keetDeviceProof) {
    throw new UsageError(`parent profile must be a ${IDENTITY_SCHEMA} file with seed and keetDeviceProof`)
  }
  const res = delegateKeetDeviceProof(profile, opts.device, { scheme })
  print({
    keetId: res.keetId,
    keetPublicKey: res.keetPublicKey,
    deviceHex: res.targetDeviceHex,
    deviceZ32: res.targetDeviceZ32,
    chainDepth: res.chainDepth,
    deviceProof: res.deviceProof,
    attestUri: res.attestUri,
  })
}

async function runVerify(opts) {
  const parsed = decodeAttestResponseUri(opts.verify)
  const device = opts.device ? parseKey32(opts.device, 'device') : null
  const v = parsed && verifyKeetProof(parsed.proof, null, device ? { expectedDevice: device } : {})
  if (!v) {
    print({ ok: false, error: 'invalid or unrecognized attest proof' })
    process.exitCode = 1
    return
  }
  print({
    ok: true,
    keetId: v.keetId,
    keetPublicKey: v.identityHex,
    ...deviceFields(v.devicePublicKey),
    chainDepth: v.chainLength,
    epoch: v.epoch,
  })
}

async function main(argv) {
  if (argv.length === 0) {
    process.stdout.write(USAGE)
    return
  }
  const opts = parseArgs(argv)
  if (opts.help || opts.h) {
    process.stdout.write(USAGE)
    return
  }
  const modes = ['bootstrap', 'delegate', 'verify'].filter((m) => opts[m] !== undefined && opts[m] !== false)
  if (modes.length !== 1) throw new UsageError('choose exactly one of --bootstrap, --delegate, --verify')
  if (modes[0] === 'bootstrap') await runBootstrap(opts)
  else if (modes[0] === 'delegate') await runDelegate(opts)
  else await runVerify(opts)
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`error: ${err.message}\n`)
  if (err instanceof UsageError) process.stderr.write(USAGE)
  process.exitCode = err instanceof UsageError ? 2 : 1
})
