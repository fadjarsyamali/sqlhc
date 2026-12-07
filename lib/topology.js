'use strict';
// Detects Always On, log shipping and database mirroring on the connected instance and lists the other
// nodes with role and IP address, so the user can choose to health-check every node.
const dns = require('node:dns').promises;
const net = require('node:net');
const { newPool } = require('./sql');

const bare = (n) => String(n || '').trim().replace(/\\.*$/, '').replace(/^tcp:/i, '').replace(/,\d+$/, '');
const named = (n) => /\\/.test(String(n || ''));

async function resolveIp(name) {
  const h = bare(name);
  if (!h) return '';
  if (net.isIP(h)) return h;
  try {
    const r = await Promise.race([dns.lookup(h, { family: 4 }), new Promise((_, rej) => setTimeout(() => rej(new Error('dns timeout')), 3000))]);
    return r.address;
  } catch { return ''; }
}

async function detect({ host, port, user, password, info }) {
  const pool = newPool({ host, port, user, password, requestTimeout: 20000 });
  const found = new Map(); // key (lower bare name) -> node
  const types = new Set();
  const notes = [];
  const selfName = bare(info.serverName || info.machineName || host).toLowerCase();
  const selfKeys = new Set([selfName, String(host).toLowerCase(), bare(info.machineName).toLowerCase()]);
  const add = (name, role, via, extra = {}) => {
    const key = bare(name).toLowerCase();
    if (!key) return;
    const self = selfKeys.has(key);
    const cur = found.get(key) || { name: bare(name), roles: new Set(), via: new Set(), self, named: named(name), endpointHost: '' };
    if (role) cur.roles.add(String(role).toUpperCase());
    cur.via.add(via);
    if (extra.endpointHost && !cur.endpointHost) cur.endpointHost = extra.endpointHost;
    found.set(key, cur);
  };
  try {
    await pool.connect();
    const q = async (text, label) => { try { return (await pool.request().query(text)).recordset; } catch (e) { notes.push(`${label}: ${String(e.message).slice(0, 120)}`); return []; } };

    if (info.hadr) {
      const rs = await q(`SELECT ag.name AS ag, ar.replica_server_name AS replica, ar.endpoint_url AS endpoint, ars.role_desc AS role, ISNULL(ars.is_local,0) AS is_local
        FROM sys.availability_groups ag JOIN sys.availability_replicas ar ON ar.group_id = ag.group_id
        LEFT JOIN sys.dm_hadr_availability_replica_states ars ON ars.replica_id = ar.replica_id`, 'Always On');
      for (const r of rs) {
        types.add('Always On');
        const m = /^tcp:\/\/([^:/]+)/i.exec(r.endpoint || '');
        add(r.replica, r.role || (Number(r.is_local) ? 'UNKNOWN' : 'SECONDARY'), `Always On (${r.ag})`, { endpointHost: m ? m[1] : '' });
      }
    }
    const mir = await q(`SELECT DISTINCT mirroring_role_desc AS role, mirroring_partner_instance AS partner, mirroring_witness_name AS witness
      FROM sys.database_mirroring WHERE mirroring_guid IS NOT NULL`, 'Mirroring');
    for (const r of mir) {
      types.add('Database mirroring');
      const myRole = String(r.role || '').toUpperCase();
      add(info.serverName || host, myRole || 'UNKNOWN', 'Database mirroring');
      if (r.partner) add(r.partner, myRole === 'PRINCIPAL' ? 'MIRROR' : myRole === 'MIRROR' ? 'PRINCIPAL' : 'PARTNER', 'Database mirroring');
      if (r.witness) add(r.witness, 'WITNESS', 'Database mirroring');
    }
    const lsp = await q(`SELECT s.secondary_server AS node FROM msdb.dbo.log_shipping_primary_secondaries s`, 'Log shipping primary');
    if (lsp.length) { types.add('Log shipping'); add(info.serverName || host, 'PRIMARY', 'Log shipping'); }
    for (const r of lsp) add(r.node, 'SECONDARY', 'Log shipping');
    const lss = await q(`SELECT primary_server AS node FROM msdb.dbo.log_shipping_secondary`, 'Log shipping secondary');
    if (lss.length) { types.add('Log shipping'); add(info.serverName || host, 'SECONDARY', 'Log shipping'); }
    for (const r of lss) add(r.node, 'PRIMARY', 'Log shipping');
  } catch (e) {
    notes.push(`connection: ${String(e.message).replace(password, '***').slice(0, 120)}`);
  } finally {
    pool.close().catch(() => {});
  }

  const nodes = [];
  for (const n of found.values()) {
    const connectName = n.endpointHost || n.name;
    const ip = n.self ? (net.isIP(host) ? host : await resolveIp(host)) : await resolveIp(connectName);
    nodes.push({
      name: n.name, address: n.self ? host : (ip || bare(connectName)), ip, role: [...n.roles].filter((x) => x !== 'UNKNOWN').join(' / ') || (n.self ? 'THIS NODE' : 'NODE'),
      via: [...n.via].join(', '), self: n.self, named: n.named,
    });
  }
  if (types.size && !nodes.some((n) => n.self)) {
    nodes.unshift({ name: info.serverName || host, address: host, ip: net.isIP(host) ? host : await resolveIp(host), role: 'THIS NODE', via: [...types].join(', '), self: true, named: false });
  }
  nodes.sort((a, b) => (b.self - a.self) || (/PRIMARY|PRINCIPAL/.test(b.role) - /PRIMARY|PRINCIPAL/.test(a.role)) || a.name.localeCompare(b.name));
  return { types: [...types], nodes, notes };
}

module.exports = { detect, bare };
