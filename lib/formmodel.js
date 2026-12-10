'use strict';
// Content of the SQL Server report in the layout of "FORM DATABASE HEALTHCHECK v2" (FRM-DBA-HC-01), the form the
// DBA team already uses. Both renderers read this model: the Confluence page (lib/confluence.js) and the Word
// report (lib/report.js), so the two always show the same sections, order, numbers and wording.

const { buildSqlModel } = require('./reportmodel');

const FORM = { title: 'FORM DATABASE HEALTHCHECK v2', code: 'FRM-DBA-HC-01', rev: 'REV 00', group: 'IT Application Support Group', unit: 'DATABASE ADMINISTRATOR' };
// result of an item: lozenge colour and text
const RESULT = { ok: ['Green', 'OK'], warn: ['Yellow', 'NOT OK'], crit: ['Red', 'NOT OK - CRITICAL'], info: ['Blue', 'INFO'], nc: ['Grey', 'NOT CHECKED'] };
const RANK = { nc: 0, info: 1, ok: 2, warn: 3, crit: 4 };
const worstKey = (keys) => keys.reduce((w, k) => (RANK[k] > RANK[w] ? k : w), 'nc');
const SYS_DB = new Set(['master', 'model', 'msdb', 'tempdb']);
const SQL_YEAR = { 17: '2025', 16: '2022', 15: '2019', 14: '2017', 13: '2016', 12: '2014', 11: '2012', 10: '2008' };
const PERF_NOTE = 'To be analysed further by Engineer level 1.';

