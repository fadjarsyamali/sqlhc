'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createClient, PromError, selector } = require('../../v2/prometheus/client');
const mock = require('./mockprom');

test('ready, instant query and basic auth header', async () => {
  const p = await mock.start({ 'GET /-/ready': () => [200, 'Prometheus Server is Ready.'], 'POST /api/v1/query': () => mock.vector([[{ job: 'w', instance: 'a' }, 1]]) });
  try {
    const c = createClient({ baseUrl: p.url, authType: 'basic', username: 'u', password: 'p' });
    assert.equal((await c.ready()).ready, true);
    const r = await c.query('up');
    assert.equal(r.data.result[0].metric.job, 'w');
    assert.equal(p.calls[1].auth, `Basic ${Buffer.from('u:p').toString('base64')}`);
  } finally { await p.close(); }
});

test('authentication failure is reported as auth, without retry', async () => {
  const p = await mock.start({ 'POST /api/v1/query': () => [401, 'Unauthorized'] });
  try {
    const c = createClient({ baseUrl: p.url, retries: 2 });
    await assert.rejects(c.query('up'), (e) => e instanceof PromError && e.kind === 'auth');
    assert.equal(p.calls.length, 1);
  } finally { await p.close(); }
});

test('timeout', async () => {
  const p = await mock.start({ 'POST /api/v1/query': () => [200, { status: 'success', data: {} }, 500] });
  try {
    const c = createClient({ baseUrl: p.url, timeoutMs: 100, retries: 0 });
    await assert.rejects(c.query('up'), (e) => e.kind === 'timeout');
  } finally { await p.close(); }
});

test('Prometheus unavailable (connection refused)', async () => {
  const c = createClient({ baseUrl: 'http://127.0.0.1:1', retries: 1 });
  await assert.rejects(c.query('up'), (e) => e.kind === 'network');
});

test('malformed answer and rejected query', async () => {
  const p = await mock.start({ 'POST /api/v1/query': (q) => (q.query === 'bad' ? [400, { status: 'error', errorType: 'bad_data', error: 'parse error' }] : [200, '<html>proxy</html>']) });
  try {
    const c = createClient({ baseUrl: p.url, retries: 0 });
    await assert.rejects(c.query('up'), (e) => e.kind === 'malformed');
    await assert.rejects(c.query('bad'), (e) => e.kind === 'query' && /parse error/.test(e.message));
  } finally { await p.close(); }
});

test('retries a 503, then succeeds', async () => {
  let n = 0;
  const p = await mock.start({ 'POST /api/v1/query': () => { n += 1; return n < 2 ? [503, 'busy'] : mock.vector([[{}, 1]]); } });
  try {
    const c = createClient({ baseUrl: p.url, retries: 2 });
    assert.equal((await c.query('up')).data.result.length, 1);
    assert.equal(n, 2);
  } finally { await p.close(); }
});

test('concurrency limit is respected', async () => {
  const p = await mock.start({ 'POST /api/v1/query': () => [...mock.vector([[{}, 1]]), 60] });
  try {
    const c = createClient({ baseUrl: p.url, maxConcurrency: 2 });
    await Promise.all(Array.from({ length: 6 }, () => c.query('up')));
    assert.ok(p.maxActive() <= 2, `max active ${p.maxActive()}`);
  } finally { await p.close(); }
});

test('large answers are refused', async () => {
  const big = 'x'.repeat(5000);
  const p = await mock.start({ 'POST /api/v1/query': () => [200, { status: 'success', data: { resultType: 'vector', result: [{ metric: { big }, value: [1, '1'] }] } }] });
  try {
    const c = createClient({ baseUrl: p.url, maxResponseBytes: 1000, retries: 0 });
    await assert.rejects(c.query('up'), (e) => e.kind === 'too_large');
  } finally { await p.close(); }
});

test('range query widens the step to stay under 11,000 points', async () => {
  const p = await mock.start({ 'POST /api/v1/query_range': () => mock.matrix([]) });
  try {
    const c = createClient({ baseUrl: p.url });
    const r = await c.queryRange('up', 0, 14 * 86400, '15s');
    assert.equal(r.step, Math.ceil((14 * 86400) / 11000));
  } finally { await p.close(); }
});

test('selector escapes label values and rejects bad label names', () => {
  assert.equal(selector({ job: 'a"b', instance: 'c\\d' }), '{job="a\\"b",instance="c\\\\d"}');
  assert.throws(() => selector({ 'bad-name': 'x' }), /Invalid label name/);
});

test('config errors', () => {
  assert.throws(() => createClient({}), (e) => e.kind === 'config');
  assert.throws(() => createClient({ baseUrl: 'ftp://x' }), (e) => e.kind === 'config');
});
