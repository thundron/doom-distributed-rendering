#!/usr/bin/env node
// Operator CLI for Doom swarms: keys, invites, distributable server, client HTML.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNodeBundle, createSwarmRoot, encodeToken, issueGrant } from '../shared/auth.mjs'
import { parseScale, STRATEGIES } from '../shared/tiles.mjs'
import { exportNodeServer } from './bundle.mjs'

export const USAGE = `Usage: node swarm/cli.mjs <command> [options]
  init [--dir DIR] [--bootstrap public|HOST:PORT]
  issue-node --root FILE --id ID [--kind worker|gateway|swarm] [--roles *|left,right] [--max-slots 4]
             [--bootstrap public|HOST:PORT] [--coordinator-key HEX] [--direct HOST:PORT] [--ttl-hours 720] [--out FILE]
  issue-client --root FILE [--label NAME] [--ttl-hours 168] [--out FILE]
  export-server --out PATH
  build-client --root FILE --endpoint URL [--fallback URL] [--scale 2] [--strategy split] [--mode coop] [--out PATH]
  node --keys FILE [--direct-host H] [--direct-port P] [--engine PATH] [--wad PATH] [--max-slots N] [--no-dht]
  gateway ...
  dht-bridge --target ws://127.0.0.1:8081/play [--invite-file PATH] [--out-code PATH] [--bootstrap public|HOST:PORT]`

const HOUR = 3600_000
const MODES = ['solo', 'coop', 'deathmatch']
const REPEATABLE = new Set(['direct', 'endpoint', 'fallback'])
const FLAGS = new Set(['no-dht', 'check'])

export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { out._.push(a); continue }
    const name = a.slice(2)
    if (FLAGS.has(name)) { out[name] = true; continue }
    const v = argv[++i]
    if (v === undefined) throw new Error(`Missing value for ${a}`)
    if (REPEATABLE.has(name)) (out[name] ??= []).push(v)
    else out[name] = v
  }
  return out
}

function need(opts, name) {
  if (opts[name] === undefined) throw new Error(`--${name} is required`)
  return opts[name]
}

function posInt(value, name) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`)
  return n
}

function hours(value, fallback) {
  const n = Number(value ?? fallback)
  if (!(n > 0)) throw new Error('--ttl-hours must be positive')
  return n * HOUR
}

async function readRoot(file) {
  const root = JSON.parse(await readFile(file, 'utf8'))
  if (!root?.seed || !root?.swarmId) throw new Error(`${file} is not a swarm root key`)
  return root
}

async function writeJson(path, value, mode = 0o600) {
  await mkdir(dirname(resolve(path)), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode })
}

function parseRoles(value) {
  if (value === undefined || value === '*') return ['*']
  return String(value).split(',').map(s => s.trim()).filter(Boolean)
}

export async function run(argv, { log = console.log } = {}) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === 'help' || cmd === '--help') { log(USAGE); return cmd ? 0 : 1 }
  if (cmd === 'node') {
    const { runNode } = await import('./node-runtime.mjs')
    return runNode(rest, { log })
  }
  if (cmd === 'gateway') {
    const mod = await import('./gateway.mjs')
    const main = mod.main ?? mod.runGateway ?? mod.run
    if (typeof main !== 'function') throw new Error('swarm/gateway.mjs exports no main/runGateway/run')
    return (await main(rest, { log })) ?? 0
  }
  if (cmd === 'dht-bridge') {
    const { main } = await import('./dht-bridge.mjs')
    return (await main(rest, { log })) ?? 0
  }
  const opts = parseArgs(rest)
  switch (cmd) {
    case 'init': {
      const dir = resolve(opts.dir ?? '.')
      const root = createSwarmRoot()
      const swarm = { schema: 'doom-swarm/1', swarmId: root.swarmId, bootstrap: opts.bootstrap ?? 'public', createdAt: new Date().toISOString() }
      await writeJson(join(dir, 'swarm-root.key.json'), root)
      await writeJson(join(dir, 'swarm.json'), swarm, 0o644)
      log(JSON.stringify({ ok: true, swarmId: root.swarmId, rootKey: join(dir, 'swarm-root.key.json'), swarm: join(dir, 'swarm.json') }))
      return 0
    }
    case 'issue-node': {
      const root = await readRoot(need(opts, 'root'))
      const nodeId = need(opts, 'id')
      const kind = opts.kind ?? 'worker'
      if (!['worker', 'gateway', 'swarm'].includes(kind)) throw new Error('--kind must be worker|gateway|swarm')
      const bundle = createNodeBundle({
        root, nodeId, kind,
        roles: parseRoles(opts.roles),
        maxSlots: posInt(opts['max-slots'] ?? 4, 'max-slots'),
        bootstrap: opts.bootstrap ?? 'public',
        coordinatorKey: opts['coordinator-key'] ?? null,
        directEndpoints: opts.direct ?? [],
        ttlMs: hours(opts['ttl-hours'], 720),
      })
      const out = opts.out ?? `${nodeId}.keys.json`
      await writeJson(out, bundle)
      log(JSON.stringify({ ok: true, nodeId, kind, publicKey: bundle.publicKey, swarmId: bundle.swarmId, out }))
      return 0
    }
    case 'issue-client': {
      const root = await readRoot(need(opts, 'root'))
      const grant = issueGrant(root, { kind: 'client', subject: '*', roles: ['*'], maxSlots: 16, label: opts.label ?? 'client', ttlMs: hours(opts['ttl-hours'], 168) })
      const result = { ok: true, swarmId: grant.swarmId, grant, token: encodeToken(grant) }
      if (opts.out) await writeJson(opts.out, result)
      log(JSON.stringify(result))
      return 0
    }
    case 'export-server': {
      const res = await exportNodeServer({ outPath: opts.out ?? 'doom-node.mjs' })
      log(JSON.stringify({ ok: true, ...res }))
      return 0
    }
    case 'build-client': {
      const root = await readRoot(need(opts, 'root'))
      const endpoints = [...need(opts, 'endpoint'), ...(opts.fallback ?? [])]
      const scale = parseScale(opts.scale ?? '2').id
      const strategy = opts.strategy ?? 'split'
      if (!STRATEGIES.includes(strategy)) throw new Error(`--strategy must be one of ${STRATEGIES.join(', ')}`)
      const mode = opts.mode ?? 'coop'
      if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`)
      const grant = issueGrant(root, { kind: 'client', subject: '*', roles: ['*'], maxSlots: 16, label: opts.label ?? 'html-client', ttlMs: hours(opts['ttl-hours'], 168) })
      const { buildStandaloneHtml } = await import('../client/build-html.mjs')
      const html = buildStandaloneHtml({ swarmId: root.swarmId, endpoints, inviteToken: encodeToken(grant), title: opts.title ?? 'Distributed Doom', defaults: { scale, strategy, mode } })
      const out = opts.out ?? 'doom-client.html'
      await mkdir(dirname(resolve(out)), { recursive: true })
      // The HTML embeds a signed invite token, so keep it owner-only.
      await writeFile(out, html, { mode: 0o600 })
      log(JSON.stringify({ ok: true, out, endpoints, bytes: Buffer.byteLength(html) }))
      return 0
    }
    default:
      throw new Error(`Unknown command: ${cmd}\n${USAGE}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => {
    console.error(`swarm: ${err.message}`)
    process.exitCode = 1
  })
}
