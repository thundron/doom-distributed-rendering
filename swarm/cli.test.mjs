import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { decodeToken, verifyGrant } from '../shared/auth.mjs'
import { parseArgs, run } from './cli.mjs'

async function cli(args) {
  const lines = []
  const code = await run(args, { log: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}

test('parseArgs handles repeatables and flags', () => {
  const o = parseArgs(['--endpoint', 'a', '--endpoint', 'b', '--no-dht', '--id', 'x', 'pos'])
  assert.deepEqual(o.endpoint, ['a', 'b'])
  assert.equal(o['no-dht'], true)
  assert.equal(o.id, 'x')
  assert.deepEqual(o._, ['pos'])
  assert.throws(() => parseArgs(['--id']))
})

test('init, issue-node, issue-client, export-server, node --check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doom-cli-'))
  try {
    assert.equal((await cli(['init', '--dir', dir, '--bootstrap', '10.0.0.1:49737'])).code, 0)
    const rootFile = join(dir, 'swarm-root.key.json')
    const root = JSON.parse(await readFile(rootFile, 'utf8'))
    const swarm = JSON.parse(await readFile(join(dir, 'swarm.json'), 'utf8'))
    assert.equal(swarm.swarmId, root.swarmId)
    assert.equal(swarm.bootstrap, '10.0.0.1:49737')
    assert.equal(swarm.seed, undefined)

    const keysOut = join(dir, 'n1.keys.json')
    const r = await cli(['issue-node', '--root', rootFile, '--id', 'n1', '--roles', 'left,right', '--max-slots', '3',
      '--direct', '10.0.0.5:7000', '--kind', 'gateway', '--out', keysOut])
    assert.equal(r.code, 0)
    const keys = JSON.parse(await readFile(keysOut, 'utf8'))
    assert.equal(keys.kind, 'gateway')
    assert.deepEqual(keys.grant.roles, ['left', 'right'])
    assert.deepEqual(keys.directEndpoints, ['10.0.0.5:7000'])
    assert.ok(verifyGrant(keys.grant, root.swarmId, { expectedSubject: keys.publicKey }).ok)
    await assert.rejects(cli(['issue-node', '--root', rootFile, '--id', 'x', '--kind', 'client']))
    await assert.rejects(cli(['issue-node', '--root', rootFile]))

    const c = await cli(['issue-client', '--root', rootFile, '--label', 'alice'])
    const inv = JSON.parse(c.out)
    assert.equal(inv.grant.kind, 'client')
    assert.equal(inv.grant.label, 'alice')
    assert.deepEqual(decodeToken(inv.token), inv.grant)
    assert.ok(verifyGrant(inv.grant, root.swarmId, { expectedKind: 'client' }).ok)

    const server = join(dir, 'dist', 'doom-node.mjs')
    assert.equal((await cli(['export-server', '--out', server])).code, 0)
    assert.ok((await stat(server)).size > 1000)

    const chk = await cli(['node', '--keys', keysOut, '--check'])
    assert.equal(chk.code, 0)
    assert.equal(JSON.parse(chk.out).nodeId, 'n1')

    await assert.rejects(cli(['bogus']))
    assert.equal((await cli([])).code, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
