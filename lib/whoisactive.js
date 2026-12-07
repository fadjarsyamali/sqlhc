'use strict';
// Live view of what is running on a SQL Server instance, refreshed by the UI every second while a health
// check runs. The goal is to see blocking as it happens.
//
//  - If Adam Machanic's sp_WhoIsActive exists in master it is used (@find_block_leaders = 1, no plans).
//  - Otherwise the same information is read from sys.dm_exec_requests / sys.dm_exec_sessions.
//
// The tool never installs anything on the server. It uses its own small connection (application name
// SQLHealthCheck-Monitor, excluded from the output) so it does not compete with the checks, never runs two
// snapshots at once for the same node, and closes the connection when nobody polls for a few seconds.
// Read-only, short lock timeout, low deadlock priority.

const { newPool } = require('./sql');

const MONITOR_APP = 'SQLHealthCheck-Monitor';
const OWN_APP = 'SQLHealthCheck';
const IDLE_MS = 15000;
const MAX_ROWS = 60;
const SQL_MAX = 600;

const WIA = `
SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW; SET NOCOUNT ON;
EXEC master.dbo.sp_WhoIsActive
  @find_block_leaders = 1, @get_plans = 0, @get_outer_command = 0, @show_sleeping_spids = 1, @format_output = 1,
  @not_filter = N'${MONITOR_APP}', @not_filter_type = 'program',
  @sort_order = '[blocked_session_count] DESC, [blocking_session_id] DESC, [start_time] ASC',
  @output_column_list = '[dd hh:mm:ss.mss][session_id][sql_text][login_name][wait_info][blocking_session_id][blocked_session_count][status][open_tran_count][CPU][reads][writes][database_name][host_name][program_name][start_time][percent_complete]';`;

const DMV = `
SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW; SET NOCOUNT ON;
;WITH blk AS (
  SELECT blocking_session_id AS sid, COUNT(*) AS blocked_cnt
  FROM sys.dm_exec_requests WHERE blocking_session_id > 0 GROUP BY blocking_session_id
)
SELECT TOP (${MAX_ROWS})
  s.session_id,
  DATEDIFF_BIG(MILLISECOND, ISNULL(r.start_time, s.last_request_start_time), GETDATE()) AS elapsed_ms,
  CASE WHEN r.session_id IS NULL THEN NULL ELSE
    LEFT(SUBSTRING(t.text, (r.statement_start_offset / 2) + 1,
      ((CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2) + 1), ${SQL_MAX}) END AS sql_text,
  s.login_name,
  CASE WHEN r.wait_type IS NULL THEN NULL ELSE CONCAT('(', r.wait_time, 'ms)', r.wait_type) END AS wait_info,
  ISNULL(r.blocking_session_id, 0) AS blocking_session_id,
  ISNULL(blk.blocked_cnt, 0) AS blocked_session_count,
  ISNULL(r.status, s.status) AS status,
  s.open_transaction_count AS open_tran_count,
  ISNULL(r.cpu_time, s.cpu_time) AS cpu,
  ISNULL(r.logical_reads, s.logical_reads) AS reads,
  ISNULL(r.writes, s.writes) AS writes,
  DB_NAME(ISNULL(r.database_id, s.database_id)) AS database_name,
  s.host_name, s.program_name,
  ISNULL(r.start_time, s.last_request_start_time) AS start_time,
  r.percent_complete
FROM sys.dm_exec_sessions s
LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
LEFT JOIN blk ON blk.sid = s.session_id
OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
  AND ISNULL(s.program_name, N'') <> N'${MONITOR_APP}'
  AND (r.session_id IS NOT NULL OR blk.blocked_cnt > 0 OR s.open_transaction_count > 0)
ORDER BY ISNULL(blk.blocked_cnt, 0) DESC, ISNULL(r.blocking_session_id, 0) DESC, elapsed_ms DESC;`;

const monitors = new Map(); // key "<sessionKey>|<address>" -> { pool, hasWia, busy, timer, lastUsed }

const num = (v) => { const n = Number(String(v == null ? '' : v).replace(/[, ]/g, '')); return Number.isFinite(n) ? n : 0; };
const str = (v) => (v == null ? '' : String(v));

function cleanSql(v) {
  let t = str(v).trim();
  const m = /^<\?query\s*--\s*([\s\S]*?)\s*--\s*\?>$/i.exec(t); // sp_WhoIsActive wraps text as XML
  if (m) t = m[1];
  return t.replace(/\s+/g, ' ').trim().slice(0, SQL_MAX);
}

function fmtElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const d = Math.floor(ms / 86400000), h = Math.floor(ms / 3600000) % 24, m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60, f = ms % 1000;
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d ? `${String(d).padStart(2, '0')} ` : ''}${p2(h)}:${p2(m)}:${p2(s)}.${String(f).padStart(3, '0')}`;
}

function fromWia(row) {
  const get = (name) => row[name];
  const elapsedKey = Object.keys(row).find((k) => k.startsWith('dd hh')) || 'dd hh:mm:ss.mss';
  return {
    session: num(get('session_id')), elapsed: str(row[elapsedKey]).trim(), sql: cleanSql(get('sql_text')), login: str(get('login_name')),
    wait: str(get('wait_info')), blocking: num(get('blocking_session_id')), blocked: num(get('blocked_session_count')),
    status: str(get('status')).trim(), tran: num(get('open_tran_count')), cpu: str(get('CPU')).trim(), reads: str(get('reads')).trim(), writes: str(get('writes')).trim(),
    db: str(get('database_name')), host: str(get('host_name')), program: str(get('program_name')),
    started: get('start_time') ? str(get('start_time') instanceof Date ? get('start_time').toISOString() : get('start_time')) : '',
    pct: str(get('percent_complete')).trim(),
  };
}

function fromDmv(row) {
  return {
    session: num(row.session_id), elapsed: fmtElapsed(Number(row.elapsed_ms)), sql: cleanSql(row.sql_text), login: str(row.login_name),
    wait: str(row.wait_info), blocking: num(row.blocking_session_id), blocked: num(row.blocked_session_count),
    status: str(row.status).trim(), tran: num(row.open_tran_count), cpu: num(row.cpu).toLocaleString('en-US'), reads: num(row.reads).toLocaleString('en-US'), writes: num(row.writes).toLocaleString('en-US'),
    db: str(row.database_name), host: str(row.host_name), program: str(row.program_name),
    started: row.start_time ? new Date(row.start_time).toISOString() : '', pct: row.percent_complete ? String(Math.round(row.percent_complete)) : '',
  };
}

// Blocking summary: lead blockers are sessions that block others and are not blocked themselves.
function summarize(rows) {
  const waiting = rows.filter((r) => r.blocking > 0);
  const byId = new Map(rows.map((r) => [r.session, r]));
  const leaders = rows.filter((r) => r.blocked > 0 && !(r.blocking > 0 && byId.has(r.blocking) && byId.get(r.blocking).session !== r.session))
    .map((r) => ({ session: r.session, blocked: r.blocked, login: r.login, program: r.program, host: r.host, status: r.status, tran: r.tran, elapsed: r.elapsed, sql: r.sql }));
  const waits = waiting.map((r) => (r.wait.match(/^\((\d+)ms\)/) || [])[1]).map(Number).filter(Number.isFinite);
  return { blockedSessions: waiting.length, leaders, longestWaitMs: waits.length ? Math.max(...waits) : 0 };
}

function drop(key) {
  const m = monitors.get(key);
  if (!m) return;
  clearTimeout(m.timer);
  monitors.delete(key);
  m.pool.close().catch(() => {});
}

function touch(key, m) {
  m.lastUsed = Date.now();
  clearTimeout(m.timer);
  m.timer = setTimeout(() => drop(key), IDLE_MS);
  if (m.timer.unref) m.timer.unref();
}

async function open(key, conn) {
  let m = monitors.get(key);
  if (m && m.pool.connected) return m;
  if (m) drop(key);
  const pool = newPool({ ...conn, requestTimeout: 5000, appName: MONITOR_APP });
  pool.on('error', () => drop(key));
  await pool.connect();
  let hasWia = false;
  try {
    const r = await pool.request().query("SELECT OBJECT_ID(N'master.dbo.sp_WhoIsActive', N'P') AS id");
    hasWia = !!(r.recordset[0] && r.recordset[0].id);
  } catch { /* fall back to DMVs */ }
  m = { pool, hasWia, busy: null, timer: null, lastUsed: Date.now() };
  monitors.set(key, m);
  return m;
}

async function runOnce(m) {
  let note = '';
  if (m.hasWia) {
    try {
      const rs = (await m.pool.request().query(WIA)).recordset || [];
      return { source: 'sp_WhoIsActive', note, rows: rs.slice(0, MAX_ROWS).map(fromWia) };
    } catch (e) {
      m.hasWia = false; // wrong version or no rights: use the DMV query from now on
      note = `sp_WhoIsActive could not run (${String(e.message).slice(0, 120)}); showing the DMV view instead.`;
    }
  } else {
    note = 'sp_WhoIsActive is not installed in master on this server; showing the same information read from the DMVs.';
  }
  const rs = (await m.pool.request().query(DMV)).recordset || [];
  return { source: 'DMV', note, rows: rs.map(fromDmv) };
}

// One snapshot. Concurrent calls for the same node share the same query.
async function snapshot({ sessionKey, address, host, port, user, password }) {
  const key = `${sessionKey}|${address}`;
  const started = Date.now();
  try {
    const m = await open(key, { host, port, user, password });
    touch(key, m);
    if (!m.busy) m.busy = runOnce(m).finally(() => { m.busy = null; });
    const out = await m.busy;
    const rows = out.rows.map((r) => ({ ...r, ours: r.program === OWN_APP }));
    return { ok: true, at: Date.now(), tookMs: Date.now() - started, source: out.source, note: out.note, rows, summary: summarize(rows) };
  } catch (e) {
    drop(key);
    const msg = String(e && e.message ? e.message : e).split(password).join('***').slice(0, 240);
    return { ok: false, at: Date.now(), source: '', note: '', rows: [], summary: { blockedSessions: 0, leaders: [], longestWaitMs: 0 }, error: /permission|VIEW SERVER STATE/i.test(msg) ? `The SQL login needs VIEW SERVER STATE to see running sessions. ${msg}` : msg };
  }
}

function closeFor(sessionKey) {
  for (const key of [...monitors.keys()]) if (key.startsWith(`${sessionKey}|`)) drop(key);
}

module.exports = { snapshot, closeFor, summarize, cleanSql, fromWia, fromDmv };
