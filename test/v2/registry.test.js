'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ENTRIES, resolve, render } = require('../../v2/registry');
const weights = require('../../v2/defaults/weights.json');
const names = require('./fixtures/metric-names.json');
const { selector } = require('../../v2/prometheus/client');

test('every registry entry points to a real weighted parameter', () => {
  for (const e of ENTRIES) assert.ok(weights.categories[e.category] && weights.categories[e.category].parameters[e.parameter], `${e.category}/${e.parameter}`);
});

test('all required metrics exist on the production Prometheus', () => {
  const r = resolve([...names.sql_exporter, ...names.windows_exporter]);
  assert.deepEqual(r.filter((x) => !x.available && !x.usedInstead).map((x) => `${x.parameter}: ${x.missing}`), []);
  assert.ok(r.length >= 30);
});

test('missing metrics make an entry unavailable', () => {
  const r = resolve(names.windows_exporter);
  assert.equal(r.find((x) => x.parameter === 'log_usage').available, false);
  assert.deepEqual(r.find((x) => x.parameter === 'log_usage').missing, ['mssql_ldf_percent_used']);
});

test('selector rendering stays inside the target', () => {
  const sel = selector({ job: '10.0.0.1-windows_exporter-App', instance: '10.0.0.1' });
  const cpu = render(ENTRIES.find((e) => e.parameter === 'cpu').promql, sel);
  assert.equal(cpu, '100 - avg(rate(windows_cpu_time_total{job="10.0.0.1-windows_exporter-App",instance="10.0.0.1",mode="idle"}[5m])) * 100');
  for (const e of ENTRIES) assert.ok(!/\{SEL/.test(render(e.promql, sel)), e.parameter);
});
