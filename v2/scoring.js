'use strict';
// SQLHC V2 scoring (separate from V1 lib/score.js).
const STATUS = {
  PASS: 100, WARNING: 50, CRITICAL: 0,
  // excluded from the denominator, shown separately
  NOT_APPLICABLE: null, NOT_AVAILABLE: null, INSUFFICIENT_DATA: null, COLLECTION_ERROR: null,
};
const GAP = new Set(['NOT_AVAILABLE', 'INSUFFICIENT_DATA', 'COLLECTION_ERROR']);
const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

function gradeOf(score, grades) {
  if (score == null) return null;
  const g = [...grades].sort((a, b) => b.min - a.min).find((x) => score >= x.min);
  return g ? { grade: g.grade, label: g.label } : null;
}
const rank = (grades) => Object.fromEntries([...grades].sort((a, b) => b.min - a.min).map((g, i) => [g.grade, i]));

/**
 * score(results, weights)
 * results: [{ category, parameter, status, flags?: [], ... }] (one per parameter; missing parameters count as NOT_AVAILABLE)
 * weights: v2/defaults/weights.json shape (validated beforehand)
 */
function score(results, weights) {
  const byKey = new Map(results.map((r) => [`${r.category}/${r.parameter}`, r]));
  const categories = Object.entries(weights.categories).map(([cid, c]) => {
    const params = Object.entries(c.parameters).map(([pid, [name, w]]) => {
      const r = byKey.get(`${cid}/${pid}`) || { status: 'NOT_AVAILABLE', evidence: 'No Prometheus metric on this server and no SQL check result for this parameter.' };
      if (!(r.status in STATUS)) throw new Error(`Unknown status "${r.status}" for ${cid}/${pid}.`);
      return { id: pid, name, weight: w, status: r.status, points: STATUS[r.status], result: r };
    });
    const scored = params.filter((p) => p.points != null);
    const wSum = scored.reduce((a, p) => a + p.weight, 0);
    const value = wSum ? scored.reduce((a, p) => a + p.weight * p.points, 0) / wSum : null;
    const count = (s) => params.filter((p) => p.status === s).length;
    return {
      id: cid, name: c.name, weight: c.weight, score: round2(value), parameters: params,
      applicable: scored.length, total: params.length,
      counts: { pass: count('PASS'), warning: count('WARNING'), critical: count('CRITICAL'), notApplicable: count('NOT_APPLICABLE'),
        notAvailable: count('NOT_AVAILABLE'), insufficient: count('INSUFFICIENT_DATA'), errors: count('COLLECTION_ERROR') },
      coverage: params.length ? params.filter((p) => !GAP.has(p.status)).length / params.length : 0,
      allNotApplicable: params.every((p) => p.status === 'NOT_APPLICABLE'),
    };
  });
  // Categories without any scored parameter: their weight is spread over the others, and that is disclosed.
  const used = categories.filter((c) => c.score != null);
  const usedW = used.reduce((a, c) => a + c.weight, 0);
  const adjustments = categories.filter((c) => c.score == null).map((c) => ({
    category: c.id, name: c.name, weight: c.weight,
    reason: c.allNotApplicable ? 'not applicable' : 'no scorable data (not available, insufficient data or collection errors)',
  }));
  const raw = usedW ? used.reduce((a, c) => a + c.score * (c.weight / usedW), 0) : null;
  const rawGrade = gradeOf(raw, weights.grades);
  // Critical overrides: cap the grade, keep the raw score and grade visible.
  const R = rank(weights.grades);
  const triggered = [];
  for (const o of weights.overrides || []) {
    for (const c of categories) for (const p of c.parameters) {
      if ((p.result.flags || []).includes(o.flag)) triggered.push({ rule: o.id, description: o.description, maxGrade: o.maxGrade, category: c.id, parameter: p.id, evidence: p.result.evidence || '' });
    }
  }
  let finalGrade = rawGrade;
  for (const t of triggered) {
    if (finalGrade && R[t.maxGrade] > R[finalGrade.grade]) {
      const g = weights.grades.find((x) => x.grade === t.maxGrade);
      finalGrade = { grade: g.grade, label: g.label };
    }
  }
  const all = categories.flatMap((c) => c.parameters);
  const tally = (s) => all.filter((p) => p.status === s).length;
  return {
    rawScore: round2(raw), rawGrade, finalGrade, overrides: triggered, adjustments, categories,
    counts: { parameters: all.length, applicable: all.filter((p) => p.points != null).length, pass: tally('PASS'), warning: tally('WARNING'), critical: tally('CRITICAL'),
      notApplicable: tally('NOT_APPLICABLE'), notAvailable: tally('NOT_AVAILABLE'), insufficient: tally('INSUFFICIENT_DATA'), errors: tally('COLLECTION_ERROR') },
    coverage: all.length ? all.filter((p) => !GAP.has(p.status)).length / all.length : 0,
  };
}

// Historical check status from summarize(): never PASS without enough data. A threshold counts as breached when
// at least minPercent of the samples are beyond it, or one continuous period lasts minIncidentSeconds or longer,
// so one short spike does not fail a check and a healthy average cannot hide sustained pressure.
function statusFromStats(s, { minPercent = 5, minIncidentSeconds = 1800 } = {}) {
  if (!s || !s.samples) return 'NOT_AVAILABLE';
  if (!s.sufficient) return 'INSUFFICIENT_DATA';
  const hit = (b) => !!b && (b.percent >= minPercent || b.longestSeconds >= minIncidentSeconds);
  if (hit(s.crit)) return 'CRITICAL';
  if (hit(s.warn)) return 'WARNING';
  return 'PASS';
}

module.exports = { score, gradeOf, statusFromStats, STATUS };
