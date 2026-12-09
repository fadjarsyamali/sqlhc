'use strict';
// Immutable V2 assessment snapshots: data/v2/assessments/<id>.json, written once (flag wx), never changed.
const fs = require('node:fs');
const path = require('node:path');

const DIR = process.env.SQLHC_V2_DATA || path.join(__dirname, '..', 'data', 'v2', 'assessments');
const ID = /^[0-9.]{7,15}_[0-9]{8}T[0-9]{4}_[0-9a-f]{6}$/;

function save(snap) {
  if (!ID.test(snap.id)) throw new Error('Invalid assessment id.');
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(path.join(DIR, `${snap.id}.json`), JSON.stringify(snap), { flag: 'wx' });
  return snap.id;
}
function get(id) {
  if (!ID.test(String(id))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`), 'utf8')); } catch { return null; }
}
function list() {
  let files = [];
  try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch { return []; }
  return files.map((f) => {
    const s = get(f.slice(0, -5));
    return s && { id: s.id, createdAt: s.createdAt, target: s.target, period: s.period.id, score: s.result.rawScore, grade: s.result.finalGrade, coverage: s.result.coverage, sqlChecks: s.sources.sqlConnection.status };
  }).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
module.exports = { save, get, list, DIR };
