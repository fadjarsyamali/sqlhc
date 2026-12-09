'use strict';
// SQLHC V2 configuration: defaults < config/v2.json < environment variables. Secrets stay server-side.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILE = process.env.SQLHC_V2_CONFIG || path.join(ROOT, 'config', 'v2.json');

const DEFAULTS = {
  prometheus: {
    enabled: false, baseUrl: '', timeoutMs: 30000, retentionDays: 14, queryStep: '60s', tlsVerify: true,
    authType: 'none', username: '', password: '', bearerToken: '', caCertPath: '',
    maxConcurrency: 4, retries: 2, maxResponseBytes: 50 * 1024 * 1024, staleAfterSeconds: 300,
    // job names per exporter; empty = detect by job name (contains "windows" / "sql" or "mssql")
    jobs: { windows: [], sql: [] },
  },
  timezone: 'Asia/Jakarta',
  businessHours: null, // e.g. { days: [1,2,3,4,5], start: '08:00', end: '17:00' }
  weightsFile: path.join(__dirname, 'defaults', 'weights.json'),
};

const ENV = {
  PROMETHEUS_ENABLED: ['enabled', (v) => /^(1|true|yes)$/i.test(v)],
  PROMETHEUS_BASE_URL: ['baseUrl', String],
  PROMETHEUS_TIMEOUT_MS: ['timeoutMs', Number],
  PROMETHEUS_RETENTION_DAYS: ['retentionDays', Number],
  PROMETHEUS_QUERY_STEP: ['queryStep', String],
  PROMETHEUS_TLS_VERIFY: ['tlsVerify', (v) => !/^(0|false|no)$/i.test(v)],
  PROMETHEUS_AUTH_TYPE: ['authType', String],
  PROMETHEUS_USERNAME: ['username', String],
  PROMETHEUS_PASSWORD: ['password', String],
  PROMETHEUS_BEARER_TOKEN: ['bearerToken', String],
  PROMETHEUS_CA_CERT_PATH: ['caCertPath', String],
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`${path.basename(file)} cannot be read: ${e.message}`);
  }
}

function load(env = process.env, file = FILE) {
  const f = readJson(file);
  const cfg = { ...DEFAULTS, ...f, prometheus: { ...DEFAULTS.prometheus, ...(f.prometheus || {}) } };
  cfg.prometheus.jobs = { ...DEFAULTS.prometheus.jobs, ...((f.prometheus && f.prometheus.jobs) || {}) };
  for (const [k, [key, conv]] of Object.entries(ENV)) if (env[k] !== undefined && env[k] !== '') cfg.prometheus[key] = conv(env[k]);
  if (!['none', 'basic', 'bearer'].includes(cfg.prometheus.authType)) throw new Error(`PROMETHEUS_AUTH_TYPE must be none, basic or bearer (got "${cfg.prometheus.authType}").`);
  // Several Prometheus servers, each watching different servers: "prometheusSources": [ { id, name, baseUrl, ... } ].
  // Without it the single "prometheus" block is source "default".
  if (Array.isArray(f.prometheusSources) && f.prometheusSources.length) {
    const ids = new Set();
    cfg.sources = f.prometheusSources.map((x, i) => {
      const src = { ...DEFAULTS.prometheus, enabled: true, ...x, jobs: { ...DEFAULTS.prometheus.jobs, ...(x.jobs || {}) } };
      src.id = String(x.id || `p${i + 1}`);
      src.name = String(x.name || src.id);
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(src.id)) throw new Error(`prometheusSources[${i}].id "${src.id}" may only use letters, digits, - and _ (max 32).`);
      if (ids.has(src.id)) throw new Error(`prometheusSources id "${src.id}" is used twice.`);
      ids.add(src.id);
      if (!['none', 'basic', 'bearer'].includes(src.authType)) throw new Error(`${src.name}: authType must be none, basic or bearer.`);
      return src;
    });
    cfg.prometheus = cfg.sources.find((x) => x.enabled) || cfg.sources[0];
  } else {
    cfg.sources = [{ ...cfg.prometheus, id: 'default', name: cfg.prometheus.name || 'Prometheus' }];
    cfg.prometheus = cfg.sources[0];
  }
  return cfg;
}

// Settings that are safe to show in the UI and reports (no credentials).
function publicView(cfg) {
  const p = cfg.prometheus;
  let host = '';
  try { host = p.baseUrl ? new URL(p.baseUrl).origin : ''; } catch { host = '(invalid URL)'; }
  const origin = (u) => { try { return u ? new URL(u).origin : ''; } catch { return '(invalid URL)'; } };
  return { enabled: !!p.enabled, url: host, authType: p.authType, tlsVerify: !!p.tlsVerify, timeoutMs: p.timeoutMs, retentionDays: p.retentionDays,
    queryStep: p.queryStep, maxConcurrency: p.maxConcurrency, jobs: p.jobs, timezone: cfg.timezone, businessHours: cfg.businessHours,
    sources: (cfg.sources || []).map((x) => ({ id: x.id, name: x.name, enabled: !!x.enabled, url: origin(x.baseUrl), authType: x.authType, retentionDays: x.retentionDays })) };
}

// Weight definitions: every category's parameter weights and the category weights must total exactly 100.
// Wrong definitions are reported, never normalised.
function validateWeights(w) {
  const errors = [];
  const cats = Object.entries((w && w.categories) || {});
  if (!cats.length) errors.push('No categories defined.');
  const top = cats.reduce((a, [, c]) => a + Number(c.weight || 0), 0);
  if (Math.abs(top - 100) > 1e-9) errors.push(`Category weights total ${top}, not 100.`);
  const categories = cats.map(([id, c]) => {
    const params = Object.entries(c.parameters || {});
    const sum = params.reduce((a, [, p]) => a + Number(p[1] || 0), 0);
    if (Math.abs(sum - 100) > 1e-9) errors.push(`${c.name || id}: parameter weights total ${sum}, not 100.`);
    for (const [pid, p] of params) if (!(Number(p[1]) > 0)) errors.push(`${c.name || id} / ${pid}: weight must be above 0.`);
    return { id, name: c.name || id, weight: Number(c.weight), parameters: params.length, parameterTotal: sum };
  });
  const parameters = categories.reduce((a, c) => a + c.parameters, 0);
  return { ok: errors.length === 0, errors, categories, parameters, categoryTotal: top };
}

function loadWeights(cfg) {
  const w = readJson(cfg.weightsFile);
  return { weights: w, validation: validateWeights(w) };
}

module.exports = { load, publicView, validateWeights, loadWeights, DEFAULTS };
