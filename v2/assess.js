'use strict';
// SQLHC V2 assessment engine (real data): Prometheus history for one host + point-in-time results of the
// latest V1 SQL health check of the same server. Read-only. Produces an immutable snapshot object.
const crypto = require('node:crypto');
const registry = require('./registry');
const discovery = require('./prometheus/discovery');
const { selector, seconds } = require('./prometheus/client');
const { summarize, looksLikeCounter, rateSeries, daysToExhaustion } = require('./stats');
const { score, statusFromStats } = require('./scoring');
const { UNMEASURABLE } = require('./sqlchecks');

const PERIODS = { '24h': 1, '3d': 3, '7d': 7, '14d': 14 };
const ORDER = ['CRITICAL', 'WARNING', 'COLLECTION_ERROR', 'INSUFFICIENT_DATA', 'NOT_AVAILABLE', 'PASS', 'NOT_APPLICABLE'];
const worst = (list) => [...list].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))[0];
const f1 = (v) => (v == null || !Number.isFinite(v) ? '-' : String(Math.round(v * 10) / 10));

// V1 check id (+ group when the id is reused) -> V2 parameters
const V1_MAP = {
  version: [['instance', 'sql_version'], ['instance', 'patch_level']],
  config: [['instance', 'adhoc'], ['instance', 'priority_boost'], ['instance', 'backup_compression']],
  'memory@Instance': [['instance', 'sql_memory']],
  parallelism: [['instance', 'maxdop'], ['instance', 'ctfp']],
  ha: [['ha', 'ag']], ag_nodes: [['ha', 'failover_mode']], hadr: [['ha', 'sync_state'], ['ha', 'sync_health']],
  dbs: [['database', 'db_status'], ['database', 'recovery_model'], ['database', 'auto_shrink'], ['database', 'auto_close'], ['database', 'page_verify'], ['database', 'compat_level']],
  backup: [['backup', 'full_backup'], ['backup', 'log_backup']], checkdb: [['database', 'checkdb']],
  files: [['database', 'file_growth'], ['database', 'growth_type']], vlf: [['database', 'vlf']], tempdb: [['instance', 'tempdb']],
  file_location: [['database', 'file_location'], ['os', 'storage_config']], disk: [['os', 'disk_capacity']], io: [['os', 'disk_latency']],
  missing_index: [['index', 'missing_index']], frag: [['index', 'fragmentation']], idxusage: [['index', 'unused_index'], ['index', 'index_usage']],
  'cpu@Performance': [['os', 'cpu']], 'memory@Performance': [['performance', 'memory_pressure']], waits: [['performance', 'waits']],
  topq_cpu: [['performance', 'cpu_queries']], topq_lreads: [['performance', 'logical_reads']], topq_preads: [['performance', 'physical_reads']],
  topq_elapsed: [['performance', 'query_duration']], qs_status: [['performance', 'query_store']], qs_regress: [['performance', 'plan_analysis']],
  cxpacket: [['performance', 'parallelism']], asyncnet: [['performance', 'waits']], blocking: [['performance', 'blocking']], longtran: [['performance', 'expensive_queries']],
  agent: [['agent', 'failed_jobs'], ['instance', 'agent_service']], clients: [['performance', 'connections']],
};
const V1_STATUS = { ok: 'PASS', warn: 'WARNING', crit: 'CRITICAL', info: 'NOT_APPLICABLE', error: 'COLLECTION_ERROR' };

function fromV1(health) {
  const out = [];
  if (!health || !Array.isArray(health.checks)) return out;
  for (const c of health.checks) {
    const targets = V1_MAP[`${c.id}@${c.group}`] || V1_MAP[c.id];
    const status = V1_STATUS[c.status];
    if (!targets || !status) continue;
    for (const [category, parameter] of targets) {
      out.push({ category, parameter, status, kind: 'point-in-time', source: 'sql:direct (V1 health check)', check: c.id, title: c.title, evidence: c.summary || '', checkedAt: health.generatedAt });
    }
  }
  return out;
}

