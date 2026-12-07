'use strict';
// Earlier SQL Server Instance results, read from data/plans/<address>_<time>/health.json
// (written by server.js after every run), so they can be opened without running a new check.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'data', 'plans');
const ID = /^[A-Za-z0-9._-]{1,120}$/;
const cache = new Map(); // dir -> { mtime, entry }

function read(dir) {
  const file = path.join(ROOT, dir, 'health.json');
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = cache.get(dir);
  if (hit && hit.mtime === st.mtimeMs) return hit.entry;
  let h;
  try { h = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const m = h.meta || {};
  const o = (h.score && h.score.overall) || {};
  const counts = { crit: 0, warn: 0, ok: 0, other: 0 };
  for (const c of h.checks || []) counts[c.status in counts ? c.status : 'other'] += 1;
  const entry = {
    id: dir, runId: m.runId || null, label: m.label || '', name: m.name || h.serverName || '', role: m.role || '',
    address: m.address || h.host || dir.replace(/_\d{12}$/, ''), generatedAt: h.generatedAt || new Date(st.mtimeMs).toISOString(),
    score: o.score == null ? null : o.score, rating: o.label || 'Not rated', level: o.level || 'na', counts,
    confluence: Array.isArray(m.confluence) ? m.confluence.filter((x) => x && /^https?:\/\//.test(String(x.url))) : [],
  };
  cache.set(dir, { mtime: st.mtimeMs, entry });
  return entry;
}

// Runs, newest first. Nodes of one multi-node run share meta.runId; older files are one run per node.
function list() {
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory() && ID.test(d.name)).map((d) => d.name); } catch { return []; }
  const runs = new Map();
  for (const d of dirs) {
    const e = read(d);
    if (!e) continue;
    const key = e.runId || `dir:${d}`;
    if (!runs.has(key)) runs.set(key, { id: key, generatedAt: e.generatedAt, label: e.label, nodes: [] });
    const r = runs.get(key);
    r.nodes.push(e);
    if (e.generatedAt < r.generatedAt) r.generatedAt = e.generatedAt;
    if (!r.label && e.label) r.label = e.label;
  }
  const order = (n) => (/primary|principal/i.test(n.role) ? 0 : 1);
  return [...runs.values()]
    .map((r) => ({ ...r, nodes: r.nodes.sort((a, b) => order(a) - order(b) || a.address.localeCompare(b.address)) }))
    .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt));
}

function get(id) {
  if (!ID.test(String(id))) return null;
  const file = path.join(ROOT, String(id), 'health.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Path of a saved .sqlplan file of one result, or null.
function planFile(id, name) {
  if (!ID.test(String(id)) || !/^[A-Za-z0-9_.-]{1,80}\.sqlplan$/.test(String(name))) return null;
  const file = path.join(ROOT, String(id), String(name));
  return fs.existsSync(file) ? file : null;
}

// Remember the Confluence page a result was published to (one link per target, the latest wins).
function addLink(id, link) {
  if (!ID.test(String(id)) || !link || !/^https?:\/\//.test(String(link.url))) return;
  const file = path.join(ROOT, String(id), 'health.json');
  try {
    const h = JSON.parse(fs.readFileSync(file, 'utf8'));
    const meta = h.meta || {};
    const list = (Array.isArray(meta.confluence) ? meta.confluence : []).filter((x) => x.target !== link.target);
    list.push({ target: String(link.target || ''), title: String(link.title || ''), url: String(link.url), at: new Date().toISOString() });
    h.meta = { ...meta, confluence: list };
    fs.writeFileSync(file, JSON.stringify(h, null, 2), 'utf8');
    cache.delete(String(id));
  } catch { /* the result file is gone or unreadable: nothing to remember */ }
}

module.exports = { list, get, planFile, addLink };
