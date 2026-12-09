'use strict';
// DEMO data for the V2 mockup while Prometheus is not reachable (firewall). Synthetic but realistic series
// shaped like sql_exporter / windows_exporter data (business-hour load, a maintenance window, one incident,
// a shrinking log volume, a scrape gap), analysed with the real V2 statistics and scoring code.
// Everything this module returns is marked demo: true. Metric names are EXAMPLES, not discovered names.
const { summarize, daysToExhaustion } = require('./stats');
const { score, statusFromStats } = require('./scoring');
const registry = require('./registry');
const { selector } = require('./prometheus/client');

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const TZ = 7 * 3600; // WIB
const local = (t) => { const d = new Date((t + TZ) * 1000); return { h: d.getUTCHours() + d.getUTCMinutes() / 60, wd: d.getUTCDay() }; };
const biz = (t) => { const { h, wd } = local(t); if (wd === 0 || wd === 6) return 0.15; return h >= 8 && h < 17 ? 0.75 + 0.25 * Math.sin(((h - 8) / 9) * Math.PI) : h >= 6 && h < 20 ? 0.3 : 0.05; };
const inWindow = (t, dayAgo, fromH, toH, end) => { const ref = end - dayAgo * 86400; const { h } = local(t); return Math.abs(t - ref) < 86400 / 2 && h >= fromH && h < toH; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// historical checks: parameter -> series generators (first series decides the status)
function defs(end, days) {
  const r = rng(20261209);
  const n = (s) => (r() - 0.5) * 2 * s;
  const start = end - days * 86400;
  const frac = (t) => (t - start) / (end - start);
  return [
    { cat: 'os', param: 'cpu', title: 'CPU utilisation', unit: '%', warn: 80, crit: 90, source: 'windows_exporter',
      promql: '100 - avg(rate(windows_cpu_time_total{mode="idle", <target>}[5m])) * 100', note: 'host CPU; SQL Server process CPU shown for comparison',
      series: [
        ['Host CPU', (t) => clamp(inWindow(t, 2, 10, 11.5, end) ? 93 + n(4) : 22 + 48 * biz(t) + n(6), 0, 100)],
        ['SQL Server process CPU', (t) => clamp(inWindow(t, 2, 10, 11.5, end) ? 86 + n(4) : 0.82 * (22 + 48 * biz(t)) + n(5), 0, 100)]] },
    { cat: 'os', param: 'memory', title: 'Available physical memory', unit: '%', warn: 15, crit: 10, lower: true, source: 'windows_exporter',
      promql: 'windows_memory_available_bytes / windows_cs_physical_memory_bytes * 100', note: 'Windows available memory (not SQL Server memory)',
      series: [['Available memory', (t) => clamp(19 - 6 * biz(t) + n(1.5), 0, 100)]] },
    { cat: 'os', param: 'pagefile', title: 'Page file usage', unit: '%', warn: 70, crit: 85, source: 'windows_exporter',
      promql: '100 - windows_os_paging_free_bytes / windows_os_paging_limit_bytes * 100', note: 'allocation, not paging I/O',
      series: [['Page file used', (t) => clamp(12 + 6 * biz(t) + n(2), 0, 100)]] },
    { cat: 'os', param: 'disk_capacity', title: 'Free disk space per volume', unit: '%', warn: 20, crit: 10, lower: true, source: 'windows_exporter', exhaustion: true,
      promql: 'windows_logical_disk_free_bytes / windows_logical_disk_size_bytes * 100', note: 'logical volumes',
      series: [
        ['L: (log)', (t) => clamp(11.5 - 4.5 * frac(t) + n(0.15), 0, 100)],
        ['D: (data)', (t) => clamp(31 - 2 * frac(t) + n(0.2), 0, 100)],
        ['C:', (t) => clamp(44 + n(0.3), 0, 100)]] },
    { cat: 'os', param: 'disk_latency', title: 'Disk latency (write) per volume', unit: 'ms', warn: 20, crit: 50, source: 'windows_exporter',
      promql: 'rate(windows_logical_disk_write_seconds_total[5m]) / rate(windows_logical_disk_writes_total[5m]) * 1000', note: 'logical volume level, not physical device',
      series: [
        ['L: (log)', (t) => clamp((inWindow(t, 2, 10, 11.5, end) ? 34 : 3 + 9 * biz(t)) + n(2), 0.3, 500)],
        ['D: (data)', (t) => clamp(5 + 7 * biz(t) + n(2), 0.3, 500)]] },
    { cat: 'os', param: 'disk_iops', title: 'Disk IOPS', unit: 'IOPS', warn: 8000, crit: 12000, source: 'windows_exporter',
      promql: 'sum(rate(windows_logical_disk_reads_total[5m]) + rate(windows_logical_disk_writes_total[5m]))',
      series: [['All volumes', (t) => clamp(900 + 4200 * biz(t) + n(400), 0, 1e6)]] },
    { cat: 'os', param: 'disk_throughput', title: 'Disk throughput', unit: 'MB/s', warn: 400, crit: 600, source: 'windows_exporter',
      promql: 'sum(rate(windows_logical_disk_read_bytes_total[5m]) + rate(windows_logical_disk_write_bytes_total[5m])) / 1048576',
      series: [['All volumes', (t) => clamp(40 + 190 * biz(t) + n(25), 0, 1e5)]] },
    { cat: 'os', param: 'disk_queue', title: 'Average disk queue length', unit: '', warn: 2, crit: 5, source: 'windows_exporter',
      promql: 'rate(windows_logical_disk_avg_write_requests_queued[5m])',
      series: [['D: (data)', (t) => clamp(0.3 + 1.6 * biz(t) + n(0.5), 0, 100)]] },
    { cat: 'os', param: 'network', title: 'Network throughput', unit: 'Mbit/s', warn: 700, crit: 900, source: 'windows_exporter',
      promql: 'sum(rate(windows_net_bytes_total[5m])) * 8 / 1e6',
      series: [['Ethernet0 (1 Gbit/s)', (t) => clamp(6 + 24 * biz(t) + n(3), 0, 100)]] },
    { cat: 'instance', param: 'sql_memory', title: 'SQL Server total vs target memory', unit: '%', warn: 90, crit: 80, lower: true, source: 'sql_exporter',
      promql: 'mssql_total_server_memory_kb / mssql_target_server_memory_kb * 100', note: 'SQL Server process memory (not Windows available memory)',
      series: [['Total / target', (t) => clamp(99 + n(0.8), 0, 100)]] },
    { cat: 'performance', param: 'memory_pressure', title: 'Page life expectancy', unit: 's', warn: 1000, crit: 300, lower: true, source: 'sql_exporter',
      promql: 'mssql_page_life_expectancy_seconds', note: 'drops during the 01:00 index maintenance window',
      series: [['PLE', (t) => { const { h } = local(t); return clamp(h >= 1 && h < 2.2 ? 420 + n(150) : 2600 - 900 * biz(t) + n(250), 5, 1e6); }]] },
    { cat: 'performance', param: 'memory_grants', title: 'Memory grants pending', unit: '', warn: 1, crit: 5, source: 'sql_exporter',
      promql: 'mssql_memory_grants_pending', series: [['Pending', (t) => (r() < 0.004 * biz(t) ? 1 : 0)]] },
    { cat: 'performance', param: 'blocking', title: 'Blocked processes', unit: '', warn: 5, crit: 20, source: 'sql_exporter',
      promql: 'mssql_processes_blocked', series: [['Blocked', (t) => (inWindow(t, 2, 10, 11.5, end) ? 7 + Math.round(n(3)) : r() < 0.05 ? 1 + Math.round(r() * 2) : 0)]] },
    { cat: 'performance', param: 'deadlocks', title: 'Deadlocks per minute', unit: '/min', warn: 1, crit: 5, source: 'sql_exporter',
      promql: 'rate(mssql_deadlocks_total[5m]) * 60', series: [['Deadlocks', (t) => (r() < 0.01 ? 0.2 : 0)]] },
    { cat: 'performance', param: 'waits', title: 'Signal wait share', unit: '%', warn: 25, crit: 40, source: 'sql_exporter',
      promql: 'sum(rate(mssql_wait_signal_time_ms_total[5m])) / sum(rate(mssql_wait_time_ms_total[5m])) * 100', note: 'benign waits excluded',
      series: [['Signal wait', (t) => clamp(9 + 10 * biz(t) + n(3), 0, 100)]] },
    { cat: 'performance', param: 'connections', title: 'User connections', unit: '', warn: 1500, crit: 2500, source: 'sql_exporter',
      promql: 'mssql_user_connections', series: [['Connections', (t) => Math.round(clamp(180 + 520 * biz(t) + n(40), 0, 1e5))]] },
    { cat: 'performance', param: 'compilations', title: 'Compilations per 100 batch requests', unit: '%', warn: 20, crit: 30, source: 'sql_exporter',
      promql: 'rate(mssql_sql_compilations_total[5m]) / rate(mssql_batch_requests_total[5m]) * 100',
      series: [['Compilations', (t) => clamp(7 + 5 * biz(t) + n(2), 0, 100)]] },
    { cat: 'database', param: 'log_usage', title: 'Transaction log used (worst database)', unit: '%', warn: 80, crit: 90, source: 'sql_exporter',
      promql: 'max by (database) (mssql_log_used_percent)', note: 'SALESDB grows during the 23:00 batch',
      series: [['SALESDB', (t) => { const { h } = local(t); return clamp(h >= 23 || h < 0.8 ? 83 + n(4) : 25 + 30 * biz(t) + n(5), 0, 100); }],
        ['AUDIT', (t) => clamp(18 + 15 * biz(t) + n(4), 0, 100)]] },
    { cat: 'ha', param: 'log_send_queue', title: 'AG log send queue', unit: 'MB', warn: 100, crit: 500, source: 'sql_exporter',
      promql: 'x', series: [['Send queue', (t) => 1024 * clamp(2 + 18 * biz(t) + n(4), 0, 1e6)]] },
    { cat: 'ha', param: 'redo_queue', title: 'AG redo queue', unit: 'MB', warn: 100, crit: 500, source: 'sql_exporter',
      promql: 'x', series: [['Redo queue', (t) => 1024 * clamp((inWindow(t, 2, 10, 11.5, end) ? 140 : 3 + 25 * biz(t)) + n(5), 0, 1e6)]] },
  ];
}

// point-in-time (direct SQL / Windows) results of the demo target
const PIT = [
  ['os', 'services', 'PASS', 'windows', 'MSSQLSERVER, SQLSERVERAGENT, windows_exporter and sql_exporter services are running.'],
  ['os', 'os_version', 'PASS', 'windows', 'Windows Server 2019 Datacenter (10.0.17763), supported.'],
  ['os', 'uptime', 'PASS', 'prometheus', 'Up 41 days (windows_system_system_up_time).'],
  ['os', 'event_log', 'NOT_AVAILABLE', 'none', 'No event-log exporter or event-log collection is configured; Windows events cannot be assessed.'],
  ['os', 'av_exclusion', 'NOT_AVAILABLE', 'none', 'Antivirus exclusions cannot be read without an agent on the host.'],
  ['os', 'storage_config', 'WARNING', 'sql', 'Data and log files share volume D: for 2 databases (AUDIT, failover_detection).'],
  ['instance', 'sql_version', 'PASS', 'sql', 'SQL Server 2019 Enterprise, supported until 2030-01-08.'],
  ['instance', 'patch_level', 'WARNING', 'sql', 'CU 25 (15.0.4385.2); 3 newer cumulative updates exist.'],
  ['instance', 'service_status', 'PASS', 'sql', 'Instance online, started 2026-11-28 07:29.'],
  ['instance', 'maxdop', 'PASS', 'sql', 'MAXDOP 8 within Microsoft guidance for 32 logical processors, 2 NUMA nodes.'],
  ['instance', 'ctfp', 'WARNING', 'sql', 'Cost threshold for parallelism is 5 (default) with 18 % parallel waits.'],
  ['instance', 'adhoc', 'WARNING', 'sql', 'Optimize for ad hoc workloads is off; single-use plans use 2.1 GB of plan cache.'],
  ['instance', 'priority_boost', 'PASS', 'sql', 'Priority boost is off.'],
  ['instance', 'backup_compression', 'PASS', 'sql', 'Backup compression default is on.'],
  ['instance', 'ifi', 'PASS', 'sql', 'Instant file initialization is enabled for the service account.'],
  ['instance', 'lpim', 'PASS', 'sql', 'Lock pages in memory is in use (locked_page_allocations_kb > 0).'],
  ['instance', 'tempdb', 'PASS', 'sql', '8 equal tempdb data files on T:.'],
  ['instance', 'default_paths', 'PASS', 'sql', 'Default data D:\\Data, log L:\\Log, backup \\\\nas01\\sqlbackup.'],
  ['instance', 'trace_flags', 'PASS', 'sql', 'Global trace flags: 3226.'],
  ['instance', 'collation', 'PASS', 'sql', 'SQL_Latin1_General_CP1_CI_AS, same as all user databases.'],
  ['instance', 'max_worker_threads', 'PASS', 'sql', 'Max worker threads 0 (automatic).'],
  ['instance', 'database_mail', 'WARNING', 'sql', 'Database Mail is not configured; agent alerts cannot e-mail operators.'],
  ['instance', 'agent_service', 'PASS', 'sql', 'SQL Server Agent is running, startup Automatic.'],
  ['database', 'db_status', 'PASS', 'sql', '8 databases online, none suspect or in recovery.'],
  ['database', 'recovery_model', 'PASS', 'sql', 'Production databases in FULL recovery.'],
  ['database', 'compat_level', 'WARNING', 'sql', 'AUDIT at compatibility level 120 (instance 150).'],
  ['database', 'file_growth', 'WARNING', 'sql', '147 of 164 files grow by less than 64 MB.'],
  ['database', 'growth_type', 'PASS', 'sql', 'No percent growth.'],
  ['database', 'auto_shrink', 'PASS', 'sql', 'Auto shrink off for all databases.'],
  ['database', 'auto_close', 'PASS', 'sql', 'Auto close off for all databases.'],
  ['database', 'page_verify', 'PASS', 'sql', 'CHECKSUM on all databases.'],
  ['database', 'checkdb', 'WARNING', 'sql', 'SALESDB and AUDIT: last good CHECKDB more than 30 days ago.'],
  ['database', 'vlf', 'WARNING', 'sql', 'SALESDB log has 3,412 VLFs.'],
  ['database', 'db_owner', 'PASS', 'sql', 'All databases owned by sa.'],
  ['database', 'orphaned_users', 'WARNING', 'sql', '2 orphaned users in AUDIT.'],
  ['database', 'recovery_status', 'PASS', 'sql', 'No database in RECOVERY_PENDING or SUSPECT.'],
  ['database', 'encryption', 'NOT_APPLICABLE', 'sql', 'TDE not required for this environment.'],
  ['performance', 'cpu_queries', 'WARNING', 'sql', 'Top query uses 31 % of CPU since restart (SALESDB.dbo.usp_GetTrx).'],
  ['performance', 'plan_cache', 'WARNING', 'sql', 'Single-use plans 2.1 GB (38 % of plan cache).'],
  ['performance', 'waits', 'PASS', 'sql', 'Top waits since restart: CXPACKET 18 %, PAGEIOLATCH_SH 11 %, WRITELOG 7 % (sys.dm_os_wait_stats, benign waits excluded).'],
  ['performance', 'memory_grants', 'PASS', 'sql', 'No pending memory grants (sys.dm_exec_query_memory_grants).'],
  ['performance', 'compilations', 'PASS', 'sql', 'Compilations 9 per 100 batch requests (sys.dm_os_performance_counters).'],
  ['performance', 'query_store', 'PASS', 'sql', 'Query Store READ_WRITE on all user databases.'],
  ['performance', 'parallelism', 'PASS', 'sql', 'CXPACKET 18 % of waits, within expectations.'],
  ['index', 'fragmentation', 'NOT_AVAILABLE', 'sql', 'Heavy check not selected (opt-in).'],
  ['index', 'missing_index', 'WARNING', 'sql', '12 missing index suggestions with improvement above 100,000.'],
  ['index', 'unused_index', 'WARNING', 'sql', '60 indexes not read since restart (2.3 GB).'],
  ['index', 'stats_age', 'WARNING', 'sql', '41 statistics on large tables not updated for 30 days.'],
  ['index', 'heaps', 'PASS', 'sql', 'No large heap tables.'],
  ['backup', 'full_backup', 'PASS', 'sql', 'Full backups within 7 days for all databases (msdb history).'],
  ['backup', 'log_backup', 'WARNING', 'sql', 'SALESDB: last log backup 26 hours ago.'],
  ['backup', 'compression', 'PASS', 'sql', 'All backups compressed.'],
  ['backup', 'backup_destination', 'PASS', 'sql', 'Backups go to \\\\nas01\\sqlbackup (not a local disk).'],
  ['backup', 'restore_test', 'NOT_AVAILABLE', 'none', 'No restore-test evidence source configured.'],
  ['backup', 'rpo', 'NOT_AVAILABLE', 'none', 'No RPO target defined for this server.'],
  ['backup', 'rto', 'NOT_AVAILABLE', 'none', 'No RTO target defined for this server.'],
  ['agent', 'failed_jobs', 'WARNING', 'sql', '2 jobs failed in the last 7 days (syspolicy_purge_history, DBA - Cleanup).'],
  ['agent', 'disabled_jobs', 'PASS', 'sql', 'No disabled maintenance job.'],
  ['agent', 'checkdb_job', 'WARNING', 'sql', 'No CHECKDB job scheduled for SALESDB and AUDIT.'],
  ['agent', 'backup_jobs', 'PASS', 'sql', 'Full, diff and log backup jobs scheduled.'],
  ['agent', 'operators', 'WARNING', 'sql', 'No operator defined.'],
  ['security', 'sysadmin', 'WARNING', 'sql', '7 sysadmin members (3 individual accounts).'],
  ['security', 'sa_account', 'PASS', 'sql', 'sa disabled.'],
  ['security', 'password_policy', 'WARNING', 'sql', '4 SQL logins without CHECK_POLICY.'],
  ['security', 'tls', 'NOT_AVAILABLE', 'none', 'Forced encryption and certificate cannot be read with the current permissions.'],
  ['security', 'tde', 'NOT_APPLICABLE', 'sql', 'TDE not required for this environment.'],
  ['ha', 'ag', 'PASS', 'sql', 'AGSALES: 4 replicas, primary DEMOSQL01.'],
  ['ha', 'sync_state', 'PASS', 'sql', 'Synchronous secondaries SYNCHRONIZED; DR replica SYNCHRONIZING (asynchronous).'],
  ['ha', 'sync_health', 'PASS', 'sql', 'All replicas HEALTHY.'],
  ['ha', 'failover_mode', 'PASS', 'sql', 'Automatic failover between the two synchronous replicas.'],
  ['ha', 'listener', 'PASS', 'sql', 'Listener AGSALES-LSN on port 1433.'],
  ['ha', 'log_shipping', 'NOT_APPLICABLE', 'sql', 'Log shipping not used.'],
  ['ha', 'log_shipping_latency', 'NOT_APPLICABLE', 'sql', 'Log shipping not used.'],
  ['ha', 'mirroring', 'NOT_APPLICABLE', 'sql', 'Database mirroring not used.'],
  ['ha', 'wsfc', 'PASS', 'sql', 'WSFC quorum OK, 3 nodes up.'],
];

const PERIODS = { '24h': 1, '3d': 3, '7d': 7, '14d': 14 };
const DEMO_JOBS = { windows_exporter: { job: '10.0.0.10-windows_exporter-DemoApp', instance: '10.0.0.10' }, sql_exporter: { job: '10.0.0.10-sql_exporter-DemoApp', instance: '10.0.0.10' } };

function downsample(values, max, lower) {
  if (values.length <= max) return values;
  const size = Math.ceil(values.length / max), out = [];
  for (let i = 0; i < values.length; i += size) {
    const chunk = values.slice(i, i + size);
    out.push(chunk.reduce((a, p) => ((lower ? p[1] < a[1] : p[1] > a[1]) ? p : a)));
  }
  return out;
}

function assessment({ period = '7d', weights }) {
  const days = PERIODS[period] || 7;
  const step = 300;
  const end = Math.floor(Date.now() / 1000 / step) * step, start = end - days * 86400;
  // a 50-minute scrape gap of sql_exporter 3 days ago (exporter restart)
  const sqlGap = (t) => t > end - 3 * 86400 && t < end - 3 * 86400 + 3000;
  const results = [], charts = {};
  const reg = registry.ENTRIES.filter((e) => !e.secondary && e.mode == null);
  const sel = { windows_exporter: selector({ job: DEMO_JOBS.windows_exporter.job, instance: DEMO_JOBS.windows_exporter.instance }), sql_exporter: selector({ job: DEMO_JOBS.sql_exporter.job, instance: DEMO_JOBS.sql_exporter.instance }) };
  const list = defs(end, days).map((d) => {
    const e = reg.find((x) => x.category === d.cat && x.parameter === d.param);
    return e && { ...d, title: e.title, unit: e.unit, warn: e.warn, crit: e.crit, lower: !!e.lowerIsWorse, source: e.exporter, promql: registry.render(e.promql, sel[e.exporter]), note: e.note || d.note, verify: !!e.verify, metrics: e.requires };
  }).filter(Boolean);
  for (const d of list) {
    const series = d.series.map(([name, gen]) => {
      const values = [];
      for (let t = start; t <= end; t += step) if (!(d.source === 'sql_exporter' && sqlGap(t))) values.push([t, Math.round(gen(t) * 100) / 100]);
      const stats = summarize(values, { start, end, step, warn: d.warn, crit: d.crit, higherIsWorse: !d.lower });
      return { name, values, stats };
    });
    const worst = series.map((s) => ({ s, st: statusFromStats(s.stats) })).sort((a, b) => ['CRITICAL', 'WARNING', 'INSUFFICIENT_DATA', 'NOT_AVAILABLE', 'PASS'].indexOf(a.st) - ['CRITICAL', 'WARNING', 'INSUFFICIENT_DATA', 'NOT_AVAILABLE', 'PASS'].indexOf(b.st))[0];
    const s = worst.s.stats;
    const flags = [];
    let extra = '';
    if (d.exhaustion) {
      const dte = daysToExhaustion(s.min, s.trendPerDay);
      if (dte != null) extra = ` At the current trend ${worst.s.name} is full in ${Math.round(dte)} days.`;
      if (dte != null && dte < 14) flags.push('disk_exhaustion');
    }
    const u = d.unit ? ` ${d.unit}` : '';
    const f = (v) => (v == null ? '-' : Math.round(v * 10) / 10);
    const band = s.crit && s.crit.samples ? `${f(s.crit.percent)} % of the time beyond the critical threshold (${d.crit}${u}), longest ${Math.round(s.crit.longestSeconds / 60)} min`
      : s.warn && s.warn.samples ? `${f(s.warn.percent)} % of the time beyond the warning threshold (${d.warn}${u}), longest ${Math.round(s.warn.longestSeconds / 60)} min` : d.warn == null && d.crit == null ? 'no fixed threshold (reported for review)' : 'never beyond the thresholds';
    results.push({
      category: d.cat, parameter: d.param, status: worst.st, source: `prometheus:${d.source}`, kind: 'historical', flags,
      title: d.title, unit: d.unit, thresholds: { warn: d.warn, crit: d.crit, direction: d.lower ? 'lower is worse' : 'higher is worse' },
      promql: d.promql, note: d.note || '', verify: d.verify, metrics: d.metrics,
      stats: Object.fromEntries(series.map((x) => [x.name, { ...x.stats, warn: x.stats.warn && { ...x.stats.warn, windows: x.stats.warn.windows.slice(0, 3) }, crit: x.stats.crit && { ...x.stats.crit, windows: x.stats.crit.windows.slice(0, 3) } }])),
      evidence: `${worst.s.name}: avg ${f(s.avg)}${u}, p95 ${f(s.p95)}${u}, ${d.lower ? 'min' : 'max'} ${f(d.lower ? s.min : s.max)}${u}; ${band}; coverage ${f(s.coverage * 100)} %.${extra}`,
    });
    charts[`${d.cat}/${d.param}`] = { unit: d.unit, warn: d.warn, crit: d.crit, lower: !!d.lower, series: series.map((x) => ({ name: x.name, points: downsample(x.values, 600, !!d.lower) })) };
  }
  for (const [category, parameter, status, src, evidence] of PIT) {
    results.push({ category, parameter, status, source: src === 'sql' ? 'sql:direct' : src === 'windows' ? 'windows:direct' : src === 'prometheus' ? 'prometheus:windows_exporter' : 'none', kind: src === 'prometheus' ? 'historical' : 'point-in-time', flags: [], evidence });
  }
  const scored = score(results, weights);
  return {
    demo: true,
    target: { label: 'DemoApp (demo)', windowsHost: 'DEMOSQL01', sqlInstance: 'DEMOSQL01\\MSSQLSERVER', environment: 'Production',
      mapping: DEMO_JOBS },
    period: { id: period, days, start, end, step, timezone: 'Asia/Jakarta' },
    sources: {
      sqlConnection: { status: 'connected', detail: 'Read-only login, SQL Server 2019 (demo)' },
      prometheus: { status: 'demo', detail: 'Not reachable yet (firewall); simulated data' },
      windows_exporter: { status: 'up', coverage: 1, lastScrapeSeconds: 12 },
      sql_exporter: { status: 'up', coverage: 1 - 3000 / (days * 86400), lastScrapeSeconds: 9, gaps: [{ start: end - 3 * 86400, seconds: 3000, reason: 'exporter restart' }] },
    },
    result: scored, charts,
  };
}

module.exports = { assessment, PERIODS };
