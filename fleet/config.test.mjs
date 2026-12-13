import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_CANDIDATES, candidateMeta, contractFor, normalizeConfig, parseConfigText,
  resolveKey, validateKeyFilePath, validateTileCount
} from './config.mjs'

const K = n => n.toString(16).padStart(64, '0')
const cand = (id, slot, extra = {}) => ({ id, slot, key: K(id.charCodeAt(0) * 4 + slot), ...extra })

test('strategy contracts and tile bounds', () => {
  assert.equal(contractFor('full').max, 1)
  assert.equal(contractFor('split').min, 2)
  assert.equal(validateTileCount('tiles', 3), 3)
  assert.equal(validateTileCount('race-tiles', 2), 2)
  assert.throws(() => validateTileCount('tiles', 2), /requires tileCount 3..16/)
  assert.throws(() => validateTileCount('race-full', 2), /requires tileCount 1..1/)
  assert.throws(() => contractFor('bogus'), /unknown strategy/)
  assert.throws(() => contractFor('__proto__'), /unknown strategy/)
})

test('fixed strategies require exactly one candidate per slot', () => {
  const ok = normalizeConfig({ strategy: 'split', tileCount: 2, candidates: [cand('a', 0), cand('b', 1)] })
  assert.equal(ok.candidates.length, 2)
  assert.throws(() => normalizeConfig({ strategy: 'split', tileCount: 2, candidates: [cand('a', 0), cand('b', 0)] }),
    /exactly one candidate per slot/)
  assert.throws(() => normalizeConfig({ strategy: 'split', tileCount: 2, candidates: [cand('a', 0)] }),
    /slot 1 has no candidate/)
})

test('race strategies need coverage and at least one slot with two candidates', () => {
  const pool = normalizeConfig({
    strategy: 'race-tiles', tileCount: 2,
    candidates: [cand('a', 0), cand('b', 0), cand('c', 1)]
  })
  assert.equal(pool.candidates.length, 3)
  assert.throws(() => normalizeConfig({
    strategy: 'race-tiles', tileCount: 2, candidates: [cand('a', 0), cand('c', 1)]
  }), /at least 2 candidates in some slot/)
  assert.throws(() => normalizeConfig({
    strategy: 'race-full', tileCount: 1, candidates: [cand('a', 0)]
  }), /at least 2 candidates/)
})

test('strict field, id, slot and key validation', () => {
  const base = { strategy: 'full', tileCount: 1 }
  assert.throws(() => normalizeConfig({ ...base, extra: 1, candidates: [cand('a', 0)] }), /unknown top-level/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 0, { host: 'x' })] }), /unknown field host/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('A', 0)] }), /invalid id/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 1)] }), /slot must be integer 0..0/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 0.5)] }), /slot must be integer/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [{ id: 'a', slot: 0 }] }), /exactly one of key or keyFile/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 0, { keyFile: '/k' })] }), /exactly one of key or keyFile/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 0, { key: 'zz' })] }), /64 hex/)
  assert.throws(() => normalizeConfig({ ...base, candidates: [cand('a', 0), cand('a', 0)] }), /duplicate candidate id/)
  const same = K(7)
  assert.throws(() => normalizeConfig({
    strategy: 'race-full', tileCount: 1,
    candidates: [{ id: 'a', slot: 0, key: same }, { id: 'b', slot: 0, key: same }]
  }), /duplicate pinned key/)
  // Multi-slot workers may legitimately serve distinct tile slots (never the same slot).
  const multiSlot = normalizeConfig({
    strategy: 'tiles', tileCount: 3,
    candidates: [
      { id: 't0', slot: 0, key: same },
      { id: 't1', slot: 1, key: K(8) },
      { id: 't2', slot: 2, key: same },
    ]
  })
  assert.equal(multiSlot.candidates.length, 3)
  assert.throws(() => normalizeConfig({ ...base, candidates: [] }), /1..64 entries/)
  const many = Array.from({ length: MAX_CANDIDATES + 1 }, (_, i) => cand(`w${i}`, 0))
  assert.throws(() => normalizeConfig({ strategy: 'race-full', tileCount: 1, candidates: many }), /1..64 entries/)
})

