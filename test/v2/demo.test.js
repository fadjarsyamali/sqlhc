'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assessment } = require('../../v2/demo');
const weights = require('../../v2/defaults/weights.json');

test('demo assessment is marked demo, covers every parameter and every period', () => {
  for (const period of ['24h', '3d', '7d', '14d']) {
    const a = assessment({ period, weights });
    assert.equal(a.demo, true);
    assert.equal(a.result.counts.parameters, 138);
    assert.ok(a.result.finalGrade && a.result.rawScore > 0);
    for (const c of Object.values(a.charts)) for (const s of c.series) assert.ok(s.points.length <= 600);
  }
});
