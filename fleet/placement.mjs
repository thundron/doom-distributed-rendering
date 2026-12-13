// Declarative geographic placement semantics shared by the web UI, lab and docs.
// Pure data + validation/resolution helpers. No sockets, no running service.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  PLACEMENTS, STRATEGIES as SHARED_STRATEGIES, STRATEGY_SPEC, MAX_CANDIDATES as SHARED_MAX_CANDIDATES, MAX_TILES as SHARED_MAX_TILES,
} from '../shared/tiles.mjs';

export const PLACEMENTS_FILE = fileURLToPath(new URL('./placements.json', import.meta.url));

export const PLACEMENT_KEYS = PLACEMENTS;
export const KINDS = Object.freeze(['local', 'simulated']);
export const STRATEGIES = SHARED_STRATEGIES;
export const MAX_CANDIDATES = SHARED_MAX_CANDIDATES;
export const MAX_TILES = SHARED_MAX_TILES;

// Canonical added one-way delays (ms). Exact values; mixed is a near/far split instead.
export const ONE_WAY_MS = Object.freeze({ local: null, container: 0, building: 1, region: 8, 'remote-region': 50, mixed: null });
export const MIXED_SPLIT = Object.freeze({ near: 1, far: 50 });

// Strategy-to-placement constraints.
//  fixed: exactly one candidate per slot, tileCount fixed (full/split) or range (tiles)
//  race: every slot needs >=1 candidate and at least one slot needs >=2 candidates
export const STRATEGY_RULES = Object.freeze(Object.fromEntries(STRATEGIES.map(name => {
  const spec = STRATEGY_SPEC[name];
  return [name, { fixed: spec.fixed, race: spec.race, tileCount: { min: spec.min, max: spec.max, default: spec.defaultTiles } }];
})));

// Which strategies a placement row may use. local is Full only; every simulated row supports all six.
export function allowedStrategies(kind) {
  if (kind === 'local') return ['full'];
  if (kind === 'simulated') return [...STRATEGIES];
  throw new TypeError(`unknown placement kind: ${kind}`);
}

