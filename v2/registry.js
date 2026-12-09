'use strict';
// Metric registry: which Prometheus metrics feed which V2 parameter, and how they are queried.
// Built from the metric names the production Prometheus reported (2026-12-09). At run time every entry is
// checked against discovery: an entry whose required metrics are missing is NOT AVAILABLE, never PASS.
// {SEL} is replaced by the target's selector (job + instance), always built server-side with escaping.
// verify: true = custom sql_exporter metric whose labels and meaning still have to be confirmed on a sample.

const W = 'windows_exporter', S = 'sql_exporter';
const ENTRIES = [
  // ---------- OS (windows_exporter, standard metrics) ----------
  { category: 'os', parameter: 'cpu', exporter: W, title: 'CPU utilisation', unit: '%', warn: 80, crit: 90,
    requires: ['windows_cpu_time_total'], optional: ['windows_system_processor_queue_length', 'windows_cs_logical_processors'],
    promql: '100 - avg(rate(windows_cpu_time_total{SEL_MODE_IDLE}[5m])) * 100' },
  { category: 'os', parameter: 'memory', exporter: W, title: 'Available physical memory', unit: '%', warn: 15, crit: 10, lowerIsWorse: true,
    requires: ['windows_memory_available_bytes', 'windows_cs_physical_memory_bytes'],
    promql: 'sum(windows_memory_available_bytes{SEL}) / sum(windows_cs_physical_memory_bytes{SEL}) * 100',
    note: 'Windows available memory, not SQL Server memory.' },
  { category: 'os', parameter: 'pagefile', exporter: W, title: 'Page file usage', unit: '%', warn: 70, crit: 85,
    requires: ['windows_os_paging_free_bytes', 'windows_os_paging_limit_bytes'], optional: ['windows_memory_swap_page_operations_total'],
    promql: '100 - sum(windows_os_paging_free_bytes{SEL}) / sum(windows_os_paging_limit_bytes{SEL}) * 100', note: 'Allocation, not paging I/O.' },
  { category: 'os', parameter: 'disk_capacity', exporter: W, title: 'Free space per volume', unit: '%', warn: 20, crit: 10, lowerIsWorse: true, perSeries: 'volume', exhaustion: true,
    requires: ['windows_logical_disk_free_bytes', 'windows_logical_disk_size_bytes'],
    promql: 'windows_logical_disk_free_bytes{SEL_VOLUME} / windows_logical_disk_size_bytes{SEL_VOLUME} * 100' },
  { category: 'os', parameter: 'disk_latency', exporter: W, title: 'Average write latency per volume', unit: 'ms', warn: 20, crit: 50, perSeries: 'volume',
    requires: ['windows_logical_disk_write_seconds_total', 'windows_logical_disk_writes_total'], optional: ['windows_logical_disk_read_seconds_total', 'windows_logical_disk_reads_total'],
    promql: 'rate(windows_logical_disk_write_seconds_total{SEL_VOLUME}[5m]) / clamp_min(rate(windows_logical_disk_writes_total{SEL_VOLUME}[5m]), 0.001) * 1000',
    note: 'Logical volume level, not physical device. A volume without writes counts as 0 ms.' },
  { category: 'os', parameter: 'disk_iops', exporter: W, title: 'Disk IOPS', unit: 'IOPS', warn: null, crit: null,
    requires: ['windows_logical_disk_reads_total', 'windows_logical_disk_writes_total'],
    promql: 'sum(rate(windows_logical_disk_reads_total{SEL_VOLUME}[5m]) + rate(windows_logical_disk_writes_total{SEL_VOLUME}[5m]))',
    note: 'No universal threshold: reported for capacity review, scored only against the storage limit when one is configured.' },
  { category: 'os', parameter: 'disk_throughput', exporter: W, title: 'Disk throughput', unit: 'MB/s', warn: null, crit: null,
    requires: ['windows_logical_disk_read_bytes_total', 'windows_logical_disk_write_bytes_total'],
    promql: 'sum(rate(windows_logical_disk_read_bytes_total{SEL_VOLUME}[5m]) + rate(windows_logical_disk_write_bytes_total{SEL_VOLUME}[5m])) / 1048576' },
  { category: 'os', parameter: 'disk_queue', exporter: W, title: 'Average disk queue length per volume', unit: '', warn: 2, crit: 5, perSeries: 'volume',
    requires: ['windows_logical_disk_avg_write_requests_queued'], optional: ['windows_logical_disk_avg_read_requests_queued', 'windows_logical_disk_requests_queued'],
    promql: 'windows_logical_disk_avg_read_requests_queued{SEL_VOLUME} + windows_logical_disk_avg_write_requests_queued{SEL_VOLUME}' },
  { category: 'os', parameter: 'network', exporter: W, title: 'Network utilisation per adapter', unit: '%', warn: 70, crit: 90, perSeries: 'nic',
    requires: ['windows_net_bytes_total', 'windows_net_current_bandwidth_bytes'], optional: ['windows_net_packets_received_errors_total', 'windows_net_packets_outbound_errors_total', 'windows_net_packets_received_discarded_total'],
    promql: 'rate(windows_net_bytes_total{SEL}[5m]) / windows_net_current_bandwidth_bytes{SEL} * 100' },
  { category: 'os', parameter: 'services', exporter: W, title: 'SQL Server related Windows services', mode: 'state',
    requires: ['windows_service_state'], optional: ['windows_service_start_mode', 'windows_service_info'],
    promql: 'windows_service_state{SEL,name=~"(?i)mssql.*|sqlserveragent|sqlagent.*"} == 1' },
  { category: 'os', parameter: 'os_version', exporter: W, title: 'Windows version', mode: 'info', requires: ['windows_os_info'], promql: 'windows_os_info{SEL}' },
  { category: 'os', parameter: 'uptime', exporter: W, title: 'Uptime', mode: 'info', requires: ['windows_system_system_up_time'], promql: 'time() - windows_system_system_up_time{SEL}' },

  { category: 'os', parameter: 'memory', exporter: S, title: 'Available physical memory (from SQL Server)', unit: '%', warn: 15, crit: 10, lowerIsWorse: true, fallback: true,
    requires: ['mssql_os_memory'], labels: ['state'],
    promql: 'sum(mssql_os_memory{SEL,state="available"}) / sum(mssql_os_memory{SEL}) * 100', note: 'Used when windows_exporter is missing (label state = available / used).' },
  { category: 'os', parameter: 'pagefile', exporter: S, title: 'Page file usage (from SQL Server)', unit: '%', warn: 70, crit: 85, fallback: true,
    requires: ['mssql_os_page_file'], labels: ['state'],
    promql: 'sum(mssql_os_page_file{SEL,state="used"}) / sum(mssql_os_page_file{SEL}) * 100', note: 'Used when windows_exporter is missing.' },
  // ---------- SQL Server (sql_exporter, custom collectors of this installation) ----------
  { category: 'instance', parameter: 'service_status', exporter: S, title: 'SQL Server service', mode: 'state', verify: true,
    requires: ['mssql_service_status'], optional: ['mssqlserver_service', 'mssql_uptime'], promql: 'mssql_service_status{SEL}' },
  { category: 'instance', parameter: 'agent_service', exporter: S, title: 'SQL Server Agent service', mode: 'state', verify: true,
    requires: ['mssql_agent_service_status'], optional: ['mssqlagent_service'], promql: 'mssql_agent_service_status{SEL}' },
  { category: 'instance', parameter: 'sql_memory', exporter: S, title: 'SQL Server memory utilisation', unit: '%', warn: null, crit: null, verify: false,
    requires: ['mssql_memory_utilization_percentage'], optional: ['mssql_max_memory_setting', 'mssql_os_memory', 'mssql_resident_memory_bytes', 'mssql_virtual_memory_bytes'],
    promql: 'mssql_memory_utilization_percentage{SEL}', note: 'Gauge without labels (sample: 44). Same name as sys.dm_os_process_memory.memory_utilization_percentage.' },
  { category: 'instance', parameter: 'maxdop', exporter: S, title: 'MAXDOP setting', mode: 'info', verify: true, requires: ['mssql_maxdop_setting'], promql: 'mssql_maxdop_setting{SEL}' },
  { category: 'instance', parameter: 'ctfp', exporter: S, title: 'Cost threshold for parallelism', mode: 'info', verify: true, requires: ['mssql_ctop_setting'], promql: 'mssql_ctop_setting{SEL}' },
  { category: 'instance', parameter: 'tempdb', exporter: S, title: 'TempDB data files', mode: 'info', verify: true, requires: ['mssql_tempdb_datafile_count'], promql: 'mssql_tempdb_datafile_count{SEL}' },
  { category: 'database', parameter: 'db_status', exporter: S, title: 'Databases not online', unit: '', warn: 1, crit: null, verify: false,
    requires: ['count_databases_not_online'], optional: ['count_user_databases_online'], promql: 'count_databases_not_online{SEL}', note: 'Warning only: offline or restoring databases can be intentional; the point-in-time check names them.' },
  { category: 'database', parameter: 'log_usage', exporter: S, title: 'Transaction log used per database', unit: '%', warn: 80, crit: 90, verify: true, perSeries: 'database',
    requires: ['mssql_ldf_percent_used'], optional: ['mssql_log_growths'], promql: 'mssql_ldf_percent_used{SEL}' },
  { category: 'database', parameter: 'file_location', exporter: S, title: 'Database file location', mode: 'info', verify: true, requires: ['mssql_db_location'], promql: 'mssql_db_location{SEL}' },
  { category: 'performance', parameter: 'memory_pressure', exporter: S, title: 'Page life expectancy', unit: 's', warn: 1000, crit: null, lowerIsWorse: true, verify: false,
    requires: ['mssql_page_life_expectancy_seconds'], optional: ['mssql_page_fault_count', 'windows_memory_usage_percent'], promql: 'mssql_page_life_expectancy_seconds{SEL}', note: 'Low PLE is a warning, never critical (policy of this team); the V1 check gives the remediation plan.' },
  { category: 'performance', parameter: 'blocking', exporter: S, title: 'Blocked sessions', unit: '', warn: 5, crit: 20, verify: false,
    requires: ['blocking_count'], optional: ['sqlserver_blocking_session_lt_50', 'mssql_kill_connection_errors'], promql: 'blocking_count{SEL}' },
  { category: 'performance', parameter: 'deadlocks', exporter: S, title: 'Deadlocks', unit: '/min', warn: 1, crit: 5, verify: true,
    requires: ['mssql_deadlocks'], counter: 'auto', promql: 'mssql_deadlocks{SEL}', note: 'Counter or gauge decided from the samples themselves (monotonic = counter, converted to a rate).' },
  { category: 'performance', parameter: 'connections', exporter: S, title: 'User connections', unit: '', warn: null, crit: null, verify: false,
    requires: ['mssql_connections'], optional: ['mssql_user_errors'], promql: 'sum(mssql_connections{SEL})', labels: ['db'], note: 'Gauge per database (label db), summed. Compared with its own baseline; no universal threshold.' },
  { category: 'performance', parameter: 'expensive_queries', exporter: S, title: 'Batch requests (workload context)', unit: '/s', warn: null, crit: null, verify: true,
    requires: ['mssql_batch_requests'], counter: 'auto', promql: 'mssql_batch_requests{SEL}', note: 'Workload context only; query-level analysis is a point-in-time SQL check.' },
  { category: 'os', parameter: 'disk_latency', exporter: S, title: 'SQL Server file I/O stall', unit: 's', warn: null, crit: null, verify: false, secondary: true,
    requires: ['mssql_io_stall_seconds'], optional: ['mssql_io_stall_total_seconds'], labels: ['db', 'operation'], counter: true, promql: 'sum by (db, operation) (rate(mssql_io_stall_seconds{SEL}[5m]))', note: 'Cumulative stall seconds per database and read/write, as a rate: seconds of stall per second.' },
  { category: 'agent', parameter: 'failed_jobs', exporter: S, title: 'SQL Agent job status', mode: 'state', verify: true, requires: ['mssql_job_status'], promql: 'mssql_job_status{SEL}' },
  { category: 'ha', parameter: 'sync_state', exporter: S, title: 'AG synchronization state', mode: 'state', verify: true,
    requires: ['mssql_alwayson_availability_group_synchronization_state'], optional: ['mssql_alwayson_availability_group_database_state'], promql: 'mssql_alwayson_availability_group_synchronization_state{SEL}' },
  { category: 'ha', parameter: 'sync_health', exporter: S, title: 'AG synchronization health', mode: 'state', verify: true,
    requires: ['mssql_alwayson_availability_group_synchronization_health'], optional: ['mssql_alwayson_availability_group_unhealthy'], promql: 'mssql_alwayson_availability_group_synchronization_health{SEL}' },
  { category: 'ha', parameter: 'log_send_queue', exporter: S, title: 'AG log send queue', unit: 'KB', warn: 102400, crit: 512000, verify: true,
    requires: ['mssql_alwayson_availability_group_log_send_queue_size'], promql: 'max(mssql_alwayson_availability_group_log_send_queue_size{SEL})', note: 'Unit assumed KB (sys.dm_hadr_database_replica_states); to be confirmed.' },
  { category: 'ha', parameter: 'redo_queue', exporter: S, title: 'AG redo queue', unit: 'KB', warn: 102400, crit: 512000, verify: true,
    requires: ['mssql_alwayson_availability_group_redo_queue_size'], promql: 'max(mssql_alwayson_availability_group_redo_queue_size{SEL})', note: 'Unit assumed KB; to be confirmed.' },
  { category: 'ha', parameter: 'replication_lag', exporter: S, title: 'AG secondary lag', unit: 's', warn: 60, crit: 300, verify: true,
    requires: ['mssql_alwayson_availability_group_secondary_lag_seconds'], promql: 'max(mssql_alwayson_availability_group_secondary_lag_seconds{SEL})' },
  { category: 'ha', parameter: 'failover_readiness', exporter: S, title: 'Failover / role detection', mode: 'state', verify: true,
    requires: ['mssql_role_detection'], optional: ['mssql_failover_detection_new', 'sql_failover_is_primary'], promql: 'mssql_role_detection{SEL}' },
  { category: 'ha', parameter: 'log_shipping_latency', exporter: S, title: 'Log shipping: time since last backup / copy / restore', unit: 's', warn: 3600, crit: 14400, verify: true,
    requires: ['mssql_logshipping_time_since_last_restore'], optional: ['mssql_logshipping_time_since_last_backup', 'mssql_logshipping_time_since_last_copy', 'mssql_log_shipping_primary_alt', 'mssql_log_shipping_secondary_alt'],
    promql: 'max(mssql_logshipping_time_since_last_restore{SEL})', note: 'Unit assumed seconds; to be confirmed.' },
  { category: 'ha', parameter: 'mirroring', exporter: S, title: 'Database mirroring', mode: 'state', verify: true, requires: ['mssql_mirroring_state'], optional: ['mssql_mirroring_role'], promql: 'mssql_mirroring_state{SEL}' },
];

