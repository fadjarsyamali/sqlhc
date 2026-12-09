'use strict';
// What the connected Prometheus actually has: metric names, exporter targets, freshness and data coverage.
// No metric name is assumed: checks later look up their metrics in this capability map.
const { selector } = require('./client');
const { summarize } = require('../stats');

const FAMILY = {
  windows: (n) => /^windows_/.test(n),
  sql: (n) => /^(mssql|sqlserver|sql)_/.test(n),
};

// Job naming seen on the production Prometheus: "<ip>-<exporter>-<application>", for example
// "172.18.42.169-Win_exporter-Idera_Mon" and "172.18.42.169-sql_exporter-idera_mon" (instance = bare IP).
// Variants: "_" instead of "-" as separator, Win_exporter / wmi_exporter for Windows, mysqld_exporter etc. for others.
const JOB_RE = /^(\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)[-_]([A-Za-z]+(?:_[A-Za-z]+)*?_exporter)(?:[-_](.*))?$/;
function parseJob(job) {
  const m = JOB_RE.exec(String(job || ''));
  return m ? { ip: m[1].replace(/:\d+$/, ''), exporter: m[2], app: m[3] || '' } : null;
}
function kindOfJob(job, jobs = {}) {
  if ((jobs.windows || []).includes(job)) return 'windows_exporter';
  if ((jobs.sql || []).includes(job)) return 'sql_exporter';
  if ((jobs.windows || []).length || (jobs.sql || []).length) return 'other';
  const p = parseJob(job);
  const exp = p ? p.exporter : String(job || '');
  if (/^(windows|win|wmi)_exporter$/i.test(exp) || (!p && /windows|wmi/i.test(exp))) return 'windows_exporter';
  if (/^(sql|mssql)_exporter$/i.test(exp) || (!p && /sql/i.test(exp) && !/mysql|postgres|pgsql/i.test(exp))) return 'sql_exporter';
  return 'other';
}

// SQL Server hosts: windows_exporter and sql_exporter targets paired by instance (IP).
function hosts(targetList) {
  const by = new Map();
  for (const t of targetList) {
    if (t.kind !== 'windows_exporter' && t.kind !== 'sql_exporter') continue;
    const ip = String(t.instance).replace(/:\d+$/, '');
    const key = `${t.source || ''}|${ip}`;
    const h = by.get(key) || { ip, source: t.source || 'default', sourceName: t.sourceName || '', app: '', dbname: '', ops: '', windows: [], sql: [] };
    const p = parseJob(t.job);
    if (!h.app && p && p.app) h.app = p.app;
    if (t.kind === 'sql_exporter' && p && p.app) h.app = p.app; // sql_exporter name describes the database best
    if (!h.dbname && t.labels.dbname) h.dbname = t.labels.dbname;
    if (!h.ops && t.labels.ops) h.ops = t.labels.ops;
    (t.kind === 'windows_exporter' ? h.windows : h.sql).push({ job: t.job, instance: t.instance, up: t.up, stale: t.stale, secondsSinceScrape: t.secondsSinceScrape });
    by.set(key, h);
  }
  return [...by.values()].map((h) => ({ ...h, complete: h.windows.length > 0 && h.sql.length > 0, allUp: [...h.windows, ...h.sql].every((x) => x.up) }))
    .sort((a, b) => a.app.localeCompare(b.app, 'en', { sensitivity: 'base' }));
}

async function metrics(client) {
  const names = await client.labelValues('__name__');
  const windows = names.filter(FAMILY.windows), sql = names.filter(FAMILY.sql);
  return { total: names.length, windows, sql, other: names.length - windows.length - sql.length };
}

async function targets(client, { jobs = {}, staleAfterSeconds = 300 } = {}) {
  const up = (await client.query('up')).data.result || [];
  let age = [];
  try { age = (await client.query('time() - timestamp(up)')).data.result || []; } catch { /* older Prometheus: freshness unknown */ }
  const key = (m) => `${m.job}\u0000${m.instance}`;
  const ages = new Map(age.map((r) => [key(r.metric), Number(r.value[1])]));
  return up.map((r) => {
    const m = r.metric || {};
    const secs = ages.has(key(m)) ? ages.get(key(m)) : null;
    return {
      job: m.job || '', instance: m.instance || '', kind: kindOfJob(m.job || '', jobs), up: Number(r.value[1]) === 1,
      secondsSinceScrape: secs == null ? null : Math.round(secs), stale: secs != null && secs > staleAfterSeconds,
      labels: Object.fromEntries(Object.entries(m).filter(([k]) => k !== '__name__')),
    };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.job.localeCompare(b.job) || a.instance.localeCompare(b.instance));
}

// Data coverage of one target over a period, from its up series (1 sample per scrape).
async function coverage(client, { job, instance }, start, end, step) {
  const r = await client.queryRange(`up${selector({ job, instance })}`, start, end, step);
  const series = r.data.result || [];
  const s = summarize(series[0] ? series[0].values : [], { start, end, step: r.step, warn: 0.5, higherIsWorse: false });
  return {
    job, instance, start, end, step: r.step, samples: s.samples, expected: s.expected, coverage: s.coverage,
    firstSample: s.firstSample || null, lastSample: s.lastSample || null, longestGapSeconds: s.longestGapSeconds,
    downSeconds: s.warn ? s.warn.seconds : 0, downIncidents: s.warn ? s.warn.incidents : 0,
  };
}

// Metric names one target actually exposes right now (custom sql_exporter collectors differ per server).
async function targetMetrics(client, { job, instance }) {
  const r = await client.query(`count by (__name__) (${selector({ job, instance })})`);
  return (r.data.result || []).map((x) => x.metric.__name__).filter(Boolean).sort();
}

module.exports = { targetMetrics, metrics, targets, coverage, kindOfJob, parseJob, hosts, FAMILY };
