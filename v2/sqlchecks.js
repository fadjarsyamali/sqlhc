'use strict';
// SQLHC V2 point-in-time SQL checks: read-only SELECTs (and DBCC TRACESTATUS) for the weighted parameters
// the V1 checks do not cover. Each check returns { status, evidence } in V2 statuses. Nothing is changed on the
// server. A failing query gives COLLECTION_ERROR for its parameters, never PASS.
const qn = (n) => `[${String(n).replace(/]/g, ']]')}]`;
const list = (a, max = 6) => (a.length > max ? `${a.slice(0, max).join(', ')} and ${a.length - max} more` : a.join(', '));
const R = (status, evidence) => ({ status, evidence });
const mb = (kb) => Math.round(Number(kb) / 1024);

async function userDbs(q) {
  return (await q(`SELECT name FROM sys.databases WHERE database_id > 4 AND state = 0 AND source_database_id IS NULL
    AND HAS_DBACCESS(name) = 1 ORDER BY name`)).map((r) => r.name).slice(0, 100);
}
// one query per online user database: [{ db, rows } | { db, error }]
async function perDb(q, dbs, text) {
  const out = [];
  for (const db of dbs) {
    try { out.push({ db, rows: await q(`USE ${qn(db)}; ${text}`) }); } catch (e) { out.push({ db, error: e.message }); }
  }
  return out;
}
const cfgVal = (rows, name) => { const r = rows.find((x) => x.name === name); return r ? Number(r.value_in_use) : null; };