// Selector placeholders. SEL = job + instance; the variants add fixed, safe label matchers.
function render(promql, sel) {
  const inner = sel.slice(1, -1);
  return promql
    .replace(/\{SEL_MODE_IDLE\}/g, `{${inner},mode="idle"}`)
    .replace(/\{SEL_VOLUME\}/g, `{${inner},volume!~"HarddiskVolume.*"}`)
    .replace(/\{SEL,/g, `{${inner},`)
    .replace(/\{SEL\}/g, sel);
}

// Which entries can run: requires all present. names = all names, or { windows_exporter: [...], sql_exporter: [...] }
// for one target (each exporter only counts its own metrics). A fallback entry is used only when the primary
// entry of the same parameter is unavailable.
function resolve(names) {
  const per = Array.isArray(names) ? null : names;
  const all = new Set(Array.isArray(names) ? names : [...(names.windows_exporter || []), ...(names.sql_exporter || [])]);
  const has = (e, m) => (per ? new Set(per[e.exporter] || []).has(m) : all.has(m));
  const out = ENTRIES.map((e) => {
    const missing = e.requires.filter((m) => !has(e, m));
    return { ...e, available: missing.length === 0, missing, optionalPresent: (e.optional || []).filter((m) => has(e, m)) };
  });
  return out.map((e) => (e.fallback && out.some((x) => !x.fallback && !x.secondary && x.category === e.category && x.parameter === e.parameter && x.available) ? { ...e, available: false, missing: [], usedInstead: true } : e));
}

// Parameters with at least one usable metric entry.
function coverage(resolved) {
  const keys = new Set(resolved.filter((e) => e.available && !e.secondary).map((e) => `${e.category}/${e.parameter}`));
  return [...keys];
}

module.exports = { ENTRIES, resolve, render, coverage };