// One historical entry: range query, per-series statistics, worst series decides.
async function historical(client, e, sel, { start, end, step }) {
  const expr = registry.render(e.promql, sel);
  const r = await client.queryRange(expr, start, end, step);
  let series = (r.data.result || []).map((s) => ({ labels: s.metric || {}, values: s.values || [] }));
  if (!series.length) return { status: 'NOT_AVAILABLE', evidence: 'The query returned no data for this period.', promql: expr };
  let counter = false;
  if (e.counter === 'auto') {
    counter = series.some((s) => looksLikeCounter(s.values));
    if (counter) series = series.map((s) => ({ ...s, values: rateSeries(s.values).map(([t, v]) => [t, e.unit === '/min' ? v * 60 : v]) }));
  }
  const name = (l) => l.volume || l.nic || l.db || l.database || Object.entries(l).filter(([k]) => !['__name__', 'job', 'instance'].includes(k)).map(([k, v]) => `${k}=${v}`).join(', ') || e.title;
  const analysed = series.map((s) => {
    const st = summarize(s.values, { start, end, step: r.step, warn: e.warn, crit: e.crit, higherIsWorse: !e.lowerIsWorse });
    return { name: name(s.labels), stats: st, status: statusFromStats(st), values: s.values };
  });
  const w = analysed.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))[0];
  const s = w.stats, u = e.unit ? ` ${e.unit}` : '';
  const flags = [];
  let extra = '';
  if (e.exhaustion && s.samples) {
    const dte = daysToExhaustion(s.min, s.trendPerDay);
    if (dte != null && dte < 90) extra = ` At the current trend ${w.name} is full in about ${Math.round(dte)} days.`;
    if (dte != null && dte < 14 && w.status === 'CRITICAL') flags.push('disk_exhaustion');
  }
  const band = s.crit && s.crit.samples ? `${f1(s.crit.percent)} % of the time beyond the critical threshold (${e.crit}${u}), longest ${Math.round(s.crit.longestSeconds / 60)} min`
    : s.warn && s.warn.samples ? `${f1(s.warn.percent)} % of the time beyond the warning threshold (${e.warn}${u}), longest ${Math.round(s.warn.longestSeconds / 60)} min`
      : e.warn == null && e.crit == null ? 'no fixed threshold (reported for review)' : 'never beyond the thresholds';
  const evidence = s.samples
    ? `${w.name}: avg ${f1(s.avg)}${u}, p95 ${f1(s.p95)}${u}, ${e.lowerIsWorse ? 'min' : 'max'} ${f1(e.lowerIsWorse ? s.min : s.max)}${u}; ${band}; coverage ${f1(s.coverage * 100)} %.${extra}${analysed.length > 1 ? ` (${analysed.length} series)` : ''}`
    : `${w.name}: no samples in the period.`;
  // thresholds absent: data is shown but cannot fail or pass on its own
  const status = e.warn == null && e.crit == null ? (s.sufficient ? 'NOT_APPLICABLE' : w.status) : w.status;
  const downsample = (vals, max = 600) => { if (vals.length <= max) return vals; const k = Math.ceil(vals.length / max), out = []; for (let i = 0; i < vals.length; i += k) { const c = vals.slice(i, i + k); out.push(c.reduce((a, p) => ((e.lowerIsWorse ? p[1] < a[1] : p[1] > a[1]) ? p : a))); } return out; };
  return {
    status, evidence, promql: expr, flags, counter,
    stats: Object.fromEntries(analysed.slice(0, 12).map((x) => [x.name, { ...x.stats, warn: x.stats.warn && { ...x.stats.warn, windows: x.stats.warn.windows.slice(0, 3) }, crit: x.stats.crit && { ...x.stats.crit, windows: x.stats.crit.windows.slice(0, 3) } }])),
    chart: { unit: e.unit || '', warn: e.warn, crit: e.crit, lower: !!e.lowerIsWorse,
      series: analysed.slice(0, 8).map((x) => ({ name: x.name, points: downsample(x.values.map(([t, v]) => [Number(t), Math.round(Number(v) * 100) / 100])) })) },
  };
}

