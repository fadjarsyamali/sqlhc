'use strict';
// What the connected Prometheus actually has: metric names, exporter targets, freshness and data coverage.
// No metric name is assumed: checks later look up their metrics in this capability map.
const { selector } = require('./client');
const { summarize } = require('../stats');

const FAMILY = {
  windows: (n) => /^windows_/.test(n),
  sql: (n) => /^(mssql|sqlserver|sql)_/.test(n),
};

function kindOfJob(job, jobs) {
  if ((jobs.windows || []).includes(job)) return 'windows_exporter';
  if ((jobs.sql || []).includes(job)) return 'sql_exporter';
  if ((jobs.windows || []).length || (jobs.sql || []).length) return 'other';
  if (/windows|wmi/i.test(job)) return 'windows_exporter';
  if (/sql|mssql/i.test(job)) return 'sql_exporter';
  return 'other';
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

module.exports = { metrics, targets, coverage, kindOfJob, FAMILY };
