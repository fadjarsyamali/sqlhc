'use strict';
// Statistics over Prometheus range samples: [[unixSeconds, "value"], ...] (strings as Prometheus returns them).
// Nothing is interpolated: missing samples are gaps and lower the coverage.

const num = (v) => (v === null || v === undefined ? NaN : Number(v));

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// Runs of consecutive samples meeting test(v); a gap longer than 1.5 steps ends a run.
function runs(points, test, step) {
  const out = []; let cur = null;
  for (const [t, v] of points) {
    const hit = test(v);
    if (hit && cur && t - cur.last <= step * 1.5) { cur.last = t; cur.samples += 1; }
    else if (hit) { cur = { start: t, last: t, samples: 1 }; out.push(cur); }
    else cur = null;
  }
  return out.map((r) => ({ start: r.start, end: r.last + step, seconds: r.samples * step, samples: r.samples }));
}

// Least-squares slope in units per day.
function slopePerDay(points) {
  if (points.length < 3) return null;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p[0], 0) / n, my = points.reduce((a, p) => a + p[1], 0) / n;
  let sxy = 0, sxx = 0;
  for (const [x, y] of points) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; }
  return sxx ? (sxy / sxx) * 86400 : 0;
}

/**
 * summarize(values, { start, end, step, warn, crit, higherIsWorse = true, minCoverage = 0.8 })
 * start/end in unix seconds, step in seconds (the step the range query used).
 */
function summarize(values, { start, end, step, warn = null, crit = null, higherIsWorse = true, minCoverage = 0.8 } = {}) {
  const points = (values || []).map(([t, v]) => [Number(t), num(v)]).filter(([, v]) => Number.isFinite(v)).sort((a, b) => a[0] - b[0]);
  const expected = step > 0 && end > start ? Math.floor((end - start) / step) + 1 : points.length;
  const coverage = expected ? Math.min(1, points.length / expected) : 0;
  // gaps: between range start, samples and range end
  let longestGap = 0;
  const marks = [start, ...points.map((p) => p[0]), end].filter((x) => Number.isFinite(x));
  for (let i = 1; i < marks.length; i += 1) longestGap = Math.max(longestGap, marks[i] - marks[i - 1] - (i === 1 || i === marks.length - 1 ? 0 : step));
  if (!points.length) return { samples: 0, expected, coverage: 0, sufficient: false, longestGapSeconds: end - start, lastSample: null };
  const vals = points.map((p) => p[1]);
  const sorted = [...vals].sort((a, b) => a - b);
  const worse = (th) => (v) => (higherIsWorse ? v >= th : v <= th);
  const band = (th) => {
    if (th == null) return null;
    const r = runs(points, worse(th), step);
    const count = vals.filter(worse(th)).length;
    return { threshold: th, samples: count, percent: (count / vals.length) * 100, seconds: count * step, incidents: r.length,
      longestSeconds: r.reduce((a, x) => Math.max(a, x.seconds), 0), windows: r.sort((a, b) => b.seconds - a.seconds).slice(0, 5) };
  };
  const half = Math.floor(points.length / 2);
  const avgOf = (arr) => (arr.length ? arr.reduce((a, p) => a + p[1], 0) / arr.length : null);
  return {
    samples: points.length, expected, coverage, sufficient: coverage >= minCoverage,
    min: sorted[0], max: sorted[sorted.length - 1], avg: vals.reduce((a, b) => a + b, 0) / vals.length,
    median: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), p99: quantile(sorted, 0.99),
    firstSample: points[0][0], lastSample: points[points.length - 1][0], longestGapSeconds: Math.max(0, longestGap),
    trendPerDay: slopePerDay(points), firstHalfAvg: avgOf(points.slice(0, half)), secondHalfAvg: avgOf(points.slice(half)),
    warn: band(warn), crit: band(crit),
  };
}

// Per-second rate of a monotonic counter from raw samples, with resets handled like Prometheus:
// a drop means the counter restarted, so the new value counts from 0.
function counterRate(values) {
  const pts = (values || []).map(([t, v]) => [Number(t), num(v)]).filter(([, v]) => Number.isFinite(v));
  if (pts.length < 2) return null;
  let inc = 0;
  for (let i = 1; i < pts.length; i += 1) { const d = pts[i][1] - pts[i - 1][1]; inc += d >= 0 ? d : pts[i][1]; }
  return inc / (pts[pts.length - 1][0] - pts[0][0]);
}

// Counter or gauge, decided from the samples: a counter never decreases except at resets (drop to a value
// below the previous one, typically near 0) and grows over the range. Few, flat or random series are gauges.
function looksLikeCounter(values) {
  const v = (values || []).map(([, x]) => num(x)).filter(Number.isFinite);
  if (v.length < 10) return false;
  let ups = 0, downs = 0;
  for (let i = 1; i < v.length; i += 1) { if (v[i] > v[i - 1]) ups += 1; else if (v[i] < v[i - 1]) downs += 1; }
  return ups > 0 && downs <= Math.max(1, Math.floor(v.length / 200));
}

// Per-second rate series from counter samples (reset-aware), one point per interval.
function rateSeries(values) {
  const pts = (values || []).map(([t, x]) => [Number(t), num(x)]).filter(([, x]) => Number.isFinite(x));
  const out = [];
  for (let i = 1; i < pts.length; i += 1) {
    const dt = pts[i][0] - pts[i - 1][0], d = pts[i][1] - pts[i - 1][1];
    if (dt > 0) out.push([pts[i][0], (d >= 0 ? d : pts[i][1]) / dt]);
  }
  return out;
}

// Days until a capacity reaches 0 at the current trend (null when not shrinking).
function daysToExhaustion(freeNow, trendPerDay) {
  if (freeNow == null || trendPerDay == null || trendPerDay >= 0) return null;
  return freeNow / -trendPerDay;
}

module.exports = { summarize, quantile, runs, counterRate, slopePerDay, daysToExhaustion, looksLikeCounter, rateSeries };
