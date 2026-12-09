'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mock = require('./mockprom');
const registry = require('../../v2/registry');
const { looksLikeCounter, rateSeries } = require('../../v2/stats');
const { ApiError } = require('../../lib/errors');

// metric names of one real sql_exporter target (sample 2026-12-09, host details replaced)
const SQL_SAMPLE = ['blocking_count', 'count_databases_not_online', 'count_user_databases_online', 'mssql_batch_requests', 'mssql_connections', 'mssql_deadlocks',
  'mssql_io_stall_seconds', 'mssql_io_stall_total_seconds', 'mssql_kill_connection_errors', 'mssql_local_time_seconds', 'mssql_log_growths',
  'mssql_memory_utilization_percentage', 'mssql_os_memory', 'mssql_os_page_file', 'mssql_page_fault_count', 'mssql_page_life_expectancy_seconds',
  'mssql_resident_memory_bytes', 'mssql_uptime', 'mssql_user_errors', 'mssql_virtual_memory_bytes', 'scrape_duration_seconds', 'up'];

test('per-target resolution: a server without AG / log usage metrics gets those as unavailable', () => {
  const win = require('./fixtures/metric-names.json').windows_exporter;
  const r = registry.resolve({ windows_exporter: win, sql_exporter: SQL_SAMPLE });
  const av = (p) => r.filter((e) => e.parameter === p && !e.fallback).every((e) => e.available);
  assert.ok(av('cpu') && av('memory_pressure') && av('blocking') && av('connections'));
  assert.equal(av('log_usage'), false); assert.equal(av('redo_queue'), false); assert.equal(av('failed_jobs'), false);
  // fallback not used while windows_exporter provides memory
  assert.equal(r.find((e) => e.fallback && e.parameter === 'memory').available, false);
  // sql_exporter metrics do not count for a windows entry, and vice versa
  const swapped = registry.resolve({ windows_exporter: SQL_SAMPLE, sql_exporter: win });
  assert.equal(swapped.find((e) => e.parameter === 'cpu').available, false);
});

test('fallback: without windows_exporter, memory and page file come from sql_exporter', () => {
  const r = registry.resolve({ windows_exporter: [], sql_exporter: SQL_SAMPLE });
  assert.equal(r.find((e) => e.fallback && e.parameter === 'memory').available, true);
  assert.equal(r.find((e) => e.fallback && e.parameter === 'pagefile').available, true);
  assert.ok(registry.coverage(r).includes('os/memory'));
});

