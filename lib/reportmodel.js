'use strict';
// One content model for the SQL Server health check report.
// Both renderers (Word in report.js, Confluence in confluence.js) read this model, so the two outputs
// always carry the same sections, order, numbers and wording. Renderers only decide how things look.

const scoring = require('./score');

const GROUP_ORDER = ['Instance', 'High Availability', 'Database', 'Storage', 'Index', 'Performance', 'Availability'];
const TITLE = 'SQL SERVER INSTANCE HEALTH CHECK REPORT';
const REVIEWER = 'Boby Anggoro Putro';
const REVIEWER_ROLE = 'Reviewed By DBA Team Leader';
const COMMIT_TEXT = 'I commit to resolving critical health check findings within 1 month, and non-critical findings within 3 months at the latest.';
const SCORE_NOTE = scoring.NOTE;
const FINAL_NOTE = 'Most thresholds reflect common practice, not official Microsoft figures. Wait statistics and I/O latency are cumulative since SQL Server last started.';
const STATUS_TEXT = { ok: 'Good', warn: 'Needs attention', crit: 'Critical', info: 'Info', nc: 'Not checked' };
const RANK = { nc: 0, info: 0, ok: 1, warn: 2, crit: 3 };

// Score detail: one row per judged check (points earned of 100, databases OK of all) and how the total is made.
function scoreDetailOf(o) {
  const detail = (o && o.detail) || [];
  const num = (v) => (Math.round(Number(v) * 10) / 10).toString();
  const rows = detail.map((d) => ({
    key: d.status, group: d.group || '', title: d.title || d.id || '',
    status: STATUS_TEXT[d.status] || d.status,
    dbs: d.total != null && d.ok != null ? `${d.ok} / ${d.total}` : d.total != null ? `${d.total} / ${d.total}` : '-',
    points: `${num(d.points)} / ${d.max || 100}`,
    cap: d.cap == null ? '-' : num(d.cap),
  }));
  let how = '';
  if (o && o.score != null) {
    how = `Average of ${detail.length} rated checks: ${num(o.average)} points.`;
    how += o.cap ? ` Capped at ${num(o.cap.value)} by "${o.cap.by}" (${STATUS_TEXT[o.cap.status] || o.cap.status}), so the score is ${o.score}.` : ` Score ${o.score}.`;
  }
  return { rows, how, columns: ['Group', 'Check', 'Status', 'Databases OK', 'Points', 'Cap'] };
}

// Four-level severity for the remediation dashboards. A critical check is always Critical.
// A warning is rated by the group it belongs to (adjust here if the team rates them differently).
const SEVERITY_BY_GROUP = {
  'High Availability': 'High', Availability: 'High', Database: 'High',
  Instance: 'Medium', Storage: 'Medium', Performance: 'Medium',
  Index: 'Low',
};
const SEVERITY_ORDER = ['Critical', 'High', 'Medium', 'Low'];
// Checks rated apart from their group: backups are the task of the application operations team.
const SEVERITY_BY_CHECK = { backup: 'Medium', checkdb: 'Medium' };
const severityOf = (c) => (c.key === 'crit' ? 'Critical' : SEVERITY_BY_CHECK[c.id] || SEVERITY_BY_GROUP[c.group] || 'Medium');

function addMonths(date, n) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d;
}
const longDate = (d) => (d ? new Date(d).toLocaleDateString('en-US', { dateStyle: 'long' }) : '-');
const longDateTime = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' }) : '-');
const gb = (mb) => (mb ? `${(mb / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} GB` : '-');
const gbMax = (mb) => (mb >= 2147483647 ? 'Unlimited (default 2,147,483,647 MB)' : gb(mb));

// check status as stored by the checks -> report key
const keyOf = (s) => (s === 'na' ? 'nc' : s);

