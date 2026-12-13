import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  PLACEMENTS_FILE,
  PLACEMENT_KEYS,
  STRATEGIES,
  allowedStrategies,
  availabilityMatrix,
  loadPlacements,
  resolvePlacement,
  validatePlacements,
} from './placement.mjs';

const raw = () => JSON.parse(readFileSync(PLACEMENTS_FILE, 'utf8'));

test('shared JSON is keyed by exactly the six placements and validates', () => {
  const doc = raw();
  assert.deepEqual(Object.keys(doc), PLACEMENT_KEYS);
  assert.equal(validatePlacements(doc), doc);
  assert.deepEqual(loadPlacements(), doc);
});

test('added one-way values are exact and symmetric per placement', () => {
  const doc = loadPlacements();
  assert.equal(doc.local.eachWayMs, null);
  assert.equal(doc.container.eachWayMs, 0);
  assert.equal(doc.building.eachWayMs, 1);
  assert.equal(doc.region.eachWayMs, 8);
  assert.equal(doc['remote-region'].eachWayMs, 50);
  assert.equal(doc.mixed.eachWayMs, null);
  assert.deepEqual(doc.mixed.split, { near: 1, far: 50 });
});

test('rows are distinct and real-vs-simulated semantics are explicit', () => {
  const doc = loadPlacements();
  const labels = PLACEMENT_KEYS.map(key => doc[key].label);
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(doc.local.kind, 'local');
  for (const key of PLACEMENT_KEYS.filter(k => k !== 'local')) {
    assert.equal(doc[key].kind, 'simulated', `${key} must be simulated`);
    assert.match(doc[key].physical, /NOT separate physical computers|not separate physical computers|simulated/);
    assert.match(doc[key].realValidation, /operator/);
  }
  assert.equal(doc.building.sameBuilding, true);
  for (const key of ['container', 'region', 'remote-region', 'mixed']) {
    assert.equal(doc[key].sameBuilding, false);
  }
  assert.equal(doc.local.sameBuilding, null);
});

test('local is Full only; every simulated row supports all six strategies', () => {
  assert.deepEqual(allowedStrategies('local'), ['full']);
  assert.deepEqual(allowedStrategies('simulated'), STRATEGIES);
  const matrix = availabilityMatrix();
  assert.deepEqual(Object.values(matrix.local).filter(Boolean).length, 1);
  assert.equal(matrix.local.full, true);
  for (const key of PLACEMENT_KEYS.filter(k => k !== 'local')) {
    assert.ok(STRATEGIES.every(strategy => matrix[key][strategy]), key);
  }
});

test('validator rejects tampered documents', () => {
  const cases = [
    doc => { delete doc.mixed; },
    doc => { doc.extra = doc.local; },
    doc => { doc.region.eachWayMs = 9; },
    doc => { doc.container.eachWayMs = null; },
    doc => { doc.mixed.split = { near: 1, far: 60 }; },
    doc => { doc.mixed.eachWayMs = 1; },
    doc => { doc.local.strategies = ['full', 'split']; },
    doc => { doc.building.kind = 'real'; },
    doc => { doc.region.sameBuilding = true; },
    doc => { doc.region.label = 'bad\nlabel'; },
    doc => { doc.region.surprise = 1; },
    doc => { doc.container.strategies = ['full']; },
    doc => { doc.region.split = { near: 1, far: 50 }; },
  ];
  for (const mutate of cases) {
    const doc = raw();
    mutate(doc);
    assert.throws(() => validatePlacements(doc));
  }
});

test('fixed strategies resolve exact tile counts and one candidate per slot', () => {
  const split = resolvePlacement('region', 'split', {
    candidates: [{ id: 'a', slot: 0 }, { id: 'b', slot: 1 }],
  });
  assert.equal(split.tileCount, 2);
  assert.equal(split.realValidationRequired, true);
  assert.deepEqual(split.slots.map(s => s.candidates.map(c => c.eachWayMs)), [[8], [8]]);

  assert.throws(() => resolvePlacement('region', 'split', { candidates: [{ id: 'a', slot: 0 }] }));
  assert.throws(() => resolvePlacement('region', 'split', { tileCount: 3 }));
  assert.throws(() => resolvePlacement('region', 'full', { tileCount: 2 }));
  assert.equal(resolvePlacement('region', 'tiles').tileCount, 3);
  assert.throws(() => resolvePlacement('region', 'tiles', { tileCount: 2 }));
  assert.throws(() => resolvePlacement('region', 'tiles', { tileCount: 17 }));
});