test('safe labels and locations; keys normalized to lowercase', () => {
  const pool = normalizeConfig({
    strategy: 'full', tileCount: 1,
    candidates: [{ id: 'a', slot: 0, label: 'Lab One', location: 'rack 2', key: K(3).toUpperCase() }]
  })
  assert.equal(pool.candidates[0].label, 'Lab One')
  assert.equal(pool.candidates[0].key, K(3))
  assert.throws(() => normalizeConfig({
    strategy: 'full', tileCount: 1, candidates: [{ id: 'a', slot: 0, label: 'bad\nlabel', key: K(3) }]
  }), /label/)
  assert.throws(() => normalizeConfig({
    strategy: 'full', tileCount: 1, candidates: [{ id: 'a', slot: 0, label: ' padded', key: K(3) }]
  }), /label/)
})

test('keyFile paths must be absolute, normalized and traversal-free', () => {
  assert.equal(validateKeyFilePath('/etc/fleet/a.key'), '/etc/fleet/a.key')
  assert.throws(() => validateKeyFilePath('keys/a.key'), /absolute/)
  assert.throws(() => validateKeyFilePath('/etc/../shadow'), /traversal/)
  assert.throws(() => validateKeyFilePath('/etc//a.key'), /normalized/)
  assert.throws(() => validateKeyFilePath('/etc/a\u0000.key'), /absolute printable/)
  assert.throws(() => validateKeyFilePath('/' + 'a'.repeat(600)), /absolute printable/)
})

test('parseConfigText bounds size and rejects malformed JSON', () => {
  assert.throws(() => parseConfigText('{'), /invalid JSON/)
  assert.throws(() => parseConfigText(' '.repeat(70 * 1024)), /exceeds/)
  const parsed = parseConfigText(JSON.stringify({ strategy: 'full', tileCount: 1, candidates: [cand('a', 0)] }))
  assert.equal(parsed.tileCount, 1)
})

test('resolveKey reads inline keys or a local key file and validates content', async () => {
  const files = new Map([['/keys/a.key', `${K(9)}\n`], ['/keys/bad.key', 'nope']])
  const readFile = async p => files.get(p) ?? (() => { throw new Error('ENOENT') })()
  assert.equal(await resolveKey({ id: 'a', key: K(1) }, readFile), K(1))
  assert.equal(await resolveKey({ id: 'a', keyFile: '/keys/a.key' }, readFile), K(9))
  await assert.rejects(resolveKey({ id: 'b', keyFile: '/keys/bad.key' }, readFile), /does not hold a 64-hex key/)
  await assert.rejects(resolveKey({ id: 'c', keyFile: '/keys/none.key' }, readFile), /ENOENT/)
})

test('public candidate metadata never includes keys or paths', () => {
  const meta = candidateMeta({ id: 'a', label: 'A', location: 'x', slot: 0, key: K(1), keyFile: '/k' })
  assert.deepEqual(meta, { id: 'a', label: 'A', location: 'x', slot: 0 })
})

test('scale and directAddr', async () => {
  const conf = normalizeConfig({ strategy: 'split', tileCount: 2, scale: '2x1', candidates: [cand('a', 0, { directAddr: '10.0.0.2:9000' }), cand('b', 1)] })
  assert.equal(conf.scale, '2x1')
  assert.equal(conf.candidates[0].directAddr, '10.0.0.2:9000')
  assert.equal(conf.candidates[1].directAddr, undefined)
  assert.equal(normalizeConfig({ strategy: 'full', tileCount: 1, candidates: [cand('a', 0)] }).scale, '1')
  assert.throws(() => normalizeConfig({ strategy: 'full', tileCount: 1, scale: '3', candidates: [cand('a', 0)] }), /scale/)
  for (const bad of ['host', ':80', 'h:0', 'h:70000', 'h:08', 'a b:1', 5]) {
    assert.throws(() => normalizeConfig({ strategy: 'full', tileCount: 1, candidates: [cand('a', 0, { directAddr: bad })] }), /directAddr/, String(bad))
  }
  assert.deepEqual(candidateMeta({ ...conf.candidates[0], via: 'direct' }), { id: 'a', label: 'a', location: '', slot: 0, via: 'direct' })
  assert.deepEqual(candidateMeta(conf.candidates[0]), { id: 'a', label: 'a', location: '', slot: 0 })
})
