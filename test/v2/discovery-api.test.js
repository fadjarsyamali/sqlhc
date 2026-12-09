'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const mock = require('./mockprom');
const { createClient } = require('../../v2/prometheus/client');
const discovery = require('../../v2/prometheus/discovery');
const { ApiError } = require('../../lib/errors');

const now = Math.floor(Date.now() / 1000);
const handlers = {
  'GET /-/ready': () => [200, 'Ready'],
  'GET /api/v1/status/buildinfo': () => mock.ok({ version: '2.53.0' }),
  'GET /api/v1/label/__name__/values': () => mock.ok(['up', 'windows_cpu_time_total', 'windows_os_physical_memory_free_bytes', 'mssql_batch_requests', 'go_goroutines']),
  'POST /api/v1/query': (q) => (q.query === 'up'
    ? mock.vector([[{ job: 'windows', instance: '10.0.0.1:9182' }, 1], [{ job: 'sql', instance: '10.0.0.1:9399' }, 0]])
    : mock.vector([[{ job: 'windows', instance: '10.0.0.1:9182' }, 15], [{ job: 'sql', instance: '10.0.0.1:9399' }, 900]])),
  // 7 days at 60 s, with a 2-hour hole
  'POST /api/v1/query_range': (q) => {
    const start = Number(q.start), end = Number(q.end), step = Number(q.step);
    const values = [];
    for (let t = start; t <= end; t += step) if (t < start + 86400 || t > start + 86400 + 7200) values.push([t, 1]);
    return mock.matrix([[{ job: 'windows', instance: '10.0.0.1:9182' }, values]]);
  },
};

test('discovery: metric families, targets, freshness', async () => {
  const p = await mock.start(handlers);
  try {
    const c = createClient({ baseUrl: p.url });
    const m = await discovery.metrics(c);
    assert.deepEqual([m.total, m.windows.length, m.sql.length, m.other], [5, 2, 1, 2]);
    const t = await discovery.targets(c, { staleAfterSeconds: 300 });
    const sql = t.find((x) => x.job === 'sql');
    assert.equal(sql.kind, 'sql_exporter'); assert.equal(sql.up, false); assert.equal(sql.stale, true);
    assert.equal(t.find((x) => x.job === 'windows').kind, 'windows_exporter');
  } finally { await p.close(); }
});

test('coverage reports the gap and does not claim full coverage', async () => {
  const p = await mock.start(handlers);
  try {
    const c = createClient({ baseUrl: p.url });
    const r = await discovery.coverage(c, { job: 'windows', instance: '10.0.0.1:9182' }, now - 7 * 86400, now, 60);
    assert.ok(r.coverage < 1 && r.coverage > 0.98, String(r.coverage));
    assert.ok(r.longestGapSeconds >= 7200, String(r.longestGapSeconds));
  } finally { await p.close(); }
});

