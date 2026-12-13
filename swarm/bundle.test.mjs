import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createNodeBundle, createSwarmRoot } from '../shared/auth.mjs'
import { exportNodeServer, generateNodeServerSource } from './bundle.mjs'

const run = promisify(execFile)

async function node(file, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [file, ...args], { cwd: tmpdir() })
    return { code: 0, stdout, stderr }
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr }
  }
}

test('generated source is self-contained', () => {
  const src = generateNodeServerSource()
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map(m => m[1])
  assert.ok(imports.length > 0)
  assert.ok(imports.every(s => s.startsWith('node:')), imports.join(','))
  assert.match(src, /function verifyGrant/)
  assert.match(src, /function tileDims/)
})

test('doom-node.mjs --check accepts valid keys and rejects tampered/expired/foreign', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doom-bundle-'))
  try {
    const { path } = await exportNodeServer({ outPath: join(dir, 'out', 'doom-node.mjs') })
    const root = createSwarmRoot()
    const keys = createNodeBundle({ root, nodeId: 'n1', kind: 'swarm', roles: ['left', 'right'], maxSlots: 3 })
    const good = join(dir, 'good.json')
    await writeFile(good, JSON.stringify(keys))

    const ok = await node(path, ['--keys', good, '--check'])
    assert.equal(ok.code, 0, ok.stderr)
    const id = JSON.parse(ok.stdout)
    assert.equal(id.ok, true)
    assert.equal(id.swarmId, root.swarmId)
    assert.equal(id.publicKey, keys.publicKey)
    assert.equal(id.kind, 'swarm')
    assert.deepEqual(id.roles, ['left', 'right'])
    assert.equal(id.maxSlots, 3)

    const tampered = structuredClone(keys)
    tampered.grant.maxSlots = 99
    const bad = join(dir, 'bad.json')
    await writeFile(bad, JSON.stringify(tampered))
    const r1 = await node(path, ['--keys', bad, '--check'])
    assert.equal(r1.code, 1)
    assert.match(r1.stderr, /invalid grant signature/)

    const expired = createNodeBundle({ root, nodeId: 'n2', ttlMs: -1000 })
    await writeFile(bad, JSON.stringify(expired))
    const r2 = await node(path, ['--keys', bad, '--check'])
    assert.equal(r2.code, 1)
    assert.match(r2.stderr, /expired/)

    const foreign = { ...keys, swarmId: createSwarmRoot().swarmId }
    await writeFile(bad, JSON.stringify(foreign))
    assert.equal((await node(path, ['--keys', bad, '--check'])).code, 1)

    const stolen = { ...keys, seed: createSwarmRoot().seed, publicKey: undefined }
    await writeFile(bad, JSON.stringify(stolen))
    assert.equal((await node(path, ['--keys', bad, '--check'])).code, 1)

    assert.equal((await node(path, [])).code, 1)
    assert.match(await readFile(path, 'utf8'), /^#!\/usr\/bin\/env node/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
