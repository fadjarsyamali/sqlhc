'use strict';
// Required-login precheck for multi-node setups (Always On, log shipping, mirroring).
// Every node must have the monitoring logins. A node without them is not health-checked. The CREATE LOGIN
// script for sql_exporter is taken with sp_help_revlogin from a node that has the login.
const { newPool } = require('./sql');

const REQUIRED = ['sql_exporter', 'sa'];
const SCRIPT_LOGIN = 'sql_exporter';
const REVLOGIN_CMD = `EXEC master.dbo.sp_help_revlogin @login_name = N'${SCRIPT_LOGIN}';`;

const isAuthFailure = (e) => e && (e.code === 'ELOGIN' || /login failed/i.test(String(e.message || '')));
const clean = (e, pw) => String(e && e.message ? e.message : e).split(pw || '\u0000').join('***').slice(0, 200);

// Connects with the first credential of the list that the node accepts (same idea as the first connection).
async function connectAny(host, port, candidates, requestTimeout) {
  let lastAuth = null;
  for (const cand of candidates) {
    const pool = newPool({ host, port, user: cand.user, password: cand.password, requestTimeout });
    try { await pool.connect(); return { pool, cred: cand }; }
    catch (e) {
      pool.close().catch(() => {});
      if (!isAuthFailure(e)) throw Object.assign(new Error(clean(e, cand.password)), { code: 'CONN' });
      lastAuth = e;
    }
  }
  throw Object.assign(new Error(`All SQL users in the credential file were rejected by this node (${candidates.map((c) => c.user).join(', ')}). ${lastAuth ? clean(lastAuth) : ''}`.trim()), { code: 'AUTH_ALL' });
}

// A login is "present" when its name matches (also DOMAIN\name) or, for sa, when principal_id 1 exists (renamed sa).
async function checkNode(host, port, candidates) {
  let conn;
  try { conn = await connectAny(host, port, candidates, 20000); }
  catch (e) { return { present: [], missing: [], error: e.message, cred: null, me: null }; }
  try {
    const who = (await conn.pool.request().query(`SELECT SUSER_NAME() AS me, IS_SRVROLEMEMBER('sysadmin') AS sysadm, HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION') AS vad`)).recordset[0];
    const rs = (await conn.pool.request().query(`SELECT name, principal_id FROM sys.server_principals WHERE type IN ('S','U','G') AND (principal_id = 1 OR ${REQUIRED.map((n) => `name = N'${n}' OR name LIKE N'%\\${n}'`).join(' OR ')})`)).recordset;
    const has = (login) => rs.some((r) => { const n = String(r.name).toLowerCase(); return n === login || n.endsWith('\\' + login) || (login === 'sa' && Number(r.principal_id) === 1); });
    const present = REQUIRED.filter(has);
    const missing = REQUIRED.filter((n) => !present.includes(n));
    // Without sysadmin or VIEW ANY DEFINITION the catalog hides other logins: a "missing" result would be a guess.
    const canSee = Number(who.sysadm) === 1 || Number(who.vad) === 1;
    if (missing.length && !canSee) {
      return { present, missing: [], me: who.me, cred: conn.cred, error: `Cannot verify the logins: ${who.me} has neither sysadmin nor VIEW ANY DEFINITION, so SQL Server hides other logins from it. Grant VIEW ANY DEFINITION to ${who.me} or put a sysadmin login first in credentials.json.` };
    }
    return { present, missing, error: null, me: who.me, cred: conn.cred };
  } catch (e) {
    return { present: [], missing: [], error: clean(e, conn.cred.password), cred: conn.cred, me: null };
  } finally { conn.pool.close().catch(() => {}); }
}

// Runs sp_help_revlogin on one node. The procedure PRINTs the script, so the messages are collected.
async function revlogin(conn) {
  const pool = newPool({ ...conn, requestTimeout: 30000 });
  try {
    await pool.connect();
    const ex = (await pool.request().query(`SELECT OBJECT_ID(N'master.dbo.sp_help_revlogin') AS id`)).recordset[0];
    if (!ex || !ex.id) return { available: false, script: '', error: null };
    const rq = pool.request(); const lines = [];
    rq.on('info', (i) => { if (i && i.message) lines.push(String(i.message)); });
    await rq.query(REVLOGIN_CMD);
    const script = lines.join('\n').trim();
    if (!/CREATE\s+LOGIN/i.test(script)) return { available: true, script: '', error: 'sp_help_revlogin returned no CREATE LOGIN statement for sql_exporter.' };
    return { available: true, script, error: null };
  } catch (e) {
    return { available: true, script: '', error: String(e.message || e).replace(conn.password, '***').slice(0, 200) };
  } finally { pool.close().catch(() => {}); }
}

