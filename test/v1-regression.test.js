'use strict';
// V1 smoke regression: the server starts and the V1 pages and APIs answer as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 3197;
test('V1 still served at / (selector), /sqlhc/v1 and its APIs', async (t) => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' }, stdio: 'ignore' });
  t.after(() => srv.kill());
  const base = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 50; i += 1) { try { await fetch(`${base}/api/config`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const get = async (u) => { const r = await fetch(base + u); return { status: r.status, type: r.headers.get('content-type') || '', text: await r.text() }; };
  const landing = await get('/');
  assert.equal(landing.status, 200); assert.match(landing.text, /SQLHC V1/); assert.match(landing.text, /SQLHC V2/);
  const v1 = await get('/sqlhc/v1');
  assert.equal(v1.status, 200); assert.match(v1.text, /START HEALTH CHECK/); assert.match(v1.text, /\/app\.js\?v=/);
  for (const u of ['/app.js', '/vendor/chart.umd.js', '/assets/bri-logo.png', '/sqlhc/assets/bri-logo.png', '/index.html']) assert.equal((await get(u)).status, 200, u);
  for (const u of ['/api/config', '/api/servers', '/api/history', '/api/confluence/targets']) assert.equal((await get(u)).status, 200, u);
  // session-protected V1 APIs still refuse without a session, as before
  assert.equal((await get('/api/sql/checks')).status, 401);
  assert.equal((await get('/api/v1-does-not-exist')).status, 404);
  const v2 = await get('/api/v2/health');
  assert.equal(v2.status, 200);
});
