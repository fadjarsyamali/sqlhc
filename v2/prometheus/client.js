'use strict';
// Prometheus HTTP API client: readiness, instant and range queries, label values, series.
// Server-side only. Handles auth (none/basic/bearer), TLS options, timeout, bounded retries,
// a concurrency limit and a response-size limit. Never logs credentials or query payloads.
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');

class PromError extends Error {
  // kind: config | network | timeout | auth | http | malformed | too_large | query
  constructor(kind, message, status) { super(message); this.kind = kind; this.status = status || null; }
}

const DURATION = /^(\d+)(ms|s|m|h|d)$/;
function seconds(step) {
  if (typeof step === 'number') return step;
  const m = DURATION.exec(String(step).trim());
  if (!m) throw new PromError('config', `Invalid step "${step}" (use for example 30s, 1m, 5m).`);
  return Number(m[1]) * { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}

function limiter(max) {
  let active = 0; const queue = [];
  const next = () => { if (active >= max || !queue.length) return; active += 1; const { fn, res, rej } = queue.shift(); fn().then(res, rej).finally(() => { active -= 1; next(); }); };
  const run = (fn) => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
  run.stats = () => ({ active, queued: queue.length });
  return run;
}

function createClient(opts) {
  const o = { timeoutMs: 30000, retries: 2, maxConcurrency: 4, maxResponseBytes: 50 * 1024 * 1024, tlsVerify: true, authType: 'none', ...opts };
  if (!o.baseUrl) throw new PromError('config', 'Prometheus base URL is not configured.');
  let base;
  try { base = new URL(o.baseUrl.endsWith('/') ? o.baseUrl : `${o.baseUrl}/`); } catch { throw new PromError('config', 'Prometheus base URL is not a valid URL.'); }
  if (!/^https?:$/.test(base.protocol)) throw new PromError('config', 'Prometheus base URL must start with http:// or https://.');
  const lib = base.protocol === 'https:' ? https : http;
  const ca = o.caCertPath ? fs.readFileSync(o.caCertPath) : undefined;
  const headers = { Accept: 'application/json' };
  if (o.authType === 'basic') headers.Authorization = `Basic ${Buffer.from(`${o.username || ''}:${o.password || ''}`).toString('base64')}`;
  if (o.authType === 'bearer') headers.Authorization = `Bearer ${o.bearerToken || ''}`;
  const run = limiter(Math.max(1, Number(o.maxConcurrency) || 1));

  function once(method, pathname, params) {
    return new Promise((resolve0, reject0) => {
      let done = false;
      const resolve = (v) => { if (!done) { done = true; resolve0(v); } };
      const reject = (e) => { if (!done) { done = true; reject0(e); } };
      const url = new URL(pathname.replace(/^\//, ''), base);
      const body = params && method === 'POST' ? new URLSearchParams(params).toString() : null;
      if (params && method === 'GET') for (const [k, v] of Object.entries(params)) (Array.isArray(v) ? v : [v]).forEach((x) => url.searchParams.append(k, x));
      const req = lib.request(url, {
        method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}) },
        ...(base.protocol === 'https:' ? { rejectUnauthorized: o.tlsVerify !== false, ca } : {}),
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > o.maxResponseBytes) {
            reject(new PromError('too_large', `Prometheus answer is larger than ${Math.max(1, Math.round(o.maxResponseBytes / 1048576))} MB; narrow the query or the time range.`));
            res.destroy(); req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => reject(e instanceof PromError ? e : new PromError('network', `Connection to Prometheus broke (${e.code || e.message}).`)));
      });
      req.setTimeout(o.timeoutMs, () => req.destroy(new PromError('timeout', `Prometheus did not answer within ${Math.round(o.timeoutMs / 1000)} seconds.`)));
      req.on('error', (e) => reject(e instanceof PromError ? e : new PromError('network', `Cannot reach Prometheus (${e.code || e.message}).`)));
      if (body) req.write(body);
      req.end();
    });
  }

  async function request(method, pathname, params, { raw = false } = {}) {
    return run(async () => {
      let last;
      for (let attempt = 0; attempt <= o.retries; attempt += 1) {
        try {
          const r = await once(method, pathname, params);
          if (r.status === 401 || r.status === 403) throw new PromError('auth', `Prometheus refused the credentials (HTTP ${r.status}).`, r.status);
          if (r.status === 429 || r.status >= 500) { last = new PromError('http', `Prometheus answered HTTP ${r.status}.`, r.status); }
          else if (raw) return r;
          else {
            let j;
            try { j = JSON.parse(r.text); } catch { throw new PromError('malformed', `Prometheus answer is not JSON (HTTP ${r.status}).`, r.status); }
            if (r.status === 400 || r.status === 422 || j.status === 'error') throw new PromError('query', `Prometheus rejected the query: ${j.errorType || ''} ${j.error || ''}`.trim(), r.status);
            if (r.status !== 200 || j.status !== 'success' || !('data' in j)) throw new PromError('malformed', `Unexpected Prometheus answer (HTTP ${r.status}).`, r.status);
            return { data: j.data, warnings: j.warnings || [] };
          }
        } catch (e) {
          if (!(e instanceof PromError) || !['network', 'timeout'].includes(e.kind)) throw e;
          last = e;
        }
        if (attempt < o.retries) await new Promise((res) => setTimeout(res, 300 * 2 ** attempt));
      }
      throw last;
    });
  }

  const unix = (t) => (t instanceof Date ? t.getTime() / 1000 : typeof t === 'number' ? t : Date.parse(t) / 1000);
  // Prometheus refuses more than 11,000 points per series: widen the step when the range needs it.
  const fitStep = (start, end, step) => Math.max(seconds(step), Math.ceil((unix(end) - unix(start)) / 11000));

  return {
    options: { baseUrl: base.origin, authType: o.authType },
    async ready() {
      const r = await request('GET', '/-/ready', null, { raw: true });
      return { ready: r.status === 200, status: r.status };
    },
    async buildInfo() {
      try { return (await request('GET', '/api/v1/status/buildinfo')).data; } catch (e) { if (e.kind === 'query' || e.status === 404) return null; throw e; }
    },
    async query(expr, time) { return request('POST', '/api/v1/query', { query: expr, ...(time ? { time: String(unix(time)) } : {}) }); },
    async queryRange(expr, start, end, step) {
      const s = fitStep(start, end, step);
      const r = await request('POST', '/api/v1/query_range', { query: expr, start: String(unix(start)), end: String(unix(end)), step: String(s) });
      return { ...r, step: s };
    },
    async labelValues(label, match) { return (await request('GET', `/api/v1/label/${encodeURIComponent(label)}/values`, match ? { 'match[]': match } : null)).data; },
    async series(match, start, end) {
      try { return (await request('GET', '/api/v1/series', { 'match[]': match, ...(start ? { start: String(unix(start)) } : {}), ...(end ? { end: String(unix(end)) } : {}) })).data; } catch (e) {
        if (e.status === 404) return null; // not supported: caller falls back
        throw e;
      }
    },
    stats: () => run.stats(),
  };
}

// Label values must never break out of a PromQL selector.
const escapeLabel = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const selector = (labels) => `{${Object.entries(labels).filter(([, v]) => v != null && v !== '').map(([k, v]) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) throw new PromError('config', `Invalid label name "${k}".`);
  return `${k}="${escapeLabel(v)}"`;
}).join(',')}}`;

module.exports = { createClient, PromError, seconds, selector, escapeLabel };
