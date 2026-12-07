'use strict';
const net = require('node:net');
const sql = require('mssql');
const { ApiError } = require('./errors');

const FULL = `
SELECT
  CAST(SERVERPROPERTY('ServerName') AS nvarchar(256))     AS server_name,
  CAST(SERVERPROPERTY('MachineName') AS nvarchar(256))    AS machine_name,
  CAST(SERVERPROPERTY('InstanceName') AS nvarchar(256))   AS instance_name,
  CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64))  AS product_version,
  CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(64))    AS product_level,
  CAST(SERVERPROPERTY('Edition') AS nvarchar(128))        AS edition,
  CAST(SERVERPROPERTY('IsHadrEnabled') AS int)            AS is_hadr,
  (SELECT cpu_count FROM sys.dm_os_sys_info)              AS cpu_count,
  (SELECT physical_memory_kb / 1024 FROM sys.dm_os_sys_info) AS physical_memory_mb,
  (SELECT sqlserver_start_time FROM sys.dm_os_sys_info)   AS start_time,
  (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'max server memory (MB)') AS max_server_memory_mb,
  (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'max degree of parallelism') AS maxdop,
  (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'cost threshold for parallelism') AS ctfp,
  (SELECT COUNT(*) FROM sys.dm_os_nodes WHERE node_state_desc NOT LIKE '%DAC%') AS numa_nodes;`;

const LIMITED = `
SELECT
  CAST(SERVERPROPERTY('ServerName') AS nvarchar(256))     AS server_name,
  CAST(SERVERPROPERTY('MachineName') AS nvarchar(256))    AS machine_name,
  CAST(SERVERPROPERTY('InstanceName') AS nvarchar(256))   AS instance_name,
  CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64))  AS product_version,
  CAST(SERVERPROPERTY('ProductLevel') AS nvarchar(64))    AS product_level,
  CAST(SERVERPROPERTY('Edition') AS nvarchar(128))        AS edition,
  CAST(SERVERPROPERTY('IsHadrEnabled') AS int)            AS is_hadr,
  (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'max degree of parallelism') AS maxdop,
  (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = 'cost threshold for parallelism') AS ctfp;`;

function newPool({ host, port, user, password, requestTimeout = 15000, appName = 'SQLHealthCheck' }) {
  return new sql.ConnectionPool({
    server: host, port, user, password, database: 'master',
    connectionTimeout: 10000, requestTimeout,
    options: {
      appName,
      encrypt: process.env.SQL_ENCRYPT !== 'false',
      trustServerCertificate: process.env.SQL_TRUST_CERT !== 'false',
      // Node refuses an IP address as TLS server name (SNI). For IPs, send a name instead.
      // If SQL_TRUST_CERT=false, set SQL_TLS_SERVERNAME to the name on the server certificate.
      ...(net.isIP(host) ? { serverName: process.env.SQL_TLS_SERVERNAME || 'sqlserver' } : {}),
    },
  });
}

async function getServerInfo({ host, port, user, password }) {
  const pool = newPool({ host, port, user, password });
  try {
    await pool.connect();
    let limited = false, row;
    try {
      row = (await pool.request().query(FULL)).recordset[0];
    } catch (e) {
      // Missing VIEW SERVER STATE: keep going with what SERVERPROPERTY gives us.
      limited = true;
      row = (await pool.request().query(LIMITED)).recordset[0];
    }
    // Optional: domain and operating system (sys.dm_os_host_info needs SQL Server 2017 or later).
    let host2 = {};
    try { host2.domain = (await pool.request().query('SELECT DEFAULT_DOMAIN() AS d')).recordset[0].d || null; } catch { /* not allowed */ }
    try {
      const h = (await pool.request().query('SELECT host_platform, host_distribution, host_release, host_service_pack_level FROM sys.dm_os_host_info')).recordset[0];
      if (h) host2.os = [h.host_distribution, h.host_release ? `(release ${h.host_release})` : '', h.host_service_pack_level].filter(Boolean).join(' ').trim() || h.host_platform || null;
    } catch { /* SQL Server 2016 or no permission */ }
    return {
      serverName: row.server_name, machineName: row.machine_name, instance: row.instance_name || null,
      version: row.product_version, level: row.product_level, edition: row.edition,
      hadr: !!row.is_hadr, cpuCount: row.cpu_count ?? null, memoryMb: row.physical_memory_mb ?? null,
      maxServerMemoryMb: row.max_server_memory_mb ?? null,
      maxdop: row.maxdop ?? null, ctfp: row.ctfp ?? null, numaNodes: row.numa_nodes ?? null,
      startTime: row.start_time ? new Date(row.start_time).toISOString() : null,
      domain: host2.domain || null, os: host2.os || null,
      limited,
    };
  } catch (e) {
    const msg = String(e.message || e).replace(password, '***');
    if (e.code === 'ELOGIN') throw new ApiError(401, 'SQL_AUTH', `SQL Server rejected the login: ${msg}`);
    throw new ApiError(502, 'SQL_CONN', `Cannot connect to SQL Server at ${host},${port}: ${msg}`);
  } finally {
    pool.close().catch(() => {});
  }
}

module.exports = { getServerInfo, newPool };
