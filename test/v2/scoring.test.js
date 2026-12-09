'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateWeights } = require('../../v2/config');
const { score, statusFromStats } = require('../../v2/scoring');
const defaults = require('../../v2/defaults/weights.json');

const W = {
  categories: {
    a: { name: 'A', weight: 60, parameters: { x: ['X', 70], y: ['Y', 30] } },
    b: { name: 'B', weight: 40, parameters: { z: ['Z', 100] } },
  },
  grades: defaults.grades, overrides: defaults.overrides,
};

test('weight validation reports wrong totals and never normalises', () => {
  assert.equal(validateWeights(W).ok, true);
  const v = validateWeights(defaults);
  assert.equal(v.categoryTotal, 100);
  assert.equal(v.parameters, 138);
  // the specification as given: three categories do not total 100
  assert.deepEqual(v.errors, ['OS Health: parameter weights total 105, not 100.', 'Database Health: parameter weights total 103, not 100.', 'Performance: parameter weights total 105, not 100.']);
  assert.equal(validateWeights({ categories: { a: { weight: 90, parameters: { x: ['X', 100] } } } }).ok, false);
});

test('category and overall score', () => {
  const r = score([
    { category: 'a', parameter: 'x', status: 'PASS' }, { category: 'a', parameter: 'y', status: 'WARNING' },
    { category: 'b', parameter: 'z', status: 'CRITICAL' },
  ], W);
  assert.equal(r.categories[0].score, 85); // (70*100 + 30*50) / 100
  assert.equal(r.categories[1].score, 0);
  assert.equal(r.rawScore, 51); // 85*0.6 + 0
  assert.equal(r.rawGrade.grade, 'E');
});

test('unavailable data is excluded, visible, and never PASS', () => {
  const r = score([{ category: 'a', parameter: 'x', status: 'PASS' }, { category: 'a', parameter: 'y', status: 'NOT_AVAILABLE' }, { category: 'b', parameter: 'z', status: 'PASS' }], W);
  assert.equal(r.categories[0].score, 100);
  assert.equal(r.counts.notAvailable, 1); assert.equal(r.counts.pass, 2);
  assert.ok(r.coverage < 1);
  // a parameter without any result counts as NOT_AVAILABLE
  const m = score([{ category: 'a', parameter: 'x', status: 'PASS' }], W);
  assert.equal(m.categories[0].parameters[1].status, 'NOT_AVAILABLE');
  assert.equal(m.counts.pass, 1);
});

test('category without scorable data: weight redistributed and disclosed', () => {
  const r = score([{ category: 'a', parameter: 'x', status: 'PASS' }, { category: 'a', parameter: 'y', status: 'PASS' }, { category: 'b', parameter: 'z', status: 'NOT_APPLICABLE' }], W);
  assert.equal(r.rawScore, 100);
  assert.equal(r.adjustments.length, 1); assert.equal(r.adjustments[0].reason, 'not applicable');
});

test('critical override caps the grade, raw score and grade stay visible', () => {
  const r = score([{ category: 'a', parameter: 'x', status: 'PASS' }, { category: 'a', parameter: 'y', status: 'PASS' },
    { category: 'b', parameter: 'z', status: 'WARNING', flags: ['no_valid_backup'], evidence: 'DB1 has no backup' }], W);
  assert.equal(r.rawScore, 80); assert.equal(r.rawGrade.grade, 'C');
  assert.equal(r.finalGrade.grade, 'D');
  assert.equal(r.overrides[0].rule, 'no_valid_backup'); assert.equal(r.overrides[0].evidence, 'DB1 has no backup');
});

test('unknown status is refused', () => {
  assert.throws(() => score([{ category: 'a', parameter: 'x', status: 'OK' }], W), /Unknown status/);
});

test('historical status needs data and sustained breaches', () => {
  assert.equal(statusFromStats(null), 'NOT_AVAILABLE');
  assert.equal(statusFromStats({ samples: 3, sufficient: false }), 'INSUFFICIENT_DATA');
  assert.equal(statusFromStats({ samples: 100, sufficient: true, warn: { percent: 1, longestSeconds: 60 }, crit: { percent: 0, longestSeconds: 0 } }), 'PASS');
  assert.equal(statusFromStats({ samples: 100, sufficient: true, warn: { percent: 8, longestSeconds: 60 }, crit: { percent: 0, longestSeconds: 0 } }), 'WARNING');
  assert.equal(statusFromStats({ samples: 100, sufficient: true, warn: { percent: 8, longestSeconds: 60 }, crit: { percent: 1, longestSeconds: 1800 } }), 'CRITICAL');
});