// Point-in-time values from Prometheus for state/info entries with a known rule.
async function instant(client, e, sel) {
  const expr = registry.render(e.promql, sel);
  const rows = (await client.query(expr)).data.result || [];
  if (e.parameter === 'services') {
    if (!rows.length) return { status: 'NOT_AVAILABLE', evidence: 'No SQL Server related service found by windows_exporter.', promql: expr };
    const list = rows.map((r) => `${r.metric.name} ${r.metric.state}`);
    const engine = rows.filter((r) => /^mssql(server|\$.+)$/i.test(r.metric.name));
    const down = engine.filter((r) => r.metric.state !== 'running');
    return { status: !engine.length ? 'NOT_AVAILABLE' : down.length ? 'CRITICAL' : 'PASS', evidence: `${list.join(', ')}.`, promql: expr };
  }
  if (e.parameter === 'uptime') {
    if (!rows.length) return { status: 'NOT_AVAILABLE', evidence: 'No uptime value.', promql: expr };
    const days = Number(rows[0].value[1]) / 86400;
    return { status: days < 1 ? 'WARNING' : 'PASS', evidence: `Windows up ${f1(days)} days${days < 1 ? ' (restarted in the last 24 hours: cumulative SQL statistics are short)' : ''}.`, promql: expr };
  }
  if (e.parameter === 'os_version') {
    if (!rows.length) return { status: 'NOT_AVAILABLE', evidence: 'No OS information.', promql: expr };
    const m = rows[0].metric;
    return { status: 'NOT_APPLICABLE', evidence: `${m.product || 'Windows'} ${m.version || ''} (support lifecycle judged by the SQL version check).`, promql: expr };
  }
  return null;
}

/**
 * run({ client, cfg, weights, host, period, v1 }) -> snapshot
 * host: an entry of discovery.hosts(); v1: health.json of the latest V1 run of this server (or null)
 */
