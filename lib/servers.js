'use strict';
// Registry of monitored servers (IP + label). Stored server-side so every browser sees the same list.
// File: data/servers.json (override with SQLHC_SERVERS_FILE). Holds NO passwords.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ApiError } = require('./errors');

const FILE = process.env.SQLHC_SERVERS_FILE || path.join(__dirname, '..', 'data', 'servers.json');
const HOST_RE = /^([A-Za-z0-9][A-Za-z0-9.-]{0,252})(?:,(\d{2,5}))?$/;

function parseHost(value) {
  const m = HOST_RE.exec(String(value || '').trim());
  if (!m) throw new ApiError(400, 'BAD_INPUT', 'Address must be an IP address or host name; port is optional (e.g. 10.10.20.15,1433).');
  const port = m[2] ? Number(m[2]) : 1433;
  if (port < 1 || port > 65535) throw new ApiError(400, 'BAD_INPUT', 'Port must be between 1 and 65535.');
  return { host: m[1], port, address: m[2] ? `${m[1]},${port}` : m[1] };
}

function cleanLabel(value, fallback) {
  const label = String(value || '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 80);
  return label || fallback;
}

function readAll() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(data) ? data.filter((s) => s && typeof s.id === 'string' && HOST_RE.test(String(s.address || ''))) : [];
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new ApiError(500, 'SERVERS_FILE', 'The server list file cannot be read. Check data/servers.json.');
  }
}

let chain = Promise.resolve();
function writeAll(list) {
  const job = chain.then(() => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  });
  chain = job.catch(() => {});
  return job;
}

const list = () => readAll().sort((a, b) => a.label.localeCompare(b.label));
const find = (id) => readAll().find((s) => s.id === id) || null;

async function add({ address, label }) {
  const p = parseHost(address);
  const all = readAll();
  if (all.some((s) => s.address.toLowerCase() === p.address.toLowerCase())) {
    throw new ApiError(409, 'DUPLICATE', 'A server with that IP address is already registered.');
  }
  const item = { id: crypto.randomBytes(6).toString('hex'), address: p.address, label: cleanLabel(label, p.address), addedAt: new Date().toISOString() };
  all.push(item);
  await writeAll(all);
  return item;
}

async function update(id, { address, label }) {
  const all = readAll();
  const item = all.find((s) => s.id === id);
  if (!item) throw new ApiError(404, 'NOT_FOUND', 'Server not found.');
  const p = parseHost(address);
  if (all.some((s) => s.id !== id && s.address.toLowerCase() === p.address.toLowerCase())) {
    throw new ApiError(409, 'DUPLICATE', 'A server with that IP address is already registered.');
  }
  item.address = p.address;
  item.label = cleanLabel(label, p.address);
  await writeAll(all);
  return item;
}

async function remove(id) {
  const all = readAll();
  const next = all.filter((s) => s.id !== id);
  if (next.length === all.length) throw new ApiError(404, 'NOT_FOUND', 'Server not found.');
  await writeAll(next);
}

module.exports = { list, find, add, update, remove, parseHost };
