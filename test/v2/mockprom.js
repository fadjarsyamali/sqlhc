'use strict';
// Minimal mocked Prometheus HTTP API for tests. handlers: { 'GET /-/ready': (req, body, url) => [status, json|string, delayMs?] }
const http = require('node:http');

function start(handlers) {
  const calls = []; let active = 0; let maxActive = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const key = `${req.method} ${url.pathname}`;
      const params = req.method === 'POST' ? Object.fromEntries(new URLSearchParams(body)) : Object.fromEntries(url.searchParams);
      calls.push({ key, params, auth: req.headers.authorization || null });
      const h = handlers[key] || handlers[`* ${url.pathname}`];
      active += 1; maxActive = Math.max(maxActive, active);
      const [status, payload, delay = 0] = h ? h(params, req) : [404, { status: 'error', error: 'not found' }];
      await new Promise((r) => setTimeout(r, delay));
      active -= 1;
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': typeof payload === 'string' ? 'text/plain' : 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, calls, maxActive: () => maxActive,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  })));
}

const ok = (data) => [200, { status: 'success', data }];
const vector = (rows) => ok({ resultType: 'vector', result: rows.map(([metric, v, t = 1700000000]) => ({ metric, value: [t, String(v)] })) });
const matrix = (rows) => ok({ resultType: 'matrix', result: rows.map(([metric, values]) => ({ metric, values: values.map(([t, v]) => [t, String(v)]) })) });

module.exports = { start, ok, vector, matrix };