test('API: status, targets, coverage validation, no secrets in answers', async () => {
  const p = await mock.start(handlers);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlhc-v2-'));
  const file = path.join(dir, 'v2.json');
  fs.writeFileSync(file, JSON.stringify({ prometheus: { enabled: true, baseUrl: p.url, authType: 'basic', username: 'svc', password: 'S3cret-Pa55', retries: 0 } }));
  process.env.SQLHC_V2_CONFIG = file;
  delete require.cache[require.resolve('../../v2/config')]; delete require.cache[require.resolve('../../v2/routes')];
  const app = express();
  app.use('/api/v2', require('../../v2/routes')({ ApiError }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: { code: err.code, message: err.message } })); // eslint-disable-line no-unused-vars
  const srv = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/api/v2`;
  const get = async (u, opt) => { const r = await fetch(base + u, opt); return { status: r.status, text: await r.text() }; };
  try {
    const answers = [];
    const health = await get('/health'); answers.push(health.text);
    assert.equal(health.status, 200);
    const st = await get('/prometheus/test-connection', { method: 'POST' }); answers.push(st.text);
    assert.equal(JSON.parse(st.text).ready, true); assert.equal(JSON.parse(st.text).version, '2.53.0');
    const tg = await get('/prometheus/targets'); answers.push(tg.text);
    assert.equal(JSON.parse(tg.text).targets.length, 2);
    const cv = await get('/prometheus/coverage?job=windows&instance=10.0.0.1:9182&period=3d'); answers.push(cv.text);
    assert.equal(cv.status, 200);
    assert.equal((await get('/prometheus/coverage?job=x&instance=y&period=7d')).status, 404);
    assert.equal((await get('/prometheus/coverage?job=windows&instance=10.0.0.1:9182&period=30d')).status, 400);
    for (const a of answers) { assert.ok(!a.includes('S3cret-Pa55'), 'password leaked'); assert.ok(!a.includes('svc'), 'username leaked'); }
    // the mock received the credentials server-side
    assert.ok(p.calls.some((c) => c.auth && c.auth.startsWith('Basic ')));
  } finally {
    srv.close(); await p.close(); delete process.env.SQLHC_V2_CONFIG; fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API: Prometheus disabled gives a clear 503', async () => {
  process.env.SQLHC_V2_CONFIG = path.join(os.tmpdir(), 'does-not-exist-v2.json');
  delete require.cache[require.resolve('../../v2/config')]; delete require.cache[require.resolve('../../v2/routes')];
  const app = express();
  app.use('/api/v2', require('../../v2/routes')({ ApiError }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: { code: err.code } })); // eslint-disable-line no-unused-vars
  const srv = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/v2/prometheus/targets`);
    assert.equal(r.status, 503); assert.equal((await r.json()).error.code, 'PROMETHEUS_DISABLED');
  } finally { srv.close(); delete process.env.SQLHC_V2_CONFIG; }
});

test('job naming of the production Prometheus: parse, classify, pair by IP', () => {
  assert.deepEqual(discovery.parseJob('10.20.30.40-Win_exporter-App_Mon'), { ip: '10.20.30.40', exporter: 'Win_exporter', app: 'App_Mon' });
  assert.deepEqual(discovery.parseJob('10.20.30.45_postgres_exporter_Pg_app'), { ip: '10.20.30.45', exporter: 'postgres_exporter', app: 'Pg_app' });
  assert.equal(discovery.parseJob('10.20.30.41-mysqld_exporter').app, '');
  const k = (j) => discovery.kindOfJob(j);
  assert.equal(k('10.20.30.40-Win_exporter-App_Mon'), 'windows_exporter');
  assert.equal(k('1.0.0.125-windows_exporter-AppOne'), 'windows_exporter');
  assert.equal(k('10.0.0.9-wmi_exporter-Old'), 'windows_exporter');
  assert.equal(k('10.20.30.40-sql_exporter-app_mon'), 'sql_exporter');
  assert.equal(k('10.20.30.41-mysqld_exporter'), 'other');
  assert.equal(k('10.20.30.42-mysqld_exporter_Tps_Slave'), 'other');
  assert.equal(k('10.20.30.43-node_exporter_Pgb'), 'other');
  assert.equal(k('10.20.30.44_postgres_exporter_Pg_DC2'), 'other');
  const t = (job, instance, up, labels = {}) => ({ job, instance, up, kind: k(job), stale: false, secondsSinceScrape: 10, labels });
  const h = discovery.hosts([
    t('10.20.30.40-Win_exporter-App_Mon', '10.20.30.40', true, { dbname: 'AppMon', ops: 'RCO' }),
    t('10.20.30.40-sql_exporter-app_mon', '10.20.30.40', false),
    t('1.0.0.9-sql_exporter-OnlySql', '1.0.0.9', true),
    t('10.20.30.41-mysqld_exporter', '10.20.30.41', true),
  ]);
  assert.equal(h.length, 2);
  const idera = h.find((x) => x.ip === '10.20.30.40');
  assert.equal(idera.app, 'app_mon'); assert.equal(idera.dbname, 'AppMon'); assert.equal(idera.ops, 'RCO');
  assert.equal(idera.complete, true); assert.equal(idera.allUp, false);
  assert.equal(h.find((x) => x.ip === '1.0.0.9').complete, false);
});
