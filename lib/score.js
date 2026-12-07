'use strict';
// Health score on a 0-100 scale, shared by the UI and the Word and Confluence reports.
//
// Every judged check (OK, warning or critical; info and not-checked items are ignored) has the
// same weight and is worth at most 100 points:
//   - a check without a per-database breakdown: OK = 100, warning = 50, critical = 0;
//   - a check that judges each database (backups, CHECKDB, database properties, auto growth,
//     VLF count, Query Store) carries ratio = { ok, total }: the databases that pass earn 100
//     points each and the failing ones earn the points of the check status (warning 50,
//     critical 0), so points = 100 x ok/total + POINTS[status] x (total - ok)/total.
//     Example: 10 of 10 databases without a recent CHECKDB (critical) = 0 points; 5 of them fixed = 50.
// The score is the average of these points. Caps keep a serious finding from hiding behind
// many good checks, and they move with the share of databases already fixed:
//   - critical: cap 69 for a check without a breakdown, 45 + 24 x ok/total for a per-database check;
//   - warning:  cap 89 for a check without a breakdown, 70 + 19 x ok/total for a per-database check.
// The lowest cap of all failing checks applies.

const POINTS = { ok: 100, warn: 50, crit: 0 };
const CAP = { crit: { min: 45, max: 69 }, warn: { min: 70, max: 89 } };

function label(score) {
  if (score >= 90) return { label: 'Excellent', level: 'ok' };
  if (score >= 75) return { label: 'Good', level: 'ok' };
  if (score >= 50) return { label: 'Fair', level: 'warn' };
  return { label: 'Poor', level: 'crit' };
}

const round1 = (v) => Math.round(v * 10) / 10;

// A check (or a bare status string) -> { status, ok, total, share, points, cap }
function itemOf(c) {
  const o = typeof c === 'string' ? { status: c } : (c || {});
  const status = o.status;
  const r = o.ratio;
  const hasRatio = r && Number(r.total) > 0 && Number(r.ok) >= 0 && status !== 'ok';
  const total = hasRatio ? Number(r.total) : null;
  const ok = hasRatio ? Math.min(Number(r.ok), total) : null;
  const share = hasRatio ? ok / total : null; // part of the databases that pass
  const points = !(status in POINTS) ? null
    : hasRatio ? POINTS.ok * share + POINTS[status] * (1 - share)
      : POINTS[status];
  let cap = null;
  if (CAP[status]) cap = hasRatio ? CAP[status].min + (CAP[status].max - CAP[status].min) * share : CAP[status].max;
  return {
    id: o.id, title: o.title, group: o.group, status, unit: hasRatio ? (r.unit || 'databases') : null,
    ok, total: hasRatio ? total : (r && Number(r.total) > 0 ? Number(r.total) : null),
    points: points == null ? null : round1(points), max: points == null ? null : 100, cap: cap == null ? null : round1(cap),
  };
}

// statuses: [status] or [{ id, title, group, status, ratio? }]
function score(statuses) {
  const items = (statuses || []).map(itemOf);
  const judged = items.filter((i) => i.points != null);
  const counts = { ok: 0, warn: 0, crit: 0 };
  judged.forEach((i) => { counts[i.status] += 1; });
  if (!judged.length) return { score: null, label: 'Not rated', level: 'na', counts, judged: 0, average: null, cap: null, detail: [] };
  const average = judged.reduce((a, i) => a + i.points, 0) / judged.length;
  const capping = judged.filter((i) => i.cap != null).sort((a, b) => a.cap - b.cap)[0] || null;
  let v = capping ? Math.min(average, capping.cap) : average;
  v = Math.round(v);
  return {
    score: v, ...label(v), counts, judged: judged.length,
    average: round1(average),
    cap: capping && capping.cap < average ? { value: capping.cap, by: capping.title || capping.id || '', status: capping.status } : null,
    detail: judged.map(({ id, title, group, status, unit, ok, total, points, max, cap }) => ({ id, title, group, status, unit, ok, total, points, max, cap })),
  };
}

// checks: [{ group, status, ratio? }] -> { overall, groups: [{ group, ...score }] } (groups in encounter order)
function summarize(checks) {
  const by = new Map();
  for (const c of checks) { if (!by.has(c.group)) by.set(c.group, []); by.get(c.group).push(c); }
  return {
    overall: score(checks),
    groups: [...by].map(([group, list]) => { const { detail, ...g } = score(list); return { group, ...g }; }),
  };
}

const NOTE = 'Score: every OK check counts 100, warning 50 and critical 0. Checks that judge each database count in proportion: the databases that pass earn 100, the failing ones the points of the check status (so fixing 5 of 10 databases without a recent CHECKDB moves that check from 0 to 50). The score is the average. A critical finding caps the score at 69 (per-database check: 45 to 69 by the share of databases fixed) and a warning at 89 (70 to 89). Info and not-checked items are not rated.';

module.exports = { score, summarize, label, NOTE, POINTS, CAP };