async function run({ client, cfg, weights, host, period = '7d', v1 = null, sqlDirect = null, now = Date.now() }) {
  const days = Math.min(PERIODS[period] || 7, Number(cfg.prometheus.retentionDays) || 14);
  const step = seconds(cfg.prometheus.queryStep || '60s');
  const end = Math.floor(now / 1000 / step) * step, start = end - days * 86400;
  const t0 = Date.now();
  const names = { windows_exporter: [], sql_exporter: [] };
  const sel = {};
  const sources = {};
  for (const [kind, list] of [['windows_exporter', host.windows], ['sql_exporter', host.sql]]) {
    const t = list[0];
    if (!t) { sources[kind] = { status: 'missing' }; continue; }
    sel[kind] = selector({ job: t.job, instance: t.instance });
    try {
      names[kind] = await discovery.targetMetrics(client, t);
      const cov = await discovery.coverage(client, t, start, end, step);
      sources[kind] = { status: t.up ? 'up' : 'down', job: t.job, metrics: names[kind].length, coverage: cov.coverage, longestGapSeconds: cov.longestGapSeconds, downSeconds: cov.downSeconds, lastScrapeSeconds: t.secondsSinceScrape };
    } catch (err) { sources[kind] = { status: 'error', job: t.job, error: err.message }; }
  }
  const resolved = registry.resolve(names);
  const results = [];
  const tasks = resolved.filter((e) => e.available && sel[e.exporter]).map(async (e) => {
    try {
      const r = e.mode ? await instant(client, e, sel[e.exporter]) : await historical(client, e, sel[e.exporter], { start, end, step });
      if (!r) return;
      results.push({ category: e.category, parameter: e.parameter, kind: e.mode ? 'point-in-time' : 'historical', source: `prometheus:${e.exporter}`, title: e.title, unit: e.unit,
        thresholds: { warn: e.warn, crit: e.crit, direction: e.lowerIsWorse ? 'lower is worse' : 'higher is worse' }, note: e.note || '', secondary: !!e.secondary, fallback: !!e.fallback, ...r });
    } catch (err) {
      results.push({ category: e.category, parameter: e.parameter, kind: 'historical', source: `prometheus:${e.exporter}`, title: e.title, status: 'COLLECTION_ERROR', evidence: err.message, secondary: !!e.secondary });
    }
  });
  await Promise.all(tasks);
  const direct = sqlDirect && Array.isArray(sqlDirect.results) ? sqlDirect.results : [];
  const pit = [...fromV1(v1), ...direct];
  // merge per parameter: primary Prometheus result, then V1 point-in-time; worst status of what was measured
  const merged = [];
  const charts = {};
  for (const [cid, c] of Object.entries(weights.categories)) {
    for (const pid of Object.keys(c.parameters)) {
      const prom = results.filter((r) => r.category === cid && r.parameter === pid);
      const sql = pit.filter((r) => r.category === cid && r.parameter === pid);
      const parts = [...prom, ...sql];
      if (!parts.length) {
        const why = UNMEASURABLE[`${cid}/${pid}`];
        if (why) merged.push({ category: cid, parameter: pid, status: 'NOT_AVAILABLE', kind: 'none', source: 'none', evidence: why });
        continue;
      }
      const measured = parts.filter((p) => !['NOT_AVAILABLE', 'NOT_APPLICABLE'].includes(p.status));
      const status = measured.length ? worst(measured.map((p) => p.status)) : parts.some((p) => p.status === 'NOT_APPLICABLE') ? 'NOT_APPLICABLE' : 'NOT_AVAILABLE';
      const main = prom.find((p) => !p.secondary && p.chart) || prom[0] || sql[0];
      const key = `${cid}/${pid}`;
      if (main.chart) charts[key] = main.chart;
      merged.push({ category: cid, parameter: pid, status, kind: prom.length && sql.length ? 'historical + point-in-time' : main.kind, source: [...new Set(parts.map((p) => p.source))].join(' + '),
        title: main.title, unit: main.unit, thresholds: main.thresholds, note: main.note, promql: main.promql, stats: main.stats,
        flags: [...new Set(parts.flatMap((p) => p.flags || []))],
        evidence: parts.map((p) => (parts.length > 1 ? `[${p.kind === 'historical' ? 'History' : p.source.startsWith('sql') ? 'SQL now' : 'Now'}] ` : '') + p.evidence).join(' ') });
    }
  }
  const result = score(merged, weights);
  return {
    id: `${host.ip.replace(/[^0-9.]/g, '')}_${new Date(now).toISOString().replace(/[-:]/g, '').slice(0, 13)}_${crypto.randomBytes(3).toString('hex')}`,
    demo: false, createdAt: new Date(now).toISOString(), durationMs: Date.now() - t0,
    target: { label: host.app || host.ip, ip: host.ip, source: host.source, sourceName: host.sourceName || '', dbname: host.dbname, ops: host.ops, mapping: { windows_exporter: host.windows[0] || null, sql_exporter: host.sql[0] || null } },
    period: { id: period, days, start, end, step, timezone: cfg.timezone },
    sources: { ...sources, prometheus: { status: 'connected', url: client.options.baseUrl },
      sqlConnection: sqlDirect ? (sqlDirect.error ? { status: 'error', error: sqlDirect.error } : { status: 'direct', checkedAt: sqlDirect.checkedAt, server: sqlDirect.server, user: sqlDirect.user, checks: direct.length + (v1 ? (v1.checks || []).length : 0) })
        : v1 ? { status: 'v1-result', checkedAt: v1.generatedAt, server: v1.serverName || v1.host, checks: (v1.checks || []).length } : { status: 'none' } },
    metricsResolved: resolved.map((e) => ({ category: e.category, parameter: e.parameter, exporter: e.exporter, available: e.available, missing: e.missing })),
    result, charts,
  };
}

module.exports = { run, fromV1, V1_MAP, PERIODS };
