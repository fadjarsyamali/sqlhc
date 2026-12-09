'use strict';
const test = require('node:test');
const assert = require('node:assert');
const sqlchecks = require('../../v2/sqlchecks');
const weights = require('../../v2/defaults/weights.json');

const VALID = new Set(['PASS', 'WARNING', 'CRITICAL', 'NOT_APPLICABLE', 'NOT_AVAILABLE', 'COLLECTION_ERROR']);

test('every V2 SQL check parameter exists in the weights', () => {
  for (const p of [...sqlchecks.CHECKS.flatMap((c) => c.params), ...Object.keys(sqlchecks.UNMEASURABLE)]) {
    const [c, k] = p.split('/');
    assert.ok(weights.categories[c] && weights.categories[c].parameters[k], p);
  }
});

test('a failing server gives COLLECTION_ERROR, never PASS', async () => {
  const r = await sqlchecks.run({ q: async () => { throw new Error('permission denied'); }, info: {} });
  assert.ok(r.length > 50);
  for (const x of r) {
    assert.ok(VALID.has(x.status));
    assert.notStrictEqual(x.status, 'PASS', `${x.category}/${x.parameter}`);
  }
});

test('empty answers are judged without crashing and only use V2 statuses', async () => {
  const q = async (t) => {
    if (/SERVERPROPERTY\('Collation'\)/.test(t)) return [{ s: 'Latin1_General_CI_AS', diff: 0 }];
    if (/InstanceDefaultDataPath/.test(t)) return [{ d: 'D:/Data/', l: 'L:/Log/' }];
    if (/IsHadrEnabled/.test(t)) return [{ h: 0 }];
    if (/IsIntegratedSecurityOnly/.test(t)) return [{ i: 0 }];
    if (/COUNT\(\*\)|SUM\(/.test(t)) return [{ n: 0, e: 0, bad: 0, single: 0, total: 0 }];
    if (/sys\.configurations/.test(t)) return [{ name: 'priority boost', value_in_use: 1 }];
    return [];
  };
  const r = await sqlchecks.run({ q, info: {} });
  const by = Object.fromEntries(r.map((x) => [`${x.category}/${x.parameter}`, x]));
  assert.strictEqual(by['instance/priority_boost'].status, 'WARNING');
  assert.strictEqual(by['ha/listener'].status, 'NOT_APPLICABLE');
  assert.strictEqual(by['instance/default_paths'].status, 'PASS');
  for (const x of r) assert.ok(VALID.has(x.status), `${x.category}/${x.parameter} ${x.status}`);
});
