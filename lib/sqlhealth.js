'use strict';
// SQL Server Instance Health Check: read-only checks over DMVs, msdb and catalog views.
// Every check is independent. A check that fails (for example missing permission) is reported
// as "Not checked" and never stops the others. Thresholds are common practice,
// not Microsoft-published numbers, and each check says so in `basis`.

const { newPool } = require('./sql');
const scoring = require('./score');

const INT_MAX = 2147483647;
const RANK = { na: 0, info: 0, ok: 1, warn: 2, crit: 3 };
const MAX_ROWS = 30;
const MAX_DBS = 50;

// ---------- support lifecycle (Microsoft Lifecycle, extended support end dates) ----------
const LIFECYCLE = {
  11: ['SQL Server 2012', '2022-07-12'],
  12: ['SQL Server 2014', '2024-07-09'],
  13: ['SQL Server 2016', '2026-07-14'],
  14: ['SQL Server 2017', '2027-10-12'],
  15: ['SQL Server 2019', '2030-01-08'],
  16: ['SQL Server 2022', '2033-01-11'],
};

const BENIGN_WAITS = [
  'BROKER_EVENTHANDLER', 'BROKER_RECEIVE_WAITFOR', 'BROKER_TASK_STOP', 'BROKER_TO_FLUSH', 'BROKER_TRANSMITTER',
  'CHECKPOINT_QUEUE', 'CHKPT', 'CLR_AUTO_EVENT', 'CLR_MANUAL_EVENT', 'CLR_SEMAPHORE', 'DBMIRROR_EVENTS_QUEUE',
  'DBMIRRORING_CMD', 'DIRTY_PAGE_POLL', 'DISPATCHER_QUEUE_SEMAPHORE', 'EXECSYNC', 'FSAGENT',
  'FT_IFTS_SCHEDULER_IDLE_WAIT', 'FT_IFTSHC_MUTEX', 'HADR_CLUSAPI_CALL', 'HADR_FILESTREAM_IOMGR_IOCOMPLETION',
  'HADR_LOGCAPTURE_WAIT', 'HADR_NOTIFICATION_DEQUEUE', 'HADR_TIMER_TASK', 'HADR_WORK_QUEUE',
  'KSOURCE_WAKEUP', 'LAZYWRITER_SLEEP', 'LOGMGR_QUEUE', 'MEMORY_ALLOCATION_EXT', 'ONDEMAND_TASK_QUEUE',
  'PARALLEL_REDO_DRAIN_WORKER', 'PARALLEL_REDO_LOG_CACHE', 'PARALLEL_REDO_TRAN_LIST', 'PARALLEL_REDO_WORKER_SYNC',
  'PARALLEL_REDO_WORKER_WAIT_WORK', 'PREEMPTIVE_OS_FLUSHFILEBUFFERS', 'PREEMPTIVE_XE_GETTARGETSTATE',
  'PVS_PREALLOCATE', 'PWAIT_ALL_COMPONENTS_INITIALIZED', 'PWAIT_DIRECTLOGCONSUMER_GETNEXT',
  'QDS_PERSIST_TASK_MAIN_LOOP_SLEEP', 'QDS_ASYNC_QUEUE', 'QDS_CLEANUP_STALE_QUERIES_TASK_MAIN_LOOP_SLEEP',
  'QDS_SHUTDOWN_QUEUE', 'REDO_THREAD_PENDING_WORK', 'REQUEST_FOR_DEADLOCK_SEARCH', 'RESOURCE_QUEUE',
  'SERVER_IDLE_CHECK', 'SLEEP_BPOOL_FLUSH', 'SLEEP_DBSTARTUP', 'SLEEP_DCOMSTARTUP', 'SLEEP_MASTERDBREADY',
  'SLEEP_MASTERMDREADY', 'SLEEP_MASTERUPGRADED', 'SLEEP_MSDBSTARTUP', 'SLEEP_SYSTEMTASK', 'SLEEP_TASK',
  'SLEEP_TEMPDBSTARTUP', 'SNI_HTTP_ACCEPT', 'SOS_WORK_DISPATCHER', 'SP_SERVER_DIAGNOSTICS_SLEEP',
  'SQLTRACE_BUFFER_FLUSH', 'SQLTRACE_INCREMENTAL_FLUSH_SLEEP', 'SQLTRACE_WAIT_ENTRIES', 'VDI_CLIENT_OTHER',
  'WAIT_FOR_RESULTS', 'WAITFOR', 'WAITFOR_TASKSHUTDOWN', 'WAIT_XTP_RECOVERY', 'WAIT_XTP_HOST_WAIT',
  'WAIT_XTP_OFFLINE_CKPT_NEW_LOG', 'WAIT_XTP_CKPT_CLOSE', 'XE_DISPATCHER_JOIN', 'XE_DISPATCHER_WAIT',
  'XE_TIMER_EVENT', 'XE_LIVE_TARGET_TVF', 'UCS_SESSION_REGISTRATION', 'HADR_FABRIC_CALLBACK',
];

const WAIT_HINT = {
  PAGEIOLATCH: 'reading data pages from disk (slow storage or not enough memory)',
  WRITELOG: 'writing the transaction log to disk (log latency or too many small commits)',
  CXPACKET: 'parallel query synchronization (see the CXPACKET diagnosis check)',
  CXCONSUMER: 'parallel query synchronization (see the CXPACKET diagnosis check)',
  LCK_M: 'waiting for locks (blocking between transactions)',
  SOS_SCHEDULER_YIELD: 'CPU pressure',
  ASYNC_NETWORK_IO: 'the application is slow to consume results, or the network is slow (see the ASYNC_NETWORK_IO diagnosis check)',
  RESOURCE_SEMAPHORE: 'waiting for a memory grant (heavy queries and not enough memory)',
  THREADPOOL: 'worker threads exhausted (too many connections or blocking)',
  HADR_SYNC_COMMIT: 'waiting for the synchronous Always On replica',
  IO_COMPLETION: 'non-data I/O (for example sort spills or backups)',
  PAGELATCH: 'in-memory page contention (for example tempdb or a hot page)',
};

const ADVICE = {
  uptime: 'The instance restarted recently. Confirm the restart was planned. Cumulative statistics (waits, I/O, index usage, plan cache) cover only a short window, so re-run this check after a few days of normal workload.',
  version: 'Plan an upgrade to a version that Microsoft still supports. Versions out of support no longer receive security patches.',
  config: 'Turn off xp_cmdshell unless it is required.',
  memory: 'Set max server memory to the recommended value so the operating system keeps enough memory (see the script in the check detail).',
  parallelism: 'Review MAXDOP and cost threshold for parallelism as described in the check detail.',
  ag_nodes: 'Investigate disconnected or unhealthy replicas, check the cluster and network, and confirm a primary exists for every availability group.',
  hadr: 'Check unhealthy replicas and databases, suspended data movement sessions, and large log send or redo queues.',
  ha: 'Review the state of the high availability or disaster recovery technology (mirroring state, log shipping restore delay) and fix the delay or error.',
  dbs: 'Fix databases that are not online. Turn off auto close and auto shrink, and set page verify to CHECKSUM.',
  backup: 'Run regular full backups (weekly or daily) and log backups for FULL recovery databases. Verify with test restores.',
  checkdb: 'Schedule DBCC CHECKDB regularly (weekly or monthly) on all databases, or on a restored copy.',
  files: 'Replace percentage or very small auto growth with a fixed size (for example 256 MB to 1 GB for data, 256 MB for log).',
  vlf: 'A high VLF count slows recovery. Shrink the log, then grow it once to a sufficient fixed size.',
  tempdb: 'Use several equally sized tempdb data files (one per core, up to 8).',
  disk: 'Add volume capacity or remove unneeded files before auto growth fails.',
  missing_index: 'Review the suggested indexes against the real workload before creating them. Merge overlapping suggestions, keep key columns narrow, and test the write overhead. Missing index DMVs are reset on restart.',
  frag: 'REORGANIZE indexes with 10 to 30 percent fragmentation and REBUILD (ONLINE where the edition allows) above 30 percent, ideally via a scheduled maintenance job. Fragmentation matters mainly for large range scans on spinning or latency-sensitive storage.',
  idxusage: 'Verify each drop candidate before acting: usage counters reset on restart and do not cover rarely run jobs (month-end, quarterly). Check at least one full business cycle, script the index definition, disable it first, and drop it only after a quiet observation period.',
  cpu: 'Investigate the highest CPU queries (Query Store or sys.dm_exec_query_stats), check for missing indexes, and consider adding vCPUs.',
  memory: 'Check max server memory and queries with large memory grants, and consider adding RAM.',
  waits: 'Tune according to the top waits: storage for PAGEIOLATCH and WRITELOG, queries and indexes for CXPACKET, and shorter transactions for LCK_M.',
  io: 'Check storage capacity (IOPS and throughput), data and log file placement, and queries with large reads. Coordinate with the storage team.',
  qsreg: 'Compare the recent and the baseline execution plan in SSMS. If the plan changed, force the better plan in Query Store (sp_query_store_force_plan) or fix the cause (statistics, parameter sniffing, missing index); if the plan is the same, look at data growth, blocking and resource pressure.',
  topq: 'A single statement dominates this resource. Open its execution plan (.sqlplan) in SSMS, look for scans, key lookups, spills and bad estimates, and tune the query or its indexes.',
  blocking: 'Identify the head blocker and its transaction, shorten transactions, and check for indexes that reduce locking.',
  longtran: 'Long open transactions hold locks and prevent log truncation. Contact the session owner or fix the application to commit sooner.',
  agent: 'Check the history of failed SQL Server Agent jobs and fix the cause. Make sure the SQL Server Agent service is running.',
};

// ---------- small helpers ----------
const num = (v) => (v == null ? null : Number(v));
const f1 = (v) => (v == null || !Number.isFinite(Number(v)) ? '-' : (Math.round(Number(v) * 10) / 10).toLocaleString('en-US'));
const f0 = (v) => (v == null || !Number.isFinite(Number(v)) ? '-' : Math.round(Number(v)).toLocaleString('en-US'));
const dt = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 16).replace('T', ' ') : '-');
const worstOf = (list) => list.reduce((w, x) => (RANK[x] > RANK[w] ? x : w), 'ok');
const qn = (n) => `[${String(n).replace(/]/g, ']]')}]`;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}...` : t; };
const lvlText = (l) => (l === 'ok' ? 'OK' : l === 'warn' ? 'Needs attention' : 'Critical');
const more = (list, n = 4) => `${list.slice(0, n).join('; ')}${list.length > n ? '; and more' : ''}`;

function tbl(columns, rows, max = MAX_ROWS) {
  return { columns, rows: rows.slice(0, max).map((r) => r.map((v) => (v == null ? '-' : String(v)))), total: rows.length };
}

function result(base, adviceKey, status, summary, extra = {}) {
  const out = { ...base, status, summary, ...extra };
  if ((status === 'warn' || status === 'crit') && (extra.advice || ADVICE[adviceKey])) out.advice = extra.advice || ADVICE[adviceKey];
  return out;
}

function duration(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d} day${d === 1 ? '' : 's'} ${h} h ${m} min` : h ? `${h} h ${m} min` : `${m} min`;
}

// user databases that this login can read
async function userDbs(q) {
  const rs = await q(`SELECT TOP ${MAX_DBS} name, database_id FROM sys.databases
    WHERE database_id > 4 AND state = 0 AND source_database_id IS NULL AND HAS_DBACCESS(name) = 1 ORDER BY name`);
  return rs;
}