const CHECKS = [
  // ---------------- Instance ----------------
  {
    params: ['instance/adhoc', 'instance/priority_boost', 'instance/backup_compression', 'instance/max_worker_threads', 'instance/database_mail'],
    async run({ q }) {
      const c = await q('SELECT name, CAST(value_in_use AS bigint) AS value_in_use FROM sys.configurations');
      const adhoc = cfgVal(c, 'optimize for ad hoc workloads'), pb = cfgVal(c, 'priority boost'), bc = cfgVal(c, 'backup compression default');
      const mwt = cfgVal(c, 'max worker threads'), mail = cfgVal(c, 'Database Mail XPs');
      let profiles = 0;
      try { profiles = (await q('SELECT COUNT(*) AS n FROM msdb.dbo.sysmail_profile'))[0].n; } catch { /* no access */ }
      return {
        'instance/adhoc': adhoc === 1 ? R('PASS', 'Optimize for ad hoc workloads is on.') : R('WARNING', 'Optimize for ad hoc workloads is off: single-use plans fill the plan cache.'),
        'instance/priority_boost': pb === 0 ? R('PASS', 'Priority boost is off.') : R('WARNING', 'Priority boost is on (deprecated, can starve the OS).'),
        'instance/backup_compression': bc === 1 ? R('PASS', 'Backup compression default is on.') : R('WARNING', 'Backup compression default is off.'),
        'instance/max_worker_threads': mwt === 0 ? R('PASS', 'Max worker threads 0 (automatic).') : R('WARNING', `Max worker threads set to ${mwt} instead of 0 (automatic).`),
        'instance/database_mail': mail === 1 && profiles > 0 ? R('PASS', `Database Mail on, ${profiles} profile(s).`) : R('WARNING', 'Database Mail is not configured: alerts and job failures cannot be e-mailed.'),
      };
    },
  },
  {
    params: ['instance/ifi', 'instance/lpim', 'instance/service_status', 'instance/agent_service', 'security/service_accounts'],
    async run({ q }) {
      const out = {};
      let svc;
      try { svc = await q('SELECT servicename, status_desc, service_account, CAST(instant_file_initialization_enabled AS varchar(1)) AS ifi FROM sys.dm_server_services'); } catch {
        svc = await q('SELECT servicename, status_desc, service_account, NULL AS ifi FROM sys.dm_server_services');
      }
      const eng = svc.find((s) => /^SQL Server \(/i.test(s.servicename)), agt = svc.find((s) => /Agent/i.test(s.servicename));
      out['instance/service_status'] = eng ? R(eng.status_desc === 'Running' ? 'PASS' : 'CRITICAL', `${eng.servicename}: ${eng.status_desc}.`) : R('NOT_AVAILABLE', 'Service list not visible.');
      out['instance/agent_service'] = agt ? R(agt.status_desc === 'Running' ? 'PASS' : 'WARNING', `${agt.servicename}: ${agt.status_desc}.`) : R('NOT_APPLICABLE', 'No SQL Server Agent (Express edition or not installed).');
      out['instance/ifi'] = !eng || eng.ifi == null ? R('NOT_AVAILABLE', 'Instant file initialization cannot be read on this version.')
        : eng.ifi === 'Y' ? R('PASS', 'Instant file initialization is enabled.') : R('WARNING', 'Instant file initialization is off: data file growth and restores are slower.');
      const local = svc.filter((s) => /^LocalSystem$|NT AUTHORITY\\SYSTEM/i.test(s.service_account || ''));
      out['security/service_accounts'] = local.length ? R('WARNING', `Runs as LocalSystem: ${list(local.map((s) => s.servicename))}.`)
        : R('PASS', `Service accounts: ${list([...new Set(svc.map((s) => s.service_account))])}.`);
      try {
        const m = (await q('SELECT sql_memory_model_desc AS m FROM sys.dm_os_sys_info'))[0].m;
        out['instance/lpim'] = /LOCK_PAGES|LARGE_PAGES/.test(m) ? R('PASS', `Memory model ${m} (lock pages in memory in use).`)
          : R('WARNING', `Memory model ${m}: lock pages in memory is not used, so SQL Server memory can be paged out under OS pressure.`);
      } catch { out['instance/lpim'] = R('NOT_AVAILABLE', 'Memory model cannot be read on this version.'); }
      return out;
    },
  },
  {
    params: ['instance/trace_flags', 'instance/collation', 'instance/default_paths'],
    async run({ q }) {
      const out = {};
      try {
        const tf = await q('DBCC TRACESTATUS(-1) WITH NO_INFOMSGS');
        const flags = tf.filter((r) => Number(r.Global) === 1).map((r) => r.TraceFlag);
        out['instance/trace_flags'] = R('NOT_APPLICABLE', flags.length ? `Global trace flags: ${flags.join(', ')}.` : 'No global trace flags.');
      } catch { out['instance/trace_flags'] = R('NOT_AVAILABLE', 'Trace flags cannot be read with this login.'); }
      const coll = (await q(`SELECT CAST(SERVERPROPERTY('Collation') AS nvarchar(128)) AS s,
        (SELECT COUNT(*) FROM sys.databases WHERE database_id > 4 AND collation_name <> CAST(SERVERPROPERTY('Collation') AS nvarchar(128))) AS diff`))[0];
      out['instance/collation'] = coll.diff > 0 ? R('WARNING', `${coll.diff} user database(s) use a collation other than the instance (${coll.s}): joins with tempdb can fail.`)
        : R('PASS', `${coll.s}, same as all user databases.`);
      const p = (await q(`SELECT CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(260)) AS d, CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS nvarchar(260)) AS l`))[0];
      if (!p.d) out['instance/default_paths'] = R('NOT_AVAILABLE', 'Default paths cannot be read on this version.');
      else {
        const drv = (x) => String(x || '').slice(0, 2).toUpperCase();
        out['instance/default_paths'] = drv(p.d) === 'C:' || drv(p.l) === 'C:' ? R('WARNING', `Default data ${p.d}, log ${p.l}: on the system drive.`)
          : drv(p.d) === drv(p.l) ? R('WARNING', `Default data and log on the same drive (${p.d}, ${p.l}).`) : R('PASS', `Default data ${p.d}, log ${p.l}.`);
      }
      return out;
    },
  },
  // ---------------- Database ----------------
  {
    params: ['database/recovery_model', 'database/compat_level', 'database/auto_shrink', 'database/auto_close', 'database/page_verify', 'database/recovery_status', 'database/encryption', 'database/db_size', 'database/db_owner'],
    async run({ q, flags }) {
      const d = await q(`SELECT d.name, d.recovery_model_desc, d.compatibility_level, d.is_auto_shrink_on, d.is_auto_close_on, d.page_verify_option_desc, d.state_desc,
        d.is_encrypted, SUSER_SNAME(d.owner_sid) AS owner,
        (SELECT CAST(SUM(CAST(size AS bigint)) * 8 / 1024 AS bigint) FROM sys.master_files f WHERE f.database_id = d.database_id) AS mb,
        (SELECT compatibility_level FROM sys.databases WHERE database_id = 1) AS master_cl
        FROM sys.databases d WHERE d.database_id > 4 AND d.source_database_id IS NULL`);
      const n = (f) => d.filter(f).map((x) => x.name);
      const out = {};
      const simple = n((x) => x.recovery_model_desc === 'SIMPLE');
      out['database/recovery_model'] = R('NOT_APPLICABLE', simple.length ? `SIMPLE recovery: ${list(simple)} (no point-in-time restore; confirm this matches the RPO).` : 'All user databases in FULL or BULK_LOGGED recovery.');
      const old = n((x) => x.compatibility_level < x.master_cl);
      out['database/compat_level'] = old.length ? R('WARNING', `Below the instance level (${d[0].master_cl}): ${list(old)}.`) : R('PASS', 'All user databases at the instance compatibility level.');
      const sh = n((x) => x.is_auto_shrink_on);
      out['database/auto_shrink'] = sh.length ? R('WARNING', `Auto shrink on: ${list(sh)}.`) : R('PASS', 'Auto shrink off for all databases.');
      const ac = n((x) => x.is_auto_close_on);
      out['database/auto_close'] = ac.length ? R('WARNING', `Auto close on: ${list(ac)}.`) : R('PASS', 'Auto close off for all databases.');
      const pv = n((x) => x.page_verify_option_desc !== 'CHECKSUM');
      out['database/page_verify'] = pv.length ? R('WARNING', `Page verify not CHECKSUM: ${list(pv)}.`) : R('PASS', 'CHECKSUM on all databases.');
      const bad = d.filter((x) => ['SUSPECT', 'RECOVERY_PENDING', 'EMERGENCY'].includes(x.state_desc));
      if (bad.some((x) => x.state_desc === 'SUSPECT')) flags.push('suspect_db');
      out['database/recovery_status'] = bad.length ? R('CRITICAL', `${bad.map((x) => `${x.name} ${x.state_desc}`).join(', ')}.`) : R('PASS', 'No database SUSPECT, RECOVERY_PENDING or EMERGENCY.');
      const enc = n((x) => x.is_encrypted);
      out['database/encryption'] = R('NOT_APPLICABLE', enc.length ? `TDE on: ${list(enc)}.` : 'No database uses TDE.');
      const total = d.reduce((a, x) => a + Number(x.mb || 0), 0);
      const big = [...d].sort((a, b) => b.mb - a.mb).slice(0, 3).map((x) => `${x.name} ${Math.round(x.mb / 1024)} GB`);
      out['database/db_size'] = R('NOT_APPLICABLE', `${d.length} user databases, ${Math.round(total / 1024)} GB in all${big.length ? `; largest ${big.join(', ')}` : ''}.`);
      const own = n((x) => !x.owner);
      const nonSa = d.filter((x) => x.owner && !/^sa$/i.test(x.owner)).map((x) => `${x.name} (${x.owner})`);
      out['database/db_owner'] = own.length ? R('WARNING', `Owner login no longer exists: ${list(own)}.`) : nonSa.length ? R('WARNING', `Owned by individual logins: ${list(nonSa)}.`) : R('PASS', 'All databases owned by sa.');
      return out;
    },
  },
  {
    params: ['database/orphaned_users', 'database/untrusted_constraints', 'index/heaps', 'index/duplicate_index', 'index/stats_age', 'index/stats_modification'],
    async run({ q }) {
      const dbs = await userDbs(q);
      const out = {};
      const verdict = (res, okText, badText) => {
        if (res.length && res.every((r) => r.error)) return R('COLLECTION_ERROR', `Could not read ${res.length} database(s): ${String(res[0].error).slice(0, 120)}`);
        const hit = res.filter((r) => r.rows && r.rows.length).map((r) => `${r.db} (${r.rows.length})`);
        return hit.length ? R('WARNING', `${badText}: ${list(hit)}.`) : R('PASS', okText);
      };
      out['database/orphaned_users'] = verdict(await perDb(q, dbs, `SELECT dp.name FROM sys.database_principals dp LEFT JOIN sys.server_principals sp ON sp.sid = dp.sid
        WHERE dp.type IN ('S','U','G') AND dp.authentication_type IN (1,3) AND sp.sid IS NULL AND dp.principal_id > 4
        AND dp.name NOT IN ('dbo','guest','INFORMATION_SCHEMA','sys')`), 'No orphaned users.', 'Orphaned users');
      out['database/untrusted_constraints'] = verdict(await perDb(q, dbs, `SELECT name FROM sys.foreign_keys WHERE is_not_trusted = 1 AND is_disabled = 0
        UNION ALL SELECT name FROM sys.check_constraints WHERE is_not_trusted = 1 AND is_disabled = 0`), 'No untrusted constraints.', 'Untrusted constraints');
      out['index/heaps'] = verdict(await perDb(q, dbs, `SELECT t.name FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id = 0
        WHERE t.is_ms_shipped = 0 GROUP BY t.name HAVING SUM(p.rows) > 100000`), 'No heap table with more than 100,000 rows.', 'Heap tables above 100,000 rows');
      out['index/duplicate_index'] = verdict(await perDb(q, dbs, `WITH k AS (SELECT i.object_id, i.index_id, i.name,
          (SELECT CAST(ic.column_id AS varchar(10)) + CASE WHEN ic.is_descending_key = 1 THEN 'd' ELSE '' END + ',' FROM sys.index_columns ic
           WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 ORDER BY ic.key_ordinal FOR XML PATH('')) AS cols
        FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id WHERE t.is_ms_shipped = 0 AND i.index_id > 0 AND i.is_hypothetical = 0)
        SELECT a.name FROM k a JOIN k b ON a.object_id = b.object_id AND a.cols = b.cols AND a.index_id > b.index_id`), 'No duplicate indexes (same key columns).', 'Duplicate indexes');
      out['index/stats_age'] = verdict(await perDb(q, dbs, `SELECT s.name FROM sys.stats s JOIN sys.tables t ON t.object_id = s.object_id
        CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) sp
        WHERE t.is_ms_shipped = 0 AND sp.rows > 100000 AND sp.last_updated < DATEADD(DAY, -30, SYSDATETIME())`), 'Statistics of large tables updated in the last 30 days.', 'Statistics on large tables older than 30 days');
      out['index/stats_modification'] = verdict(await perDb(q, dbs, `SELECT s.name FROM sys.stats s JOIN sys.tables t ON t.object_id = s.object_id
        CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) sp
        WHERE t.is_ms_shipped = 0 AND sp.rows > 100000 AND sp.modification_counter > sp.rows * 0.2`), 'No large-table statistics with more than 20 % modified rows.', 'Statistics with more than 20 % modified rows');
      return out;
    },
  },
  // ---------------- Performance ----------------
  {
    params: ['performance/memory_grants', 'performance/plan_cache', 'performance/compilations', 'performance/parallelism'],
    async run({ q }) {
      const out = {};
      const g = (await q('SELECT COUNT(*) AS n FROM sys.dm_exec_query_memory_grants WHERE grant_time IS NULL'))[0].n;
      out['performance/memory_grants'] = g > 0 ? R('WARNING', `${g} queries waiting for a memory grant now.`) : R('PASS', 'No query waiting for a memory grant.');
      const pc = (await q(`SELECT CAST(SUM(CASE WHEN usecounts = 1 AND objtype = 'Adhoc' THEN CAST(size_in_bytes AS bigint) ELSE 0 END) AS float) AS single,
        CAST(SUM(CAST(size_in_bytes AS bigint)) AS float) AS total FROM sys.dm_exec_cached_plans`))[0];
      const pct = pc.total ? (pc.single / pc.total) * 100 : 0;
      out['performance/plan_cache'] = pct > 30 ? R('WARNING', `Single-use ad hoc plans ${Math.round(pc.single / 1048576)} MB (${Math.round(pct)} % of the plan cache).`)
        : R('PASS', `Single-use ad hoc plans ${Math.round(pct)} % of the plan cache.`);
      const c = await q(`SELECT RTRIM(counter_name) AS counter_name, cntr_value FROM sys.dm_os_performance_counters
        WHERE counter_name IN ('SQL Compilations/sec', 'Batch Requests/sec') AND object_name LIKE '%SQL Statistics%'`);
      const comp = Number((c.find((x) => /Compilations/.test(x.counter_name)) || {}).cntr_value || 0);
      const batch = Number((c.find((x) => /Batch/.test(x.counter_name)) || {}).cntr_value || 0);
      const ratio = batch ? (comp / batch) * 100 : null;
      out['performance/compilations'] = ratio == null ? R('NOT_AVAILABLE', 'No batch requests counted yet.')
        : ratio > 20 ? R('WARNING', `${Math.round(ratio)} compilations per 100 batch requests since start (above 20).`) : R('PASS', `${Math.round(ratio)} compilations per 100 batch requests since start.`);
      const w = (await q(`SELECT CAST(SUM(CASE WHEN wait_type IN ('CXPACKET','CXCONSUMER','CXSYNC_PORT','CXSYNC_CONSUMER') THEN wait_time_ms ELSE 0 END) AS float) AS cx,
        CAST(SUM(wait_time_ms) AS float) AS total FROM sys.dm_os_wait_stats WHERE wait_type NOT LIKE 'SLEEP%' AND wait_type NOT LIKE '%QUEUE%' AND wait_type NOT LIKE 'XE_%'
        AND wait_type NOT IN ('BROKER_TASK_STOP','CHECKPOINT_QUEUE','DIRTY_PAGE_POLL','HADR_FILESTREAM_IOMGR_IOCOMPLETION','SP_SERVER_DIAGNOSTICS_SLEEP','WAITFOR')`))[0];
      const cx = w.total ? (w.cx / w.total) * 100 : 0;
      out['performance/parallelism'] = cx > 50 ? R('WARNING', `Parallelism waits ${Math.round(cx)} % of wait time since start: check MAXDOP and cost threshold.`) : R('PASS', `Parallelism waits ${Math.round(cx)} % of wait time since start.`);
      return out;
    },
  },
  // ---------------- Backup ----------------
  {
    params: ['backup/diff_backup', 'backup/backup_destination', 'backup/compression', 'backup/backup_encryption', 'backup/backup_chain', 'backup/restore_test',
      'backup/backup_duration', 'backup/backup_size', 'backup/backup_frequency', 'backup/retention'],
    async run({ q }) {
      const out = {};
      const b = await q(`SELECT bs.database_name AS db, bs.type, bs.backup_start_date AS s, bs.backup_finish_date AS f, bs.backup_size AS size,
          bs.compressed_backup_size AS csize, bs.is_damaged, bs.encryptor_type, mf.physical_device_name AS dev, mf.device_type
        FROM msdb.dbo.backupset bs JOIN msdb.dbo.backupmediafamily mf ON mf.media_set_id = bs.media_set_id
        WHERE bs.backup_start_date > DATEADD(DAY, -14, GETDATE()) AND bs.is_copy_only = 0`);
      if (!b.length) {
        for (const p of this.params) out[p] = R('NOT_AVAILABLE', 'No backup recorded in msdb in the last 14 days.');
        return out;
      }
      const diff = b.filter((x) => x.type === 'I');
      out['backup/diff_backup'] = R('NOT_APPLICABLE', diff.length ? `${new Set(diff.map((x) => x.db)).size} database(s) with differential backups in 14 days.` : 'No differential backups (fine when full backups are daily).');
      const local = b.filter((x) => x.device_type === 2 && /^[A-Za-z]:\\/.test(x.dev || ''));
      const drives = [...new Set(local.map((x) => x.dev.slice(0, 2).toUpperCase()))];
      out['backup/backup_destination'] = local.length ? R('WARNING', `${Math.round((local.length / b.length) * 100)} % of backups written to local drive(s) ${drives.join(', ')}: lost together with the server.`)
        : R('PASS', 'Backups go to network shares, URL or backup software, not a local drive.');
      const unc = b.filter((x) => x.csize != null && Number(x.csize) >= Number(x.size) * 0.98);
      out['backup/compression'] = unc.length / b.length > 0.2 ? R('WARNING', `${Math.round((unc.length / b.length) * 100)} % of backups not compressed.`) : R('PASS', 'Backups are compressed.');
      const enc = b.filter((x) => x.encryptor_type);
      out['backup/backup_encryption'] = R('NOT_APPLICABLE', enc.length ? `${Math.round((enc.length / b.length) * 100)} % of backups encrypted.` : 'Backups are not encrypted (check whether policy requires it).');
      const dmg = b.filter((x) => x.is_damaged);
      out['backup/backup_chain'] = dmg.length ? R('WARNING', `${dmg.length} damaged backup(s): ${list([...new Set(dmg.map((x) => x.db))])}.`) : R('PASS', 'No damaged backups in 14 days.');
      try {
        const r = (await q('SELECT COUNT(*) AS n, MAX(restore_date) AS last FROM msdb.dbo.restorehistory WHERE restore_date > DATEADD(DAY, -90, GETDATE())'))[0];
        out['backup/restore_test'] = r.n ? R('PASS', `${r.n} restore(s) on this server in 90 days, last ${new Date(r.last).toISOString().slice(0, 10)}.`)
          : R('NOT_AVAILABLE', 'No restore recorded on this server in 90 days; restore tests on another server are not visible here.');
      } catch { out['backup/restore_test'] = R('NOT_AVAILABLE', 'Restore history not readable.'); }
      const full = b.filter((x) => x.type === 'D');
      const mins = full.map((x) => (new Date(x.f) - new Date(x.s)) / 60000);
      const maxMin = mins.length ? Math.max(...mins) : 0;
      out['backup/backup_duration'] = maxMin > 240 ? R('WARNING', `Longest full backup ${Math.round(maxMin)} min (above 4 hours).`) : R('PASS', `Longest full backup ${Math.round(maxMin)} min.`);
      const gb = full.reduce((a, x) => a + Number(x.csize || x.size || 0), 0) / 1073741824;
      out['backup/backup_size'] = R('NOT_APPLICABLE', `${full.length} full backups in 14 days, ${Math.round(gb)} GB written.`);
      const count = {};
      for (const x of full) count[x.db] = (count[x.db] || 0) + 1;
      const rare = [...new Set(b.map((x) => x.db))].filter((db) => (count[db] || 0) < 2);
      out['backup/backup_frequency'] = rare.length ? R('WARNING', `Fewer than 2 full backups in 14 days: ${list(rare)}.`) : R('PASS', 'Every backed-up database has at least weekly full backups.');
      try {
        const o = (await q('SELECT MIN(backup_start_date) AS first FROM msdb.dbo.backupset'))[0].first;
        const days = o ? (Date.now() - new Date(o)) / 86400000 : 0;
        out['backup/retention'] = days > 180 ? R('WARNING', `msdb backup history kept for ${Math.round(days)} days: no history cleanup, msdb keeps growing.`) : R('PASS', `msdb backup history ${Math.round(days)} days.`);
      } catch { out['backup/retention'] = R('NOT_AVAILABLE', 'Backup history not readable.'); }
      return out;
    },
  },
  // ---------------- Agent ----------------
  {
    params: ['agent/disabled_jobs', 'agent/long_running_jobs', 'agent/job_schedule', 'agent/maintenance_plan', 'agent/index_maintenance_job', 'agent/stats_maintenance',
      'agent/checkdb_job', 'agent/backup_jobs', 'agent/cleanup_jobs', 'agent/agent_alerts', 'agent/operators', 'agent/job_ownership', 'agent/job_overlap', 'index/index_maintenance'],
    async run({ q }) {
      const out = {};
      let jobs;
      try {
        jobs = await q(`SELECT j.name, j.enabled, SUSER_SNAME(j.owner_sid) AS owner,
          (SELECT COUNT(*) FROM msdb.dbo.sysjobschedules js JOIN msdb.dbo.sysschedules s ON s.schedule_id = js.schedule_id WHERE js.job_id = j.job_id AND s.enabled = 1) AS schedules,
          (SELECT ' ' + st.command FROM msdb.dbo.sysjobsteps st WHERE st.job_id = j.job_id FOR XML PATH('')) AS cmd,
          (SELECT MAX(ja.start_execution_date) FROM msdb.dbo.sysjobactivity ja WHERE ja.job_id = j.job_id AND ja.stop_execution_date IS NULL
             AND ja.start_execution_date IS NOT NULL AND ja.session_id = (SELECT MAX(session_id) FROM msdb.dbo.syssessions)) AS running_since
          FROM msdb.dbo.sysjobs j`);
      } catch {
        for (const p of this.params) out[p] = R('NOT_AVAILABLE', 'SQL Agent jobs not readable (no Agent or no msdb access).');
        return out;
      }
      const active = jobs.filter((j) => j.enabled && j.schedules > 0);
      const kind = (re) => active.filter((j) => re.test(`${j.name} ${j.cmd || ''}`));
      const has = (re, label) => (kind(re).length ? R('PASS', `${label}: ${list(kind(re).map((j) => j.name), 4)}.`) : R('WARNING', `No enabled, scheduled ${label.toLowerCase()} job.`));
      const maint = /backup|checkdb|integrity|index|stat|maint|cleanup|purge/i;
      const dis = jobs.filter((j) => !j.enabled && maint.test(j.name));
      out['agent/disabled_jobs'] = dis.length ? R('WARNING', `Disabled maintenance jobs: ${list(dis.map((j) => j.name))}.`) : R('PASS', `${jobs.filter((j) => !j.enabled).length} disabled job(s), none of them maintenance.`);
      const long = jobs.filter((j) => j.running_since && Date.now() - new Date(j.running_since) > 6 * 3600000);
      out['agent/long_running_jobs'] = long.length ? R('WARNING', `Running for more than 6 hours: ${list(long.map((j) => j.name))}.`) : R('PASS', 'No job running for more than 6 hours.');
      const nosched = jobs.filter((j) => j.enabled && !j.schedules && maint.test(j.name));
      out['agent/job_schedule'] = nosched.length ? R('WARNING', `Enabled maintenance jobs without a schedule: ${list(nosched.map((j) => j.name))}.`) : R('PASS', 'Every enabled maintenance job has a schedule.');
      out['agent/backup_jobs'] = has(/backup/i, 'Backup');
      out['agent/checkdb_job'] = has(/checkdb|integrity/i, 'Integrity check (CHECKDB)');
      out['agent/index_maintenance_job'] = has(/index|rebuild|reorgani/i, 'Index maintenance');
      out['index/index_maintenance'] = out['agent/index_maintenance_job'];
      out['agent/stats_maintenance'] = has(/statistic|updatestats|@UpdateStatistics|IndexOptimize/i, 'Statistics maintenance');
      out['agent/cleanup_jobs'] = has(/cleanup|purge|delete_backuphistory|xp_delete_file|commandlog/i, 'Cleanup');
      let plans = 0;
      try { plans = (await q('SELECT COUNT(*) AS n FROM msdb.dbo.sysmaintplan_plans'))[0].n; } catch { /* none */ }
      out['agent/maintenance_plan'] = plans || kind(/DatabaseBackup|DatabaseIntegrityCheck|IndexOptimize/i).length
        ? R('PASS', plans ? `${plans} maintenance plan(s).` : 'Maintenance scripts (DatabaseBackup / DatabaseIntegrityCheck / IndexOptimize) scheduled.')
        : R('WARNING', 'No maintenance plan or maintenance solution jobs.');
      const own = jobs.filter((j) => j.owner && !/^sa$/i.test(j.owner) && !/^NT SERVICE\\/i.test(j.owner) && !/^##/.test(j.owner));
      out['agent/job_ownership'] = own.length ? R('WARNING', `Jobs owned by individual logins: ${list(own.map((j) => `${j.name} (${j.owner})`))}.`) : R('PASS', 'All jobs owned by sa or service accounts.');
      out['agent/job_overlap'] = R('NOT_APPLICABLE', `${active.length} enabled scheduled jobs (overlap analysis from job history comes in a later version).`);
      try {
        const a = await q('SELECT severity, message_id, enabled FROM msdb.dbo.sysalerts');
        const sev = a.filter((x) => x.enabled && x.severity >= 17).length, io = a.filter((x) => x.enabled && [823, 824, 825].includes(x.message_id)).length;
        out['agent/agent_alerts'] = sev >= 3 && io >= 2 ? R('PASS', `${sev} severity alerts and ${io} I/O error alerts enabled.`)
          : R('WARNING', `Alerts for severity 17-25 (${sev} enabled) and errors 823-825 (${io} enabled) are not complete.`);
        const ops = (await q('SELECT COUNT(*) AS n FROM msdb.dbo.sysoperators WHERE enabled = 1'))[0].n;
        out['agent/operators'] = ops ? R('PASS', `${ops} operator(s).`) : R('WARNING', 'No operator: nobody is notified of failures.');
      } catch {
        out['agent/agent_alerts'] = R('NOT_AVAILABLE', 'Alerts not readable.');
        out['agent/operators'] = R('NOT_AVAILABLE', 'Operators not readable.');
      }
      return out;
    },
  },
  // ---------------- Security ----------------
  {
    params: ['security/sysadmin', 'security/sa_account', 'security/password_policy', 'security/password_expiration', 'security/sql_auth', 'security/disabled_logins',
      'security/excessive_permissions', 'security/sql_audit', 'security/tls', 'security/login_audit', 'security/tde'],
    async run({ q }) {
      const out = {};
      const sa = await q(`SELECT m.name, m.principal_id FROM sys.server_role_members rm JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id
        JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id WHERE r.name = 'sysadmin' AND m.is_disabled = 0`);
      const people = sa.filter((m) => m.principal_id !== 1 && !/^NT SERVICE\\|^NT AUTHORITY\\SYSTEM$|^##/i.test(m.name));
      out['security/sysadmin'] = people.length > 5 ? R('WARNING', `${people.length} active sysadmin logins besides sa and service accounts: ${list(people.map((m) => m.name))}.`)
        : R('PASS', `${people.length} sysadmin login(s) besides sa and service accounts${people.length ? `: ${list(people.map((m) => m.name))}` : ''}.`);
      const s = (await q('SELECT name, is_disabled FROM sys.sql_logins WHERE principal_id = 1'))[0];
      out['security/sa_account'] = !s ? R('NOT_AVAILABLE', 'sa not visible with this login.')
        : s.is_disabled ? R('PASS', `sa${s.name !== 'sa' ? ` (renamed to ${s.name})` : ''} is disabled.`) : R('WARNING', `sa${s.name !== 'sa' ? ` (renamed to ${s.name})` : ''} is enabled.`);
      const lg = await q("SELECT name, is_policy_checked, is_expiration_checked, is_disabled FROM sys.sql_logins WHERE name NOT LIKE '##%'");
      const on = lg.filter((l) => !l.is_disabled);
      const nopol = on.filter((l) => !l.is_policy_checked).map((l) => l.name);
      out['security/password_policy'] = nopol.length ? R('WARNING', `${nopol.length} enabled SQL login(s) without password policy: ${list(nopol)}.`) : R('PASS', 'Password policy on for all enabled SQL logins.');
      out['security/password_expiration'] = R('NOT_APPLICABLE', `${on.filter((l) => !l.is_expiration_checked).length} of ${on.length} enabled SQL logins without password expiration (usual for application logins).`);
      const integ = (await q("SELECT CAST(SERVERPROPERTY('IsIntegratedSecurityOnly') AS int) AS i"))[0].i;
      out['security/sql_auth'] = R('NOT_APPLICABLE', integ ? 'Windows authentication only.' : `Mixed mode (SQL and Windows authentication), ${on.length} enabled SQL logins.`);
      const dis = (await q("SELECT COUNT(*) AS n FROM sys.server_principals WHERE is_disabled = 1 AND type IN ('S','U','G') AND name NOT LIKE '##%'"))[0].n;
      out['security/disabled_logins'] = R('NOT_APPLICABLE', `${dis} disabled login(s).`);
      const cs = await q(`SELECT pr.name FROM sys.server_permissions pe JOIN sys.server_principals pr ON pr.principal_id = pe.grantee_principal_id
        WHERE pe.permission_name IN ('CONTROL SERVER','ALTER ANY LOGIN','IMPERSONATE ANY LOGIN') AND pe.state IN ('G','W') AND pr.name NOT LIKE '##%' AND pr.name NOT LIKE 'NT SERVICE\\%'
        UNION SELECT m.name FROM sys.server_role_members rm JOIN sys.server_principals r ON r.principal_id = rm.role_principal_id
        JOIN sys.server_principals m ON m.principal_id = rm.member_principal_id WHERE r.name IN ('securityadmin','serveradmin') AND m.name NOT LIKE '##%'`);
      out['security/excessive_permissions'] = cs.length ? R('WARNING', `CONTROL SERVER / ALTER ANY LOGIN / securityadmin / serveradmin: ${list(cs.map((x) => x.name))}.`)
        : R('PASS', 'No extra server-level control permissions outside sysadmin.');
      const au = await q('SELECT name, is_state_enabled FROM sys.server_audits');
      const auOn = au.filter((a) => a.is_state_enabled);
      out['security/sql_audit'] = auOn.length ? R('PASS', `Server audit on: ${list(auOn.map((a) => a.name))}.`) : R('WARNING', 'No enabled SQL Server Audit.');
      out['security/login_audit'] = auOn.length ? R('PASS', 'Logins can be audited through SQL Server Audit.') : R('NOT_APPLICABLE', 'Login auditing level is kept in the registry (not readable read-only); no SQL Server Audit.');
      const tls = (await q("SELECT SUM(CASE WHEN encrypt_option = 'TRUE' THEN 1 ELSE 0 END) AS e, COUNT(*) AS n FROM sys.dm_exec_connections WHERE net_transport = 'TCP'"))[0];
      out['security/tls'] = R('NOT_APPLICABLE', `${tls.e || 0} of ${tls.n || 0} TCP connections encrypted now.`);
      const tde = (await q('SELECT COUNT(*) AS n FROM sys.databases WHERE is_encrypted = 1 AND database_id > 4'))[0].n;
      out['security/tde'] = R('NOT_APPLICABLE', tde ? `TDE on ${tde} database(s).` : 'TDE not used.');
      return out;
    },
  },
  // ---------------- HA / DR ----------------
  {
    params: ['ha/listener', 'ha/failover_readiness', 'ha/wsfc', 'ha/log_send_rate', 'ha/redo_rate', 'ha/replication_lag', 'ha/log_send_queue', 'ha/redo_queue',
      'ha/log_shipping', 'ha/log_shipping_latency', 'ha/mirroring'],
    async run({ q }) {
      const out = {};
      const hadr = (await q("SELECT CAST(SERVERPROPERTY('IsHadrEnabled') AS int) AS h"))[0].h;
      if (hadr) {
        const l = await q('SELECT dns_name, port FROM sys.availability_group_listeners');
        out['ha/listener'] = l.length ? R('PASS', `Listener(s): ${l.map((x) => `${x.dns_name}:${x.port}`).join(', ')}.`) : R('WARNING', 'Always On enabled but no listener: clients connect to a node directly.');
        const r = await q(`SELECT ar.replica_server_name AS n, ar.failover_mode_desc AS fm, rs.synchronization_health_desc AS h, rs.connected_state_desc AS c
          FROM sys.availability_replicas ar LEFT JOIN sys.dm_hadr_availability_replica_states rs ON rs.replica_id = ar.replica_id`);
        if (!r.length) {
          for (const p of ['ha/failover_readiness', 'ha/log_send_rate', 'ha/redo_rate', 'ha/replication_lag', 'ha/log_send_queue', 'ha/redo_queue']) out[p] = R('NOT_APPLICABLE', 'Always On enabled, no availability group.');
        } else {
          const auto = r.filter((x) => x.fm === 'AUTOMATIC');
          const bad = r.filter((x) => (x.h && x.h !== 'HEALTHY') || x.c === 'DISCONNECTED');
          out['ha/failover_readiness'] = bad.length ? R('CRITICAL', `Not healthy: ${bad.map((x) => `${x.n} ${x.h || ''} ${x.c || ''}`.trim()).join(', ')}.`)
            : auto.length >= 2 ? R('PASS', `Automatic failover between ${auto.map((x) => x.n).join(' and ')}.`) : R('WARNING', 'No automatic failover partner (manual failover only).');
          const x = (await q(`SELECT MAX(log_send_queue_size) AS lsq, MAX(redo_queue_size) AS rq, MIN(log_send_rate) AS lsr, MIN(redo_rate) AS rr,
            MAX(DATEDIFF(SECOND, last_commit_time, (SELECT MAX(last_commit_time) FROM sys.dm_hadr_database_replica_states WHERE is_local = 1))) AS lag
            FROM sys.dm_hadr_database_replica_states WHERE is_local = 0`))[0] || {};
          const queue = (v, name) => (v == null ? R('NOT_APPLICABLE', 'Measured on the primary replica.')
            : v > 512000 ? R('CRITICAL', `${name} ${mb(v)} MB now.`) : v > 102400 ? R('WARNING', `${name} ${mb(v)} MB now.`) : R('PASS', `${name} ${mb(v)} MB now.`));
          out['ha/log_send_queue'] = queue(x.lsq, 'Log send queue');
          out['ha/redo_queue'] = queue(x.rq, 'Redo queue');
          out['ha/log_send_rate'] = R('NOT_APPLICABLE', x.lsr == null ? 'Measured on the primary replica.' : `Lowest log send rate ${Math.round(x.lsr)} KB/s.`);
          out['ha/redo_rate'] = R('NOT_APPLICABLE', x.rr == null ? 'Measured on the primary replica.' : `Lowest redo rate ${Math.round(x.rr)} KB/s.`);
          out['ha/replication_lag'] = x.lag == null ? R('NOT_APPLICABLE', 'Measured on the primary replica.') : x.lag > 300 ? R('WARNING', `Secondary up to ${x.lag} s behind.`) : R('PASS', `Secondary up to ${x.lag} s behind.`);
        }
        try {
          const c = (await q('SELECT cluster_name, quorum_state_desc FROM sys.dm_hadr_cluster'))[0];
          const m = await q('SELECT member_name, member_state_desc FROM sys.dm_hadr_cluster_members');
          const down = m.filter((x) => x.member_state_desc !== 'UP');
          out['ha/wsfc'] = c && c.quorum_state_desc !== 'NORMAL_QUORUM' ? R('CRITICAL', `${c.cluster_name}: quorum ${c.quorum_state_desc}.`)
            : down.length ? R('WARNING', `Cluster members down: ${down.map((x) => x.member_name).join(', ')}.`) : R('PASS', `${c ? c.cluster_name : 'Cluster'}: quorum normal, ${m.length} members up.`);
        } catch { out['ha/wsfc'] = R('NOT_AVAILABLE', 'Cluster state not readable.'); }
      } else {
        for (const p of ['ha/listener', 'ha/failover_readiness', 'ha/wsfc', 'ha/log_send_rate', 'ha/redo_rate', 'ha/replication_lag', 'ha/log_send_queue', 'ha/redo_queue']) {
          out[p] = R('NOT_APPLICABLE', 'Always On availability groups are not enabled.');
        }
      }
      try {
        const p = await q('SELECT primary_database AS db, last_backup_date AS d FROM msdb.dbo.log_shipping_monitor_primary');
        const s = await q('SELECT secondary_database AS db, last_restored_date AS d FROM msdb.dbo.log_shipping_monitor_secondary');
        if (!p.length && !s.length) {
          out['ha/log_shipping'] = R('NOT_APPLICABLE', 'Log shipping not used.');
          out['ha/log_shipping_latency'] = R('NOT_APPLICABLE', 'Log shipping not used.');
        } else {
          out['ha/log_shipping'] = R('PASS', `Log shipping: ${p.length} primary, ${s.length} secondary database(s).`);
          const worst = Math.max(...[...p, ...s].map((x) => (x.d ? (Date.now() - new Date(x.d)) / 60000 : Infinity)));
          out['ha/log_shipping_latency'] = worst > 240 ? R('WARNING', `Last log shipping backup or restore ${Number.isFinite(worst) ? `${Math.round(worst)} min ago` : 'never'}.`)
            : R('PASS', `Last backup or restore at most ${Math.round(worst)} min ago.`);
        }
      } catch {
        out['ha/log_shipping'] = R('NOT_APPLICABLE', 'Log shipping not used (monitor tables not readable).');
        out['ha/log_shipping_latency'] = out['ha/log_shipping'];
      }
      const mir = (await q(`SELECT COUNT(*) AS n, SUM(CASE WHEN mirroring_state_desc NOT IN ('SYNCHRONIZED','SYNCHRONIZING') THEN 1 ELSE 0 END) AS bad
        FROM sys.database_mirroring WHERE mirroring_guid IS NOT NULL`))[0];
      out['ha/mirroring'] = !mir.n ? R('NOT_APPLICABLE', 'Database mirroring not used.') : mir.bad ? R('CRITICAL', `${mir.bad} of ${mir.n} mirrored database(s) not synchronized.`) : R('PASS', `${mir.n} mirrored database(s) synchronized.`);
      return out;
    },
  },
];

async function run({ q, info }) {
  const results = [], flags = [];
  for (const c of CHECKS) {
    let out;
    try { out = await c.run.call(c, { q, info, flags }); } catch (e) {
      out = Object.fromEntries(c.params.map((p) => [p, R('COLLECTION_ERROR', `Query failed: ${String(e.message).slice(0, 200)}`)]));
    }
    for (const [key, r] of Object.entries(out)) {
      const [category, parameter] = key.split('/');
      results.push({ category, parameter, status: r.status, evidence: r.evidence, kind: 'point-in-time', source: 'sql:direct',
        flags: key === 'database/recovery_status' ? flags.filter((f) => f === 'suspect_db') : [] });
    }
  }
  return results;
}

// Parameters nothing here can measure, with the reason shown instead of a generic text.
const UNMEASURABLE = {
  'os/event_log': 'The Windows event log is not collected (no event-log exporter, and V2 does not log on to Windows).',
  'os/av_exclusion': 'Antivirus exclusions are only visible on the server itself (no agent).',
  'backup/rpo': 'No RPO target is defined for this server yet.',
  'backup/rto': 'No RTO target is defined for this server yet.',
  'security/orphaned_accounts': 'Whether Windows logins still exist in Active Directory cannot be checked from SQL Server.',
  'security/db_permissions': 'Database-level permission review is planned for a later version.',
  'index/overlapping_index': 'Overlapping (left-prefix) index analysis is planned for a later version.',
  'index/sampling': 'Statistics sampling review is planned for a later version.',
  'index/page_count': 'Reported with index fragmentation (heavy V1 check, not run by V2).',
  'performance/param_sniffing': 'Parameter sniffing needs a Query Store plan comparison (planned).',
  'performance/logical_writes': 'Top queries by writes are planned for a later version.',
};

module.exports = { run, CHECKS, UNMEASURABLE };