test('counter or gauge is decided from the samples', () => {
  const s = (vals) => vals.map((v, i) => [i * 60, String(v)]);
  assert.equal(looksLikeCounter(s([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), false); // flat: gauge (or idle counter, same result)
  assert.equal(looksLikeCounter(s([5, 7, 6, 9, 4, 8, 6, 7, 5, 9, 6, 8])), false);
  assert.equal(looksLikeCounter(s([100, 120, 150, 151, 170, 200, 3, 20, 40, 41, 60, 90])), true); // with one reset
  assert.deepEqual(rateSeries(s([100, 160, 10])), [[60, 1], [120, 10 / 60]]);
});

test('API host-metrics: discovers the names of each exporter target of one host', async () => {
  const W = '10.0.0.7-Win_exporter-App', S = '10.0.0.7-sql_exporter-app';
  const p = await mock.start({
    'POST /api/v1/query': (q) => {
      if (q.query === 'up') return mock.vector([[{ job: W, instance: '10.0.0.7' }, 1], [{ job: S, instance: '10.0.0.7' }, 1]]);
      if (q.query.startsWith('count by (__name__)')) {
        const names = q.query.includes(S) ? SQL_SAMPLE : ['windows_cpu_time_total', 'windows_memory_available_bytes', 'windows_cs_physical_memory_bytes'];
        return mock.vector(names.map((n) => [{ __name__: n }, 1]));
      }
      return mock.vector([]);
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlhc-v2-'));
  const file = path.join(dir, 'v2.json');
  fs.writeFileSync(file, JSON.stringify({ prometheus: { enabled: true, baseUrl: p.url, retries: 0 } }));
  process.env.SQLHC_V2_CONFIG = file;
  delete require.cache[require.resolve('../../v2/config')]; delete require.cache[require.resolve('../../v2/routes')];
  const app = express();
  app.use('/api/v2', require('../../v2/routes')({ ApiError }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: { code: err.code } })); // eslint-disable-line no-unused-vars
  const srv = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}/api/v2/prometheus/host-metrics`;
    const r = await (await fetch(`${base}?ip=10.0.0.7`)).json();
    assert.equal(r.metrics.sql_exporter, SQL_SAMPLE.length);
    assert.ok(r.parameters.includes('os/cpu') && r.parameters.includes('performance/blocking'));
    assert.ok(!r.parameters.includes('ha/redo_queue'));
    assert.equal((await fetch(`${base}?ip=10.9.9.9`)).status, 404);
    // the injected selector is escaped, not free PromQL
    assert.ok(p.calls.some((c) => c.params.query === `count by (__name__) ({job="${S}",instance="10.0.0.7"})`));
  } finally { srv.close(); await p.close(); delete process.env.SQLHC_V2_CONFIG; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('several Prometheus sources: hosts from every source, tagged, one failing source does not block the others', async () => {
  const up = (job, ip) => mock.vector([[{ job, instance: ip }, 1]]);
  const a = await mock.start({ 'POST /api/v1/query': (q) => (q.query === 'up' ? up('10.1.0.1-sql_exporter-AppA', '10.1.0.1') : mock.vector([])) });
  const b = await mock.start({ 'POST /api/v1/query': (q) => (q.query === 'up' ? up('10.2.0.1-windows_exporter-AppB', '10.2.0.1') : mock.vector([])) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlhc-v2-'));
  const file = path.join(dir, 'v2.json');
  fs.writeFileSync(file, JSON.stringify({ prometheusSources: [
    { id: 'dc', name: 'DC', baseUrl: a.url, retries: 0 },
    { id: 'drc', name: 'DRC', baseUrl: b.url, retries: 0 },
    { id: 'odc', name: 'ODC', baseUrl: 'http://127.0.0.1:1', retries: 0, timeoutMs: 500 },
    { id: 'off', name: 'Off', baseUrl: 'http://127.0.0.1:1', enabled: false },
  ] }));
  process.env.SQLHC_V2_CONFIG = file;
  delete require.cache[require.resolve('../../v2/config')]; delete require.cache[require.resolve('../../v2/routes')];
  const app = express();
  app.use('/api/v2', require('../../v2/routes')({ ApiError }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: { code: err.code } })); // eslint-disable-line no-unused-vars
  const srv = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}/api/v2`;
    const r = await (await fetch(`${base}/prometheus/hosts`)).json();
    assert.deepEqual(r.hosts.map((h) => `${h.source}:${h.ip}`).sort(), ['dc:10.1.0.1', 'drc:10.2.0.1']);
    assert.equal(r.hosts.find((h) => h.source === 'drc').sourceName, 'DRC');
    assert.deepEqual(r.sourceErrors.map((x) => x.source), ['odc']);
    const h = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(h.prometheus.sources.map((x) => x.id), ['dc', 'drc', 'odc', 'off']);
    assert.ok(!JSON.stringify(h).includes(a.url.split('//')[1]) || h.prometheus.sources[0].url.startsWith('http'));
  } finally { srv.close(); await a.close(); await b.close(); delete process.env.SQLHC_V2_CONFIG; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config: duplicate or invalid source ids are refused', () => {
  const cfgmod = require('../../v2/config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlhc-v2-'));
  const f = path.join(dir, 'v2.json');
  fs.writeFileSync(f, JSON.stringify({ prometheusSources: [{ id: 'dc', baseUrl: 'http://a' }, { id: 'dc', baseUrl: 'http://b' }] }));
  assert.throws(() => cfgmod.load({}, f), /used twice/);
  fs.writeFileSync(f, JSON.stringify({ prometheusSources: [{ id: 'd c', baseUrl: 'http://a' }] }));
  assert.throws(() => cfgmod.load({}, f), /may only use/);
  fs.writeFileSync(f, JSON.stringify({ prometheus: { enabled: true, baseUrl: 'http://a' } }));
  assert.deepEqual(cfgmod.load({}, f).sources.map((x) => x.id), ['default']);
  fs.rmSync(dir, { recursive: true, force: true });
});
