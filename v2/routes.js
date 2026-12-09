'use strict';
// SQLHC V2 API (/api/v2/*). Separate from the V1 API; V1 routes are not touched.
const express = require('express');
const v2config = require('./config');
const { createClient, PromError, seconds } = require('./prometheus/client');
const discovery = require('./prometheus/discovery');

const PERIODS = { '24h': 1, '3d': 3, '7d': 7, '14d': 14 };

module.exports = function v2Routes({ ApiError, log = () => {} }) {
  const router = express.Router();
  router.use(express.json({ limit: '20kb' }));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  // Config is read per request so a change in config/v2.json needs no restart; a broken file disables V2 only.
  const state = () => {
    let cfg, error = null;
    try { cfg = v2config.load(); } catch (e) { error = e.message; cfg = v2config.load({}, '__none__'); }
    return { cfg, error };
  };
  const toApi = (e) => {
    if (!(e instanceof PromError)) return e;
    const status = { config: 400, auth: 502, network: 502, timeout: 504, http: 502, malformed: 502, too_large: 413, query: 400 }[e.kind] || 502;
    return new ApiError(status, `PROMETHEUS_${e.kind.toUpperCase()}`, e.message);
  };
  const clientOf = (cfg) => {
    if (!cfg.prometheus.enabled) throw new ApiError(503, 'PROMETHEUS_DISABLED', 'Prometheus is not enabled. Set "prometheus.enabled" and "prometheus.baseUrl" in config/v2.json.');
    try { return createClient(cfg.prometheus); } catch (e) { throw toApi(e); }
  };
  // short cache for discovery answers (metric names and targets change rarely)
  const cache = new Map();
  const cached = async (k, ttlMs, fn) => {
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await fn();
    cache.set(k, { at: Date.now(), value });
    return value;
  };

  router.get('/health', wrap(async (req, res) => {
    const { cfg, error } = state();
    const { validation } = v2config.loadWeights(cfg);
    res.json({ ok: !error && validation.ok, version: '2.0.0-dev', configError: error, prometheus: v2config.publicView(cfg), weights: validation });
  }));

  router.get('/weights', wrap(async (req, res) => {
    const { cfg } = state();
    const { weights, validation } = v2config.loadWeights(cfg);
    res.json({ validation, grades: weights.grades || [], overrides: weights.overrides || [],
      categories: Object.entries(weights.categories || {}).map(([id, c]) => ({ id, name: c.name, weight: c.weight, parameters: Object.entries(c.parameters).map(([pid, [name, w]]) => ({ id: pid, name, weight: w })) })) });
  }));

  const status = async (req, res) => {
    const { cfg, error } = state();
    if (error) throw new ApiError(400, 'V2_CONFIG', error);
    const client = clientOf(cfg);
    const t0 = Date.now();
    try {
      const ready = await client.ready();
      const build = ready.ready ? await client.buildInfo() : null;
      res.json({ prometheus: v2config.publicView(cfg), ready: ready.ready, httpStatus: ready.status, version: build && build.version ? build.version : null, latencyMs: Date.now() - t0 });
    } catch (e) { throw toApi(e); }
  };
  router.get('/prometheus/status', wrap(status));
  router.post('/prometheus/test-connection', wrap(status));

  router.get('/prometheus/metrics', wrap(async (req, res) => {
    const { cfg } = state();
    const client = clientOf(cfg);
    try { res.json(await cached('metrics', 300000, () => discovery.metrics(client))); } catch (e) { throw toApi(e); }
  }));

  const targetsOf = (cfg) => cached('targets', 60000, () => discovery.targets(clientOf(cfg), cfg.prometheus));
  router.get('/prometheus/targets', wrap(async (req, res) => {
    const { cfg } = state();
    try { res.json({ targets: await targetsOf(cfg) }); } catch (e) { throw toApi(e); }
  }));

  // SQL Server hosts: windows_exporter + sql_exporter paired by IP (the target list for an assessment).
  router.get('/prometheus/hosts', wrap(async (req, res) => {
    const { cfg } = state();
    try { const h = discovery.hosts(await targetsOf(cfg)); res.json({ hosts: h, total: h.length, complete: h.filter((x) => x.complete).length }); } catch (e) { throw toApi(e); }
  }));

  // Which registry entries can run for one host (by IP): metric names of its own exporter targets.
  const registry = require('./registry');
  router.get('/prometheus/host-metrics', wrap(async (req, res) => {
    const { cfg } = state();
    const ip = String(req.query.ip || '');
    let host;
    try { host = discovery.hosts(await targetsOf(cfg)).find((h) => h.ip === ip); } catch (e) { throw toApi(e); }
    if (!host) throw new ApiError(404, 'UNKNOWN_HOST', 'That IP has no windows_exporter or sql_exporter target in Prometheus.');
    const names = { windows_exporter: [], sql_exporter: [] };
    try {
      for (const t of host.windows) names.windows_exporter.push(...await discovery.targetMetrics(clientOf(cfg), t));
      for (const t of host.sql) names.sql_exporter.push(...await discovery.targetMetrics(clientOf(cfg), t));
    } catch (e) { throw toApi(e); }
    const resolved = registry.resolve(names);
    res.json({ host, metrics: { windows_exporter: names.windows_exporter.length, sql_exporter: names.sql_exporter.length },
      parameters: registry.coverage(resolved),
      entries: resolved.map((e) => ({ category: e.category, parameter: e.parameter, exporter: e.exporter, title: e.title, available: e.available, missing: e.missing, fallback: !!e.fallback, usedInstead: !!e.usedInstead })) });
  }));

  // Coverage of one discovered target. Only job/instance pairs Prometheus reported can be asked for (no free PromQL).
  router.get('/prometheus/coverage', wrap(async (req, res) => {
    const { cfg } = state();
    const job = String(req.query.job || ''), instance = String(req.query.instance || '');
    const period = String(req.query.period || '7d');
    if (!(period in PERIODS)) throw new ApiError(400, 'BAD_INPUT', 'period must be 24h, 3d, 7d or 14d.');
    const days = Math.min(PERIODS[period], Number(cfg.prometheus.retentionDays) || 14);
    let list;
    try { list = await targetsOf(cfg); } catch (e) { throw toApi(e); }
    if (!list.some((t) => t.job === job && t.instance === instance)) throw new ApiError(404, 'UNKNOWN_TARGET', 'That job and instance are not reported by Prometheus.');
    const end = Math.floor(Date.now() / 1000), start = end - days * 86400;
    let step;
    try { step = seconds(cfg.prometheus.queryStep); } catch (e) { throw toApi(e); }
    try { res.json({ period, requested: { start, end }, ...(await discovery.coverage(clientOf(cfg), { job, instance }, start, end, step)) }); } catch (e) { throw toApi(e); }
  }));

  // DEMO assessment (simulated data, analysed with the real stats and scoring code) while Prometheus is unreachable.
  const demo = require('./demo');
  router.get('/demo/assessment', wrap(async (req, res) => {
    const period = String(req.query.period || '7d');
    if (!(period in demo.PERIODS)) throw new ApiError(400, 'BAD_INPUT', 'period must be 24h, 3d, 7d or 14d.');
    const { cfg } = state();
    const { weights, validation } = v2config.loadWeights(cfg);
    res.set('Cache-Control', 'no-store').json({ ...demo.assessment({ period, weights }), weightsValidation: validation });
  }));

  log('v2 routes mounted at /api/v2');
  return router;
};