// nodes: [{ name, address, role, self }]; candidatesFor(address) returns the [{user, password}] list to try.
async function precheck({ nodes, port, candidatesFor, note = () => {} }) {
  const out = []; const warnings = [];
  for (const n of nodes) {
    note(`Checking required logins on ${n.name}`);
    const r = await checkNode(n.address, port, candidatesFor(n.address));
    out.push({ name: n.name, address: n.address, role: n.role, self: !!n.self, ...r, blocked: !r.error && r.missing.length > 0 });
  }
  const needScript = out.some((r) => r.blocked && r.missing.includes(SCRIPT_LOGIN));
  let script = ''; let scriptFrom = '';
  if (needScript) {
    const sources = out.filter((r) => !r.error && r.cred && r.present.includes(SCRIPT_LOGIN)).sort((a, b) => b.self - a.self);
    if (!sources.length) warnings.push(`Login ${SCRIPT_LOGIN} does not exist on any reachable node, so no CREATE LOGIN script could be taken. Create it manually first.`);
    for (const s of sources) {
      note(`Running sp_help_revlogin on ${s.name}`);
      const rv = await revlogin({ host: s.address, port, user: s.cred.user, password: s.cred.password });
      if (!rv.available) { warnings.push(`sp_help_revlogin was not found in master on ${s.name}. Install it (Microsoft KB 918992) on that node, then run: ${REVLOGIN_CMD}`); continue; }
      if (rv.error) { warnings.push(`sp_help_revlogin on ${s.name} failed: ${rv.error}`); continue; }
      script = rv.script; scriptFrom = s.name; break;
    }
  }
  const byAddress = new Map(out.map((r) => [r.address, r]));
  return { required: REQUIRED, nodes: out, byAddress, script, scriptFrom, warnings, anyBlocked: out.some((r) => r.blocked) };
}

// Message shown for a node that cannot be health-checked.
function blockedText(r) {
  return `Required login ${r.missing.join(' and ')} not found on this instance (checked as ${r.me || 'the credential file login'}), so this server cannot be health-checked. Create the login(s) on ${r.name}, then run the health check again.`;
}

// The report check shown on every node that was checked. The script with the password hash is kept in
// scriptSecret: the application shows it, the Word and Confluence reports and the saved health.json do not.
function buildCheck(pc) {
  const rows = pc.nodes.map((r) => [r.name, r.address, r.role || '-', r.error ? 'Not reachable' : r.present.includes('sql_exporter') ? 'Present' : 'MISSING', r.error ? '-' : r.present.includes('sa') ? 'Present' : 'MISSING', r.error ? 'Connection error' : r.blocked ? 'Not checked (login missing)' : 'Checked']);
  const blocked = pc.nodes.filter((r) => r.blocked);
  const status = blocked.length || pc.warnings.length ? 'warn' : pc.nodes.some((r) => r.error) ? 'info' : 'ok';
  let summary;
  if (blocked.length) summary = `Required login missing on ${blocked.map((r) => `${r.name} (${r.missing.join(', ')})`).join('; ')}. ${blocked.length === 1 ? 'That node was' : 'Those nodes were'} not health-checked.`;
  else summary = `Logins ${REQUIRED.join(' and ')} exist on all ${pc.nodes.length} node${pc.nodes.length === 1 ? '' : 's'} checked.`;
  if (pc.warnings.length) summary += ` Warning: ${pc.warnings.join(' ')}`;
  const c = {
    id: 'logins', group: 'High Availability', title: 'Required logins on all nodes (sql_exporter, sa)', status, summary,
    basis: 'Checked in sys.server_principals on every node found by the Always On, log shipping or mirroring detection. A node without these logins is not health-checked. The CREATE LOGIN script of sql_exporter comes from sp_help_revlogin on a node that has the login.',
    table: { columns: ['Node', 'Address', 'Role', 'sql_exporter', 'sa', 'Health check'], rows, total: rows.length },
  };
  if (status === 'warn') {
    c.advice = `Create the missing login on the nodes listed. Run sp_help_revlogin on a node that has it, then execute the generated CREATE LOGIN script on the missing node, and run the health check again. The generated script contains a password hash, so the application shows it but this report does not.`;
    c.script = `-- on a node that has the login:\n${REVLOGIN_CMD}`;
    if (pc.script) c.scriptSecret = `-- Source node: ${pc.scriptFrom}. Run on: ${blocked.map((r) => r.name).join(', ') || 'the missing nodes'}\n${pc.script}`;
  }
  return c;
}

module.exports = { precheck, buildCheck, blockedText, REQUIRED };