test('race strategies need coverage in every slot and two candidates somewhere', () => {
  const twoOnOne = [{ id: 'a', slot: 0 }, { id: 'b', slot: 0 }];
  assert.equal(resolvePlacement('container', 'race-full', { candidates: twoOnOne }).slots[0].candidates.length, 2);
  assert.throws(() => resolvePlacement('container', 'race-full', { candidates: [{ id: 'a', slot: 0 }] }));
  assert.throws(() => resolvePlacement('container', 'race-tiles', {
    tileCount: 2,
    candidates: [{ id: 'a', slot: 0 }, { id: 'b', slot: 1 }],
  }));
  assert.throws(() => resolvePlacement('container', 'race-tiles', {
    tileCount: 2,
    candidates: [{ id: 'a', slot: 0 }, { id: 'a', slot: 1 }],
  }), /duplicate/);
  assert.equal(resolvePlacement('container', 'adaptive', { tileCount: 1, candidates: twoOnOne }).tileCount, 1);
  assert.equal(resolvePlacement('container', 'race-tiles').tileCount, 2);
});

test('mixed guarantees a near and a far link in every race group', () => {
  const candidates = [
    { id: 'a0', slot: 0 }, { id: 'a1', slot: 0 },
    { id: 'b0', slot: 1 }, { id: 'b1', slot: 1 },
    { id: 'c0', slot: 2 }, { id: 'c1', slot: 2 },
  ];
  const plan = resolvePlacement('mixed', 'race-tiles', { tileCount: 3, candidates });
  for (const group of plan.slots) {
    const values = new Set(group.candidates.map(c => c.eachWayMs));
    assert.deepEqual([...values].sort((x, y) => x - y), [1, 50], `slot ${group.slot}`);
  }
});

test('mixed split: first slot near, last slot far', () => {
  const plan = resolvePlacement('mixed', 'split', {
    candidates: [{ id: 'first', slot: 0 }, { id: 'last', slot: 1 }],
  });
  assert.equal(plan.slots[0].candidates[0].eachWayMs, 1);
  assert.equal(plan.slots[1].candidates[0].eachWayMs, 50);
});

test('mixed tiles alternate near/far by slot', () => {
  const candidates = [0, 1, 2].map(slot => ({ id: `t${slot}`, slot }));
  const plan = resolvePlacement('mixed', 'tiles', { candidates });
  assert.deepEqual(plan.slots.map(s => s.candidates[0].eachWayMs), [1, 50, 1]);
});

test('uniform placements annotate every candidate with the exact delay', () => {
  const plan = resolvePlacement('remote-region', 'race-full', {
    candidates: [{ id: 'x', slot: 0, label: 'X' }, { id: 'y', slot: 0 }],
  });
  assert.deepEqual(plan.slots[0].candidates.map(c => [c.id, c.label, c.eachWayMs]), [['x', 'X', 50], ['y', 'y', 50]]);
});

test('local resolves without delays and only accepts full', () => {
  const plan = resolvePlacement('local', 'full', { candidates: [{ id: 'self', slot: 0 }] });
  assert.equal(plan.slots[0].candidates[0].eachWayMs, null);
  assert.equal(plan.realValidationRequired, false);
  assert.throws(() => resolvePlacement('local', 'split'));
});

test('resolver rejects unknown names, bad slugs and oversized candidate lists', () => {
  assert.throws(() => resolvePlacement('nowhere', 'full'));
  assert.throws(() => resolvePlacement('container', 'turbo'));
  assert.throws(() => resolvePlacement('container', 'full', { candidates: [{ id: 'Bad Id', slot: 0 }] }));
  assert.throws(() => resolvePlacement('container', 'race-full', {
    candidates: Array.from({ length: 65 }, (_, i) => ({ id: `w${i}`, slot: 0 })),
  }));
});