const sqlRelease = (v) => {
  const [maj, min] = String(v || '').split('.').map(Number);
  if (!maj) return '-';
  return `SQL Server ${maj === 10 && min >= 50 ? '2008 R2' : SQL_YEAR[maj] || `version ${maj}`}`;
};
const firstSentence = (t, n = 170) => { const s = String(t || '').split(/(?<=\.)\s/)[0] || ''; return s.length > n ? `${s.slice(0, n - 1)}...` : s; };
const dateTime = (v) => (v ? new Date(v).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', hour12: false }) : '-');

// A status-like table cell ("OK", "Critical", "Needs attention") -> { key, text } shown as PASSED / NOT PASSED.
function passOf(text) {
  const t = String(text || '').trim();
  if (/^(ok|good|passed|healthy|online)$/i.test(t)) return { key: 'ok', text: 'PASSED' };
  if (/^critical/i.test(t)) return { key: 'crit', text: 'NOT PASSED' };
  if (/^(needs attention|warning|not passed)/i.test(t)) return { key: 'warn', text: 'NOT PASSED' };
  return null;
}
const isStatusColumn = (head) => /^(status|assessment|result)$/i.test(String(head || ''));

function buildFormModel({ sess, health, pic = '', reviewer, acknowledger = '', date, prior = null }) {
  const m = buildSqlModel({ sess, health, pic, reviewer, date: date || new Date(health.generatedAt || Date.now()) });
  const info = sess.info || {};

  // checks of this run (memory appears twice: Instance = max server memory, Performance = PLE)
  const all = (health.checks || []).map((c) => ({ ...c, key: c.status === 'na' ? 'nc' : c.status }));
  const ck = (id, group) => all.find((c) => c.id === id && (!group || c.group === group)) || null;
  const col = (t, name) => (t ? t.columns.findIndex((c) => c.toLowerCase() === name.toLowerCase()) : -1);
  const val = (t, r, name) => { const i = col(t, name); return i < 0 ? '' : String(r[i] ?? ''); };
  const pick = (t, names, keep = () => true) => {
    if (!t) return null;
    const idx = names.map((n) => col(t, n)).filter((i) => i >= 0);
    const rows = t.rows.filter((r) => keep(r));
    return { columns: idx.map((i) => t.columns[i]), rows: rows.map((r) => idx.map((i) => r[i])), total: rows.length };
  };

  // ---------- Server Information: one column per node
  const nodes = (() => {
    const t = sess.topology; const results = sess.sqlResults || [];
    if (t && Array.isArray(t.nodes) && t.nodes.length > 1) {
      return t.nodes.map((n) => {
        const r = results.find((x) => String(x.address || '') === String(n.address || '')) || (n.self ? results.find((x) => x.self) : null);
        const mine = String(n.address || '') === String(sess.host || '');
        return { name: n.name, address: n.address, role: n.role, mine, info: (r && r.info) || (mine ? info : null), health: (r && r.health) || (mine ? health : null) };
      });
    }
    return [{ name: info.machineName || info.serverName || sess.host, address: sess.host, role: sess.role || 'Standalone', mine: true, info, health }];
  })();
  const disksOf = (hl) => {
    const c = hl && (hl.checks || []).find((x) => x.id === 'disk');
    if (!c || !c.table) return ['-'];
    return c.table.rows.map((r) => `Disk ${val(c.table, r, 'Volume')} ${val(c.table, r, 'Total (GB)')} GB (free ${val(c.table, r, 'Free (GB)')} GB)`);
  };
  const nv = (n, fn) => (n.info ? fn(n.info) ?? '-' : 'Not checked');
  const SRV = [
    ['Hostname', (n) => nv(n, (i) => i.machineName || n.name)],
    ['Domain name', (n) => nv(n, (i) => i.domain || '-')],
    ['IP Address', (n) => n.address || '-'],
    ['Operating System', (n) => nv(n, (i) => i.os || '- (needs SQL Server 2017 or later)')],
    ['SQL Server edition', (n) => nv(n, (i) => i.edition)],
    ['CPU Count (logical)', (n) => nv(n, (i) => (i.cpuCount != null ? String(i.cpuCount) : '-'))],
    ['Total Physical Memory', (n) => nv(n, (i) => (i.memoryMb ? `${Math.round(i.memoryMb / 1024)} GB` : '-'))],
    ['Max server memory', (n) => nv(n, (i) => (i.maxServerMemoryMb ? (i.maxServerMemoryMb >= 2147483647 ? 'Unlimited (default)' : `${Math.round((i.maxServerMemoryMb / 1024) * 10) / 10} GB`) : '-'))],
    ['Storage', (n) => (n.health ? disksOf(n.health) : ['-'])],
    ['Role', (n) => `${n.role || '-'}${n.mine && nodes.length > 1 ? ' (this report)' : ''}`],
  ];
  // cell value: a string, or an array of lines
  const server = { columns: ['Server Information', ...nodes.map((n) => n.name || n.address)], rows: SRV.map(([k, fn]) => [k, ...nodes.map(fn)]) };

  // ---------- Database Information
  const dbsC = ck('dbs'); const dbsT = dbsC && dbsC.table;
  const userDbs = dbsT ? dbsT.rows.map((r) => val(dbsT, r, 'Database')).filter((d) => d && !SYS_DB.has(d.toLowerCase())) : [];
  const database = [
    ['Instance Name', info.instance || 'MSSQLSERVER (default instance)'],
    ['Database Name', userDbs.length ? `${userDbs.length} user database${userDbs.length === 1 ? '' : 's'}` : (dbsC ? 'No user database' : '-')],
    ['Machine name', info.machineName || '-'],
    ['Version/Release', `${sqlRelease(info.version)} (${[info.version, info.level].filter(Boolean).join(' ') || '-'})`],
    ['Edition', info.edition || '-'],
    ['SQL Server started', info.startTime ? dateTime(info.startTime) : '-'],
  ];

  // ---------- Executive Summary: one row per item
  const recovery = (() => {
    if (!dbsT || col(dbsT, 'Recovery') < 0) return { key: 'nc', result: 'Not checked' };
    const bad = dbsT.rows.filter((r) => !SYS_DB.has(val(dbsT, r, 'Database').toLowerCase()) && val(dbsT, r, 'Recovery').toUpperCase() !== 'FULL').map((r) => `${val(dbsT, r, 'Database')} (${val(dbsT, r, 'Recovery')})`);
    // INFO, not NOT OK: utility databases (DBA tools, staging) are often SIMPLE on purpose and the database check
    // does not rate it, so it is not a tracked finding. The DBA confirms these are not production data.
    return bad.length ? { key: 'info', result: `Not FULL (verify these are not production databases): ${bad.slice(0, 6).join(', ')}${bad.length > 6 ? ` and ${bad.length - 6} more` : ''}` } : { key: 'ok', result: 'All user databases use FULL recovery' };
  })();
  const locC = ck('file_location');
  const loc = (temp) => {
    if (!locC || !locC.table) return { key: 'nc', result: 'Not checked' };
    const t = locC.table;
    const rows = t.rows.filter((r) => { const d = val(t, r, 'Database').toLowerCase(); return temp ? d === 'tempdb' : !SYS_DB.has(d); });
    const onC = rows.filter((r) => val(t, r, 'Drive') === 'C:');
    if (onC.length) return { key: 'warn', result: `${onC.length} file(s) on drive C:${temp ? '' : ` (${[...new Set(onC.map((r) => val(t, r, 'Database')))].slice(0, 5).join(', ')})`}` };
    const same = temp ? [] : [...new Set(rows.filter((r) => /same drive/.test(val(t, r, 'Finding'))).map((r) => val(t, r, 'Database')))];
    const drives = [...new Set(rows.map((r) => val(t, r, 'Drive')))].join(', ');
    return { key: 'ok', result: `On ${drives || '-'}${same.length ? `; data and log share a drive in ${same.length} database(s)` : ''}` };
  };
  const parC = ck('parallelism');
  const param = (re, label) => {
    if (!parC) return { key: 'nc', result: 'Not checked' };
    const t = parC.table; const r = t && t.rows.find((x) => re.test(val(t, x, 'Parameter')));
    if (!r) return { key: parC.key, result: firstSentence(parC.summary) };
    const a = val(t, r, 'Assessment');
    // the check's own status decides; a row that reads OK / Normal / Changed from the default is fine
    const k = parC.key === 'ok' || parC.key === 'info' || !a || /^(ok|good|normal|changed)/i.test(a) ? (parC.key === 'info' ? 'info' : 'ok') : parC.key;
    return { key: k, result: `${label} ${val(t, r, 'Current value')}${a ? ` (${a})` : ''}` };
  };
  const fromCheck = (c) => (c ? { key: c.key, result: firstSentence(c.summary, 220), from: c } : { key: 'nc', result: 'Not checked' });
  const haChecks = ['ha', 'ag_nodes', 'hadr'].map((id) => ck(id)).filter(Boolean);
  const exec = [
    ['CPU Usage', 'Average total CPU < 80% (critical above 90%)', fromCheck(ck('cpu'))],
    ['Uptime', '< 90 days (controlled restart for patching)', fromCheck(ck('uptime'))],
    ['Version', 'Version still supported by Microsoft (newer than SQL Server 2012)', fromCheck(ck('version'))],
    ['Recovery Model', 'FULL for user databases', recovery],
    ['Tempdb Location', 'Not on drive C:', loc(true)],
    ['MDF LDF Location', 'Not on drive C:; data and log on different drives', loc(false)],
    ['Tempdb File', 'Data files = logical cores (max 8), same size', fromCheck(ck('tempdb'))],
    ['MaxDOP', 'Per Microsoft guidance (not 0)', param(/^Current MAXDOP/i, 'MAXDOP')],
    ['CTfP', 'Above the default of 5 when parallelism is heavy', param(/cost threshold/i, 'Cost threshold')],
    ['Max Memory', 'Max server memory at or below the recommended share of OS memory', fromCheck(ck('memory', 'Instance'))],
    ['Unused Index', 'No index that is never read', fromCheck(ck('idxusage'))],
    ['Missing Index', 'No high-impact missing index', fromCheck(ck('missing_index'))],
    ['PLE', '≥ 1,000 seconds (NOT OK below 1,000)', fromCheck(ck('memory', 'Performance'))],
    ['Index Fragmentation', '< 30% (REBUILD above 30%, REORGANIZE 10-30%)', fromCheck(ck('frag'))],
    ['Last Backup', 'Full backup within 7 days, log backup within 24 hours', fromCheck(ck('backup'))],
    ['Replication / HA', 'Always On, log shipping or mirroring healthy', haChecks.length ? { key: worstKey(haChecks.map((c) => c.key)), result: haChecks.map((c) => firstSentence(c.summary, 120)).join(' ') } : { key: 'nc', result: 'Not checked' }],
  ];
  const inExec = new Set(['cpu', 'uptime', 'version', 'tempdb', 'parallelism', 'memory', 'idxusage', 'missing_index', 'frag', 'backup', 'ha', 'ag_nodes', 'hadr', 'file_location']);
  for (const c of all) if (!inExec.has(c.id)) exec.push([c.title, firstSentence(c.basis, 140), fromCheck(c)]);
  // section each row links to (by section title), or the check it comes from (other checks)
  const EXEC_TARGET = {
    'CPU Usage': 'CPU Pressure Detection', Uptime: 'Uptime Service', Version: 'SQL Server Info', 'Recovery Model': 'Recovery Model Database',
    'Tempdb Location': 'Free Disk Space and Location File Database', 'MDF LDF Location': 'Free Disk Space and Location File Database',
    'Tempdb File': 'Free Disk Space and Location File Database', MaxDOP: 'SQL Server Config Max Degree of Parallelism and Cost Threshold for Parallelism',
    CTfP: 'SQL Server Config Max Degree of Parallelism and Cost Threshold for Parallelism', 'Max Memory': 'Configuration Max Memory',
    'Unused Index': 'Unused Index', 'Missing Index': 'Missing Index', PLE: 'Page Life Expectancy', 'Index Fragmentation': 'Fragment Index',
    'Last Backup': 'SQL Server Database Backup Status',
  };
  const execRows = exec.map(([label, rec, r], i) => ({ no: i + 1, label, rec, key: r.key, result: r.result, targetTitle: EXEC_TARGET[label] || null, check: r.from || (label === 'Replication / HA' ? haChecks[0] : null) }));
  const tally = {
    total: execRows.length,
    notOk: execRows.filter((x) => x.key === 'warn' || x.key === 'crit').length,
    crit: execRows.filter((x) => x.key === 'crit').length,
    ok: execRows.filter((x) => x.key === 'ok').length,
    other: execRows.filter((x) => x.key === 'nc' || x.key === 'info').length,
    warn: execRows.filter((x) => x.key === 'warn').length,
    info: execRows.filter((x) => x.key === 'info').length,
    nc: execRows.filter((x) => x.key === 'nc').length,
  };
  // Summary tiles: one per result, in a fixed colour (critical red, warning yellow, OK green, info blue, not checked grey).
  tally.tiles = [
    { key: 'crit', label: 'CRITICAL', value: tally.crit },
    { key: 'warn', label: 'WARNING', value: tally.warn },
    { key: 'ok', label: 'OK', value: tally.ok },
    { key: 'info', label: 'INFO', value: tally.info },
    { key: 'nc', label: 'NOT CHECKED', value: tally.nc },
  ];

  // ---------- Summary Penyelesaian Temuan
  const carried = new Map(((prior && prior.tracked) || []).map((t) => [t.title, t]));
  const resolved = ((prior && prior.tracked) || []).filter((t) => t.state === 'done' && t.resolvedBy);
  const stateOf = (i) => { const t = carried.get(i.title); return t ? t.state || 'open' : 'open'; };
  const cnt = { open: 0, progress: 0, done: resolved.length };
  for (const i of m.findings.items) cnt[stateOf(i)] = (cnt[stateOf(i)] || 0) + 1;
  const total = cnt.open + cnt.progress + cnt.done;
  const completion = { ...cnt, total, pct: total ? Math.round((cnt.done / total) * 100) : 100 };
  const tracked = m.findings.items.map((i) => {
    const t = carried.get(i.title);
    return { ...i, state: t ? t.state || 'open' : 'open', statusText: t && t.state !== 'open' ? String(t.statusText || t.state).toUpperCase() : 'OPEN',
      pic: t && t.pic && t.pic !== '-' ? t.pic : m.findings.pic, dueText: (t && t.dueText) || i.due };
  });

  // ---------- SQL Server Health Check Report: the 21 sections of the form, in order
  const shown = new Set();
  const sections = [];
  // parts: [{ title?, table }]; checks: the checks behind the section (their advice and scripts are shown)
  const section = (title, { checks = [], rec, key, result, parts, note }) => {
    const list = checks.filter(Boolean);
    list.forEach((c) => shown.add(c));
    sections.push({
      no: sections.length + 1, title,
      key: key || (list.length ? worstKey(list.map((c) => c.key)) : 'nc'),
      rec: rec || [...new Set(list.map((c) => c.basis).filter(Boolean))].join(' '),
      note: note || '',
      result: result || (list.length ? list.map((c) => c.summary).join(' ') : 'Not checked in this run (the check was not selected or could not run).'),
      parts: parts || list.filter((c) => c.table && c.table.rows.length).map((c) => ({ title: list.length > 1 ? c.title : '', table: c.table })),
      checks: list,
    });
  };
  section('SQL Server Info', { checks: [ck('version')], rec: 'Finding when the SQL Server version is older than 2012, out of Microsoft support, or still RTM without a recent cumulative update.' });
  section('Uptime Service', { checks: [ck('uptime')], rec: 'Server uptime < 90 days (a controlled restart for patching at least every quarter).' });
  section('SQL Server Agent Status', { checks: [ck('agent')] });
  section('SQL Server Databases State', { checks: [dbsC], rec: 'Databases must always be ONLINE; auto close and auto shrink off; page verify CHECKSUM.' });
  {
    const t = dbsT && pick(dbsT, ['Database', 'Compat.', 'Recovery']);
    const rt = t ? { columns: [...t.columns, 'Status'], total: t.total, rows: t.rows.map((r) => {
      const d = String(r[0]); const rm = String(r[col(t, 'Recovery')] || '');
      return [...r, SYS_DB.has(d.toLowerCase()) ? 'System database' : rm.toUpperCase() === 'FULL' ? 'OK' : 'Verify (not FULL)'];
    }) } : null;
    if (dbsC) shown.add(dbsC);
    section('Recovery Model Database', { rec: 'Use the FULL recovery model for user (production) databases, with regular log backups.', key: recovery.key, result: recovery.result, parts: rt ? [{ title: '', table: rt }] : [] });
  }
  section('Free Disk Space and Location File Database', { checks: [ck('disk'), locC, ck('files'), ck('tempdb')],
    rec: 'MDF, LDF, tempdb and tempdb log on separate drives, none on drive C: (for example MDF = D:, LDF = E:, tempdb = F:, tempdb log = G:, backup = H:). Free space at least 20% per volume. tempdb: 4 to 8 data files of the same size and 1 log file. Auto growth a fixed size (100 to 500 MB per file), not a percentage.' });
  section('SQL Server Config Max Degree of Parallelism and Cost Threshold for Parallelism', { checks: [parC] });
  section('Configuration Max Memory', { checks: [ck('memory', 'Instance')] });
  section('SQL Server Database Backup Status', { checks: [ck('backup')], rec: 'Full backup at most 7 days old and, for FULL recovery, a log backup within the last 24 hours. Secondary replicas of Always On may be backed up on another node.' });
  section('Unused Index', { checks: [ck('idxusage')], rec: 'Indexes that queries never use are better dropped, so INSERT, UPDATE and DELETE run faster. Review over a full business cycle before dropping.' });
  section('Server Have Memory Pressure or Not', { checks: [ck('memory', 'Performance')], note: PERF_NOTE });
  section('Top 10 Long Running Query', { checks: [ck('topq_elapsed')], note: PERF_NOTE });
  section('Missing Index', { checks: [ck('missing_index')], rec: 'Missing index findings are analysed by Engineer level 1 and recommended for creation on the existing production table when they help.' });
  section('Fragment Index', { checks: [ck('frag')], rec: 'avg_fragmentation_in_percent 10 to 30 = REORGANIZE index; above 30 = REBUILD index (only indexes of at least 1,000 pages).' });
  section('Top 10 CPU Consuming Query', { checks: [ck('topq_cpu')], note: PERF_NOTE });
  section('Top 10 IO Consuming Query', { checks: [ck('topq_lreads'), ck('topq_preads')], note: PERF_NOTE });
  section('CPU Pressure Detection', { checks: [ck('cpu')], note: PERF_NOTE });
  section('SQL Server ErrorLog Information', { checks: [ck('errorlog')] });
  section('Wait Type % Allocation on Server', { checks: [ck('waits'), ck('cxpacket'), ck('asyncnet')], note: PERF_NOTE });
  {
    const mp = ck('memory', 'Performance');
    const t = mp && pick(mp.table, ['Metric', 'Value'], (r) => /page life/i.test(val(mp.table, r, 'Metric')));
    section('Page Life Expectancy', { checks: [mp], rec: 'PLE at least 1,000 seconds (NOT OK below 1,000, never critical). Rule of thumb for large memory: (max server memory in GB / 4) x 300 seconds.', key: mp ? mp.key : 'nc',
      result: mp ? (/PLE[^.]*\./.exec(mp.summary) || [mp.summary])[0] : undefined, parts: t && t.rows.length ? [{ title: '', table: t }] : [] });
  }
  section('List IP Client', { checks: [ck('clients')] });
  // checks the form has no section for (Always On, CHECKDB, VLF, I/O, Query Store, blocking ...)
  const other = all.filter((c) => !shown.has(c));
  // anchors: letters, digits and underscore only (valid as a Word bookmark and a Confluence anchor)
  for (const sct of sections) sct.anchor = `hc_sec_${sct.no}`;
  other.forEach((c, i) => { c.anchor = `hc_chk_${i + 1}`; });
  for (const r of execRows) {
    const byTitle = r.targetTitle && sections.find((x) => x.title === r.targetTitle);
    const byCheck = r.check && (sections.find((x) => x.checks.includes(r.check)) || other.find((x) => x === r.check));
    r.anchor = (byTitle || byCheck || {}).anchor || null;
    delete r.check; delete r.targetTitle;
  }

  return {
    m, form: FORM, date: m.date, serverLine: m.serverLine, checksLine: m.checksLine,
    server, database, userDbs, exec: execRows, tally, score: { value: m.exec.nums.score, rating: m.exec.nums.rating, key: m.exec.score.key },
    scoreNote: m.exec.scoreNote, followUp: m.exec.followUp, scoreDetail: m.exec.scoreDetail,
    findings: m.findings, tracked, resolved, completion,
    sections, other, pic: m.pic, reviewer: m.reviewer, acknowledger,
  };
}

module.exports = { buildFormModel, FORM, RESULT, passOf, isStatusColumn };