// ---------- the checks ----------
// Each check: { id, group, title, basis, run(ctx) -> { status, summary, table? } }
// ctx = { q, info, uptimeDays, addPlan(name, xml) -> file name }
const CHECKS = [
  // ===== Instance =====
  {
    id: 'uptime', group: 'Instance', title: 'SQL Server uptime',
    basis: 'From sys.dm_os_sys_info. An instance that restarted less than 24 hours ago is flagged, because cumulative statistics are then too short to judge. Health Check policy: uptime above 90 days is CRITICAL, because the server has gone too long without a controlled restart for patching.',
    async run({ q }) {
      const r = (await q(`SELECT sqlserver_start_time AS started, DATEDIFF(SECOND, sqlserver_start_time, SYSDATETIME()) AS secs FROM sys.dm_os_sys_info`))[0];
      if (!r) return { status: 'na', summary: 'Start time not available.' };
      const secs = Number(r.secs);
      const rows = [['Started at', dt(r.started)], ['Uptime', duration(secs)], ['Uptime (days)', f1(secs / 86400)]];
      if (secs < 86400) return { status: 'warn', summary: `Restarted only ${duration(secs)} ago (since ${dt(r.started)}).`, table: tbl(['Item', 'Value'], rows) };
      if (secs > 90 * 86400) {
        return { status: 'crit', summary: `Running for ${duration(secs)} (since ${dt(r.started)}). Uptime is above 90 days.`, table: tbl(['Item', 'Value'], rows),
          advice: 'Schedule a restart in an approved maintenance window. Coordinate with the application team, verify that failover/HA and backups are valid, then perform a controlled restart (patching can be done in the same window).' };
      }
      const note = secs < 7 * 86400 ? ' Cumulative statistics cover less than a week, so treat usage-based findings with care.' : '';
      return { status: 'ok', summary: `Running for ${duration(secs)} (since ${dt(r.started)}).${note}`, table: tbl(['Item', 'Value'], rows) };
    },
  },
  {
    id: 'version', group: 'Instance', title: 'Version and support lifecycle',
    basis: 'Microsoft Lifecycle: extended support end date. Verify the latest dates on the Microsoft website.',
    async run({ info }) {
      const major = parseInt(String(info.version || '').split('.')[0], 10);
      const lc = LIFECYCLE[major];
      const rows = [['Build version', info.version || '-'], ['Service level', info.level || '-'], ['Edition', info.edition || '-']];
      if (!lc) return { status: 'info', summary: `Version ${info.version || '-'} is not in this application's support list.`, table: tbl(['Item', 'Value'], rows) };
      const end = new Date(`${lc[1]}T00:00:00Z`);
      const days = Math.floor((end.getTime() - Date.now()) / 86400000);
      rows.push(['Product', lc[0]], ['Extended support ends', lc[1]]);
      if (days < 0) return { status: 'crit', summary: `${lc[0]} passed the end of extended support (${lc[1]}), about ${f0(-days)} days ago.`, table: tbl(['Item', 'Value'], rows) };
      if (days < 365) return { status: 'warn', summary: `${lc[0]} reaches the end of extended support on ${lc[1]} (${f0(days)} days left).`, table: tbl(['Item', 'Value'], rows) };
      return { status: 'ok', summary: `${lc[0]} is supported until ${lc[1]}.`, table: tbl(['Item', 'Value'], rows) };
    },
  },
  {
    id: 'config', group: 'Instance', title: 'Instance configuration',
    basis: 'Common practice: keep xp_cmdshell off. Max server memory is assessed in its own check and MAXDOP and cost threshold in the parallelism check.',
    async run({ q, info }) {
      const rs = await q(`SELECT name, CAST(value_in_use AS bigint) AS v FROM sys.configurations
        WHERE name IN ('max server memory (MB)','min server memory (MB)','max degree of parallelism','cost threshold for parallelism',
        'optimize for ad hoc workloads','backup compression default','xp_cmdshell','remote admin connections','clr enabled')`);
      const c = Object.fromEntries(rs.map((r) => [r.name, Number(r.v)]));
      const finds = [];
        if (c['xp_cmdshell'] === 1) finds.push('xp_cmdshell is enabled');
      const rows = rs.map((r) => [r.name, Number(r.v) >= INT_MAX ? 'unlimited (2,147,483,647)' : f0(r.v)]);
      return finds.length
        ? { status: 'warn', summary: `Needs review: ${finds.join('; ')}.`, table: tbl(['Parameter', 'Value'], rows) }
        : { status: 'ok', summary: 'Main settings follow common practice.', table: tbl(['Parameter', 'Value'], rows) };
    },
  },
  {
    id: 'memory', group: 'Instance', title: 'Max server memory',
    basis: 'Recommended max server memory = a percentage of the operating system (physical) memory; the default is 70 percent and the percentage can be changed before the run. It leaves the rest for the operating system, other processes, thread stacks and other memory outside the buffer pool. A value above the recommendation, or the default of 2,147,483,647 (unlimited), is flagged. This is common practice, not a fixed Microsoft figure: servers with very large memory can use a higher share, servers that host other applications a lower one.',
    async run({ q, info, options }) {
      const pct = Math.min(95, Math.max(10, Number(options && options.memPct) || 70));
      const c = Object.fromEntries((await q(`SELECT name, CAST(value_in_use AS bigint) AS v FROM sys.configurations WHERE name IN ('max server memory (MB)','min server memory (MB)')`)).map((r) => [r.name, Number(r.v)]));
      let osMb = info.memoryMb || null;
      try { const r = (await q('SELECT physical_memory_kb / 1024 AS mb FROM sys.dm_os_sys_info'))[0]; if (r && r.mb) osMb = Number(r.mb); } catch { /* keep value from login */ }
      const maxMem = c['max server memory (MB)'], minMem = c['min server memory (MB)'];
      if (!osMb) return { status: 'na', summary: 'The operating system memory could not be read (VIEW SERVER STATE is needed).' };
      const rec = Math.floor((osMb * pct) / 100);
      const unlimited = maxMem >= INT_MAX;
      const script = `EXEC sys.sp_configure 'show advanced options', 1; RECONFIGURE; EXEC sys.sp_configure 'max server memory (MB)', ${rec}; RECONFIGURE;`;
      const gbf = (mb) => `${f1(mb / 1024)} GB`;
      let st = 'ok', assess;
      if (unlimited) { st = 'warn'; assess = 'Needs attention: not capped (default 2,147,483,647)'; }
      else if (maxMem > rec) { st = 'warn'; assess = `Needs attention: above the recommendation by ${gbf(maxMem - rec)}`; }
      else if (maxMem < rec * 0.5) { st = 'info'; assess = 'Well below the recommendation: confirm it is intended (other instances or applications on the server)'; }
      else assess = 'OK, within the recommendation';
      const rows = [
        ['Operating system memory (physical)', `${f0(osMb)} MB (${gbf(osMb)})`, 'sys.dm_os_sys_info', ''],
        ['Max server memory (current)', unlimited ? 'unlimited (2,147,483,647 MB)' : `${f0(maxMem)} MB (${gbf(maxMem)})`, '', assess],
        ['Min server memory (current)', `${f0(minMem)} MB`, '', ''],
        ['Recommended percentage of OS memory', `${pct}%`, 'Default 70%, editable before the run', ''],
        ['Recommended max server memory', `${f0(rec)} MB (${gbf(rec)})`, `${pct}% of ${f0(osMb)} MB`, ''],
        ['Script to change it', script, 'No restart needed; takes effect immediately', ''],
      ];
      const summary = unlimited
        ? `Max server memory is not capped. OS memory ${gbf(osMb)}, recommended ${f0(rec)} MB (${pct}%).`
        : `OS memory ${gbf(osMb)}, max server memory ${f0(maxMem)} MB, recommended ${f0(rec)} MB (${pct}%). ${assess}.`;
      return { status: st, summary, table: tbl(['Parameter', 'Value', 'Reference', 'Assessment'], rows), ...(st === 'warn' ? { advice: `Set max server memory to ${f0(rec)} MB (${pct}% of ${gbf(osMb)}): ${script} Re-check the buffer pool and OS free memory after the change.` } : {}) };
    },
  },
  {
    id: 'parallelism', group: 'Instance', title: 'Parallelism: MAXDOP and cost threshold',
    basis: 'MAXDOP follows the Microsoft guidance (Configure MAXDOP, SQL Server 2016 and later) by logical processors per NUMA node as SQL Server sees them (soft-NUMA included): one node with 8 or fewer processors = up to that number; one node with more than 8 = 8; several nodes with 16 or fewer per node = up to the per-node count; several nodes with more than 16 per node = half the per-node count, at most 16. MAXDOP 0 is not a general Microsoft recommendation. Microsoft calls the cost threshold default of 5 a starting point, not a recommendation: it is flagged only when the evidence points to it (parallel waits above 10 percent of waits, or at least 30 percent parallel plans in Query Store). Waits are cumulative since the last restart; for tuning, compare two snapshots over a business cycle. CXPACKET or CXCONSUMER alone never proves a wrong setting.',
    async run({ q, info, note }) {
      const cfg = Object.fromEntries((await q(`SELECT name, CAST(value AS int) AS configured, CAST(value_in_use AS int) AS running FROM sys.configurations
        WHERE name IN ('max degree of parallelism','cost threshold for parallelism')`)).map((r) => [r.name, r]));
      const maxdopCfg = cfg['max degree of parallelism'], ctfp = Number((cfg['cost threshold for parallelism'] || {}).running);
      const maxdop = Number((maxdopCfg || {}).running);
      let nodes = [];
      try { nodes = await q(`SELECT node_id, online_scheduler_count AS sched FROM sys.dm_os_nodes WHERE node_state_desc = 'ONLINE' ORDER BY node_id`); } catch { /* needs VIEW SERVER STATE */ }
      const cpu = nodes.length ? nodes.reduce((n, r) => n + Number(r.sched), 0) : (info.cpuCount || null);
      let rec = null, recRule = 'not available (VIEW SERVER STATE is needed to read the NUMA layout)';
      if (nodes.length) {
        const per = Math.max(...nodes.map((r) => Number(r.sched)));
        if (nodes.length === 1) { rec = per <= 8 ? per : 8; recRule = per <= 8 ? `1 NUMA node with ${per} logical processors: up to ${per}` : `1 NUMA node with ${per} logical processors (more than 8): 8`; }
        else if (per <= 16) { rec = per; recRule = `${nodes.length} NUMA nodes with ${per} logical processors per node (16 or fewer): up to ${per}`; }
        else { rec = Math.min(16, Math.floor(per / 2)); recRule = `${nodes.length} NUMA nodes with ${per} logical processors per node (more than 16): half of ${per}, at most 16`; }
      }
      // wait evidence (cumulative)
      let waits = null;
      try {
        const list = BENIGN_WAITS.map((w) => `'${w}'`).join(',');
        const r = (await q(`SELECT SUM(CAST(wait_time_ms AS float)) AS total,
          SUM(CASE WHEN wait_type IN ('CXPACKET','CXCONSUMER') THEN CAST(wait_time_ms AS float) ELSE 0 END) AS par,
          SUM(CASE WHEN wait_type = 'SOS_SCHEDULER_YIELD' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS sos
          FROM sys.dm_os_wait_stats WHERE waiting_tasks_count > 0 AND wait_type NOT IN (${list}) AND wait_type NOT LIKE 'SLEEP[_]%' AND wait_type NOT LIKE 'PREEMPTIVE[_]%'`))[0];
        if (r && Number(r.total) > 0) waits = { par: 100 * Number(r.par) / Number(r.total), sos: 100 * Number(r.sos) / Number(r.total) };
      } catch { /* not readable */ }
      // Query Store: share of parallel plans (only databases where Query Store is on)
      let qs = null; let qsNote = 'Query Store is not enabled in any readable user database';
      try {
        const dbs = await q(`SELECT TOP ${MAX_DBS} name FROM sys.databases WHERE is_query_store_on = 1 AND database_id > 4 AND state = 0 AND source_database_id IS NULL AND HAS_DBACCESS(name) = 1 ORDER BY name`);
        let total = 0, par = 0, used = 0;
        for (const [i, d] of dbs.entries()) {
          note(`Query Store parallel plans: ${d.name} (${i + 1} of ${dbs.length})`);
          try {
            const r = (await q(`SELECT COUNT(*) AS n, SUM(CASE WHEN is_parallel_plan = 1 THEN 1 ELSE 0 END) AS p FROM ${qn(d.name)}.sys.query_store_plan`))[0];
            total += Number(r.n); par += Number(r.p || 0); used += 1;
          } catch { /* skip this database */ }
        }
        if (used && total) { qs = { total, par, used, pct: 100 * par / total }; qsNote = `${f0(par)} of ${f0(total)} plans in ${used} database${used === 1 ? '' : 's'}`; }
      } catch { qsNote = 'Query Store state could not be read (SQL Server 2016 or later is required)'; }

      const finds = [];
      let st = 'ok';
      let maxdopAssess;
      if (!Number.isFinite(maxdop)) maxdopAssess = 'not readable';
      else if (maxdop === 0) { st = 'warn'; maxdopAssess = 'Needs attention: 0 lets SQL Server use all processors (up to 64); it is not a general Microsoft recommendation'; finds.push(`MAXDOP is 0${rec ? `, recommended up to ${rec}` : ''}`); }
      else if (rec != null && maxdop > rec) { st = 'warn'; maxdopAssess = `Needs attention: above the Microsoft guidance (up to ${rec})`; finds.push(`MAXDOP ${maxdop} is above the recommended ${rec}`); }
      else if (maxdop === 1) maxdopAssess = 'Serial only. Acceptable only when the application vendor requires it (for example SharePoint); otherwise reporting and maintenance queries cannot use parallelism';
      else maxdopAssess = rec != null ? 'OK, within the Microsoft guidance' : 'Could not be compared';
      if (maxdop === 1) finds.push('MAXDOP 1 (serial only): confirm it is required by the application');

      const parHigh = (waits && waits.par >= 10) || (qs && qs.pct >= 30);
      let ctfpAssess, ctfpDefault = false;
      if (ctfp === 5) {
        if (parHigh) { st = 'warn'; ctfpAssess = 'Needs attention: default value 5 and parallelism indicators are high; test a higher value step by step'; finds.push('cost threshold is the default (5) and parallel waits or plans are high'); }
        else { ctfpDefault = true; ctfpAssess = 'Default value 5 is a starting point, not a recommendation. Evaluate raising it (for example 10, 20, 30) and observe a full business cycle'; finds.push('cost threshold is still the default (5), to be evaluated'); }
      } else ctfpAssess = 'Changed from the default';
      if (waits && waits.sos >= 10 && ctfp > 5) finds.push(`SOS_SCHEDULER_YIELD is ${f1(waits.sos)}% of waits: review together with CPU use and execution plans (cost threshold may be too high, or CPU pressure)`);

      const rows = [
        ['Logical processors (SQL Server)', cpu ?? '-', 'Online schedulers from sys.dm_os_nodes', ''],
        ['NUMA nodes (online)', nodes.length ? `${nodes.length}: ${nodes.map((r) => `node ${r.node_id} = ${r.sched}`).join(', ')}` : '-', 'SQL Server layout, soft-NUMA included', ''],
        ['MAXDOP configured', maxdopCfg ? maxdopCfg.configured : '-', '', ''],
        ['Current MAXDOP (in use)', Number.isFinite(maxdop) ? maxdop : '-', '', maxdopAssess],
        ['Recommended MAXDOP', rec == null ? '-' : `up to ${rec}`, recRule, ''],
        ['Cost threshold for parallelism', Number.isFinite(ctfp) ? ctfp : '-', 'Default 5 is a starting point; raise gradually and observe', ctfpAssess],
        ['Parallel plans in Query Store', qs ? `${f1(qs.pct)}%` : '-', qsNote, qs ? (qs.pct >= 30 ? 'High: many parallel plans' : 'Normal') : 'No data'],
        ['CXPACKET + CXCONSUMER share of waits', waits ? `${f1(waits.par)}%` : '-', 'Cumulative since restart; high alone does not prove a wrong setting', waits ? (waits.par >= 10 ? 'High: review with plans and CPU' : 'Normal') : 'No data'],
        ['SOS_SCHEDULER_YIELD share of waits', waits ? `${f1(waits.sos)}%` : '-', 'Indicator of CPU pressure', waits ? (waits.sos >= 10 ? 'High: review CPU and plans' : 'Normal') : 'No data'],
      ];
      const parts = [`Current MAXDOP ${Number.isFinite(maxdop) ? maxdop : '-'}, recommended ${rec == null ? 'not available' : `up to ${rec}`}; cost threshold ${Number.isFinite(ctfp) ? ctfp : '-'}.`];
      if (finds.length) parts.push(`Review: ${more(finds)}.`);
      else parts.push('Both settings follow Microsoft guidance.');
      const status = st === 'warn' ? 'warn' : (ctfpDefault || maxdop === 1) ? 'info' : 'ok';
      const adv = [];
      if (rec != null && Number.isFinite(maxdop) && (maxdop === 0 || maxdop > rec)) adv.push(`Set MAXDOP to ${rec}: EXEC sys.sp_configure 'show advanced options', 1; RECONFIGURE; EXEC sys.sp_configure 'max degree of parallelism', ${rec}; RECONFIGURE;`);
      if (ctfp === 5 && parHigh) adv.push(`Raise cost threshold for parallelism in steps (10, 20, 30...), for example EXEC sys.sp_configure 'cost threshold for parallelism', 25; RECONFIGURE; observe a full business cycle after each change.`);
      if (adv.length) adv.push('Neither setting needs a restart. Agree the change with the application owner first.');
      return { status, summary: parts.join(' '), table: tbl(['Parameter', 'Current value', 'Reference', 'Assessment'], rows), ...(adv.length ? { advice: adv.join(' ') } : {}) };
    },
  },

  // ===== High Availability =====
  {
    id: 'ha', group: 'High Availability', title: 'HA / DR technology in use',
    basis: 'Detects Always On Availability Groups, database mirroring, log shipping and failover cluster instances from sys.availability_groups, sys.database_mirroring, msdb log shipping tables and SERVERPROPERTY. Database mirroring is deprecated by Microsoft.',
    async run({ q, info }) {
      const found = [];
      const rows = [];
      let st = 'ok';
      const attempt = async (label, fn) => { try { await fn(); } catch (e) { rows.push([label, '-', '-', '-', `could not be read: ${clip(e.message, 80)}`]); } };

      // Failover cluster instance
      await attempt('Failover Cluster Instance', async () => {
        const r = (await q(`SELECT CAST(SERVERPROPERTY('IsClustered') AS int) AS c`))[0];
        if (r && Number(r.c) === 1) { found.push('Failover Cluster Instance (FCI)'); rows.push(['Failover Cluster Instance', 'Clustered instance', '-', '-', 'Enabled']); }
      });

      // Always On
      if (info.hadr) {
        await attempt('Always On', async () => {
          const rs = await q(`SELECT ag.name AS ag, COUNT(DISTINCT drs.database_id) AS dbs,
            MAX(CASE WHEN ars.is_local = 1 THEN ars.role_desc END) AS local_role
            FROM sys.availability_groups ag
            LEFT JOIN sys.availability_replicas ar ON ar.group_id = ag.group_id
            LEFT JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = ar.replica_id AND ars.is_local = 1
            LEFT JOIN sys.dm_hadr_database_replica_states drs ON drs.group_id = ag.group_id AND drs.is_local = 1
            GROUP BY ag.name ORDER BY ag.name`);
          if (rs.length) found.push(`Always On Availability Groups (${rs.length})`);
          for (const r of rs) rows.push(['Always On Availability Group', r.local_role || 'unknown', `${r.ag} (${f0(r.dbs)} databases)`, '-', 'see node list below']);
        });
      }

      // Database mirroring
      await attempt('Database mirroring', async () => {
        const rs = await q(`SELECT DB_NAME(database_id) AS db, mirroring_role_desc AS role, mirroring_state_desc AS state,
          mirroring_safety_level_desc AS safety, mirroring_partner_instance AS partner
          FROM sys.database_mirroring WHERE mirroring_guid IS NOT NULL ORDER BY DB_NAME(database_id)`);
        if (rs.length) found.push(`Database mirroring (${rs.length} databases)`);
        for (const r of rs) {
          const bad = r.state && !['SYNCHRONIZED', 'SYNCHRONIZING'].includes(r.state);
          if (bad) st = worstOf([st, 'warn']);
          rows.push(['Database mirroring', r.role || '-', r.db, r.partner || '-', `${r.state || '-'}${r.safety ? ` (${r.safety})` : ''}${bad ? ' - needs attention' : ''}`]);
        }
      });

      // Log shipping (primary side)
      await attempt('Log shipping (primary)', async () => {
        const rs = await q(`SELECT p.primary_database AS db, s.secondary_server AS partner, s.secondary_database AS secondary_db,
          m.last_backup_date AS last_backup, m.backup_threshold AS threshold
          FROM msdb.dbo.log_shipping_primary_databases p
          LEFT JOIN msdb.dbo.log_shipping_primary_secondaries s ON s.primary_id = p.primary_id
          LEFT JOIN msdb.dbo.log_shipping_monitor_primary m ON m.primary_id = p.primary_id
          ORDER BY p.primary_database`);
        if (rs.length) found.push(`Log shipping primary (${rs.length} databases)`);
        for (const r of rs) {
          const mins = r.last_backup ? (Date.now() - r.last_backup.getTime()) / 60000 : null;
          const late = mins != null && r.threshold && mins > Number(r.threshold);
          if (late) st = worstOf([st, 'warn']);
          rows.push(['Log shipping', 'PRIMARY', r.db, r.partner ? `${r.partner} (${r.secondary_db})` : '-', `last log backup ${r.last_backup ? dt(r.last_backup) : 'unknown'}${late ? ' - later than threshold' : ''}`]);
        }
      });

      // Log shipping (secondary side)
      await attempt('Log shipping (secondary)', async () => {
        const rs = await q(`SELECT s.secondary_database AS db, m.primary_server AS partner, m.primary_database AS primary_db,
          m.last_restored_date AS last_restore, m.restore_threshold AS threshold
          FROM msdb.dbo.log_shipping_secondary_databases s
          LEFT JOIN msdb.dbo.log_shipping_monitor_secondary m ON m.secondary_database = s.secondary_database
          ORDER BY s.secondary_database`);
        if (rs.length) found.push(`Log shipping secondary (${rs.length} databases)`);
        for (const r of rs) {
          const mins = r.last_restore ? (Date.now() - r.last_restore.getTime()) / 60000 : null;
          const late = mins != null && r.threshold && mins > Number(r.threshold);
          if (late) st = worstOf([st, 'warn']);
          rows.push(['Log shipping', 'SECONDARY', r.db, r.partner ? `${r.partner} (${r.primary_db})` : '-', `last restore ${r.last_restore ? dt(r.last_restore) : 'unknown'}${late ? ' - later than threshold' : ''}`]);
        }
      });

      const table = rows.length ? tbl(['Technology', 'Role of this server', 'Database / group', 'Partner', 'State'], rows, 60) : undefined;
      if (!found.length) return { status: 'info', summary: 'No Always On, database mirroring, log shipping or failover cluster instance was detected. This looks like a standalone instance.', table };
      return { status: st, summary: `Detected: ${found.join('; ')}.${st === 'ok' ? '' : ' Some items need attention.'}`, table };
    },
  },
  {
    id: 'ag_nodes', group: 'High Availability', title: 'Always On nodes (primary and secondary)', only: (info) => info.hadr, advice: 'ag_nodes',
    basis: 'Replica role and state from sys.availability_replicas and sys.dm_hadr_availability_replica_states. A secondary replica reports role and health of other replicas only partly, so run this check against the primary for the full picture.',
    async run({ q }) {
      const rs = await q(`SELECT ag.name AS ag, ar.replica_server_name AS replica, ars.role_desc AS role, ar.availability_mode_desc AS mode,
        ar.failover_mode_desc AS failover, ars.connected_state_desc AS connected, ars.synchronization_health_desc AS health,
        ar.secondary_role_allow_connections_desc AS readable, ISNULL(ars.is_local, 0) AS is_local
        FROM sys.availability_groups ag JOIN sys.availability_replicas ar ON ar.group_id = ag.group_id
        LEFT JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = ar.replica_id
        ORDER BY ag.name, CASE ars.role_desc WHEN 'PRIMARY' THEN 0 ELSE 1 END, ar.replica_server_name`);
      if (!rs.length) return { status: 'info', summary: 'Always On is enabled but no availability group exists.' };
      // The primary's name as this node knows it. On a secondary, dm_hadr_availability_replica_states
      // often has no row (so no role) for the other replicas, but the group state still names the primary.
      const agPrimary = new Map();
      try {
        const gs = await q(`SELECT ag.name AS ag, gs.primary_replica AS primary_replica
          FROM sys.availability_groups ag LEFT JOIN sys.dm_hadr_availability_group_states gs ON gs.group_id = ag.group_id`);
        for (const g of gs) if (g.primary_replica) agPrimary.set(g.ag, g.primary_replica);
      } catch { /* older builds or no permission: fall back to the replica roles */ }
      const byAg = new Map();
      for (const r of rs) { if (!byAg.has(r.ag)) byAg.set(r.ag, []); byAg.get(r.ag).push(r); }
      let st = 'ok';
      const lines = [];
      const bad = [];
      const notes = [];
      for (const [ag, list] of byAg) {
        const primaryRow = list.find((r) => r.role === 'PRIMARY');
        const primaryName = primaryRow ? primaryRow.replica : agPrimary.get(ag) || null;
        const secs = list.filter((r) => r.role !== 'PRIMARY' && String(r.replica).toUpperCase() !== String(primaryName || '').toUpperCase());
        const local = list.find((r) => Number(r.is_local));
        if (!primaryName) {
          // No primary known. Critical only when this node itself is not connected to the group
          // (RESOLVING or DISCONNECTED); a connected secondary simply cannot see the primary's role.
          if (local && local.role === 'SECONDARY' && local.connected === 'CONNECTED') {
            notes.push(`${ag}: the primary is not visible from this secondary node; run the check against the primary for the full picture`);
          } else if (local && local.role && local.role !== 'SECONDARY') {
            st = 'crit'; bad.push(`${ag}: this node is ${local.role} and no PRIMARY is known`);
          } else if (local && local.connected && local.connected !== 'CONNECTED') {
            st = 'crit'; bad.push(`${ag}: this node is ${local.connected} and no PRIMARY is known`);
          } else {
            notes.push(`${ag}: the primary could not be determined from this node; run the check against the primary`);
          }
        }
        const fmt = (s) => `${s.replica} (${(s.mode || '').toLowerCase().replace('_commit', '')}${s.role ? '' : ', role not visible'})`;
        lines.push(`${ag}: primary ${primaryName || 'not visible from this node'}; secondary ${secs.length ? secs.map(fmt).join(', ') : 'none'}`);
        for (const r of list) {
          if (r.connected && r.connected !== 'CONNECTED') { st = worstOf([st, 'crit']); bad.push(`${r.replica} in ${ag} is ${r.connected}`); }
          else if (r.health && r.health !== 'HEALTHY') { st = worstOf([st, 'warn']); bad.push(`${r.replica} in ${ag} health ${r.health}`); }
        }
      }
      const rows = rs.map((r) => [r.ag, r.replica, r.role || 'unknown', r.mode || '-', r.failover || '-', r.connected || '-', r.health || '-', r.readable || '-', Number(r.is_local) ? 'yes' : 'no']);
      return {
        status: st,
        summary: `${lines.join(' | ')}.${bad.length ? ` Needs attention: ${more(bad)}.` : ''}${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`,
        table: tbl(['Availability group', 'Node (replica)', 'Role', 'Availability mode', 'Failover mode', 'Connection', 'Health', 'Readable secondary', 'This server'], rows, 60),
      };
    },
  },
  {
    id: 'hadr', group: 'High Availability', title: 'Always On database synchronization', only: (info) => info.hadr,
    basis: 'Health must be HEALTHY, no suspended data movement, and log send or redo queues below 500 MB.',
    async run({ q }) {
      const rs = await q(`SELECT DB_NAME(drs.database_id) AS db, ar.replica_server_name AS replica, drs.is_local,
        drs.synchronization_state_desc AS sync_state, drs.synchronization_health_desc AS health, drs.is_suspended,
        ISNULL(drs.log_send_queue_size, 0) AS send_kb, ISNULL(drs.redo_queue_size, 0) AS redo_kb
        FROM sys.dm_hadr_database_replica_states drs JOIN sys.availability_replicas ar ON ar.replica_id = drs.replica_id ORDER BY ar.replica_server_name, DB_NAME(drs.database_id)`);
      if (!rs.length) return { status: 'info', summary: 'Always On is enabled but there is no availability database.' };
      let st = 'ok';
      const bad = [];
      const rows = rs.map((r) => {
        const f = [];
        let lvl = 'ok';
        if (r.health !== 'HEALTHY') { f.push(`health ${r.health}`); lvl = 'crit'; }
        if (r.is_suspended) { f.push('suspended'); lvl = 'crit'; }
        if (Number(r.send_kb) > 512000 || Number(r.redo_kb) > 512000) { f.push('large queue'); lvl = worstOf([lvl, 'warn']); }
        if (f.length) bad.push(`${r.db} on ${r.replica} (${f.join(', ')})`);
        st = worstOf([st, lvl]);
        return [r.db, r.replica, r.is_local ? 'yes' : 'no', r.sync_state, r.health, f0(Number(r.send_kb) / 1024), f0(Number(r.redo_kb) / 1024), f.join(', ') || 'OK'];
      });
      return {
        status: st,
        summary: st === 'ok' ? `${rs.length} replica databases are healthy and synchronized.` : `${bad.length} replica databases have problems: ${more(bad, 3)}.`,
        table: tbl(['Database', 'Replica', 'Local', 'Sync state', 'Health', 'Send queue (MB)', 'Redo queue (MB)', 'Findings'], rows),
      };
    },
  },

  // ===== Database =====
  {
    id: 'dbs', group: 'Database', title: 'Database status and properties',
    basis: 'Databases must be ONLINE; auto close and auto shrink off; page verify CHECKSUM.',
    async run({ q }) {
      const rs = await q(`SELECT name, state_desc, recovery_model_desc, compatibility_level, page_verify_option_desc,
        is_auto_close_on, is_auto_shrink_on, log_reuse_wait_desc FROM sys.databases WHERE source_database_id IS NULL ORDER BY name`);
      let st = 'ok';
      const rows = [];
      const bad = [];
      for (const d of rs) {
        const f = [];
        let lvl = 'ok';
        if (d.state_desc !== 'ONLINE') { f.push(`state ${d.state_desc}`); lvl = ['RESTORING', 'RECOVERING'].includes(d.state_desc) ? 'warn' : 'crit'; }
        if (d.is_auto_close_on) { f.push('auto close'); lvl = worstOf([lvl, 'warn']); }
        if (d.is_auto_shrink_on) { f.push('auto shrink'); lvl = worstOf([lvl, 'warn']); }
        if (d.name !== 'tempdb' && d.page_verify_option_desc !== 'CHECKSUM') { f.push(`page verify ${d.page_verify_option_desc}`); lvl = worstOf([lvl, 'warn']); }
        if (!['NOTHING', 'CHECKPOINT', 'LOG_BACKUP'].includes(d.log_reuse_wait_desc)) { f.push(`log reuse wait ${d.log_reuse_wait_desc}`); lvl = worstOf([lvl, 'warn']); }
        if (f.length) bad.push(`${d.name} (${f.join(', ')})`);
        st = worstOf([st, lvl]);
        rows.push([d.name, d.state_desc, d.recovery_model_desc, d.compatibility_level, d.page_verify_option_desc, f.join(', ') || 'OK']);
      }
      const table = tbl(['Database', 'State', 'Recovery', 'Compat.', 'Page verify', 'Findings'], rows);
      const ratio = { ok: rs.length - bad.length, total: rs.length };
      return st === 'ok'
        ? { status: 'ok', summary: `${rs.length} databases, all online and following common practice.`, table, ratio }
        : { status: st, summary: `${bad.length} of ${rs.length} databases need review: ${more(bad)}.`, table, ratio };
    },
  },
  {
    id: 'backup', group: 'Database', title: 'Latest backups',
    basis: 'Full backup at most 7 days old, log backup at most 24 hours old for FULL recovery. Secondary replicas of Always On may be backed up on another node. Backups are the task of the application operations team, so findings are rated NOT OK (Medium), never critical.',
    async run({ q, info }) {
      const rs = await q(`SELECT d.name, d.recovery_model_desc AS rec,
        MAX(CASE WHEN b.type = 'D' THEN b.backup_finish_date END) AS last_full,
        MAX(CASE WHEN b.type = 'L' THEN b.backup_finish_date END) AS last_log
        FROM sys.databases d LEFT JOIN msdb.dbo.backupset b ON b.database_name = d.name
        WHERE d.name <> 'tempdb' AND d.state = 0 AND d.source_database_id IS NULL
        GROUP BY d.name, d.recovery_model_desc ORDER BY d.name`);
      const now = Date.now();
      let st = 'ok';
      const bad = [];
      const rows = rs.map((d) => {
        const fullH = d.last_full ? (now - d.last_full.getTime()) / 3600000 : null;
        const logH = d.last_log ? (now - d.last_log.getTime()) / 3600000 : null;
        const f = [];
        let lvl = 'ok';
        // Backups are run by the application operations team, so a missing or old backup is a warning, never critical.
        if (!d.last_full) { f.push('never had a full backup'); lvl = 'warn'; }
        else if (fullH > 14 * 24) { f.push('full backup older than 14 days'); lvl = 'warn'; }
        else if (fullH > 7 * 24) { f.push('full backup older than 7 days'); lvl = 'warn'; }
        if (d.rec === 'FULL') {
          if (!d.last_log) { f.push('FULL recovery without log backup'); lvl = worstOf([lvl, 'warn']); }
          else if (logH > 24) { f.push('log backup older than 24 hours'); lvl = worstOf([lvl, 'warn']); }
        }
        if (f.length) bad.push(`${d.name} (${f.join(', ')})`);
        st = worstOf([st, lvl]);
        return [d.name, d.rec, dt(d.last_full), fullH == null ? '-' : f1(fullH), dt(d.last_log), logH == null ? '-' : f1(logH), f.join(', ') || 'OK'];
      });
      const table = tbl(['Database', 'Recovery', 'Last full', 'Hours since full', 'Last log', 'Hours since log', 'Findings'], rows);
      const ratio = { ok: rs.length - bad.length, total: rs.length };
      if (st === 'ok') return { status: 'ok', summary: `Backups of ${rs.length} databases are within limits.`, table, ratio };

      // Remediation script: full backup where none exists or it is older than 7 days, then a log backup for FULL recovery databases.
      let bkPath = 'D:\\Backup\\';
      try { const r = (await q(`SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(260)) AS p`))[0]; if (r && r.p) bkPath = String(r.p); } catch { /* keep placeholder */ }
      if (!/[\\/]$/.test(bkPath)) bkPath += '\\';
      const compression = /express/i.test(info.edition || '') ? '' : 'COMPRESSION, ';
      const lit = (v) => String(v).replace(/'/g, "''");
      const fileTag = (n) => String(n).replace(/[^A-Za-z0-9_-]/g, '_');
      const lines = [
        '-- Backup script for databases without a current backup. Review before running.',
        '-- 1. The folder in @path must exist and the SQL Server service account needs write access. Best practice: use a share or disk that is NOT on the database server.',
        '-- 2. Databases in an Always On group: run this on the preferred backup replica (sys.fn_hadr_backup_is_preferred_replica).',
        `-- 3. ${compression ? 'COMPRESSION is used; remove it if your edition does not support it.' : 'This is an Express edition: backup compression is not available, so it is left out.'}`,
        `DECLARE @path nvarchar(260) = N'${lit(bkPath)}';`,
        "DECLARE @stamp nvarchar(15) = FORMAT(GETDATE(), 'yyyyMMdd_HHmmss');",
        'DECLARE @file nvarchar(400);',
        '',
      ];
      let count = 0;
      for (const d of rs) {
        if (count >= 40) { lines.push('-- Only the first 40 databases are scripted.'); break; }
        const fullH = d.last_full ? (now - d.last_full.getTime()) / 3600000 : null;
        const logH = d.last_log ? (now - d.last_log.getTime()) / 3600000 : null;
        const needFull = fullH == null || fullH > 7 * 24;
        const needLog = d.rec === 'FULL' && (!d.last_log || logH > 24);
        if (!needFull && !needLog) continue;
        count += 1;
        const tag = fileTag(d.name);
        if (needFull) {
          lines.push(`-- ${d.name}: ${d.last_full ? 'full backup is older than 7 days' : 'never had a full backup'}`,
            `SET @file = @path + N'${lit(tag)}_FULL_' + @stamp + N'.bak';`,
            `BACKUP DATABASE ${qn(d.name)} TO DISK = @file WITH ${compression}CHECKSUM, INIT, STATS = 10;`,
            'RESTORE VERIFYONLY FROM DISK = @file WITH CHECKSUM;', '');
        }
        if (needLog) {
          lines.push(`-- ${d.name}: FULL recovery, ${d.last_log ? 'log backup is older than 24 hours' : 'no log backup yet'} (needs a full backup first, taken above if missing)`,
            `SET @file = @path + N'${lit(tag)}_LOG_' + @stamp + N'.trn';`,
            `BACKUP LOG ${qn(d.name)} TO DISK = @file WITH ${compression}CHECKSUM, INIT, STATS = 10;`, '');
        }
      }
      lines.push('-- Afterwards: schedule these backups (SQL Agent job or maintenance plan: full weekly or daily, log every 15-60 minutes for FULL recovery) and test a restore regularly.');
      const script = count ? lines.join('\n') : null;
      return {
        status: st, summary: `${bad.length} of ${rs.length} databases have backup problems: ${more(bad)}.`, table, ratio,
        ...(script ? { script, advice: `${ADVICE.backup} A ready-to-run T-SQL backup script for the ${count} database${count === 1 ? '' : 's'} concerned is shown under the check detail and in the Word report.` } : {}),
      };
    },
  },
  {
    id: 'checkdb', group: 'Database', title: 'Latest DBCC CHECKDB',
    basis: 'CHECKDB weekly or monthly; NOT OK above 30 days or never (never critical: it is planned maintenance, rated Medium).',
    async run({ q }) {
      const rs = await q(`SELECT name, CAST(DATABASEPROPERTYEX(name, 'LastGoodCheckDbTime') AS datetime) AS last_check
        FROM sys.databases WHERE name <> 'tempdb' AND state = 0 AND source_database_id IS NULL ORDER BY name`);
      const now = Date.now();
      let st = 'ok';
      const bad = [];
      const rows = rs.map((d) => {
        const never = !d.last_check || d.last_check.getUTCFullYear() < 2000;
        const days = never ? null : (now - d.last_check.getTime()) / 86400000;
        let lvl = 'ok';
        let f = 'OK';
        if (never) { lvl = 'warn'; f = 'never'; }
        else if (days > 90) { lvl = 'warn'; f = 'older than 90 days'; }
        else if (days > 30) { lvl = 'warn'; f = 'older than 30 days'; }
        if (lvl !== 'ok') bad.push(`${d.name} (${f})`);
        st = worstOf([st, lvl]);
        return [d.name, never ? '-' : dt(d.last_check), days == null ? '-' : f0(days), f];
      });
      const table = tbl(['Database', 'Last successful CHECKDB', 'Days since', 'Findings'], rows);
      const ratio = { ok: rs.length - bad.length, total: rs.length };
      if (st === 'ok') return { status: 'ok', summary: 'All databases were checked within the last 30 days.', table, ratio };

      let sizes = new Map();
      try { sizes = new Map((await q(`SELECT DB_NAME(database_id) AS db, SUM(CAST(size AS bigint)) * 8 / 1024 / 1024 AS gb FROM sys.master_files WHERE type = 0 GROUP BY database_id`)).map((r) => [r.db, Number(r.gb)])); } catch { /* sizes are optional */ }
      const todo = rs.filter((d) => { const never = !d.last_check || d.last_check.getUTCFullYear() < 2000; return never || (now - d.last_check.getTime()) / 86400000 > 30; });
      const lines = [
        '-- DBCC CHECKDB for databases that were not checked in the last 30 days. Review before running.',
        '-- 1. Run outside peak hours: CHECKDB reads every page and uses CPU, I/O and tempdb.',
        '-- 2. Databases in an Always On group: a check on a secondary does not prove the primary is healthy. Run it on the primary, or restore a backup on another server and check that copy.',
        '-- 3. If errors are reported: do NOT use REPAIR_ALLOW_DATA_LOSS first. Restore from the last good backup, or contact the DBA team / Microsoft support.',
        '',
      ];
      for (const d of todo.slice(0, 40)) {
        const gb = sizes.get(d.name);
        const big = gb != null && gb >= 500;
        lines.push(`-- ${d.name}${gb != null ? ` (data about ${f0(gb)} GB)` : ''}${big ? ': very large, PHYSICAL_ONLY is used to shorten the run; run a full check at a quiet time' : ''}`,
          `DBCC CHECKDB (N'${String(d.name).replace(/'/g, "''")}') WITH NO_INFOMSGS${big ? ', PHYSICAL_ONLY' : ', ALL_ERRORMSGS'};`, '');
      }
      if (todo.length > 40) lines.push('-- Only the first 40 databases are scripted.', '');
      const stepCmd = [
        'DECLARE @db sysname, @sql nvarchar(max);',
        "DECLARE c CURSOR FAST_FORWARD FOR SELECT name FROM sys.databases WHERE state = 0 AND name <> 'tempdb' AND source_database_id IS NULL ORDER BY name;",
        'OPEN c; FETCH NEXT FROM c INTO @db;',
        "WHILE @@FETCH_STATUS = 0 BEGIN SET @sql = N'DBCC CHECKDB (' + QUOTENAME(@db) + N') WITH NO_INFOMSGS, ALL_ERRORMSGS;'; EXEC (@sql); FETCH NEXT FROM c INTO @db; END",
        'CLOSE c; DEALLOCATE c;',
      ].join(' ').replace(/'/g, "''");
      lines.push('-- ---- Schedule it weekly (SQL Agent job, Sunday 01:00) so this does not come back ----',
        'USE msdb;',
        "EXEC dbo.sp_add_job @job_name = N'DBCC CHECKDB - all user databases', @enabled = 1;",
        `EXEC dbo.sp_add_jobstep @job_name = N'DBCC CHECKDB - all user databases', @step_name = N'CHECKDB', @subsystem = N'TSQL', @database_name = N'master', @command = N'${stepCmd}';`,
        "EXEC dbo.sp_add_jobschedule @job_name = N'DBCC CHECKDB - all user databases', @name = N'Weekly Sunday 01:00', @freq_type = 8, @freq_interval = 1, @freq_recurrence_factor = 1, @active_start_time = 10000;",
        "EXEC dbo.sp_add_jobserver @job_name = N'DBCC CHECKDB - all user databases', @server_name = N'(local)';",
        '-- Add an operator and notification to the job so a failed check is noticed.');
      return {
        status: st, summary: `${bad.length} of ${rs.length} databases were not checked in time: ${more(bad)}.`, table, ratio, script: lines.join('\n'),
        advice: `${ADVICE.checkdb} A ready-to-run T-SQL script (CHECKDB for the ${Math.min(todo.length, 40)} database${todo.length === 1 ? '' : 's'} concerned and a weekly SQL Agent job) is shown under the check detail and in the Word report.`,
      };
    },
  },
  {
    id: 'files', group: 'Database', title: 'Database files and auto growth',
    basis: 'Auto growth should be a fixed size (not percent) and not too small (at least 64 MB).',
    async run({ q }) {
      const rs = await q(`SELECT DB_NAME(mf.database_id) AS db, mf.name, mf.type_desc, mf.type, CAST(mf.size AS bigint) * 8 / 1024 AS size_mb, mf.growth, mf.is_percent_growth,
        d.state, d.is_read_only FROM sys.master_files mf JOIN sys.databases d ON d.database_id = mf.database_id
        WHERE d.source_database_id IS NULL ORDER BY DB_NAME(mf.database_id), mf.file_id`);
      const flagged = [];
      const todo = [];
      for (const f of rs) {
        const why = [];
        if (f.is_percent_growth) why.push(`growth ${f.growth}%`);
        else if (f.growth === 0) why.push('auto growth disabled');
        else if (f.growth * 8 / 1024 < 64) why.push(`growth ${f1(f.growth * 8 / 1024)} MB`);
        if (why.length) {
          // suggested fixed growth: data files by size, log files 256 MB (512 MB above 10 GB)
          const sz = Number(f.size_mb);
          const target = f.type === 1 ? (sz < 10240 ? 256 : 512) : (sz < 1024 ? 256 : sz < 10240 ? 512 : 1024);
          flagged.push([f.db, f.name, f.type_desc, f0(f.size_mb), why.join(', '), `${target} MB`]);
          todo.push({ ...f, why: why.join(', '), target });
        }
      }
      const table = tbl(['Database', 'File', 'Type', 'Size (MB)', 'Findings', 'Suggested growth'], flagged);
      const dbCount = new Set(rs.map((f) => f.db)).size;
      const ratio = { ok: dbCount - new Set(todo.map((f) => f.db)).size, total: dbCount };
      if (!flagged.length) return { status: 'ok', summary: `${rs.length} files use an adequate fixed-size auto growth.`, ratio };
      const lines = [
        '-- Set a fixed auto growth on the files above. The change is immediate and needs no restart.',
        '-- Suggested size: data files 256 MB (under 1 GB), 512 MB (under 10 GB), 1024 MB (larger); log files 256 MB (512 MB above 10 GB). Adjust to the growth rate of each database.',
        '-- Better still: pre-size the files to the expected need for the coming months so auto growth stays a safety net. Enable instant file initialization for data files.',
        '-- Databases that are offline, read-only or secondary replicas cannot be altered; those statements are commented out.',
        '',
      ];
      for (const f of todo.slice(0, 60)) {
        const ok = Number(f.state) === 0 && !f.is_read_only;
        const name = String(f.name).replace(/'/g, "''");
        const stmt = `ALTER DATABASE ${qn(f.db)} MODIFY FILE (NAME = N'${name}', FILEGROWTH = ${f.target}MB);`;
        if (f.growth === 0 && !f.is_percent_growth) lines.push(`-- ${f.db}.${f.name}: auto growth is disabled. Enable it only if this is not intentional.`, `-- ${stmt}`);
        else lines.push(`-- ${f.db}.${f.name}: ${f.why}`, ok ? stmt : `-- ${stmt}   (database not writable here)`);
      }
      if (todo.length > 60) lines.push('-- Only the first 60 files are scripted.');
      return {
        status: 'warn', summary: `${flagged.length} of ${rs.length} files (${ratio.total - ratio.ok} of ${ratio.total} databases) use a less than ideal auto growth setting.`, table, ratio, script: lines.join('\n'),
        advice: `${ADVICE.files} A ready-to-run ALTER DATABASE script is shown under the check detail and in the Word report.`,
      };
    },
  },
  {
    id: 'vlf', group: 'Database', title: 'Transaction log VLF count',
    basis: 'More than 1,000 VLFs slows recovery, log backups and Always On redo. Rated NOT OK (never critical). Requires SQL Server 2016 SP2 or later.',
    async run({ q, info }) {
      const rs = await q(`SELECT d.name, d.recovery_model_desc AS rec, COUNT(*) AS vlf FROM sys.databases d CROSS APPLY sys.dm_db_log_info(d.database_id) li
        WHERE d.state = 0 GROUP BY d.name, d.recovery_model_desc ORDER BY COUNT(*) DESC`);
      const worst = rs.length ? Number(rs[0].vlf) : 0;
      const high = rs.filter((r) => Number(r.vlf) > 1000);
      const ratio = { ok: rs.length - high.length, total: rs.length };
      if (!high.length) return { status: 'ok', summary: `The highest VLF count is ${f0(worst)}, which is reasonable.`, ratio };

      // Remediation script: one block per database, values read at run time (log file name, size, recovery model):
      // pre-check, then up to 3 rounds of log backup (or CHECKPOINT) + shrink, then growth back to the old size in
      // steps of at most 8 GB with a fixed FILEGROWTH, then a check of the VLF count.
      let bkPath = 'D:\\Backup\\';
      try { const r = (await q(`SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS nvarchar(260)) AS p`))[0]; if (r && r.p) bkPath = String(r.p); } catch { /* keep placeholder */ }
      if (!/[\\/]$/.test(bkPath)) bkPath += '\\';
      const compression = /express/i.test((info && info.edition) || '') ? '' : 'COMPRESSION, ';
      const lit = (v) => String(v).replace(/'/g, "''");
      const lines = [
        '/* ============================================================================================',
        '   Reduce the VLF count of the transaction logs: remediation script. Review before running.',
        '   - Run outside peak hours, ONE database block at a time (each block ends with GO).',
        '   - Always On: run on the PRIMARY replica (shrink and growth are replayed on the secondaries).',
        '     A log backup can be taken on any replica allowed by the backup preference.',
        '   - FULL / BULK_LOGGED recovery: the script takes LOG backups into @path. Keep these .trn files with',
        '     the normal backups: they are part of the log chain. If backups run with another tool (Commvault,',
        '     Veeam, ...), comment the BACKUP LOG line out and start that tool\'s log backup instead.',
        '   - The log is grown back to its size before the shrink (rounded up to 1 GB). Change @target_mb when',
        '     that size was inflated by a one-off event.',
        '   ============================================================================================ */',
        '',
      ];
      for (const r of high.slice(0, 40)) {
        const qn = `[${String(r.name).replace(/]/g, ']]')}]`;
        const nm = lit(r.name);
        lines.push(
          `/* ---------- ${r.name}: ${f0(r.vlf)} VLFs, recovery ${r.rec} ---------- */`,
          `USE ${qn};`,
          'GO',
          '-- Step 1. Pre-check. Continue only when log_reuse_wait_desc is NOTHING, LOG_BACKUP or CHECKPOINT;',
          '--         ACTIVE_TRANSACTION, REPLICATION, AVAILABILITY_REPLICA and others must be solved first.',
          'SELECT d.name, d.recovery_model_desc, d.log_reuse_wait_desc,',
          '       (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID())) AS vlf_count,',
          '       (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID()) WHERE vlf_active = 1) AS active_vlf,',
          '       CAST(ls.total_log_size_mb AS decimal(18,0)) AS log_size_mb, CAST(ls.active_log_size_mb AS decimal(18,0)) AS active_log_mb,',
          '       sys.fn_hadr_is_primary_replica(d.name) AS ag_primary  -- NULL = not in an availability group',
          'FROM sys.databases d CROSS APPLY sys.dm_db_log_stats(d.database_id) ls WHERE d.database_id = DB_ID();',
          "SELECT name AS log_file, size / 128 AS size_mb, CASE WHEN is_percent_growth = 1 THEN CONCAT(growth, ' %') ELSE CONCAT(growth / 128, ' MB') END AS growth FROM sys.database_files WHERE type = 1;",
          'GO',
          '-- Step 2. Shrink: free the end of the log (log backup or CHECKPOINT), then shrink; up to 3 rounds.',
          `DECLARE @path nvarchar(260) = N'${lit(bkPath)}';  -- folder for the log backups (must exist, SQL Server service account needs write access)`,
          "DECLARE @log sysname, @before int, @mb int, @i int = 1, @file nvarchar(400);",
          'SELECT TOP (1) @log = name, @before = size / 128 FROM sys.database_files WHERE type = 1 ORDER BY file_id;',
          "PRINT CONCAT('Log file ', @log, ': ', @before, ' MB, ', (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID())), ' VLFs before the shrink');",
          'WHILE @i <= 3',
          'BEGIN',
          "    IF (SELECT recovery_model_desc FROM sys.databases WHERE database_id = DB_ID()) = 'SIMPLE'",
          '        CHECKPOINT;',
          '    ELSE',
          '    BEGIN',
          `        SET @file = @path + N'${nm}_LOG_VLF_' + FORMAT(GETDATE(), 'yyyyMMdd_HHmmss') + N'.trn';`,
          `        BACKUP LOG ${qn} TO DISK = @file WITH ${compression}STATS = 25;`,
          '    END',
          '    DBCC SHRINKFILE (@log, 1) WITH NO_INFOMSGS;',
          '    SELECT @mb = size / 128 FROM sys.database_files WHERE name = @log;',
          "    PRINT CONCAT('Round ', @i, ': log ', @mb, ' MB, ', (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID())), ' VLFs');",
          '    IF @mb <= 1024 OR (SELECT COUNT(*) FROM sys.dm_db_log_info(DB_ID())) <= 50 BREAK;  -- small enough',
          "    WAITFOR DELAY '00:00:05';  -- let the active VLF move to the start of the log",
          '    SET @i += 1;',
          'END',
          'GO',
          '-- Step 3. Grow the log back to its earlier size in steps of at most 8 GB (few, even VLFs), then a fixed growth.',
          "DECLARE @log sysname, @cur int, @next int, @sql nvarchar(500);",
          'DECLARE @target_mb int = <TARGET>;  -- size before the shrink, rounded up to 1 GB; change it if needed',
          'SELECT TOP (1) @log = name, @cur = size / 128 FROM sys.database_files WHERE type = 1 ORDER BY file_id;',
          'WHILE @cur < @target_mb',
          'BEGIN',
          '    SET @next = CASE WHEN @cur + 8192 > @target_mb THEN @target_mb ELSE @cur + 8192 END;',
          `    SET @sql = N'ALTER DATABASE ${qn.replace(/'/g, "''")} MODIFY FILE (NAME = N''' + REPLACE(@log, '''', '''''') + N''', SIZE = ' + CAST(@next AS nvarchar(20)) + N' MB);';`,
          '    EXEC (@sql);',
          "    PRINT CONCAT('Log grown to ', @next, ' MB');",
          '    SET @cur = @next;',
          'END',
          `SET @sql = N'ALTER DATABASE ${qn.replace(/'/g, "''")} MODIFY FILE (NAME = N''' + REPLACE(@log, '''', '''''') + N''', FILEGROWTH = ' + CAST(CASE WHEN @target_mb >= 16384 THEN 4096 WHEN @target_mb >= 4096 THEN 1024 ELSE 512 END AS nvarchar(20)) + N' MB);';`,
          'EXEC (@sql);',
          'GO',
          '-- Step 4. Verify: the VLF count should now be in the tens or low hundreds.',
          "SELECT DB_NAME() AS database_name, COUNT(*) AS vlf_count, SUM(vlf_size_mb) AS log_size_mb FROM sys.dm_db_log_info(DB_ID());",
          'GO',
          '',
        );
      }
      if (high.length > 40) lines.push('-- Only the first 40 databases are scripted.');
      // <TARGET> per database = its log size now (before any shrink), rounded up to 1 GB
      let sizes = [];
      try { sizes = await q(`SELECT DB_NAME(database_id) AS db, SUM(CAST(size AS bigint)) / 128 AS mb FROM sys.master_files WHERE type = 1 GROUP BY database_id`); } catch { /* keep the placeholder */ }
      let block = -1;
      const scriptText = lines.map((l) => {
        if (l.startsWith('/* ---------- ')) block += 1;
        if (!l.includes('<TARGET>')) return l;
        const sz = sizes.find((x) => x.db === high[block].name);
        return sz ? l.replace('<TARGET>', String(Math.max(1024, Math.ceil(Number(sz.mb) / 1024) * 1024))) : l.replace('<TARGET>', '8192').replace('-- size before', '-- PLACEHOLDER, set it: size before');
      }).join('\n');
      return {
        status: 'warn', summary: `${high.length} of ${rs.length} databases have more than 1,000 VLFs (highest ${f0(worst)}).`, ratio,
        table: tbl(['Database', 'Recovery', 'VLF count'], high.map((r) => [r.name, r.rec, f0(r.vlf)])),
        advice: 'Remediation plan per database: (1) pre-check: log_reuse_wait_desc must be NOTHING, LOG_BACKUP or CHECKPOINT, and on Always On run it on the primary; (2) shrink: log backup (FULL recovery) or CHECKPOINT (SIMPLE), then DBCC SHRINKFILE to the smallest size, repeated up to 3 times until the active VLF moves to the start; (3) grow the log back to its earlier size in steps of at most 8 GB; (4) set a fixed FILEGROWTH (512 MB to 4 GB, no percent); (5) verify the VLF count. The ready-to-run script (one block per database) is in the check detail and the reports.',
        script: scriptText,
      };
    },
  },
  {
    id: 'tempdb', group: 'Database', title: 'tempdb configuration',
    basis: 'Number of tempdb data files equal to the core count (maximum 8), all the same size.',
    async run({ q, info }) {
      const rs = await q(`SELECT name, CAST(size AS bigint) * 8 / 1024 AS size_mb FROM sys.master_files WHERE database_id = 2 AND type = 0 ORDER BY file_id`);
      const sizes = rs.map((r) => Number(r.size_mb));
      const want = Math.min(info.cpuCount || 4, 8);
      const finds = [];
      if (rs.length < want) finds.push(`only ${rs.length} data files (recommended ${want})`);
      if (sizes.length && Math.min(...sizes) !== Math.max(...sizes)) finds.push('data files are not the same size');
      const table = tbl(['File', 'Size (MB)'], rs.map((r) => [r.name, f0(r.size_mb)]));
      return finds.length
        ? { status: 'warn', summary: `tempdb needs review: ${finds.join('; ')}.`, table }
        : { status: 'ok', summary: `${rs.length} tempdb data files of equal size.`, table };
    },
  },

  // ===== Storage =====
  {
    id: 'file_location', group: 'Storage', title: 'Location of database files (MDF, LDF, tempdb)',
    basis: 'Data (MDF/NDF), log (LDF) and tempdb files should not be on drive C: (system drive), and data and log files of a database are best on different drives. A user or tempdb file on C: is a warning; data and log on the same drive is noted only.',
    async run({ q }) {
      const rs = await q(`SELECT DB_NAME(mf.database_id) AS db, mf.database_id AS dbid, mf.name, mf.type_desc AS type, mf.physical_name AS path
        FROM sys.master_files mf JOIN sys.databases d ON d.database_id = mf.database_id
        WHERE d.source_database_id IS NULL ORDER BY CASE WHEN mf.database_id = 2 THEN 0 WHEN mf.database_id <= 4 THEN 2 ELSE 1 END, DB_NAME(mf.database_id), mf.file_id`);
      const drive = (p) => { const m = /^([A-Za-z]):/.exec(String(p || '')); return m ? `${m[1].toUpperCase()}:` : String(p || '').split(/[\\/]/).slice(0, 3).join('\\'); };
      const sys = (r) => Number(r.dbid) !== 2 && Number(r.dbid) <= 4;
      const onC = rs.filter((r) => !sys(r) && drive(r.path) === 'C:');
      const byDb = new Map();
      for (const r of rs) { if (sys(r)) continue; if (!byDb.has(r.db)) byDb.set(r.db, { data: new Set(), log: new Set() }); byDb.get(r.db)[r.type === 'LOG' ? 'log' : 'data'].add(drive(r.path)); }
      const shared = [...byDb].filter(([, v]) => [...v.data].some((d) => v.log.has(d))).map(([k]) => k);
      const rows = rs.map((r) => {
        const why = [];
        if (!sys(r) && drive(r.path) === 'C:') why.push('on system drive C:');
        if (!sys(r) && shared.includes(r.db)) why.push('data and log on the same drive');
        return [r.db, r.name, r.type === 'LOG' ? 'LDF (log)' : r.type === 'ROWS' ? (Number(r.dbid) === 2 ? 'tempdb data' : 'MDF/NDF (data)') : r.type, drive(r.path), r.path, why.length ? why.join('; ') : (sys(r) ? 'System database' : 'OK')];
      });
      const tempC = onC.filter((r) => Number(r.dbid) === 2).length;
      const userC = new Set(onC.filter((r) => Number(r.dbid) !== 2).map((r) => r.db));
      const finds = [];
      if (tempC) finds.push(`${tempC} tempdb files on drive C:`);
      if (userC.size) finds.push(`files of ${userC.size} user databases on drive C: (${more([...userC], 5)})`);
      const note = shared.length ? ` Data and log share a drive in ${shared.length} databases (${more(shared, 5)}).` : '';
      return {
        status: finds.length ? 'warn' : 'ok',
        summary: finds.length ? `${finds.join('; ')}.${note}` : `No user database or tempdb file is on drive C:.${note}`,
        table: tbl(['Database', 'File', 'Type', 'Drive', 'Path', 'Finding'], rows, 80),
        ...(finds.length ? { advice: 'Move user database and tempdb files off drive C: to dedicated data, log and tempdb drives (tempdb: ALTER DATABASE tempdb MODIFY FILE, applied at the next restart; user databases: detach/attach or offline and move, in a maintenance window).' } : {}),
      };
    },
  },
  {
    id: 'disk', group: 'Storage', title: 'Disk space of database volumes',
    basis: 'Free space below 20 percent is a warning, below 10 percent is critical.',
    async run({ q }) {
      const rs = await q(`SELECT DISTINCT vs.volume_mount_point AS mount, vs.logical_volume_name AS label,
        vs.total_bytes / 1048576 AS total_mb, vs.available_bytes / 1048576 AS free_mb
        FROM sys.master_files mf CROSS APPLY sys.dm_os_volume_stats(mf.database_id, mf.file_id) vs ORDER BY vs.volume_mount_point`);
      let st = 'ok';
      const rows = rs.map((v) => {
        const pct = (Number(v.free_mb) / Number(v.total_mb)) * 100;
        const lvl = pct < 10 ? 'crit' : pct < 20 ? 'warn' : 'ok';
        st = worstOf([st, lvl]);
        return [v.mount, v.label || '-', f0(Number(v.total_mb) / 1024), f1(Number(v.free_mb) / 1024), f1(pct), lvlText(lvl)];
      });
      const low = rs.filter((v) => (Number(v.free_mb) / Number(v.total_mb)) * 100 < 20).map((v) => v.mount);
      return {
        status: st,
        summary: st === 'ok' ? `${rs.length} volumes have more than 20 percent free space.` : `Low free space on volumes ${low.join(', ')}.`,
        table: tbl(['Volume', 'Label', 'Total (GB)', 'Free (GB)', 'Free (%)', 'Status'], rows),
      };
    },
  },
  {
    id: 'io', group: 'Storage', title: 'File I/O latency (since SQL Server start)',
    basis: 'Data read or write: 20 ms warning, 50 ms critical. Log write: 5 ms warning, 15 ms critical. Only files with at least 1,000 operations.',
    async run({ q }) {
      const rs = await q(`SELECT DB_NAME(vfs.database_id) AS db, mf.type_desc AS type, mf.physical_name AS path,
        vfs.num_of_reads AS reads, vfs.num_of_writes AS writes,
        vfs.io_stall_read_ms * 1.0 / NULLIF(vfs.num_of_reads, 0) AS read_ms,
        vfs.io_stall_write_ms * 1.0 / NULLIF(vfs.num_of_writes, 0) AS write_ms
        FROM sys.dm_io_virtual_file_stats(NULL, NULL) vfs JOIN sys.master_files mf ON mf.database_id = vfs.database_id AND mf.file_id = vfs.file_id
        WHERE vfs.num_of_reads + vfs.num_of_writes >= 1000`);
      let st = 'ok';
      const scored = rs.map((r) => {
        const rd = num(r.read_ms) ?? 0;
        const wr = num(r.write_ms) ?? 0;
        const isLog = r.type === 'LOG';
        const lvl = (v, w, c) => (v >= c ? 'crit' : v >= w ? 'warn' : 'ok');
        const l = isLog ? lvl(wr, 5, 15) : worstOf([lvl(rd, 20, 50), lvl(wr, 20, 50)]);
        st = worstOf([st, l]);
        return { r, rd, wr, l, score: isLog ? wr / 5 : Math.max(rd, wr) / 20 };
      }).sort((a, b) => b.score - a.score);
      if (!scored.length) return { status: 'na', summary: 'Not enough I/O activity to judge.' };
      const bad = scored.filter((x) => x.l !== 'ok');
      return {
        status: st,
        summary: bad.length ? `${bad.length} files exceed the latency limit, worst ${bad[0].r.db} (${bad[0].r.type}) read ${f1(bad[0].rd)} ms, write ${f1(bad[0].wr)} ms.` : `Latency of ${scored.length} files is within limits.`,
        table: tbl(['Database', 'Type', 'Read (ms)', 'Write (ms)', 'Read operations', 'Write operations', 'Status'], scored.map((x) => [x.r.db, x.r.type, f1(x.rd), f1(x.wr), f0(x.r.reads), f0(x.r.writes), lvlText(x.l)])),
      };
    },
  },

  // ===== Index =====
  {
    id: 'missing_index', group: 'Index', title: 'Missing indexes',
    basis: 'From sys.dm_db_missing_index_* (since the last restart). Improvement = avg cost x avg impact % x (seeks + scans). Warning when a suggestion has impact of at least 70 percent and improvement above 100,000. These are hints, not instructions.',
    async run({ q }) {
      const rs = await q(`SELECT TOP 20 DB_NAME(mid.database_id) AS db, mid.statement AS tbl, mid.equality_columns AS eq, mid.inequality_columns AS ineq,
        mid.included_columns AS inc, migs.user_seeks AS seeks, migs.user_scans AS scans, migs.avg_user_impact AS impact,
        migs.avg_total_user_cost * migs.avg_user_impact * (migs.user_seeks + migs.user_scans) AS improvement, migs.last_user_seek AS last_seek
        FROM sys.dm_db_missing_index_groups mig
        JOIN sys.dm_db_missing_index_group_stats migs ON migs.group_handle = mig.index_group_handle
        JOIN sys.dm_db_missing_index_details mid ON mid.index_handle = mig.index_handle
        WHERE mid.database_id > 4 ORDER BY improvement DESC`);
      if (!rs.length) return { status: 'ok', summary: 'SQL Server has not recorded any missing index suggestion for user databases.' };
      const strong = rs.filter((r) => Number(r.impact) >= 70 && Number(r.improvement) > 100000);
      const rows = rs.map((r, i) => {
        const keys = [r.eq, r.ineq].filter(Boolean).join(', ');
        const stmt = `CREATE NONCLUSTERED INDEX [IX_missing_${i + 1}] ON ${r.tbl} (${keys})${r.inc ? ` INCLUDE (${r.inc})` : ''}`;
        return [r.db, clip(String(r.tbl).replace(/^\[[^\]]+\]\./, ''), 60), f0(r.seeks), f0(r.scans), f1(r.impact), f0(r.improvement), dt(r.last_seek), clip(stmt, 400)];
      });
      const top = rs[0];
      return {
        status: strong.length ? 'warn' : 'info',
        summary: strong.length
          ? `${strong.length} strong suggestions (impact of at least 70% and improvement above 100,000). Top: ${top.db} ${clip(String(top.tbl).replace(/^\[[^\]]+\]\./, ''), 50)} with impact ${f1(top.impact)}% over ${f0(Number(top.seeks) + Number(top.scans))} uses.`
          : `${rs.length} suggestions recorded, none above the strong threshold. Top improvement score ${f0(top.improvement)} on ${top.db}.`,
        table: tbl(['Database', 'Table', 'Seeks', 'Scans', 'Impact (%)', 'Improvement', 'Last seek', 'Suggested index'], rows, 20),
      };
    },
  },
  {
    id: 'frag', group: 'Index', title: 'Index fragmentation', heavy: true,
    basis: 'sys.dm_db_index_physical_stats in LIMITED mode, only for indexes with at least 1,000 pages (8 MB), found first from sys.dm_db_partition_stats so small indexes are never scanned. Heaps are skipped. The largest 40 indexes per database are checked, databases are scanned largest first, and the whole check stops after 3 minutes (the report says so). 10 to 30 percent: REORGANIZE, above 30 percent: REBUILD.',
    async run({ q, note }) {
      const BUDGET_MS = 180000; const PER_DB = 40; const BATCH = 8; const MIN_PAGES = 1000;
      const t0 = Date.now();
      const dbs = await userDbs(q);
      if (!dbs.length) return { status: 'info', summary: 'There is no accessible user database to scan.' };
      const found = [];
      const failed = [];
      let scanned = 0; let indexesChecked = 0; let capped = 0; let stopped = false;
      const sizes = {};
      for (const d of dbs) {
        try {
          const r = await q(`SELECT SUM(CAST(size AS bigint)) AS pg FROM sys.master_files WHERE database_id = ${Number(d.database_id)} AND type = 0`);
          sizes[d.name] = Number(r[0] && r[0].pg) || 0;
        } catch (e) { sizes[d.name] = 0; }
      }
      const ordered = [...dbs].sort((a, b) => (sizes[b.name] || 0) - (sizes[a.name] || 0));
      for (const [di, d] of ordered.entries()) {
        if (Date.now() - t0 > BUDGET_MS) { stopped = true; break; }
        note(`Index fragmentation: ${d.name} (${di + 1} of ${ordered.length}, ${Math.round((Date.now() - t0) / 1000)}s elapsed)`);
        const n = qn(d.name);
        try {
          const cand = await q(`SELECT TOP ${PER_DB + 1} ps.object_id, ps.index_id, SUM(ps.in_row_data_page_count) AS pages
            FROM ${n}.sys.dm_db_partition_stats ps
            JOIN ${n}.sys.objects o ON o.object_id = ps.object_id
            WHERE ps.index_id > 0 AND o.is_ms_shipped = 0 AND o.type = 'U'
            GROUP BY ps.object_id, ps.index_id
            HAVING SUM(ps.in_row_data_page_count) >= ${MIN_PAGES}
            ORDER BY SUM(ps.in_row_data_page_count) DESC`);
          if (cand.length > PER_DB) capped += 1;
          const list = cand.slice(0, PER_DB);
          for (let i = 0; i < list.length; i += BATCH) {
            if (Date.now() - t0 > BUDGET_MS) { stopped = true; break; }
            const part = list.slice(i, i + BATCH);
            const vals = part.map((c) => `(${Number(c.object_id)},${Number(c.index_id)})`).join(',');
            const rs = await q(`SELECT s.name AS sch, o.name AS tbl, i.name AS idx, i.type_desc AS type,
              x.avg_fragmentation_in_percent AS frag, x.page_count AS pages
              FROM (VALUES ${vals}) c(object_id, index_id)
              CROSS APPLY sys.dm_db_index_physical_stats(${Number(d.database_id)}, c.object_id, c.index_id, NULL, 'LIMITED') x
              JOIN ${n}.sys.indexes i ON i.object_id = c.object_id AND i.index_id = c.index_id
              JOIN ${n}.sys.objects o ON o.object_id = c.object_id
              JOIN ${n}.sys.schemas s ON s.schema_id = o.schema_id
              WHERE x.alloc_unit_type_desc = 'IN_ROW_DATA' AND x.index_level = 0
              AND x.avg_fragmentation_in_percent >= 10`);
            indexesChecked += part.length;
            for (const r of rs) found.push({ db: d.name, ...r });
          }
          scanned += 1;
        } catch (e) { failed.push(`${d.name} (${clip(e.message, 60)})`); }
      }
      const notes = [];
      if (failed.length) notes.push(`could not scan ${more(failed, 2)}`);
      if (stopped) notes.push(`stopped after ${Math.round(BUDGET_MS / 1000)} seconds, so not every database or index was checked`);
      if (capped) notes.push(`only the ${PER_DB} largest indexes were checked in ${capped} database${capped === 1 ? '' : 's'}`);
      const noteText = notes.length ? ` Note: ${notes.join('; ')}.` : '';
      if (!found.length) return { status: notes.length ? 'info' : 'ok', summary: `${indexesChecked} large indexes in ${scanned} databases were checked and none is more than 10 percent fragmented.${noteText}` };
      found.sort((a, b) => Number(b.frag) * Number(b.pages) - Number(a.frag) * Number(a.pages));
      const rebuild = found.filter((r) => Number(r.frag) > 30);
      const rows = found.map((r) => [r.db, `${r.sch}.${r.tbl}`, r.idx || '(heap)', r.type, f1(r.frag), f0(r.pages), f0((Number(r.pages) * 8) / 1024), Number(r.frag) > 30 ? 'REBUILD' : 'REORGANIZE']);
      return {
        status: rebuild.length ? 'warn' : 'info',
        summary: `${found.length} of ${indexesChecked} large indexes are fragmented (${rebuild.length} above 30% need REBUILD, ${found.length - rebuild.length} between 10% and 30% need REORGANIZE) in ${scanned} databases.${noteText}`,
        table: tbl(['Database', 'Table', 'Index', 'Type', 'Fragmentation (%)', 'Pages', 'Size (MB)', 'Suggested action'], rows, 40),
      };
    },
  },
  {
    id: 'idxusage', group: 'Index', title: 'Index usage and drop candidates', heavy: true,
    basis: 'sys.dm_db_index_usage_stats (counters reset at restart). Drop candidate = non-unique nonclustered index with zero seeks, scans and lookups, or with writes more than 100 times its reads (and at least 100,000 writes). Primary key, unique and disabled indexes are never listed. Counters are reliable only after at least one full business cycle.',
    async run({ q, uptimeDays, note }) {
      const dbs = await userDbs(q);
      if (!dbs.length) return { status: 'info', summary: 'There is no accessible user database to inspect.' };
      const cand = [];
      const used = [];
      const failed = [];
      let scanned = 0;
      for (const [di, d] of dbs.entries()) {
        note(`Inspecting ${d.name} (${di + 1} of ${dbs.length})`);
        const n = qn(d.name);
        const base = `FROM ${n}.sys.indexes i JOIN ${n}.sys.objects o ON o.object_id = i.object_id
          JOIN ${n}.sys.schemas s ON s.schema_id = o.schema_id
          LEFT JOIN sys.dm_db_index_usage_stats us ON us.database_id = ${Number(d.database_id)} AND us.object_id = i.object_id AND us.index_id = i.index_id
          WHERE o.is_ms_shipped = 0 AND o.type = 'U' AND i.index_id > 0 AND i.is_hypothetical = 0`;
        const cols = `s.name AS sch, o.name AS tbl, i.name AS idx, i.type_desc AS type,
          ISNULL(us.user_seeks, 0) AS seeks, ISNULL(us.user_scans, 0) AS scans, ISNULL(us.user_lookups, 0) AS lookups, ISNULL(us.user_updates, 0) AS updates,
          (SELECT SUM(ps.used_page_count) * 8 / 1024 FROM ${n}.sys.dm_db_partition_stats ps WHERE ps.object_id = i.object_id AND ps.index_id = i.index_id) AS size_mb`;
        try {
          const c = await q(`SELECT TOP 60 ${cols} ${base}
            AND i.type IN (2, 6) AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 AND i.is_unique = 0 AND i.is_disabled = 0
            AND (ISNULL(us.user_seeks, 0) + ISNULL(us.user_scans, 0) + ISNULL(us.user_lookups, 0) = 0
              OR (ISNULL(us.user_updates, 0) >= 100000 AND ISNULL(us.user_updates, 0) > 100 * (ISNULL(us.user_seeks, 0) + ISNULL(us.user_scans, 0) + ISNULL(us.user_lookups, 0))))
            ORDER BY (SELECT SUM(ps.used_page_count) FROM ${n}.sys.dm_db_partition_stats ps WHERE ps.object_id = i.object_id AND ps.index_id = i.index_id) DESC`);
          const u = await q(`SELECT TOP 10 ${cols} ${base}
            AND ISNULL(us.user_seeks, 0) + ISNULL(us.user_scans, 0) + ISNULL(us.user_lookups, 0) > 0
            ORDER BY ISNULL(us.user_seeks, 0) + ISNULL(us.user_scans, 0) + ISNULL(us.user_lookups, 0) DESC`);
          scanned += 1;
          for (const r of c) cand.push({ db: d.name, ...r });
          for (const r of u) used.push({ db: d.name, ...r });
        } catch (e) { failed.push(`${d.name} (${clip(e.message, 60)})`); }
      }
      const reads = (r) => Number(r.seeks) + Number(r.scans) + Number(r.lookups);
      cand.sort((a, b) => Number(b.size_mb || 0) - Number(a.size_mb || 0) || Number(b.updates) - Number(a.updates));
      used.sort((a, b) => reads(b) - reads(a));
      const finding = (r) => (reads(r) === 0
        ? (Number(r.updates) > 0 ? `DROP CANDIDATE: never read, ${f0(r.updates)} writes of maintenance cost` : 'DROP CANDIDATE: never read or written since restart')
        : `LOW VALUE: ${f0(r.updates)} writes for only ${f0(reads(r))} reads`);
      const row = (r, label) => [label, r.db, `${r.sch}.${r.tbl}`, r.idx || '(heap)', r.type, f0(r.seeks), f0(r.scans), f0(r.lookups), f0(r.updates), f0(r.size_mb), label === 'candidate' ? finding(r) : 'In use'];
      const rows = [...cand.slice(0, 30).map((r) => row(r, 'candidate')), ...used.slice(0, 10).map((r) => row(r, 'used'))].map((r) => r.slice(1));
      const failNote = failed.length ? ` Note: could not inspect ${more(failed, 2)}.` : '';
      const reliable = uptimeDays == null || uptimeDays >= 7;
      const weak = reliable ? '' : ` Uptime is only ${f1(uptimeDays)} days, so these counters may not yet reflect the full workload.`;
      const totalMb = cand.reduce((a, r) => a + Number(r.size_mb || 0), 0);
      if (!cand.length) return { status: failed.length ? 'info' : 'ok', summary: `No drop candidates found in ${scanned} databases; the busiest indexes are listed below.${failNote}`, table: tbl(['Database', 'Table', 'Index', 'Type', 'Seeks', 'Scans', 'Lookups', 'Updates', 'Size (MB)', 'Finding'], rows, 40) };
      return {
        status: reliable ? 'warn' : 'info',
        summary: `${cand.length} index${cand.length === 1 ? '' : 'es'} are potential drop candidates (${f0(totalMb)} MB in total) across ${scanned} databases; the largest is ${cand[0].db}.${cand[0].sch}.${cand[0].tbl} / ${cand[0].idx || '(heap)'}.${weak}${failNote}`,
        table: tbl(['Database', 'Table', 'Index', 'Type', 'Seeks', 'Scans', 'Lookups', 'Updates', 'Size (MB)', 'Finding'], rows, 40),
      };
    },
  },

  // ===== Performance =====
  {
    id: 'cpu', group: 'Performance', title: 'CPU usage (last 30 minutes)',
    basis: 'From the scheduler monitor ring buffer (one sample per minute). Average total above 80 percent is a warning, above 90 percent is critical.',
    async run({ q }) {
      const rs = await q(`SELECT TOP 30
        record.value('(./Record/SchedulerMonitorEvent/SystemHealth/ProcessUtilization)[1]', 'int') AS sql_cpu,
        record.value('(./Record/SchedulerMonitorEvent/SystemHealth/SystemIdle)[1]', 'int') AS idle
        FROM (SELECT timestamp, CONVERT(xml, record) AS record FROM sys.dm_os_ring_buffers
        WHERE ring_buffer_type = N'RING_BUFFER_SCHEDULER_MONITOR' AND record LIKE '%<SystemHealth>%') x ORDER BY timestamp DESC`);
      if (!rs.length) return { status: 'na', summary: 'No CPU samples in the ring buffer.' };
      const avg = (k) => rs.reduce((a, r) => a + Number(r[k]), 0) / rs.length;
      const sqlAvg = avg('sql_cpu');
      const total = 100 - avg('idle');
      const peak = Math.max(...rs.map((r) => 100 - Number(r.idle)));
      const st = total >= 90 ? 'crit' : total >= 80 ? 'warn' : 'ok';
      return {
        status: st,
        summary: `Average total CPU ${f1(total)}% (SQL Server ${f1(sqlAvg)}%, other processes ${f1(Math.max(0, total - sqlAvg))}%), peak ${f1(peak)}% over ${rs.length} samples.`,
        table: tbl(['Metric', 'Value (%)'], [['SQL Server CPU (average)', f1(sqlAvg)], ['Other processes CPU (average)', f1(Math.max(0, total - sqlAvg))], ['Total CPU (average)', f1(total)], ['Total CPU (peak)', f1(peak)]]),
      };
    },
  },
  {
    id: 'memory', group: 'Performance', title: 'Memory',
    basis: 'PLE below 1,000 seconds is NOT OK (rule of thumb; never critical, PLE alone does not prove a problem). Memory grants pending above 0 is NOT OK. Only an OS low-memory state is critical.',
    async run({ q }) {
      const pc = await q(`SELECT RTRIM(counter_name) AS name, cntr_value AS v FROM sys.dm_os_performance_counters
        WHERE (object_name LIKE '%Buffer Manager%' AND counter_name = 'Page life expectancy')
        OR (object_name LIKE '%Memory Manager%' AND counter_name IN ('Memory Grants Pending', 'Total Server Memory (KB)', 'Target Server Memory (KB)'))`);
      const sm = (await q(`SELECT total_physical_memory_kb AS total_kb, available_physical_memory_kb AS avail_kb, system_memory_state_desc AS state FROM sys.dm_os_sys_memory`))[0] || {};
      const g = Object.fromEntries(pc.map((r) => [r.name, Number(r.v)]));
      const ple = g['Page life expectancy'];
      const grants = g['Memory Grants Pending'];
      const finds = [];
      let st = 'ok';
      if (ple < 1000) { st = worstOf([st, 'warn']); finds.push(`PLE ${f0(ple)} seconds (below ${ple < 300 ? '300' : '1,000'})`); }
      if (grants > 0) { st = worstOf([st, 'warn']); finds.push(`${f0(grants)} memory grant requests are waiting`); }
      if (sm.state && /low/i.test(sm.state)) { st = 'crit'; finds.push(`OS reports: ${sm.state}`); }
      const availPct = sm.total_kb ? (sm.avail_kb / sm.total_kb) * 100 : null;
      const rows = [
        ['Page life expectancy (seconds)', f0(ple)], ['Memory grants pending', f0(grants)],
        ['Total server memory (GB)', f1(g['Total Server Memory (KB)'] / 1048576)], ['Target server memory (GB)', f1(g['Target Server Memory (KB)'] / 1048576)],
        ['OS physical memory (GB)', f1(sm.total_kb / 1048576)], ['OS available memory (GB)', `${f1(sm.avail_kb / 1048576)}${availPct == null ? '' : ` (${f1(availPct)}%)`}`],
        ['OS memory state', sm.state || '-'],
      ];
      const out = { status: st, summary: finds.length ? `${finds.join('; ')}.` : `PLE ${f0(ple)} seconds, no memory grants are waiting.`, table: tbl(['Metric', 'Value'], rows) };
      if (st !== 'ok') {
        out.advice = 'Remediation plan: (1) check that max server memory follows the recommendation (check "Max server memory") and that the OS keeps enough free memory; '
          + '(2) find what pushes pages out of the buffer pool with the script below: the queries with the most logical reads and the largest memory grants, and the buffer pool use per database; '
          + '(3) tune those queries first (missing indexes, index fragmentation, outdated statistics, SELECT * / large scans); '
          + '(4) move heavy reports, index rebuilds and CHECKDB outside peak hours; '
          + '(5) add RAM only when the buffer pool is still too small after tuning; (6) follow PLE over a business day (it drops briefly during maintenance, which is normal).';
        out.script = [
          '-- PLE / memory pressure: diagnostics (read-only). Run on the instance and keep the output with the report.',
          '-- 1. Page life expectancy per NUMA node (the overall value can hide one starving node)',
          "SELECT RTRIM(object_name) AS node, cntr_value AS ple_seconds FROM sys.dm_os_performance_counters WHERE counter_name = 'Page life expectancy';",
          '-- 2. Buffer pool use per database',
          'SELECT DB_NAME(database_id) AS database_name, COUNT_BIG(*) * 8 / 1024 AS buffer_mb FROM sys.dm_os_buffer_descriptors GROUP BY database_id ORDER BY buffer_mb DESC;',
          '-- 3. Top 20 queries by logical reads (they fill and flush the buffer pool)',
          'SELECT TOP (20) qs.total_logical_reads, qs.execution_count, qs.total_logical_reads / NULLIF(qs.execution_count, 0) AS avg_logical_reads,',
          '  DB_NAME(st.dbid) AS database_name, SUBSTRING(st.text, qs.statement_start_offset / 2 + 1, (CASE qs.statement_end_offset WHEN -1 THEN DATALENGTH(st.text) ELSE qs.statement_end_offset END - qs.statement_start_offset) / 2 + 1) AS statement_text',
          'FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st ORDER BY qs.total_logical_reads DESC;',
          '-- 4. Memory grants now (waiting requests have grant_time NULL)',
          'SELECT session_id, requested_memory_kb / 1024 AS requested_mb, granted_memory_kb / 1024 AS granted_mb, wait_time_ms, grant_time FROM sys.dm_exec_query_memory_grants ORDER BY requested_memory_kb DESC;',
          '-- 5. Largest memory clerks',
          'SELECT TOP (10) type, SUM(pages_kb) / 1024 AS mb FROM sys.dm_os_memory_clerks GROUP BY type ORDER BY mb DESC;',
          '-- 6. Max server memory now (compare with the recommendation in the "Max server memory" check)',
          "SELECT name, value_in_use FROM sys.configurations WHERE name IN ('max server memory (MB)', 'min server memory (MB)');",
        ].join('\n');
      }
      return out;
    },
  },
  {
    id: 'waits', group: 'Performance', title: 'Wait statistics (since SQL Server start)',
    basis: 'Cumulative since restart, with benign waits removed. Signal wait above 25 percent indicates CPU pressure.',
    async run({ q }) {
      const list = BENIGN_WAITS.map((w) => `'${w}'`).join(',');
      const rs = await q(`WITH w AS (SELECT wait_type, wait_time_ms, signal_wait_time_ms, waiting_tasks_count FROM sys.dm_os_wait_stats
        WHERE waiting_tasks_count > 0 AND wait_type NOT IN (${list}) AND wait_type NOT LIKE 'SLEEP[_]%' AND wait_type NOT LIKE 'PREEMPTIVE[_]%')
        SELECT TOP 10 wait_type, waiting_tasks_count AS tasks, wait_time_ms AS wait_ms, signal_wait_time_ms AS signal_ms,
        100.0 * wait_time_ms / NULLIF(SUM(wait_time_ms) OVER (), 0) AS pct,
        100.0 * SUM(signal_wait_time_ms) OVER () / NULLIF(SUM(wait_time_ms) OVER (), 0) AS signal_pct
        FROM w ORDER BY wait_time_ms DESC`);
      if (!rs.length) return { status: 'info', summary: 'No waits recorded yet.' };
      const hint = (t) => { const k = Object.keys(WAIT_HINT).find((x) => t.startsWith(x)); return k ? WAIT_HINT[k] : ''; };
      const top = rs[0];
      const sigPct = Number(rs[0].signal_pct);
      let st = 'info';
      const finds = [];
      for (const r of rs) {
        if ((r.wait_type === 'THREADPOOL' || r.wait_type.startsWith('RESOURCE_SEMAPHORE')) && Number(r.pct) >= 5) { st = 'warn'; finds.push(`${r.wait_type} ${f1(r.pct)}%`); }
      }
      if (sigPct > 25) { st = 'warn'; finds.push(`signal wait ${f1(sigPct)}%`); }
      const summary = `Top wait ${top.wait_type} (${f1(top.pct)}% of total)${hint(top.wait_type) ? `: ${hint(top.wait_type)}` : ''}.${finds.length ? ` Needs review: ${finds.join('; ')}.` : ''}`;
      return { status: st, summary, table: tbl(['Wait type', 'Percent', 'Time (seconds)', 'Tasks', 'Meaning'], rs.map((r) => [r.wait_type, f1(r.pct), f0(Number(r.wait_ms) / 1000), f0(r.tasks), hint(r.wait_type) || '-'])) };
    },
  },
  {
    id: 'cxpacket', group: 'Performance', title: 'CXPACKET / parallelism diagnosis (step by step)',
    basis: 'Follows the CXPACKET troubleshooting steps of SQLShack (N. Dimitrijevic, "Troubleshooting the CXPACKET wait type in SQL Server"): CXPACKET below 50 percent of waits is an indicator, not a problem; never set MAXDOP to 1; check history, indexes and statistics, the cost threshold, then the accompanying waits (LATCH_XX / PAGEIOLATCH / SOS_SCHEDULER_YIELD point to too much parallelism: lower MAXDOP; LCK_M_XX / IO_COMPLETION / ASYNC_IO_COMPLETION mean parallelism is not the bottleneck). MAXDOP target per Microsoft guidance by logical processors per NUMA node. Waits are cumulative since the last restart. Read-only: nothing is changed.',
    async run({ q, uptimeDays }) {
      const list = BENIGN_WAITS.map((w) => `'${w}'`).join(',');
      const w = (await q(`SELECT
          SUM(CAST(wait_time_ms AS float)) AS total,
          SUM(CASE WHEN wait_type IN ('CXPACKET','CXCONSUMER','CXSYNC_PORT','CXSYNC_CONSUMER') THEN CAST(wait_time_ms AS float) ELSE 0 END) AS cx,
          SUM(CASE WHEN wait_type = 'CXPACKET' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS cxpacket,
          SUM(CASE WHEN wait_type LIKE 'LATCH[_]%' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS latch,
          SUM(CASE WHEN wait_type LIKE 'PAGEIOLATCH[_]%' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS pageio,
          SUM(CASE WHEN wait_type = 'SOS_SCHEDULER_YIELD' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS sos,
          SUM(CASE WHEN wait_type LIKE 'LCK[_]M[_]%' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS lck,
          SUM(CASE WHEN wait_type = 'IO_COMPLETION' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS io,
          SUM(CASE WHEN wait_type = 'ASYNC_IO_COMPLETION' THEN CAST(wait_time_ms AS float) ELSE 0 END) AS aio
        FROM sys.dm_os_wait_stats WHERE waiting_tasks_count > 0 AND wait_type NOT IN (${list}) AND wait_type NOT LIKE 'SLEEP[_]%' AND wait_type NOT LIKE 'PREEMPTIVE[_]%'`))[0];
      if (!w || !Number(w.total)) return { status: 'info', summary: 'No waits recorded yet.' };
      const pct = (v) => (Number(v) / Number(w.total)) * 100;
      const cx = pct(w.cx), latch = pct(w.latch), pageio = pct(w.pageio), sos = pct(w.sos), lck = pct(w.lck), io = pct(w.io), aio = pct(w.aio);
      const cfg = await q("SELECT name, CAST(value_in_use AS int) AS v FROM sys.configurations WHERE name IN ('max degree of parallelism', 'cost threshold for parallelism')");
      const maxdop = Number((cfg.find((x) => x.name === 'max degree of parallelism') || {}).v);
      const ctfp = Number((cfg.find((x) => x.name === 'cost threshold for parallelism') || {}).v);
      let nodes = 1, perNode = null;
      try {
        const n = (await q("SELECT COUNT(*) AS nodes, MAX(online_scheduler_count) AS per FROM sys.dm_os_nodes WHERE node_state_desc NOT LIKE '%DAC%'"))[0];
        nodes = Number(n.nodes) || 1; perNode = Number(n.per) || null;
      } catch { /* no VIEW SERVER STATE */ }
      const target = perNode == null ? null : nodes === 1 ? Math.min(perNode, 8) : perNode <= 16 ? perNode : Math.min(16, Math.ceil(perNode / 2));
      // latch classes that point to the parallel scan itself
      let parLatch = null;
      try {
        const l = (await q(`SELECT SUM(CASE WHEN latch_class IN ('ACCESS_METHODS_DATASET_PARENT','ACCESS_METHODS_SCAN_RANGE_GENERATOR') THEN CAST(wait_time_ms AS float) ELSE 0 END) AS par,
          SUM(CAST(wait_time_ms AS float)) AS total FROM sys.dm_os_latch_stats WHERE latch_class <> 'BUFFER'`))[0];
        parLatch = Number(l.total) ? (Number(l.par) / Number(l.total)) * 100 : 0;
      } catch { /* not allowed */ }
      // parallel statements in the plan cache: CPU time above elapsed time means several threads worked
      let par = { n: 0, small: 0 }, topPar = [];
      try {
        par = (await q(`SELECT COUNT(*) AS n, SUM(CASE WHEN total_elapsed_time / execution_count < 100000 THEN 1 ELSE 0 END) AS small
          FROM sys.dm_exec_query_stats WHERE execution_count > 0 AND total_worker_time > total_elapsed_time * 1.2`))[0];
        topPar = await q(`SELECT TOP 3 DB_NAME(st.dbid) AS db, qs.execution_count AS ex, qs.total_worker_time / qs.execution_count / 1000 AS cpu_ms,
            qs.total_elapsed_time / qs.execution_count / 1000 AS el_ms, LEFT(REPLACE(REPLACE(SUBSTRING(st.text, qs.statement_start_offset / 2 + 1, 200), CHAR(13), ' '), CHAR(10), ' '), 120) AS txt
          FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
          WHERE qs.execution_count > 0 AND qs.total_worker_time > qs.total_elapsed_time * 1.2 ORDER BY qs.total_worker_time DESC`);
      } catch { /* not allowed */ }
      // indexes and statistics: missing index suggestions and stale statistics of large tables (online user databases, at most 30)
      let missing = null;
      try { missing = (await q('SELECT COUNT(*) AS n FROM sys.dm_db_missing_index_group_stats WHERE avg_user_impact >= 80 AND user_seeks + user_scans >= 100'))[0].n; } catch { /* not allowed */ }
      let stale = 0, staleDbs = 0, statsRead = 0;
      const dbs = (await q("SELECT TOP 30 name FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1 AND source_database_id IS NULL ORDER BY name")).map((r) => r.name);
      for (const db of dbs) {
        try {
          const n = Number((await q(`USE [${db.replace(/]/g, ']]')}]; SELECT COUNT(*) AS n FROM sys.stats s JOIN sys.tables t ON t.object_id = s.object_id
            CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) sp WHERE t.is_ms_shipped = 0 AND sp.rows > 100000
            AND (sp.modification_counter > sp.rows * 0.2 OR sp.last_updated < DATEADD(DAY, -30, SYSDATETIME()))`))[0].n);
          statsRead++;
          if (n) { stale += n; staleDbs++; }
        } catch { /* no access */ }
      }

      const high = cx >= 50, notable = cx >= 10;
      const rows = [];
      const steps = [];
      // 1. MAXDOP 1 is never the solution
      const tgt = target != null ? `${target} (Microsoft guidance: ${nodes} NUMA node(s), ${perNode} logical processors per node)` : 'per Microsoft guidance';
      if (maxdop === 1) steps.push(`MAXDOP is 1: parallelism is switched off, which is never the fix for CXPACKET. Set MAXDOP to ${tgt} and raise the cost threshold instead.`);
      rows.push(['1. Do not set MAXDOP to 1', `MAXDOP ${maxdop}${target != null ? `, guidance ${target}` : ''}`,
        maxdop === 1 ? `Wrong: set MAXDOP to ${tgt}.` : maxdop === 0 && target != null ? `MAXDOP 0 lets one query use every core; ${target} fits this hardware.` : 'OK, keep parallelism enabled.']);
      // 2. history
      const shortUp = uptimeDays != null && uptimeDays < 7;
      rows.push(['2. Check CXPACKET history (once or recurring?)', `Parallel waits ${f1(cx)} % of all waits over ${uptimeDays != null ? `${f1(uptimeDays)} days` : 'the time'} since restart`,
        shortUp ? 'Uptime is short: compare again after a full business week (or use the V2 Prometheus history) before changing anything.' : notable ? 'Compare with the V2 Prometheus history to see whether it is constant or a few heavy periods.' : 'Low: no action needed.']);
      // 3. indexes and statistics
      const ixBad = (missing || 0) > 0 || stale > 0;
      if (notable && ixBad) steps.push(`Fix indexes and statistics first: ${stale} stale statistics on large tables in ${staleDbs} database(s)${missing ? `, ${missing} high-impact missing index suggestion(s)` : ''} (uneven thread load).`);
      rows.push(['3. Indexes and statistics up to date', `${missing == null ? 'Missing indexes not readable' : `${missing} high-impact missing index suggestion(s)`}; ${stale} stale statistics on large tables in ${staleDbs} of ${statsRead} database(s)`,
        ixBad ? 'Update statistics (UPDATE STATISTICS / maintenance job) and review the missing indexes of the parallel queries: uneven data per thread causes CXPACKET.' : 'OK.']);
      // 4. cost threshold
      const ctfpLow = ctfp < 25;
      if (notable && ctfpLow) steps.push(`Raise the cost threshold for parallelism from ${ctfp} to 50 (at least 25), so small queries run serially; then measure CXPACKET again.`);
      rows.push(['4. Cost threshold for parallelism appropriate', `CTFP ${ctfp}; ${f0(par.n)} parallel statements in cache, ${f0(par.small)} of them under 100 ms per run`,
        ctfpLow ? `Too low for modern hardware: raise to 50 (minimum 25)${par.small ? `; ${f0(par.small)} small statements run parallel today` : ''}. Fine-tune from the plan cache costs.` : 'OK.']);
      // 5. LATCH / PAGEIOLATCH / SOS together with CXPACKET: too much parallelism
      const latchSide = latch + pageio + sos;
      const tooMuch = notable && (latch >= 5 || (parLatch != null && parLatch >= 30 && latch >= 1) || sos >= 10);
      if (tooMuch) steps.push(`CXPACKET comes with LATCH (${f1(latch)} %)${parLatch != null ? `, ${f1(parLatch)} % of latch waits ACCESS_METHODS_DATASET_PARENT / SCAN_RANGE_GENERATOR` : ''}, SOS_SCHEDULER_YIELD ${f1(sos)} %: parallelism itself is the bottleneck. Lower MAXDOP to ${target != null ? target : 'the hardware guidance'}${maxdop && target != null && maxdop <= target ? ' or below' : ''}.`);
      rows.push(['5. Accompanied by LATCH_XX / PAGEIOLATCH_XX / SOS_SCHEDULER_YIELD?', `LATCH ${f1(latch)} %, PAGEIOLATCH ${f1(pageio)} %, SOS_SCHEDULER_YIELD ${f1(sos)} %${parLatch != null ? `; parallel-scan latch classes ${f1(parLatch)} % of latch waits` : ''}`,
        tooMuch ? `Yes: lower MAXDOP to ${target != null ? target : 'fit the hardware'}.` : latchSide >= 20 && !notable ? 'These waits are high but not with parallelism: see the wait statistics check.' : 'No sign that the parallelism level is the bottleneck.']);
      // 6. LCK / IO_COMPLETION / ASYNC_IO_COMPLETION: parallelism is not the bottleneck
      const lockSide = lck + io + aio;
      const notPar = notable && (lck >= 5 || io + aio >= 5);
      if (notPar) steps.push(`CXPACKET comes with LCK_M (${f1(lck)} %) / IO_COMPLETION (${f1(io)} %) / ASYNC_IO_COMPLETION (${f1(aio)} %): parallelism is not the bottleneck. Troubleshoot blocking and I/O (see the blocking and disk checks) instead of changing MAXDOP.`);
      rows.push(['6. Accompanied by LCK_M_XX / IO_COMPLETION / ASYNC_IO_COMPLETION?', `LCK_M ${f1(lck)} %, IO_COMPLETION ${f1(io)} %, ASYNC_IO_COMPLETION ${f1(aio)} %`,
        notPar ? 'Yes: fix blocking and storage first; CXPACKET is only the symptom.' : lockSide >= 20 ? 'High, but not alongside parallel waits: see the blocking and disk checks.' : 'No.']);
      for (const t of topPar) rows.push(['Parallel query', `${t.db || '-'}: ${t.txt}`, `${f0(t.ex)} runs, avg CPU ${f0(t.cpu_ms)} ms vs elapsed ${f0(t.el_ms)} ms`]);

      const st = high || maxdop === 1 ? 'warn' : notable ? 'info' : 'ok';
      const summary = `CXPACKET/CXCONSUMER ${f1(cx)} % of waits since restart (${high ? 'above 50 %: needs diagnosis' : notable ? 'below 50 %: an indicator of parallelism, not a problem by itself' : 'low'}). MAXDOP ${maxdop}, cost threshold ${ctfp}.`
        + (steps.length ? ` Recommended: ${steps.join(' ')}` : '');
      const script = [
        ...(maxdop === 1 || (tooMuch && target != null) || (maxdop === 0 && target != null && notable) ? [`-- MAXDOP per hardware guidance\nEXEC sp_configure 'show advanced options', 1; RECONFIGURE;\nEXEC sp_configure 'max degree of parallelism', ${target != null ? target : 8}; RECONFIGURE;`] : []),
        ...(notable && ctfpLow ? [`-- cost threshold for parallelism\nEXEC sp_configure 'show advanced options', 1; RECONFIGURE;\nEXEC sp_configure 'cost threshold for parallelism', 50; RECONFIGURE;`] : []),
      ].join('\n\n');
      return {
        status: st, summary,
        table: tbl(['Step', 'Result on this server', 'Recommendation'], rows),
        ...(steps.length ? { advice: `Follow the steps in order, one change at a time, and measure CXPACKET again after each: ${steps.join(' ')}` } : {}),
        ...(script ? { script } : {}),
      };
    },
  },
  {
    id: 'asyncnet', group: 'Performance', title: 'ASYNC_NETWORK_IO diagnosis (step by step)',
    basis: 'Follows the steps of SQLShack (N. Dimitrijevic, "Reducing SQL Server ASYNC_NETWORK_IO wait type"): the cause is usually the client application (large result sets filtered on the client, row-by-row processing, scalar UDFs, open transactions, SSMS), rarely the network. Network steps: batch requests per second (above 1,000 busy; about 3,000 or more saturates a 100 Mbit network) and NIC utilisation ((bytes/s x 8) / bandwidth above 60 percent regularly). SQL Server cannot read the NIC itself: NIC speed and utilisation come from the OS (V2 Prometheus windows_exporter, or Perfmon / "wmic NIC where NetEnabled=true get Name, Speed"). Waits are cumulative since the last restart. Read-only: nothing is changed.',
    async run({ q, uptimeDays }) {
      const list = BENIGN_WAITS.map((w) => `'${w}'`).join(',');
      const w = (await q(`SELECT SUM(CAST(wait_time_ms AS float)) AS total,
          SUM(CASE WHEN wait_type IN ('ASYNC_NETWORK_IO','NETWORKIO') THEN CAST(wait_time_ms AS float) ELSE 0 END) AS anio,
          SUM(CASE WHEN wait_type IN ('ASYNC_NETWORK_IO','NETWORKIO') THEN CAST(waiting_tasks_count AS float) ELSE 0 END) AS tasks
        FROM sys.dm_os_wait_stats WHERE waiting_tasks_count > 0 AND wait_type NOT IN (${list}) AND wait_type NOT LIKE 'SLEEP[_]%' AND wait_type NOT LIKE 'PREEMPTIVE[_]%'`))[0];
      if (!w || !Number(w.total)) return { status: 'info', summary: 'No waits recorded yet.' };
      const share = (Number(w.anio) / Number(w.total)) * 100;
      const avgMs = Number(w.tasks) ? Number(w.anio) / Number(w.tasks) : 0;
      const notable = share >= 10, high = share >= 25;
      const rows = [], steps = [];
      const opt = async (text, fallback = []) => { try { return await q(text); } catch { return fallback; } };

      // 0. which applications wait on the client now / since they connected (2016+: per-session waits)
      const apps = await opt(`SELECT TOP 5 ISNULL(NULLIF(s.program_name, ''), '(no name)') AS app, s.host_name AS host, COUNT(DISTINCT s.session_id) AS sessions,
          SUM(ws.wait_time_ms) AS ms FROM sys.dm_exec_session_wait_stats ws JOIN sys.dm_exec_sessions s ON s.session_id = ws.session_id
        WHERE ws.wait_type = 'ASYNC_NETWORK_IO' GROUP BY ISNULL(NULLIF(s.program_name, ''), '(no name)'), s.host_name ORDER BY SUM(ws.wait_time_ms) DESC`);
      const now = await opt(`SELECT COUNT(*) AS n FROM sys.dm_exec_requests WHERE wait_type = 'ASYNC_NETWORK_IO'`, [{ n: 0 }]);
      rows.push(['1. Share of ASYNC_NETWORK_IO', `${f1(share)} % of waits over ${uptimeDays != null ? `${f1(uptimeDays)} days` : 'the time'} since restart, average ${f0(avgMs)} ms per wait; ${f0(now[0].n)} request(s) waiting now`,
        high ? 'High: find the application that does not read its results fast enough (rows below).' : notable ? 'Noticeable: review the applications below.' : 'Low: no action needed.']);
      for (const a of apps) rows.push(['Application waiting on the client', `${a.app} from ${a.host || '-'} (${f0(a.sessions)} session(s))`, `${f1(Number(a.ms) / 1000)} s of ASYNC_NETWORK_IO since these sessions connected`]);
      const topApp = apps[0];

      // 2. large result sets (filtering on the client, missing WHERE / TOP)
      const big = await opt(`SELECT TOP 3 DB_NAME(st.dbid) AS db, qs.execution_count AS ex, qs.total_rows / qs.execution_count AS avg_rows,
          LEFT(REPLACE(REPLACE(SUBSTRING(st.text, qs.statement_start_offset / 2 + 1, 200), CHAR(13), ' '), CHAR(10), ' '), 120) AS txt
        FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
        WHERE qs.execution_count > 0 AND qs.total_rows / qs.execution_count >= 10000 ORDER BY qs.total_rows DESC`);
      if (notable && big.length) steps.push(`Reduce the result sets: ${big.length} cached statement(s) return 10,000 rows or more per run (largest ${f0(big[0].avg_rows)} rows). Filter on SQL Server (WHERE, TOP n, views for the application) instead of on the client.`);
      rows.push(['2. Large result sets filtered on the client (WHERE, TOP n, views)', big.length ? `${big.length} statement(s) return 10,000+ rows per run` : 'No cached statement returns 10,000+ rows per run',
        big.length ? 'Add WHERE / TOP n or a view so SQL Server sends only the rows needed; check ORM and Access applications that read whole tables.' : 'OK.']);
      for (const b of big) rows.push(['Large result', `${b.db || '-'}: ${b.txt}`, `${f0(b.ex)} runs, ${f0(b.avg_rows)} rows per run`]);

      // 3. open transactions left uncommitted by the application
      const idle = await opt(`SELECT COUNT(*) AS n, MAX(DATEDIFF(MINUTE, s.last_request_end_time, GETDATE())) AS mins FROM sys.dm_exec_sessions s
        WHERE s.is_user_process = 1 AND s.status = 'sleeping' AND s.open_transaction_count > 0 AND s.last_request_end_time < DATEADD(MINUTE, -5, GETDATE())`, [{ n: 0 }]);
      const openTx = Number(idle[0].n) || 0;
      if (openTx) steps.push(`${openTx} idle session(s) hold an open transaction (longest ${f0(idle[0].mins)} min): the application must commit in time.`);
      rows.push(['3. Application commits its transactions in time', openTx ? `${openTx} sleeping session(s) with an open transaction, idle up to ${f0(idle[0].mins)} min` : 'No idle session with an open transaction',
        openTx ? 'Ask the application team to commit or roll back right after the work (no user think time inside a transaction).' : 'OK.']);

      // 4. scalar UDFs (row by row) and computed columns that call them
      const fn = await opt(`SELECT TOP 3 DB_NAME(database_id) AS db, OBJECT_NAME(object_id, database_id) AS fn, execution_count AS ex, total_worker_time / 1000 AS cpu_ms
        FROM sys.dm_exec_function_stats WHERE type = 'FN' ORDER BY execution_count DESC`);
      let ccUdf = 0;
      const dbs = (await opt("SELECT TOP 30 name FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1 AND source_database_id IS NULL ORDER BY name")).map((r) => r.name);
      for (const db of dbs) {
        const r = await opt(`USE [${db.replace(/]/g, ']]')}]; SELECT COUNT(*) AS n FROM sys.computed_columns cc JOIN sys.sql_expression_dependencies d
          ON d.referencing_id = cc.object_id AND d.referencing_minor_id = cc.column_id JOIN sys.objects o ON o.object_id = d.referenced_id WHERE o.type = 'FN'`, [{ n: 0 }]);
        ccUdf += Number(r[0].n) || 0;
      }
      const busyFn = fn.filter((x) => Number(x.ex) >= 100000);
      if (notable && (busyFn.length || ccUdf)) steps.push(`Rewrite row-by-row scalar UDFs${busyFn.length ? ` (${busyFn.map((x) => `${x.db}.${x.fn} ${f0(x.ex)} calls`).join(', ')})` : ''}${ccUdf ? `${busyFn.length ? ' and ' : ''}${ccUdf} computed column(s) that call a scalar UDF` : ''} as inline table-valued functions (SQL Server 2019+ can inline scalar UDFs; 2016 supports natively compiled UDFs).`);
      rows.push(['4. Scalar UDFs and computed columns with UDFs (RBAR)', `${fn.length ? `Most called: ${fn.map((x) => `${x.db}.${x.fn} ${f0(x.ex)}x`).join(', ')}` : 'No scalar UDF in the cache statistics'}; ${ccUdf} computed column(s) using a scalar UDF`,
        busyFn.length || ccUdf ? 'Replace with inline table-valued functions or set-based code.' : 'OK.']);

      // 5. SSMS and client protocol (shared memory only for clients on the server itself)
      const ssms = await opt(`SELECT COUNT(*) AS n FROM sys.dm_exec_sessions WHERE program_name LIKE 'Microsoft SQL Server Management Studio%' AND is_user_process = 1`, [{ n: 0 }]);
      const tr = await opt(`SELECT net_transport AS t, COUNT(*) AS n, SUM(CASE WHEN client_net_address = '<local machine>' THEN 1 ELSE 0 END) AS local FROM sys.dm_exec_connections GROUP BY net_transport`);
      const local = tr.reduce((a, x) => a + Number(x.local || 0), 0);
      const shm = tr.find((x) => /shared memory/i.test(x.t));
      const ssmsWait = apps.find((a) => /Management Studio/i.test(a.app));
      if (ssmsWait && ssmsWait === topApp) steps.push('SSMS is the top waiting client: SSMS reads results one row at a time; this is not an application problem.');
      rows.push(['5. SSMS sessions and client protocol', `${f0(ssms[0].n)} SSMS session(s); connections: ${tr.map((x) => `${x.t} ${x.n}`).join(', ') || '-'}`,
        ssmsWait ? 'SSMS waits are normal for large results in the grid; exclude them when judging the application.'
          : local && !shm ? 'Local clients do not use shared memory: enable the Shared Memory protocol for applications running on the server itself.' : 'Shared memory only helps clients on the same server; remote applications use TCP.']);

      // 6. batch requests per second (busy server / network saturation)
      const bc = async () => Number(((await opt(`SELECT cntr_value AS v FROM sys.dm_os_performance_counters WHERE counter_name = 'Batch Requests/sec' AND object_name LIKE '%SQL Statistics%'`, [{ v: 0 }]))[0] || {}).v || 0);
      const b1 = await bc(); const t1 = Date.now();
      await new Promise((r) => setTimeout(r, 2000));
      const b2 = await bc();
      const bNow = Math.max(0, (b2 - b1) / ((Date.now() - t1) / 1000));
      const bAvg = uptimeDays ? b2 / (uptimeDays * 86400) : null;
      const busy = Math.max(bNow, bAvg || 0) >= 1000;
      if (high && Math.max(bNow, bAvg || 0) >= 3000) steps.push(`About ${f0(Math.max(bNow, bAvg || 0))} batch requests/s: check that the network is at least 10 Gbit; at 1 Gbit or below the network may be the bottleneck.`);
      rows.push(['6. Batch requests per second', `${f0(bNow)} now (2 s sample), ${bAvg != null ? `${f0(bAvg)} average since restart` : 'average unknown'}`,
        Math.max(bNow, bAvg || 0) >= 3000 ? 'Very busy: at 3,000+ a 100 Mbit network is saturated; 10 Gbit is the recommended minimum.' : busy ? 'Busy (above 1,000): keep NIC utilisation below 60 %.' : 'Not busy: the network is unlikely to be the cause.']);

      // 7. NIC speed and utilisation: OS side
      rows.push(['7. NIC speed and utilisation (below 60 %)', 'Not visible from SQL Server', 'Check in V2 (windows_exporter network metrics) or on the server: wmic NIC where NetEnabled=true get Name, Speed; utilisation % = (Bytes Total/sec x 8) / Current Bandwidth x 100. Fix auto-negotiation if the speed is wrong.']);

      if (high && !steps.length) steps.push(`No application-side cause is visible in the cache; ${topApp ? `ask the owner of ${topApp.app} (${topApp.host || '-'}) how it reads its results, then ` : ''}check the NIC speed and utilisation.`);
      if (high && topApp && !/Management Studio/i.test(topApp.app)) steps.unshift(`Start with the application ${topApp.app} on ${topApp.host || '-'}, which waits the longest: it does not consume its results fast enough (row-by-row processing). Coordinate with its developers.`);
      const st = high ? 'warn' : notable ? 'info' : 'ok';
      const summary = `ASYNC_NETWORK_IO ${f1(share)} % of waits since restart (${high ? 'high: the client side does not read results fast enough' : notable ? 'noticeable' : 'low'}).${steps.length ? ` Recommended: ${steps.join(' ')}` : ''}`;
      return {
        status: st, summary,
        table: tbl(['Step', 'Result on this server', 'Recommendation'], rows, 30),
        ...(steps.length ? { advice: `Work with the application team, in this order: ${steps.join(' ')}` } : {}),
      };
    },
  },
  ...[
    ['topq_cpu', 'Top 10 queries by CPU time', 'cpu', 'CPU time'],
    ['topq_lreads', 'Top 10 queries by logical reads', 'lr', 'logical reads'],
    ['topq_preads', 'Top 10 queries by physical reads', 'pr', 'physical reads'],
    ['topq_elapsed', 'Top 10 queries by elapsed time', 'el', 'elapsed time'],
  ].map(([id, title, col, what]) => ({
    id, group: 'Performance', title, advice: 'topq',
    basis: `From sys.dm_exec_query_stats (cached plans only, so statistics reset on restart and plans evicted from cache are missing). Ranked by total ${what}. Warning when one statement accounts for 30 percent or more of the cached total. The execution plan of each statement is saved as a .sqlplan file that opens in SSMS.`,
    async run({ q, addPlan }) {
      const rs = await q(`WITH q AS (SELECT qs.plan_handle, qs.sql_handle, qs.statement_start_offset AS so, qs.statement_end_offset AS eo,
          qs.execution_count AS ex, qs.total_worker_time AS cpu, qs.total_logical_reads AS lr, qs.total_physical_reads AS pr,
          qs.total_elapsed_time AS el, qs.last_execution_time AS lastrun,
          SUM(CAST(qs.${col === 'cpu' ? 'total_worker_time' : col === 'lr' ? 'total_logical_reads' : col === 'pr' ? 'total_physical_reads' : 'total_elapsed_time'} AS float)) OVER () AS grand
          FROM sys.dm_exec_query_stats qs)
        SELECT t.ex, t.cpu, t.lr, t.pr, t.el, t.lastrun, t.grand,
          (SELECT TOP 1 DB_NAME(CONVERT(int, pa.value)) FROM sys.dm_exec_plan_attributes(t.plan_handle) pa WHERE pa.attribute = 'dbid') AS db,
          SUBSTRING(st.text, (t.so / 2) + 1, ((CASE t.eo WHEN -1 THEN DATALENGTH(st.text) ELSE t.eo END - t.so) / 2) + 1) AS stmt,
          CAST(tp.query_plan AS nvarchar(max)) AS plan_xml
        FROM (SELECT TOP 10 * FROM q ORDER BY ${col} DESC) t
        OUTER APPLY sys.dm_exec_sql_text(t.sql_handle) st
        OUTER APPLY sys.dm_exec_text_query_plan(t.plan_handle, t.so, t.eo) tp
        ORDER BY t.${col} DESC`);
      if (!rs.length) return { status: 'na', summary: 'The plan cache has no query statistics yet.' };
      const rows = rs.map((r, i) => {
        const file = r.plan_xml ? addPlan(`${id}_${String(i + 1).padStart(2, '0')}.sqlplan`, r.plan_xml) : '-';
        return [i + 1, r.db || '-', f0(r.ex), f1(Number(r.cpu) / 1e6), f0(r.lr), f0(r.pr), f1(Number(r.el) / 1e6), dt(r.lastrun), clip(r.stmt, 220), file];
      });
      const topVal = Number(rs[0][col]);
      const share = rs[0].grand > 0 ? (topVal / Number(rs[0].grand)) * 100 : 0;
      const unit = col === 'cpu' ? `${f1(topVal / 1e6)} s of CPU` : col === 'el' ? `${f1(topVal / 1e6)} s elapsed` : `${f0(topVal)} ${col === 'lr' ? 'logical' : 'physical'} reads`;
      return {
        status: share >= 30 ? 'warn' : 'info',
        summary: `The top statement (${rs[0].db || 'unknown database'}) used ${unit}, ${f1(share)}% of everything in the plan cache, over ${f0(rs[0].ex)} executions.`,
        table: tbl(['#', 'Database', 'Executions', 'CPU (s)', 'Logical reads', 'Physical reads', 'Elapsed (s)', 'Last run', 'Statement', 'Execution plan'], rows, 10),
      };
    },
  })),
  // ===== Query Store =====
  {
    id: 'qs_status', group: 'Performance', title: 'Query Store status',
    basis: 'From sys.databases (is_query_store_on) and sys.database_query_store_options in each user database. Query Store needs SQL Server 2016 or later. Warning when it is on but read-only, or its storage is 90 percent full or more, because it then stops collecting.',
    async run({ q, note }) {
      let dbs;
      try { dbs = await q(`SELECT TOP ${MAX_DBS} name FROM sys.databases WHERE is_query_store_on = 1 AND database_id > 4 AND state = 0 AND source_database_id IS NULL AND HAS_DBACCESS(name) = 1 ORDER BY name`); }
      catch { return { status: 'info', summary: 'Query Store state could not be read (SQL Server 2016 or later is required).' }; }
      if (!dbs.length) return { status: 'info', summary: 'Query Store is not enabled in any readable user database, so the regressed query analysis was skipped. Enabling it on important databases is recommended (ALTER DATABASE [db] SET QUERY_STORE = ON).' };
      const rows = []; const bad = [];
      for (const [i, d] of dbs.entries()) {
        note(`Query Store options: ${d.name} (${i + 1} of ${dbs.length})`);
        try {
          const o = (await q(`SELECT actual_state_desc AS st, desired_state_desc AS want, readonly_reason AS rr, current_storage_size_mb AS used, max_storage_size_mb AS maxmb,
            query_capture_mode_desc AS capture, stale_query_threshold_days AS keep FROM ${qn(d.name)}.sys.database_query_store_options`))[0];
          if (!o) continue;
          const pct = Number(o.maxmb) > 0 ? (100 * Number(o.used)) / Number(o.maxmb) : 0;
          let lvl = 'OK';
          if (o.st !== 'READ_WRITE') { lvl = 'Needs attention'; bad.push(`${d.name} is ${o.st}${Number(o.rr) ? ` (reason code ${o.rr})` : ''}`); }
          else if (pct >= 90) { lvl = 'Needs attention'; bad.push(`${d.name} storage ${f0(pct)}% full`); }
          rows.push([d.name, o.st, o.capture, `${f0(o.used)} / ${f0(o.maxmb)} MB (${f0(pct)}%)`, `${f0(o.keep)} days`, lvl]);
        } catch (e) { rows.push([d.name, 'not readable', '-', '-', '-', 'Not checked']); }
      }
      return {
        status: bad.length ? 'warn' : 'ok',
        ratio: { ok: Math.max(0, rows.length - bad.length), total: rows.length },
        summary: bad.length ? `Query Store is enabled in ${dbs.length} database${dbs.length === 1 ? '' : 's'}; needs attention: ${more(bad)}.` : `Query Store is enabled in ${dbs.length} database${dbs.length === 1 ? '' : 's'} and collecting (READ_WRITE).`,
        table: tbl(['Database', 'Actual state', 'Capture mode', 'Storage used / max', 'Retention', 'Status'], rows),
        ...(bad.length ? { advice: 'Increase MAX_STORAGE_SIZE_MB, lower the retention (CLEANUP_POLICY) or run ALTER DATABASE [db] SET QUERY_STORE (OPERATION_MODE = READ_WRITE) after fixing the cause, so Query Store keeps collecting.' } : {}),
      };
    },
  },
  {
    id: 'qs_regress', group: 'Performance', title: 'Query Store regressed queries (last 7 days)',
    advice: 'qsreg',
    basis: 'From Query Store in every database where it is on, using a 7 day sample: the baseline is the earlier 6 days, the recent window the last 24 hours. A query is regressed when it ran at least 5 times in both windows, its recent average duration is at least 100 ms and at least 2 times the baseline average. Ranked by extra time (recent minus baseline average, times recent executions). Only regular executions are counted. Execution plans of the recent and the baseline plan are saved as .sqlplan files that open in SSMS. A different plan ID between the windows means a plan change.',
    async run({ q, addPlan, note }) {
      let dbs;
      try { dbs = await q(`SELECT TOP ${MAX_DBS} name FROM sys.databases WHERE is_query_store_on = 1 AND database_id > 4 AND state = 0 AND source_database_id IS NULL AND HAS_DBACCESS(name) = 1 ORDER BY name`); }
      catch { return { status: 'info', summary: 'Query Store state could not be read (SQL Server 2016 or later is required).' }; }
      if (!dbs.length) return { status: 'info', summary: 'Skipped: Query Store is not enabled in any readable user database.' };
      const cand = []; let used = 0;
      for (const [i, d] of dbs.entries()) {
        note(`Query Store regressions: ${d.name} (${i + 1} of ${dbs.length})`);
        const db = qn(d.name);
        try {
          const rs = await q(`WITH s AS (
              SELECT p.query_id, p.plan_id, rs.count_executions AS n,
                CASE WHEN rsi.start_time >= DATEADD(HOUR, -24, SYSDATETIMEOFFSET()) THEN 1 ELSE 0 END AS recent,
                CAST(rs.avg_duration AS float) * rs.count_executions AS dur, CAST(rs.avg_cpu_time AS float) * rs.count_executions AS cpu,
                CAST(rs.avg_logical_io_reads AS float) * rs.count_executions AS lr, CAST(rs.avg_physical_io_reads AS float) * rs.count_executions AS pr
              FROM ${db}.sys.query_store_runtime_stats rs
              JOIN ${db}.sys.query_store_runtime_stats_interval rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id
              JOIN ${db}.sys.query_store_plan p ON p.plan_id = rs.plan_id
              WHERE rsi.start_time >= DATEADD(DAY, -7, SYSDATETIMEOFFSET()) AND rs.execution_type = 0),
            a AS (SELECT query_id,
                SUM(CASE WHEN recent = 1 THEN n END) AS rn, SUM(CASE WHEN recent = 0 THEN n END) AS bn,
                SUM(CASE WHEN recent = 1 THEN dur END) / NULLIF(SUM(CASE WHEN recent = 1 THEN n END), 0) AS r_dur,
                SUM(CASE WHEN recent = 0 THEN dur END) / NULLIF(SUM(CASE WHEN recent = 0 THEN n END), 0) AS b_dur,
                SUM(CASE WHEN recent = 1 THEN cpu END) / NULLIF(SUM(CASE WHEN recent = 1 THEN n END), 0) AS r_cpu,
                SUM(CASE WHEN recent = 0 THEN cpu END) / NULLIF(SUM(CASE WHEN recent = 0 THEN n END), 0) AS b_cpu,
                SUM(CASE WHEN recent = 1 THEN lr END) / NULLIF(SUM(CASE WHEN recent = 1 THEN n END), 0) AS r_lr,
                SUM(CASE WHEN recent = 0 THEN lr END) / NULLIF(SUM(CASE WHEN recent = 0 THEN n END), 0) AS b_lr,
                SUM(CASE WHEN recent = 1 THEN pr END) / NULLIF(SUM(CASE WHEN recent = 1 THEN n END), 0) AS r_pr
              FROM s GROUP BY query_id)
            SELECT TOP 15 a.*, (a.r_dur - a.b_dur) * a.rn AS extra,
              (SELECT TOP 1 plan_id FROM s WHERE s.query_id = a.query_id AND s.recent = 1 ORDER BY s.n DESC) AS r_plan,
              (SELECT TOP 1 plan_id FROM s WHERE s.query_id = a.query_id AND s.recent = 0 ORDER BY s.n DESC) AS b_plan
            FROM a WHERE a.rn >= 5 AND a.bn >= 5 AND a.r_dur >= 100000 AND a.r_dur >= 2 * a.b_dur ORDER BY extra DESC`);
          used += 1;
          rs.forEach((r) => cand.push({ db: d.name, dbq: db, ...r }));
        } catch { /* Query Store not readable in this database: skip it */ }
      }
      if (!used) return { status: 'info', summary: 'Query Store is enabled but its statistics could not be read with this login.' };
      if (!cand.length) return { status: 'ok', summary: `No regressed query found in ${used} Query Store database${used === 1 ? '' : 's'} (last 7 days sample).` };
      cand.sort((a, b) => Number(b.extra) - Number(a.extra));
      const top = cand.slice(0, 10);
      const rows = [];
      for (const [i, c] of top.entries()) {
        note(`Query Store query text and plans: ${c.db} query ${c.query_id} (${i + 1} of ${top.length})`);
        let text = '-'; let obj = '';
        try {
          const t = (await q(`SELECT qt.query_sql_text AS txt, OBJECT_NAME(qq.object_id) AS obj FROM ${c.dbq}.sys.query_store_query qq
            JOIN ${c.dbq}.sys.query_store_query_text qt ON qt.query_text_id = qq.query_text_id WHERE qq.query_id = ${Number(c.query_id)}`))[0];
          if (t) { text = t.txt; obj = t.obj || ''; }
        } catch { /* keep placeholder */ }
        const planFile = async (planId, tag) => {
          if (planId == null) return '-';
          try {
            const p = (await q(`SELECT CAST(query_plan AS nvarchar(max)) AS xml FROM ${c.dbq}.sys.query_store_plan WHERE plan_id = ${Number(planId)}`))[0];
            return p && p.xml ? addPlan(`qs_${String(c.db).replace(/[^A-Za-z0-9]/g, '_')}_q${c.query_id}_${tag}.sqlplan`, p.xml) : '-';
          } catch { return '-'; }
        };
        const changed = c.r_plan != null && c.b_plan != null && Number(c.r_plan) !== Number(c.b_plan);
        const recentFile = await planFile(c.r_plan, 'recent');
        const baseFile = changed ? await planFile(c.b_plan, 'baseline') : '-';
        rows.push([i + 1, c.db, c.query_id, clip(`${obj ? `[${obj}] ` : ''}${text}`, 300), `${f0(c.bn)} / ${f0(c.rn)}`,
          `${f1(Number(c.b_dur) / 1000)} / ${f1(Number(c.r_dur) / 1000)}`, `${f1(Number(c.r_dur) / Number(c.b_dur))}x`,
          `${f1(Number(c.b_cpu) / 1000)} / ${f1(Number(c.r_cpu) / 1000)}`, `${f0(c.b_lr)} / ${f0(c.r_lr)}`, f0(c.r_pr),
          changed ? `Yes (${c.b_plan} to ${c.r_plan})` : `No (plan ${c.r_plan ?? '-'})`, recentFile, baseFile]);
      }
      const worst = top[0];
      const changedN = top.filter((c) => c.r_plan != null && c.b_plan != null && Number(c.r_plan) !== Number(c.b_plan)).length;
      return {
        status: 'warn',
        summary: `${cand.length} regressed quer${cand.length === 1 ? 'y' : 'ies'} found in the last 7 days (top ${top.length} listed; ${changedN} with a plan change). Worst: query ${worst.query_id} in ${worst.db}, average duration ${f1(Number(worst.b_dur) / 1000)} ms to ${f1(Number(worst.r_dur) / 1000)} ms (${f1(Number(worst.r_dur) / Number(worst.b_dur))}x).`,
        table: tbl(['#', 'Database', 'Query ID', 'Query text', 'Executions (baseline / recent)', 'Avg duration ms (baseline / recent)', 'Change', 'Avg CPU ms (baseline / recent)', 'Avg logical reads (baseline / recent)', 'Avg physical reads (recent)', 'Plan change', 'Execution plan (recent)', 'Execution plan (baseline)'], rows, 10),
      };
    },
  },
  {
    id: 'blocking', group: 'Performance', title: 'Current blocking',
    basis: 'Requests waiting more than 5 seconds are a warning, more than 60 seconds critical. Only a snapshot at the time of the check.',
    async run({ q }) {
      const rs = await q(`SELECT TOP 20 r.session_id AS sid, r.blocking_session_id AS blocker, r.wait_type, r.wait_time / 1000 AS wait_s,
        DB_NAME(r.database_id) AS db, s.login_name, s.host_name, s.program_name
        FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id
        WHERE r.blocking_session_id > 0 ORDER BY r.wait_time DESC`);
      if (!rs.length) return { status: 'ok', summary: 'No request is currently blocked.' };
      const max = Math.max(...rs.map((r) => Number(r.wait_s)));
      const st = max >= 60 ? 'crit' : max >= 5 ? 'warn' : 'ok';
      return {
        status: st,
        summary: `${rs.length} requests are blocked, the longest waiting ${f0(max)} seconds.`,
        table: tbl(['Session', 'Blocked by', 'Wait type', 'Wait (seconds)', 'Database', 'Login', 'Host'], rs.map((r) => [r.sid, r.blocker, r.wait_type || '-', f0(r.wait_s), r.db || '-', r.login_name, r.host_name || '-'])),
      };
    },
  },
  {
    id: 'longtran', group: 'Performance', title: 'Long open transactions',
    basis: 'Transactions open for more than 10 minutes are a warning, more than 60 minutes critical.',
    async run({ q }) {
      const rs = await q(`SELECT TOP 20 s.session_id AS sid, s.login_name, s.host_name, s.program_name, s.status,
        DATEDIFF(MINUTE, at.transaction_begin_time, GETDATE()) AS minutes
        FROM sys.dm_tran_active_transactions at JOIN sys.dm_tran_session_transactions st ON st.transaction_id = at.transaction_id
        JOIN sys.dm_exec_sessions s ON s.session_id = st.session_id
        WHERE s.is_user_process = 1 AND at.transaction_begin_time < DATEADD(MINUTE, -10, GETDATE()) ORDER BY at.transaction_begin_time`);
      if (!rs.length) return { status: 'ok', summary: 'No transaction has been open for more than 10 minutes.' };
      const max = Math.max(...rs.map((r) => Number(r.minutes)));
      return {
        status: max >= 60 ? 'crit' : 'warn',
        summary: `${rs.length} sessions have a transaction open for more than 10 minutes, the longest ${f0(max)} minutes.`,
        table: tbl(['Session', 'Login', 'Host', 'Program', 'Status', 'Minutes'], rs.map((r) => [r.sid, r.login_name, r.host_name || '-', r.program_name || '-', r.status, f0(r.minutes)])),
      };
    },
  },

  // ===== Availability =====
  {
    id: 'agent', group: 'Availability', title: 'SQL Server Agent and failed jobs',
    basis: 'Jobs that failed in the last 7 days: 1 to 2 jobs is a warning, 3 or more is critical. The Agent service must be Running.',
    async run({ q }) {
      const finds = [];
      let st = 'ok';
      let svc = [];
      let script = null, advice = null;
      try {
        svc = await q(`SELECT servicename, status_desc, startup_type_desc FROM sys.dm_server_services`);
        const ag = svc.find((s) => /agent/i.test(s.servicename));
        if (ag && ag.status_desc !== 'Running') {
          st = 'warn'; finds.push(`Agent service ${ag.status_desc}`);
          let account = '';
          try { account = (await q(`SELECT service_account FROM sys.dm_server_services WHERE servicename LIKE '%Agent%'`))[0].service_account; } catch { /* optional */ }
          const inst = (/\(([^)]+)\)\s*$/.exec(ag.servicename) || [])[1] || 'MSSQLSERVER';
          const svcName = inst.toUpperCase() === 'MSSQLSERVER' ? 'SQLSERVERAGENT' : `SQLAgent$${inst}`;
          const auto = /automatic/i.test(ag.startup_type_desc || '');
          script = [
            `-- SQL Server Agent is ${ag.status_desc} (${ag.servicename}; startup type ${ag.startup_type_desc || 'unknown'}${account ? `; account ${account}` : ''}).`,
            '-- Jobs (backups, CHECKDB, index maintenance) do not run while it is stopped. Run ONE of the options below on the SQL Server host.',
            '',
            '-- Option 1: Windows command prompt (Run as administrator)',
            `sc query "${svcName}"`,
            ...(auto ? [] : [`sc config "${svcName}" start= delayed-auto`]),
            `net start "${svcName}"`,
            '',
            '-- Option 2: PowerShell (Run as administrator)',
            ...(auto ? [] : [`Set-Service -Name '${svcName}' -StartupType Automatic`]),
            `Start-Service -Name '${svcName}'; Get-Service -Name '${svcName}'`,
            '',
            '-- Option 3: T-SQL (needs sysadmin; undocumented but widely used)',
            `EXEC master.dbo.xp_servicecontrol N'START', N'${svcName}';`,
            '',
            '-- Verify',
            'SELECT servicename, status_desc, startup_type_desc, service_account FROM sys.dm_server_services;',
            '',
            '-- If it does not start: look in the Windows System/Application event log and in SQLAGENT.OUT (the Log folder of the instance),',
            '-- check that the service account still exists, is not locked or expired, and has the right to log on as a service.',
            "-- SQL Server Express has no Agent. Afterwards, check jobs that missed their schedule: EXEC msdb.dbo.sp_help_job @execution_status = 4;",
          ].join('\n');
          advice = `Start the SQL Server Agent service and set it to start automatically. A ready-to-run script (command prompt, PowerShell or T-SQL) is shown under the check detail and in the Word report. If it does not start, check the service account and SQLAGENT.OUT.`;
        }
      } catch { /* older versions or no permission: continue with job history */ }
      const rs = await q(`SELECT TOP 20 j.name AS job, COUNT(*) AS failures, MAX(msdb.dbo.agent_datetime(h.run_date, h.run_time)) AS last_failure
        FROM msdb.dbo.sysjobhistory h JOIN msdb.dbo.sysjobs j ON j.job_id = h.job_id
        WHERE h.step_id = 0 AND h.run_status = 0 AND msdb.dbo.agent_datetime(h.run_date, h.run_time) >= DATEADD(DAY, -7, GETDATE())
        GROUP BY j.name ORDER BY COUNT(*) DESC`);
      if (rs.length) { st = worstOf([st, rs.length >= 3 ? 'crit' : 'warn']); finds.push(`${rs.length} jobs failed in 7 days`); }
      const table = rs.length ? tbl(['Job', 'Failures (7 days)', 'Last failure'], rs.map((r) => [r.job, f0(r.failures), dt(r.last_failure)])) : undefined;
      return { status: st, summary: finds.length ? `${finds.join('; ')}.` : 'No job failed in the last 7 days.', table, ...(script ? { script, advice: rs.length ? `${advice} Also review the failed jobs listed above.` : advice } : {}) };
    },
  },
  {
    id: 'errorlog', group: 'Availability', title: 'SQL Server error log (last 7 days)',
    basis: 'Current SQL Server error log read with xp_readerrorlog (needs sysadmin or securityadmin). Errors with severity 20 to 25 (fatal) are critical, severity 17 to 19 (resource or software errors) a warning. Login failures (error 18456) are counted but not rated. Always verify the full log manually.',
    async run({ q }) {
      const rs = await q(`EXEC master.dbo.xp_readerrorlog 0, 1`);
      const since = Date.now() - 7 * 86400000;
      const rows = rs.map((r) => ({ at: r.LogDate instanceof Date ? r.LogDate : new Date(r.LogDate), src: r.ProcessInfo || '', text: String(r.Text || '') }))
        .filter((r) => r.at.getTime() >= since);
      const sevOf = (t) => { const m = /Severity:\s*(\d+)/i.exec(t); return m ? Number(m[1]) : null; };
      const errs = rows.filter((r) => /\b(error|failed|failure|stack dump|corrupt|terminat)/i.test(r.text) && !/^Login failed|Error: 18456/i.test(r.text));
      const logins = rows.filter((r) => /^Login failed|Error: 18456/i.test(r.text)).length;
      const fatal = rows.filter((r) => (sevOf(r.text) || 0) >= 20).length;
      const high = rows.filter((r) => { const v = sevOf(r.text) || 0; return v >= 17 && v < 20; }).length;
      const st = fatal ? 'crit' : high ? 'warn' : 'ok';
      const parts = [];
      if (fatal) parts.push(`${fatal} fatal errors (severity 20-25)`);
      if (high) parts.push(`${high} errors with severity 17-19`);
      parts.push(`${errs.length} error or failure lines`);
      if (logins) parts.push(`${logins} failed logins`);
      const table = errs.length ? tbl(['Date', 'Source', 'Message'], errs.slice().reverse().map((r) => [dt(r.at), r.src, clip(r.text, 300)]), 30) : undefined;
      return result({}, 'errorlog', st, `Last 7 days: ${parts.join(', ')}.${errs.length ? '' : ' Nothing major found; still verify the log manually.'}`, {
        table, ...(st !== 'ok' ? { advice: 'Read the full error log around the listed times (SSMS: Management > SQL Server Logs) and follow up every fatal or severity 17-19 error.' } : {}),
      });
    },
  },
  {
    id: 'clients', group: 'Availability', title: 'Client connections (IP and program)',
    basis: 'Current connections from sys.dm_exec_connections and sys.dm_exec_sessions, grouped by client address and program. Only a snapshot at the time of the check; for information only.',
    async run({ q }) {
      const rs = await q(`SELECT ISNULL(c.client_net_address, '-') AS ip, ISNULL(s.program_name, '-') AS program, COUNT(*) AS n
        FROM sys.dm_exec_connections c JOIN sys.dm_exec_sessions s ON s.session_id = c.session_id
        GROUP BY c.client_net_address, s.program_name ORDER BY c.client_net_address, s.program_name`);
      const total = rs.reduce((a, r) => a + Number(r.n || 0), 0);
      const ips = new Set(rs.map((r) => r.ip)).size;
      return { status: 'info', summary: `${total} connections from ${ips} client addresses.`, table: rs.length ? tbl(['Client address', 'Program', 'Connections'], rs.map((r) => [r.ip, r.program, f0(r.n)]), 60) : undefined };
    },
  },
];

function failText(e) {
  const msg = String(e && e.message ? e.message : e).replace(/\s+/g, ' ').slice(0, 220);
  if (/permission|denied|VIEW SERVER STATE|VIEW DATABASE STATE|not have access/i.test(msg)) return `Could not be checked because the SQL login lacks permission (${msg})`;
  return `Could not be checked: ${msg}`;
}

// control: { aborted, active:Set, cancel() } lets the caller abort the run and kill in-flight queries.
// selected: optional array of check ids (all applicable checks when omitted).
// onProgress(evt): { type: 'start'|'done'|'note', id, status?, text? }
function makeControl() {
  const c = { aborted: false, active: new Set(), pool: null };
  c.cancel = () => {
    c.aborted = true;
    for (const rq of c.active) { try { rq.cancel(); } catch { /* already finished */ } }
    if (c.pool) c.pool.close().catch(() => {});
  };
  return c;
}

function applicable(info) { return CHECKS.filter((c) => !c.only || c.only(info)); }
function catalog(info) { return applicable(info).map((c) => ({ id: c.id, group: c.group, title: c.title, heavy: !!c.heavy })); }

async function run({ host, port, user, password, info, selected, options = {}, onProgress = () => {}, control = makeControl() }) {
  const started = Date.now();
  // requestTimeout 0 = no query timeout: index fragmentation and other heavy scans may legitimately run for a long time.
  const pool = newPool({ host, port, user, password, requestTimeout: 0 });
  control.pool = pool;
  const out = [];
  const plans = new Map();
  const addPlan = (name, xml) => { plans.set(name, xml); return name; };
  const abortErr = () => Object.assign(new Error('Aborted by the user.'), { code: 'ABORTED' });
  const want = Array.isArray(selected) ? new Set(selected) : null;
  const list = applicable(info).filter((c) => !want || want.has(c.id));
  try {
    if (control.aborted) throw abortErr();
    await pool.connect();
    const q = async (text) => {
      if (control.aborted) throw abortErr();
      const rq = pool.request();
      control.active.add(rq);
      try { return (await rq.query(text)).recordset; } finally { control.active.delete(rq); }
    };
    let uptimeDays = null;
    try { uptimeDays = Number((await q('SELECT DATEDIFF(SECOND, sqlserver_start_time, SYSDATETIME()) AS s FROM sys.dm_os_sys_info'))[0].s) / 86400; } catch (e) { if (control.aborted) throw abortErr(); }
    for (const c of list) {
      if (control.aborted) throw abortErr();
      onProgress({ type: 'start', id: c.id });
      const note = (text) => onProgress({ type: 'note', id: c.id, text });
      const base = { id: c.id, group: c.group, title: c.title, basis: c.basis };
      try {
        const r = await c.run({ q, info, uptimeDays, addPlan, note, options });
        out.push(result(base, c.advice || c.id, r.status, r.summary, { ...(r.table ? { table: r.table } : {}), ...(r.advice ? { advice: r.advice } : {}), ...(r.script ? { script: r.script } : {}), ...(r.ratio ? { ratio: r.ratio } : {}) }));
      } catch (e) {
        if (control.aborted) throw abortErr();
        out.push({ id: c.id, group: c.group, title: c.title, basis: c.basis, status: 'na', summary: failText(e) });
      }
      if (control.aborted) throw abortErr(); // a check may have swallowed the cancel error of its inner query
      onProgress({ type: 'done', id: c.id, status: out[out.length - 1].status });
    }
    if (control.aborted) throw abortErr();
  } catch (e) {
    if (control.aborted) throw abortErr();
    throw e;
  } finally {
    pool.close().catch(() => {});
  }
  const judged = out.filter((c) => ['ok', 'warn', 'crit'].includes(c.status));
  const counts = { ok: 0, warn: 0, crit: 0, info: 0, na: 0 };
  out.forEach((c) => { counts[c.status] = (counts[c.status] || 0) + 1; });
  return {
    plans,
    health: {
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      host,
      serverName: info.serverName,
      selected: list.map((c) => c.id),
      overall: judged.length ? worstOf(judged.map((c) => c.status)) : 'na',
      score: scoring.summarize(out),
      counts,
      checks: out,
    },
  };
}

// Adds checks that were produced outside run() (for example by the server) and recomputes counts, overall status and score.
function appendChecks(health, extra) {
  health.checks.push(...extra);
  const judged = health.checks.filter((c) => ['ok', 'warn', 'crit'].includes(c.status));
  const counts = { ok: 0, warn: 0, crit: 0, info: 0, na: 0 };
  health.checks.forEach((c) => { counts[c.status] = (counts[c.status] || 0) + 1; });
  health.counts = counts;
  health.overall = judged.length ? worstOf(judged.map((c) => c.status)) : 'na';
  health.score = scoring.summarize(health.checks);
  health.selected = [...(health.selected || []), ...extra.map((c) => c.id)];
  return health;
}

module.exports = { run, CHECKS, catalog, applicable, makeControl, appendChecks };
