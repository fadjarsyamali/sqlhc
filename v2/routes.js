'use strict';
// SQLHC V2 API (/api/v2/*). Separate from the V1 API; V1 routes are not touched.
const express = require('express');
const v2config = require('./config');
const { createClient, PromError, seconds } = require('./prometheus/client');
const discovery = require('./prometheus/discovery');
const sqlchecks = require('./sqlchecks');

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
  const sourceOf = (cfg, id) => {
    const src = id ? cfg.sources.find((x) => x.id === id) : cfg.sources.find((x) => x.enabled) || cfg.sources[0];
    if (!src) throw new ApiError(404, 'UNKNOWN_SOURCE', 'That Prometheus source is not configured.');
    if (!src.enabled) throw new ApiError(503, 'PROMETHEUS_DISABLED', `Prometheus source "${src.name}" is not enabled. Set "enabled" and "baseUrl" in config/v2.json.`);
    return src;
  };
  const clients = new Map();
  const clientOf = (cfg, id) => {
    const src = sourceOf(cfg, id);
    const key = JSON.stringify(src);
    if (clients.has(key)) return clients.get(key);
    try { const c = createClient(src); clients.set(key, c); return c; } catch (e) { throw toApi(e); }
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
    const enabled = cfg.sources.filter((x) => x.enabled);
    if (!enabled.length) sourceOf(cfg); // throws the "not enabled" error
    const sources = await Promise.all(enabled.map(async (src) => {
      const t0 = Date.now();
      try {
        const client = clientOf(cfg, src.id);
        const ready = await client.ready();
        const build = ready.ready ? await client.buildInfo() : null;
        return { id: src.id, name: src.name, ready: ready.ready, httpStatus: ready.status, version: build && build.version ? build.version : null, latencyMs: Date.now() - t0 };
      } catch (e) { const a = toApi(e); return { id: src.id, name: src.name, ready: false, error: a.message, code: a.code, latencyMs: Date.now() - t0 }; }
    }));
    if (sources.length === 1 && sources[0].code) throw new ApiError(502, sources[0].code, sources[0].error);
    res.json({ prometheus: v2config.publicView(cfg), ready: sources.every((x) => x.ready), version: sources[0].version || null, latencyMs: Math.max(...sources.map((x) => x.latencyMs)), sources });
  };
  router.get('/prometheus/status', wrap(status));
  router.post('/prometheus/test-connection', wrap(status));

  router.get('/prometheus/metrics', wrap(async (req, res) => {
    const { cfg } = state();
    const client = clientOf(cfg, req.query.source ? String(req.query.source) : null);
    try { res.json(await cached(`metrics:${req.query.source || ''}`, 300000, () => discovery.metrics(client))); } catch (e) { throw toApi(e); }
  }));

  // targets of every enabled source, tagged with the source; a source that fails is reported, the others still work
  const sourceErrors = new Map();
  const targetsOf = async (cfg) => {
    const enabled = cfg.sources.filter((x) => x.enabled);
    if (!enabled.length) sourceOf(cfg);
    const lists = await Promise.all(enabled.map(async (src) => {
      try {
        const list = await cached(`targets:${src.id}:${src.baseUrl}`, 60000, () => discovery.targets(clientOf(cfg, src.id), src));
        sourceErrors.delete(src.id);
        return list.map((t) => ({ ...t, source: src.id, sourceName: src.name }));
      } catch (e) {
        if (enabled.length === 1) throw e;
        sourceErrors.set(src.id, { source: src.id, name: src.name, error: toApi(e).message });
        return [];
      }
    }));
    return lists.flat();
  };
  const errorsOf = (cfg) => cfg.sources.filter((x) => x.enabled && sourceErrors.has(x.id)).map((x) => sourceErrors.get(x.id));
  const findHost = async (cfg, ip, source) => {
    let list;
    try { list = discovery.hosts(await targetsOf(cfg)); } catch (e) { throw toApi(e); }
    const hits = list.filter((h) => h.ip === ip && (!source || h.source === source));
    if (!hits.length) throw new ApiError(404, 'UNKNOWN_HOST', 'That IP has no windows_exporter or sql_exporter target in Prometheus.');
    if (hits.length > 1) throw new ApiError(409, 'AMBIGUOUS_HOST', `That IP is reported by several Prometheus sources (${hits.map((h) => h.sourceName || h.source).join(', ')}); choose one.`);
    return hits[0];
  };
  router.get('/prometheus/targets', wrap(async (req, res) => {
    const { cfg } = state();
    try { const targets = await targetsOf(cfg); res.json({ targets, sourceErrors: errorsOf(cfg) }); } catch (e) { throw toApi(e); }
  }));

  // SQL Server hosts: windows_exporter + sql_exporter paired by IP (the target list for an assessment).
  router.get('/prometheus/hosts', wrap(async (req, res) => {
    const { cfg } = state();
    try { const h = discovery.hosts(await targetsOf(cfg)); res.json({ hosts: h, total: h.length, complete: h.filter((x) => x.complete).length, sourceErrors: errorsOf(cfg) }); } catch (e) { throw toApi(e); }
  }));

  // Which registry entries can run for one host (by IP): metric names of its own exporter targets.
  const registry = require('./registry');
  router.get('/prometheus/host-metrics', wrap(async (req, res) => {
    const { cfg } = state();
    const host = await findHost(cfg, String(req.query.ip || ''), req.query.source ? String(req.query.source) : null);
    const names = { windows_exporter: [], sql_exporter: [] };
    try {
      for (const t of host.windows) names.windows_exporter.push(...await discovery.targetMetrics(clientOf(cfg, host.source), t));
      for (const t of host.sql) names.sql_exporter.push(...await discovery.targetMetrics(clientOf(cfg, host.source), t));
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
    const tgt = list.find((t) => t.job === job && t.instance === instance && (!req.query.source || t.source === String(req.query.source)));
    if (!tgt) throw new ApiError(404, 'UNKNOWN_TARGET', 'That job and instance are not reported by Prometheus.');
    const end = Math.floor(Date.now() / 1000), start = end - days * 86400;
    let step;
    try { step = seconds(cfg.prometheus.queryStep); } catch (e) { throw toApi(e); }
    try { res.json({ period, requested: { start, end }, ...(await discovery.coverage(clientOf(cfg, tgt.source), { job, instance }, start, end, step)) }); } catch (e) { throw toApi(e); }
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

  // ---------- real assessments ----------
  const assess = require('./assess');
  const store = require('./store');
  const history = require('../lib/history');
  const running = new Set();

  // latest V1 SQL health results that can supply the point-in-time part (same server address first)
  router.get('/v1-results', wrap(async (req, res) => {
    const ip = String(req.query.ip || '');
    const nodes = history.list().flatMap((r) => r.nodes.map((n) => ({ id: n.id, address: n.address, name: n.name, label: n.label || r.label, generatedAt: n.generatedAt, score: n.score, match: n.address === ip })));
    nodes.sort((a, b) => (b.match - a.match) || String(b.generatedAt).localeCompare(String(a.generatedAt)));
    res.json({ results: nodes.slice(0, 50) });
  }));

  // Point-in-time SQL checks run by V2 itself: SQL users from config/credentials.json (server-side only, as V1),
  // the light V1 checks (unless a V1 result was chosen) and the V2 read-only checks. Never throws: a failure is reported.
  async function directSql(ip, port, withV1) {
    const creds = require('../lib/creds'), sqlMod = require('../lib/sql'), sqlHealth = require('../lib/sqlhealth');
    try {
      const c = creds.load(ip);
      if (!c.sql.length) return { error: 'No SQL user in the credential file for this server.' };
      let info = null, cand = null, lastErr = null;
      for (const u of c.sql) {
        try { info = await sqlMod.getServerInfo({ host: ip, port, user: u.user, password: u.password }); cand = u; break; } catch (e) { lastErr = e; if (e.code !== 'SQL_AUTH') break; }
      }
      if (!info) return { error: `SQL login failed: ${lastErr ? lastErr.message : 'no user accepted'}` };
      let v1 = null;
      if (withV1) {
        const light = sqlHealth.catalog(info).filter((x) => !x.heavy).map((x) => x.id);
        v1 = (await sqlHealth.run({ host: ip, port, user: cand.user, password: cand.password, info, selected: light })).health;
      }
      const pool = sqlMod.newPool({ host: ip, port, user: cand.user, password: cand.password, requestTimeout: 120000, appName: 'SQLHealthCheck-V2' });
      await pool.connect();
      try {
        const results = await sqlchecks.run({ q: async (t) => (await pool.request().query(t)).recordset, info });
        log(`v2 direct SQL ${ip}: ${results.length} results as ${cand.user}`);
        return { results, v1, server: info.serverName, user: cand.user, checkedAt: new Date().toISOString() };
      } finally { pool.close().catch(() => {}); }
    } catch (e) {
      return { error: String(e.message || e).slice(0, 300) };
    }
  }

  router.post('/assessments', wrap(async (req, res) => {
    const { cfg, error } = state();
    if (error) throw new ApiError(400, 'V2_CONFIG', error);
    const b = req.body || {};
    const ip = String(b.ip || ''), period = String(b.period || '7d');
    if (!(period in assess.PERIODS)) throw new ApiError(400, 'BAD_INPUT', 'period must be 24h, 3d, 7d or 14d.');
    const { weights } = v2config.loadWeights(cfg);
    const host = await findHost(cfg, ip, b.source ? String(b.source) : null);
    let v1 = null;
    if (b.v1Id) {
      v1 = history.get(String(b.v1Id));
      if (!v1) throw new ApiError(404, 'NOT_FOUND', 'That V1 health check result was not found.');
      v1 = v1.health || v1;
    }
    const runKey = `${host.source}|${ip}`;
    const wantSql = b.sqlDirect !== false;
    const sqlPort = Number(b.sqlPort) || 1433;
    if (sqlPort < 1 || sqlPort > 65535) throw new ApiError(400, 'BAD_INPUT', 'sqlPort must be between 1 and 65535.');
    if (running.has(runKey)) throw new ApiError(409, 'BUSY', 'An assessment of this server is already running.');
    running.add(runKey);
    try {
      let sqlDirect = null;
      if (wantSql) {
        sqlDirect = await directSql(ip, sqlPort, !v1);
        if (sqlDirect.v1) v1 = sqlDirect.v1;
      }
      const snap = await assess.run({ client: clientOf(cfg, host.source), cfg: { ...cfg, prometheus: sourceOf(cfg, host.source) }, weights, host, period, v1, sqlDirect });
      store.save(snap);
      log(`v2 assessment ${snap.id}: ${snap.result.rawScore} ${snap.result.finalGrade && snap.result.finalGrade.grade} in ${snap.durationMs} ms`);
      res.json(snap);
    } catch (e) { throw toApi(e); } finally { running.delete(runKey); }
  }));
  router.get('/assessments', wrap(async (req, res) => res.json({ assessments: store.list() })));
  router.get('/assessments/:id', wrap(async (req, res) => {
    const s = store.get(req.params.id);
    if (!s) throw new ApiError(404, 'NOT_FOUND', 'Assessment not found.');
    res.json(s);
  }));

  // Publish one saved assessment to Confluence (targets from config/confluence.json, as V1). Each target is
  // published on its own; success only when Confluence returns the page.
  router.post('/assessments/:id/confluence', wrap(async (req, res) => {
    const snap = store.get(req.params.id);
    if (!snap) throw new ApiError(404, 'NOT_FOUND', 'Assessment not found.');
    if (snap.demo) throw new ApiError(400, 'BAD_INPUT', 'Demo data is not published to Confluence.');
    const confluence = require('../lib/confluence');
    const v2conf = require('./confluence');
    const all = confluence.listTargets();
    if (!all.length) throw new ApiError(400, 'CONFLUENCE_NOT_CONFIGURED', 'No Confluence target in config/confluence.json.');
    const known = new Map(all.map((t) => [t.name.toLowerCase(), t.name]));
    const asked = Array.isArray((req.body || {}).targets) ? req.body.targets.map((n) => String(n).trim()).filter(Boolean) : [];
    const bad = asked.filter((n) => !known.has(n.toLowerCase()));
    if (bad.length) throw new ApiError(400, 'CONFLUENCE_TARGET', `Unknown Confluence target: ${bad.join(', ')}.`);
    const targets = asked.length ? [...new Set(asked.map((n) => known.get(n.toLowerCase())))] : [(all.find((t) => t.default) || all[0]).name];
    const html = v2conf.buildV2Storage(snap);
    const results = [];
    for (const name of targets) {
      try {
        const page = await confluence.withTarget(name, () => confluence.publish({ title: v2conf.titleOf(snap), html }));
        if (!page || !page.id) throw new Error('Confluence did not confirm the page.');
        log(`v2 confluence [${name}] ${snap.id}: page ${page.id}`);
        results.push({ target: name, ok: true, id: page.id, title: page.title, url: page.url, updated: page.updated });
      } catch (e) {
        log(`v2 confluence [${name}] ${snap.id} failed: ${e.message}`);
        results.push({ target: name, ok: false, error: confluence.explain(e) });
      }
    }
    if (!results.some((x) => x.ok)) throw new ApiError(502, 'CONFLUENCE_FAILED', results.map((x) => `${x.target}: ${x.error}`).join(' | '), { results });
    res.json({ ok: true, results });
  }));
  router.get('/confluence/targets', wrap(async (req, res) => {
    res.json({ targets: require('../lib/confluence').listTargets().map(({ name, type, host, spaceKey, default: def }) => ({ name, type, host, spaceKey, default: def })) });
  }));

  log('v2 routes mounted at /api/v2');
  return router;
};