function buildSqlModel({ sess, health, pic = '', reviewer = REVIEWER, date }) {
  const info = (sess && sess.info) || {};
  const when = date instanceof Date ? date : new Date(date || Date.now());
  const host = sess.host;
  const rankOf = (g) => { const i = GROUP_ORDER.indexOf(g); return i < 0 ? GROUP_ORDER.length : i; };
  const checks = (health.checks || []).map((c, i) => ({ c, i }))
    .sort((x, y) => (rankOf(x.c.group) - rankOf(y.c.group)) || (x.i - y.i)).map((x) => x.c)
    .map((c) => ({ ...c, key: keyOf(c.status), statusText: STATUS_TEXT[keyOf(c.status)] || 'Info' }));
  const counts = health.counts || { ok: 0, warn: 0, crit: 0, info: 0, na: 0 };
  // Recompute when the saved score predates the per-check detail (older runs): same checks, same formula.
  const score = health.score && health.score.overall && Array.isArray(health.score.overall.detail) ? health.score : scoring.summarize(checks);
  const overallKey = health.overall === 'info' || !health.overall ? 'info' : health.overall;
  const issues = checks.filter((c) => c.key === 'warn' || c.key === 'crit').sort((a, b) => RANK[b.key] - RANK[a.key]);
  const server = info.serverName || host;

  // ----- findings table
  const items = issues.map((c, i) => ({
    no: i + 1,
    title: c.title,
    text: `${c.title}: ${c.summary}`,
    steps: c.advice || 'Review the detail of this finding in the report and correct it.',
    critical: c.key === 'crit',
    classification: c.key === 'crit' ? 'Critical' : 'Non-critical',
    severity: severityOf(c),
    group: c.group,
    due: longDate(addMonths(when, c.key === 'crit' ? 1 : 3)),
    dueIso: addMonths(when, c.key === 'crit' ? 1 : 3).toISOString().slice(0, 10),
    // per-database checks: databases OK / all, so a re-run can show partial progress
    ratio: c.ratio && Number(c.ratio.total) > 0 ? { ok: Number(c.ratio.ok), total: Number(c.ratio.total) } : null,
  }));
  const dayAfter = (n) => { const d = addMonths(when, n); d.setDate(d.getDate() + 1); return longDate(d); };
  const parts = [];
  if (items.some((f) => f.critical)) parts.push(`${dayAfter(1)} (after the critical findings are due)`);
  if (items.some((f) => !f.critical)) parts.push(`${dayAfter(3)} (after the non-critical findings are due)`);
  const findings = {
    heading: 'Findings Classification and Remediation Commitment',
    items,
    emptyText: 'No finding requires remediation based on this health check.',
    dueNote: `Due dates are counted from the health check date (${longDate(when)}): critical findings 1 month, non-critical findings 3 months. The Status column is for the PIC to fill in.`,
    reminder: parts.length ? `run the Health Check again on or after ${parts.join(' and on or after ')} to verify that the remediation is complete.` : '',
    pic, commit: COMMIT_TEXT,
  };

  // ----- 1. executive summary
  const exec = {
    overall: { key: overallKey, text: STATUS_TEXT[overallKey] },
    score: { key: score.overall.level || 'na', text: score.overall.score == null ? 'Not rated' : `${score.overall.score} / 100 (${score.overall.label})` },
    server: `${info.serverName || '-'} (${host})`,
    sqlServer: `${info.edition || '-'}, version ${info.version || '-'} ${info.level || ''}`.trim(),
    checkResults: `${counts.ok} good, ${counts.warn} need attention, ${counts.crit} critical, ${counts.info || 0} info, ${counts.na || 0} not checked (out of ${checks.length} checks)`,
    groups: (score.groups || []).map((g) => ({
      group: g.group, level: g.level || 'na',
      score: g.score == null ? '-' : `${g.score} / 100`, rating: g.score == null ? 'Not rated' : g.label,
      warn: String(g.counts.warn), crit: String(g.counts.crit),
    })),
    scoreNote: SCORE_NOTE,
    scoreDetail: scoreDetailOf(score.overall),
    nums: { total: checks.length, issues: issues.length, crit: counts.crit || 0, warn: counts.warn || 0, ok: counts.ok || 0, info: counts.info || 0, na: counts.na || 0, score: score.overall.score, rating: score.overall.label || '' },
    followUp: issues.length
      ? `Of ${checks.length} checks, ${issues.length} require follow-up. The summary of findings and recommendations is below.`
      : `Of ${checks.length} checks, none exceeded the warning threshold.`,
    keyFindings: issues.map((c) => `${c.title} (${c.statusText}): ${c.summary}`),
    priority: issues.filter((c) => c.advice).map((c) => `${c.title}: ${c.advice}`),
  };

  // ----- 2. instance specification
  const startMs = info.startTime ? Date.parse(info.startTime) : null;
  const upDays = startMs ? Math.max(0, (when.getTime() - startMs) / 86400000) : null;
  const spec = [
    ['Server name', info.serverName || '-'], ['Connection address', host], ['Machine name', info.machineName || '-'],
    ['Instance', info.instance || 'Default instance'], ['Edition', info.edition || '-'],
    ['Version / service level', `${info.version || '-'} / ${info.level || '-'}`],
    ['Logical CPU', info.cpuCount ?? 'Not available'], ['Physical memory', gb(info.memoryMb)],
    ['Max server memory', gbMax(info.maxServerMemoryMb)], ['MAXDOP / cost threshold', `${info.maxdop ?? '-'} / ${info.ctfp ?? '-'}`],
    ['Always On Availability Groups', info.hadr ? 'Enabled' : 'Disabled'],
    ['SQL Server started', startMs ? `${longDateTime(startMs)} (${Math.floor(upDays)} days)` : '-'],
  ].map(([k, v]) => [k, String(v)]);

  // ----- 2b. topology: Always On / log shipping / mirroring and the other nodes
  const topology = (() => {
    const t = (sess && sess.topology) || { types: [], nodes: [] };
    const results = (sess && sess.sqlResults) || [];
    const byAddr = new Map(results.map((r) => [String(r.address || ''), r]));
    const nodes = (t.nodes || []).map((n) => {
      const r = byAddr.get(String(n.address || '')) || results.find((x) => x.name && n.name && String(x.name).toLowerCase() === String(n.name).toLowerCase()) || (n.self ? results.find((x) => x.self) : null);
      const i = (r && r.info) || (n.self ? info : null) || {};
      const hs = r && r.health && r.health.score && r.health.score.overall;
      const hc = r && r.health ? r.health.counts || {} : null;
      return {
        name: n.name, address: n.address || '-', role: n.role || '-', via: n.via || '-', self: !!n.self,
        edition: i.edition || '-', version: i.version ? `${i.version}${i.level ? ` ${i.level}` : ''}` : '-',
        cpu: i.cpuCount != null ? String(i.cpuCount) : '-', memory: i.memoryMb ? gb(i.memoryMb) : '-',
        checked: !!(r && r.health),
        score: hs && hs.score != null ? `${hs.score} / 100` : (r && r.health ? 'Not rated' : 'Not checked'),
        issues: hc ? `${hc.crit || 0} critical, ${hc.warn || 0} warning` : (r && r.error ? 'Check failed' : '-'),
      };
    });
    const types = t.types || [];
    return {
      types, nodes,
      summary: types.length
        ? `${types.join(', ')} detected: ${nodes.length} node${nodes.length === 1 ? '' : 's'} (${nodes.filter((n) => !n.self).length} other than the connected instance).`
        : 'Standalone instance: no Always On, log shipping or database mirroring was detected.',
    };
  })();

  // ----- 3. check results, grouped
  const groups = [];
  for (const c of checks) {
    let g = groups[groups.length - 1];
    if (!g || g.name !== c.group) { g = { no: groups.length + 1, name: c.group, checks: [] }; groups.push(g); }
    g.checks.push({
      title: c.title, key: c.key, statusText: c.statusText, summary: c.summary || '',
      table: c.table && c.table.rows && c.table.rows.length ? c.table : null,
      basis: c.basis || '-', advice: c.advice || '', script: c.script || '',
    });
  }

  // ----- 4. final conclusion
  const conclusion = {
    rows: checks.map((c) => [c.group, c.title, c.key, c.statusText]),
    text: issues.length
      ? `Overall condition: ${STATUS_TEXT[overallKey]}. Prioritize follow-up on ${issues.slice(0, 3).map((c) => c.title).join(', ')}${issues.length > 3 ? ' and the other flagged checks' : ''}, then re-run the checks to verify the fixes.`
      : 'Overall condition: Good. Run the checks periodically to monitor trends.',
    note: FINAL_NOTE,
  };

  return {
    title: TITLE,
    serverLine: `Server ${server}${sess.label ? ` (${sess.label})` : ''}`,
    checksLine: `Checks run ${longDateTime(Date.parse(health.generatedAt))} (${Math.round((health.durationMs || 0) / 1000)} seconds), read-only via DMVs, catalog views, and msdb`,
    date: when, dateText: longDate(when), pic, reviewer: reviewer || REVIEWER, reviewerRole: REVIEWER_ROLE, server, host,
    findings, exec, spec, topology, groups, conclusion, checkCount: checks.length,
  };
}

module.exports = { SEVERITY_ORDER, severityOf, buildSqlModel, REVIEWER, addMonths, GROUP_ORDER, COMMIT_TEXT, STATUS_TEXT, longDate };
