'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fromV1 } = require('../../v2/assess');

test('V1 health results map to V2 parameters with V2 statuses', () => {
  const r = fromV1({ generatedAt: '2026-12-09T00:00:00Z', checks: [
    { id: 'backup', group: 'Database', status: 'warn', summary: 'log backup old' },
    { id: 'memory', group: 'Instance', status: 'ok', summary: 'max memory set' },
    { id: 'memory', group: 'Performance', status: 'crit', summary: 'low PLE' },
    { id: 'ha', group: 'High Availability', status: 'info', summary: 'standalone' },
    { id: 'errorlog', group: 'Availability', status: 'ok', summary: 'not mapped' },
  ] });
  const find = (c, p) => r.find((x) => x.category === c && x.parameter === p);
  assert.equal(find('backup', 'full_backup').status, 'WARNING');
  assert.equal(find('backup', 'log_backup').status, 'WARNING');
  assert.equal(find('instance', 'sql_memory').status, 'PASS');
  assert.equal(find('performance', 'memory_pressure').status, 'CRITICAL');
  assert.equal(find('ha', 'ag').status, 'NOT_APPLICABLE');
  assert.equal(r.some((x) => x.check === 'errorlog'), false);
  assert.deepEqual(fromV1(null), []);
});
