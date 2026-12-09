'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize, counterRate, daysToExhaustion } = require('../../v2/stats');

const series = (vals, step = 60, t0 = 0) => vals.map((v, i) => [t0 + i * step, String(v)]);

test('min, max, avg, percentiles', () => {
  const s = summarize(series([...Array(100).keys()].map((i) => i + 1)), { start: 0, end: 99 * 60, step: 60 });
  assert.equal(s.min, 1); assert.equal(s.max, 100); assert.equal(s.avg, 50.5);
  assert.ok(Math.abs(s.p95 - 95.05) < 1e-9); assert.ok(Math.abs(s.p99 - 99.01) < 1e-9);
  assert.equal(s.coverage, 1);
});

test('time above threshold, incidents and longest incident', () => {
  const v = [10, 10, 90, 95, 92, 10, 10, 91, 10, 10];
  const s = summarize(series(v), { start: 0, end: 540, step: 60, warn: 80, crit: 94 });
  assert.equal(s.warn.samples, 4); assert.equal(s.warn.seconds, 240); assert.equal(s.warn.incidents, 2);
  assert.equal(s.warn.longestSeconds, 180); assert.equal(s.crit.samples, 1); assert.equal(s.warn.percent, 40);
});

test('average alone does not hide a sustained peak', () => {
  const v = [...Array(90).fill(20), ...Array(40).fill(97)]; // avg ~43, 40 minutes at 97
  const s = summarize(series(v), { start: 0, end: 129 * 60, step: 60, warn: 80, crit: 95 });
  assert.ok(s.avg < 50); assert.equal(s.crit.longestSeconds, 2400);
});

test('gaps lower coverage, nothing is interpolated', () => {
  const pts = series([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]).filter((_, i) => i < 3 || i > 6); // 4 samples missing
  const s = summarize(pts, { start: 0, end: 540, step: 60 });
  assert.equal(s.samples, 6); assert.equal(s.expected, 10); assert.equal(s.coverage, 0.6);
  assert.equal(s.sufficient, false); assert.equal(s.longestGapSeconds, 240);
});

test('no samples: not sufficient, no fake values', () => {
  const s = summarize([], { start: 0, end: 600, step: 60 });
  assert.equal(s.samples, 0); assert.equal(s.sufficient, false); assert.equal(s.avg, undefined);
});

test('lower-is-worse thresholds (free space)', () => {
  const s = summarize(series([30, 20, 9, 8, 25]), { start: 0, end: 240, step: 60, warn: 15, crit: 10, higherIsWorse: false });
  assert.equal(s.warn.samples, 2); assert.equal(s.crit.samples, 2);
});

test('counter rate handles resets', () => {
  // 0 -> 100 -> 200, restart -> 50 -> 150 : increase 100 + 100 + 50 + 100 = 350 over 240 s
  assert.equal(counterRate(series([0, 100, 200, 50, 150])), 350 / 240);
  assert.equal(counterRate(series([5])), null);
});

test('trend and days to exhaustion', () => {
  const s = summarize(series([100, 90, 80, 70, 60], 86400), { start: 0, end: 4 * 86400, step: 86400 });
  assert.ok(Math.abs(s.trendPerDay + 10) < 1e-9);
  assert.equal(daysToExhaustion(60, s.trendPerDay), 6);
  assert.equal(daysToExhaustion(60, 5), null);
});