const ROW_KEYS = ['label', 'kind', 'eachWayMs', 'sameBuilding', 'strategies', 'physical', 'links', 'realValidation', 'split', 'assignment'];
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function fail(message) {
  throw new Error(`placements: ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeText(value, name, max = 200) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(`${name} must be a printable string of 1..${max} chars`);
  }
}

// Validates a parsed placements document and returns it. Throws on any mismatch.
export function validatePlacements(doc) {
  if (!isPlainObject(doc)) fail('document must be an object keyed by placement name');
  const keys = Object.keys(doc);
  if (keys.length !== PLACEMENT_KEYS.length || !PLACEMENT_KEYS.every(key => Object.hasOwn(doc, key))) {
    fail(`keys must be exactly ${PLACEMENT_KEYS.join(', ')}`);
  }
  for (const name of PLACEMENT_KEYS) {
    const row = doc[name];
    if (!isPlainObject(row)) fail(`${name} must be an object`);
    for (const key of Object.keys(row)) {
      if (!ROW_KEYS.includes(key)) fail(`${name} has unknown key ${key}`);
    }
    safeText(row.label, `${name}.label`, 80);
    safeText(row.physical, `${name}.physical`);
    safeText(row.links, `${name}.links`);
    safeText(row.realValidation, `${name}.realValidation`);
    if (!KINDS.includes(row.kind)) fail(`${name}.kind must be one of ${KINDS.join(', ')}`);

    if (!Object.hasOwn(row, 'eachWayMs') || row.eachWayMs !== ONE_WAY_MS[name]) {
      fail(`${name}.eachWayMs must be exactly ${JSON.stringify(ONE_WAY_MS[name])}`);
    }
    const expectedBuilding = row.kind === 'local' ? null : name === 'building';
    if (row.sameBuilding !== expectedBuilding) fail(`${name}.sameBuilding must be ${JSON.stringify(expectedBuilding)}`);

    const expectedStrategies = allowedStrategies(row.kind);
    if (JSON.stringify(row.strategies) !== JSON.stringify(expectedStrategies)) {
      fail(`${name}.strategies must be exactly ${JSON.stringify(expectedStrategies)} for kind ${row.kind}`);
    }

    if (name === 'mixed') {
      if (JSON.stringify(row.split) !== JSON.stringify(MIXED_SPLIT)) fail(`mixed.split must be ${JSON.stringify(MIXED_SPLIT)}`);
      safeText(row.assignment, 'mixed.assignment', 300);
    } else if (Object.hasOwn(row, 'split') || Object.hasOwn(row, 'assignment')) {
      fail(`${name} must not declare split or assignment`);
    }
  }
  return doc;
}

let cached = null;

// Loads and validates the shared JSON (cached per process unless file is given).
export function loadPlacements(file = PLACEMENTS_FILE) {
  if (file === PLACEMENTS_FILE && cached) return cached;
  const doc = validatePlacements(JSON.parse(readFileSync(file, 'utf8')));
  if (file === PLACEMENTS_FILE) cached = doc;
  return doc;
}

// Added one-way delay for the candidate at (slot, indexInSlot). Null for local and no-delay-declared rows.
export function oneWayFor(row, slot, indexInSlot) {
  if (row.kind === 'local') return null;
  if (row.eachWayMs !== null) return row.eachWayMs;
  // mixed: parity guarantees each slot with 2+ candidates has both a near and a far link
  return (slot + indexInSlot) % 2 === 0 ? MIXED_SPLIT.near : MIXED_SPLIT.far;
}

function tileRange(strategy) {
  return STRATEGY_RULES[strategy].tileCount;
}

// Resolves a (placement, strategy) pair into a plan. Candidates optional; when given they are
// checked against the strategy rules and annotated with added one-way delay.
// opts: { tileCount?, candidates?: [{id, slot, label?}], placements? (validated doc) }
export function resolvePlacement(name, strategy, opts = {}) {
  const doc = opts.placements ? validatePlacements(opts.placements) : loadPlacements();
  if (!PLACEMENT_KEYS.includes(name)) fail(`unknown placement ${name}`);
  if (!STRATEGIES.includes(strategy)) fail(`unknown strategy ${strategy}`);
  const row = doc[name];
  if (!row.strategies.includes(strategy)) fail(`strategy ${strategy} is not available on ${name} (${row.kind})`);

  const rule = STRATEGY_RULES[strategy];
  const range = tileRange(strategy);
  const tileCount = opts.tileCount ?? range.default;
  if (!Number.isInteger(tileCount) || tileCount < range.min || tileCount > range.max) {
    fail(`${strategy} tileCount must be an integer in ${range.min}..${range.max}`);
  }

  const candidates = opts.candidates ?? null;
  const slots = [];
  if (candidates !== null) {
    if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > MAX_CANDIDATES) {
      fail(`candidates must be an array of 1..${MAX_CANDIDATES} entries`);
    }
    const ids = new Set();
    const bySlot = Array.from({ length: tileCount }, () => []);
    for (const candidate of candidates) {
      if (!isPlainObject(candidate)) fail('candidate must be an object');
      if (typeof candidate.id !== 'string' || !SLUG.test(candidate.id)) fail('candidate id must be a slug');
      if (ids.has(candidate.id)) fail(`duplicate candidate id ${candidate.id}`);
      ids.add(candidate.id);
      if (!Number.isInteger(candidate.slot) || candidate.slot < 0 || candidate.slot >= tileCount) {
        fail(`candidate ${candidate.id} slot must be an integer in 0..${tileCount - 1}`);
      }
      bySlot[candidate.slot].push(candidate);
    }
    if (rule.fixed) {
      if (bySlot.some(group => group.length !== 1)) fail(`${strategy} needs exactly one candidate per slot`);
    } else {
      if (bySlot.some(group => group.length < 1)) fail(`${strategy} needs at least one candidate in every slot`);
      if (!bySlot.some(group => group.length >= 2)) fail(`${strategy} needs at least two candidates in some slot`);
    }
    bySlot.forEach((group, slot) => {
      slots.push({
        slot,
        candidates: group.map((candidate, index) => ({
          id: candidate.id,
          label: typeof candidate.label === 'string' ? candidate.label : candidate.id,
          slot,
          eachWayMs: oneWayFor(row, slot, index),
        })),
      });
    });
  }

  return {
    placement: name,
    label: row.label,
    kind: row.kind,
    strategy,
    tileCount,
    sameBuilding: row.sameBuilding,
    physical: row.physical,
    realValidationRequired: row.kind === 'simulated',
    slots,
  };
}

// Strategy availability matrix for documentation and UI: placement -> strategy -> boolean.
export function availabilityMatrix(placements = loadPlacements()) {
  const out = {};
  for (const name of PLACEMENT_KEYS) {
    out[name] = Object.fromEntries(STRATEGIES.map(strategy => [strategy, placements[name].strategies.includes(strategy)]));
  }
  return out;
}
