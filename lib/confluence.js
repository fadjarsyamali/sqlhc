
'use strict';

const fs = require('node:fs');
const { buildSqlModel } = require('./reportmodel');
const path = require('node:path');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');

// ============================================================
// CONFIGURATION
// ============================================================

const CONFIG_FILE = path.join(__dirname, '..', 'config', 'confluence.json');

let BASE_URL = '';
let SPACE_KEY = '';
let PAT = '';
let USERNAME = '';
let PASSWORD = '';
let PARENT_ID = '';
let CA = null;
let TYPE = 'datacenter';      // 'datacenter' (Bearer PAT / user+password) or 'cloud' (email + API token)
let PARENT_MODE = 'hierarchy'; // 'hierarchy' (space homepage > ... > Health Check Qn Tahun yyyy) or 'parentId'
let TARGET_NAME = '';

// ---- Publish targets ----
// config\\confluence.json is either one target (the original format: baseUrl, spaceKey, pat, ...) or
// { "targets": [ { "name": "BRI", ... }, { "name": "Pribadi", "type": "cloud", ... } ], "reviewer": ..., "acknowledger": ... }.
// The module works on one target at a time: withTarget(name, fn) selects it for everything fn does.
let CURRENT = null; // name of the selected target (null = the first one)

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw Object.assign(
      new Error(`config\\confluence.json is not valid JSON: ${e.message}`),
      { code: 'NOT_CONFIGURED' }
    );
  }
}

function targetsOf(f) {
  if (Array.isArray(f.targets) && f.targets.length) {
    return f.targets.map((t, i) => ({ ...t, name: String((t && t.name) || `Target ${i + 1}`).trim() }));
  }
  return [{ ...f, name: String(f.name || 'BRI').trim() }];
}

function pickTarget(f) {
  const list = targetsOf(f);
  if (CURRENT == null) return { t: list[0], first: true };
  const i = list.findIndex((t) => t.name.toLowerCase() === String(CURRENT).toLowerCase());
  if (i < 0) {
    throw Object.assign(new Error(`No Confluence target named "${CURRENT}" in config\\confluence.json.`), { code: 'NOT_CONFIGURED' });
  }
  return { t: list[i], first: i === 0 };
}

// Names and types only (never credentials): for the target picker in the web page.
function listTargets() {
  let f = {};
  try { f = readConfigFile(); } catch { return []; }
  return targetsOf(f).map((t) => {
    const type = /cloud/i.test(String(t.type || '')) || /\.atlassian\.net/i.test(String(t.baseUrl || '')) ? 'cloud' : 'datacenter';
    let host = '';
    try { host = new URL(String(t.baseUrl || '')).host; } catch { /* not set */ }
    return { name: t.name, type, host, spaceKey: String(t.spaceKey || t.space || ''), default: t.default === true };
  });
}

let targetQueue = Promise.resolve();
// Run fn with the named target selected. Calls are serialized, so two publishes to different
// targets never mix their settings, caches or page sequence numbers.
function withTarget(name, fn) {
  const run = async () => {
    const prev = CURRENT;
    CURRENT = name == null || name === '' ? null : String(name);
    try { refresh(); return await fn(); } finally { CURRENT = prev; }
  };
  const pending = targetQueue.then(run, run);
  targetQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

function refresh() {
  const f = readConfigFile();
  const { t, first } = pickTarget(f);

  // Environment variables only fill in the first (original) target.
  const pick = (keys, env) => {
    for (const k of [].concat(keys)) if (t[k]) return String(t[k]).trim();
    return first && env ? String(process.env[env] || '').trim() : '';
  };

  TARGET_NAME = t.name;
  BASE_URL = pick('baseUrl', 'CONFLUENCE_BASE_URL').replace(/\/+$/, '');
  TYPE = /cloud/i.test(String(t.type || '')) || /\.atlassian\.net/i.test(BASE_URL) ? 'cloud' : 'datacenter';
  SPACE_KEY = pick(['spaceKey', 'space'], 'CONFLUENCE_SPACE_KEY');
  // A value still reading "PASTE_..." (from the example file) counts as not filled in.
  const real = (v) => (/^PASTE_/i.test(String(v || '').trim()) ? '' : String(v || ''));
  PAT = TYPE === 'cloud' ? '' : real(pick('pat', 'CONFLUENCE_PAT'));
  USERNAME = real(pick(['email', 'username'], 'CONFLUENCE_USERNAME'));
  PASSWORD = real(t.apiToken || t.password || (first ? process.env.CONFLUENCE_PASSWORD : '') || '');
  PARENT_ID = pick('parentId', 'CONFLUENCE_PARENT_ID');
  PARENT_MODE = /^parent/i.test(String(t.parentMode || '')) ? 'parentId' : 'hierarchy';

  const caFile = pick('caFile', 'NODE_EXTRA_CA_CERTS');

  CA = null;

  if (caFile) {
    try {
      CA = [
        ...tls.rootCertificates,
        fs.readFileSync(caFile, 'utf8')
      ];
    } catch (e) {
      throw Object.assign(
        new Error(
          `The certificate file "${caFile}" could not be read (${e.code || e.message}).`
        ),
        { code: 'NOT_CONFIGURED' }
      );
    }
  }
}

function notConfigured(msg) {
  return Object.assign(new Error(msg), {
    code: 'NOT_CONFIGURED'
  });
}

function authHeader() {
  if (PAT) {
    return `Bearer ${PAT}`;
  }

  if (USERNAME && PASSWORD) {
    return `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
  }

  throw notConfigured(
    TYPE === 'cloud'
      ? `No Confluence Cloud credential is set for target "${TARGET_NAME}": fill "email" and "apiToken" in config\\confluence.json (create the token at https://id.atlassian.com/manage-profile/security/api-tokens).`
      : 'No Confluence credential is set: fill "pat" (or "username" and "password") in config\\confluence.json.'
  );
}

// ============================================================
// HTML HELPERS
// ============================================================

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(value, digits = 2) {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(Number(value))
  ) {
    return '-';
  }

  return Number(value).toFixed(digits);
}

function dateText(value) {
  if (!value) return '-';

  return new Date(value).toLocaleString('en-GB', {
    timeZone: process.env.TZ || 'Asia/Jakarta',
    hour12: false
  });
}

function levelLabel(level) {
  return ({
    ok: 'OK',
    warn: 'WARNING',
    crit: 'CRITICAL',
    na: 'NO DATA'
  })[level] || 'NO DATA';
}

function levelColor(level) {
  return ({
    ok: '#dff5e5',
    warn: '#fff1cc',
    crit: '#fde2e2',
    na: '#eeeeee'
  })[level] || '#eeeeee';
}

function table(headers, rows) {
  const head = !headers ? '' : headers.map(value =>
    `<th style="background:#f0f2f5;padding:8px;border:1px solid #d9dce1;text-align:left">${escapeHtml(value)}</th>`
  ).join('');

  const body = rows.map(row =>
    `<tr>${row.map(value =>
      `<td style="padding:8px;border:1px solid #d9dce1;vertical-align:top">${value && value.html !== undefined ? value.html : escapeHtml(value)}</td>`
    ).join('')}</tr>`
  ).join('');

  return `
    <table data-layout="full-width" style="width: 100%;">
      <tbody>
        ${head ? `<tr>${head}</tr>` : ''}
        ${body}
      </tbody>
    </table>
  `;
}

// ============================================================
// PERFMON REPORT HELPERS
// ============================================================

function buildMetricRows(charts) {
  const rows = [];

  for (const chart of charts) {
    for (const series of chart.series || []) {
      rows.push([
        chart.group,
        chart.title,
        series.name,
        `${fmt(series.avg)} ${chart.unit || ''}`.trim(),
        `${fmt(series.max)} ${chart.unit || ''}`.trim(),
        `${fmt(series.last)} ${chart.unit || ''}`.trim(),
        levelLabel(series.level)
      ]);
    }
  }

  return rows;
}

function buildThresholdRows(charts) {
  const rows = [];

  for (const chart of charts) {
    for (const threshold of chart.thresholds || []) {
      rows.push([
        chart.title,
        threshold.label,
        String(threshold.level || '').toUpperCase(),
        chart.src || '-'
      ]);
    }
  }

  return rows;
}

function buildFindings(charts) {
  const findings = [];

  for (const chart of charts) {
    if (!['warn', 'crit'].includes(chart.level)) continue;

    for (const series of chart.series || []) {
      if (!['warn', 'crit'].includes(series.level)) continue;

      findings.push({
        severity: series.level.toUpperCase(),
        metric: `${chart.title} - ${series.name}`,
        average: fmt(series.avg),
        maximum: fmt(series.max),
        latest: fmt(series.last),
        unit: chart.unit || '',
        recommendation: recommendation(chart.id)
      });
    }
  }

  return findings;
}

function recommendation(id) {
  const advice = {
    cpu: 'Identify the queries with the highest CPU consumption. Review execution plans, parallelism, and workload during the peak period.',
    procq: 'Check CPU saturation, runnable workload, and the processes consuming CPU.',
    ple: 'Evaluate memory pressure, buffer pool, query memory usage, and the max server memory configuration.',
    bchr: 'Evaluate physical reads, memory pressure, and application data access patterns.',
    availmem: 'Check OS memory consumption, the SQL Server max server memory setting, and other processes on the server.',
    grants: 'Check queries waiting for memory grants, cardinality estimates, and workload configuration.',
    latread: 'Evaluate storage read latency, disk queue length, and database file distribution.',
    latwrite: 'Evaluate storage write latency, transaction log, checkpoints, and disk queue length.',
    blocking: 'Identify blocking chains and deadlocks using Extended Events, and analyze the transactions involved.'
  };

  return advice[id] || 'Investigate the workload and SQL Server configuration further.';
}

// ============================================================
// SHARED REMEDIATION COMMITMENT
// ============================================================

const COMMIT_TEXT =
  'I commit to resolving critical health check findings within 1 month, and non-critical findings within 3 months at the latest.';

function addMonths(date, n) {
  const d = new Date(date.getTime());
  const day = d.getDate();

  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  d.setDate(
    Math.min(
      day,
      new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
    )
  );

  return d;
}

const dayText = (d) => new Date(d).toLocaleDateString('en-US', { dateStyle: 'long' });

const LOZENGE = {
  ok: ['Green', 'OK'],
  warn: ['Yellow', 'WARNING'],
  crit: ['Red', 'CRITICAL'],
  info: ['Blue', 'INFO'],
  na: ['Grey', 'NOT CHECKED']
};

const lozenge = (lvl, title) => {
  const [colour, label] = LOZENGE[lvl] || LOZENGE.na;

  return {
    html: `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${escapeHtml(title || label)}</ac:parameter></ac:structured-macro>`
  };
};

const codeMacro = (text, language = 'sql') =>
  `<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">${language}</ac:parameter><ac:parameter ac:name="collapse">false</ac:parameter><ac:plain-text-body><![CDATA[${String(text).replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></ac:plain-text-body></ac:structured-macro>`;

const noteMacro = (kind, inner) =>
  `<ac:structured-macro ac:name="${kind}"><ac:rich-text-body>${inner}</ac:rich-text-body></ac:structured-macro>`;

// items: [{ text, steps, critical }]
// Critical findings: due in 1 month.
// Non-critical findings: due in 3 months.

function findingsBlock({ items, pic, date, extraCols = [] }) {
  if (!items.length) {
    return `
      <p>No finding requires remediation based on this health check.</p>
      <p><strong>PIC Health Check:</strong> ${escapeHtml(pic)}</p>
      <p><em>${escapeHtml(COMMIT_TEXT)}</em></p>
    `;
  }

  const rows = items.map((f, i) => [
    String(i + 1),
    f.text,
    lozenge(
      f.critical ? 'crit' : 'warn',
      f.critical ? 'CRITICAL' : 'NON-CRITICAL'
    ),
    f.steps || 'Review the detail of this finding in the report and correct it.',
    pic,
    dayText(addMonths(date, f.critical ? 1 : 3)),
    ''
  ]);

  const dayAfter = (n) => {
    const d = addMonths(date, n);
    d.setDate(d.getDate() + 1);
    return dayText(d);
  };

  const parts = [];

  if (items.some((f) => f.critical)) {
    parts.push(`${dayAfter(1)} (after the critical findings are due)`);
  }

  if (items.some((f) => !f.critical)) {
    parts.push(`${dayAfter(3)} (after the non-critical findings are due)`);
  }

  return `
    ${table(
      [
        'No',
        'Finding',
        'Classification',
        'Remediation steps',
        'PIC',
        'Remediation due date',
        'Status'
      ],
      rows
    )}

    <p>
      <em>
        Due dates are counted from the health check date
        (${escapeHtml(dayText(date))}):
        critical findings 1 month, non-critical findings 3 months.
        The Status column is for the PIC to fill in.
      </em>
    </p>

    ${noteMacro(
      'note',
      `<p><strong>Reminder:</strong> run the Health Check again on or after ${escapeHtml(parts.join(' and on or after '))} to verify that the remediation is complete.</p>`
    )}

    <p><strong>PIC Health Check:</strong> ${escapeHtml(pic)}</p>
    <p><em>${escapeHtml(COMMIT_TEXT)}</em></p>
  `;
}

// ============================================================
// SQL SERVER INSTANCE HEALTH CHECK REPORT
// ============================================================

function confluenceExpand(title, body) {
  return `<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">${escapeHtml(title)}</ac:parameter><ac:rich-text-body>${body}</ac:rich-text-body></ac:structured-macro>`;
}

function confluenceDate(value) {
  const d = new Date(value || Date.now());
  const iso = Number.isNaN(d.getTime())
    ? new Date().toISOString().slice(0, 10)
    : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return `<time datetime="${iso}" />`;
}

// ---- Confluence user mentions: "Fadjar Syamali" -> <ac:link><ri:user ri:userkey=.../></ac:link> ----
const mentionCache = new Map(); // key: target name + '|' + lower-case name
async function resolveUser(name) {
  const key = String(name || '').trim();
  if (!key) return null;
  const ck = `${TARGET_NAME}|${key.toLowerCase()}`;
  if (mentionCache.has(ck)) return mentionCache.get(ck);
  const pick = (rows) => {
    const list = (rows || []).map((r) => r.user || r).filter((u) => u && (u.userKey || u.userkey || u.accountId));
    const exact = list.find((u) => String(u.displayName || u.fullName || '').toLowerCase() === key.toLowerCase() || String(u.username || '').toLowerCase() === key.toLowerCase());
    const u = exact || (list.length === 1 ? list[0] : null);
    if (!u) return null;
    // Confluence Cloud identifies users by accountId; Data Center by userKey.
    return u.accountId && TYPE === 'cloud'
      ? { accountId: u.accountId, displayName: u.displayName || u.publicName || key }
      : { userKey: u.userKey || u.userkey, displayName: u.displayName || u.fullName || key };
  };
  let found = null;
  const q = (v) => v.replace(/"/g, '');
  const searches = TYPE === 'cloud'
    ? [`/rest/api/search/user?cql=${encodeURIComponent(`user.fullname ~ "${q(key)}"`)}&limit=10`]
    : [`type = user AND user.fullname ~ "${q(key)}"`, `type = user AND user ~ "${q(key)}"`].map((cql) => `/rest/api/search?cql=${encodeURIComponent(cql)}&limit=10`);
  for (const url of searches) {
    try { found = pick((await request('GET', url)).results); } catch { /* try the next form */ }
    if (found) break;
  }
  if (!found && TYPE !== 'cloud' && !/\s/.test(key)) {
    try { found = pick([await request('GET', `/rest/api/user?username=${encodeURIComponent(key)}`)]); } catch { /* not a username */ }
  }
  mentionCache.set(ck, found);
  return found;
}

// names -> { 'Fadjar Syamali': { userKey, displayName } | null }; never throws (a missing user is a warning).
async function resolveMentions(names) {
  const out = {};
  try { validateConfig(); } catch { return out; }
  for (const n of names) { try { out[n] = await resolveUser(n); } catch { out[n] = null; } }
  return out;
}

function configValue(key, env) {
  let v = '';
  try {
    const f = readConfigFile();
    let t = {};
    try { t = pickTarget(f).t; } catch { /* unknown target: top level only */ }
    v = String(t[key] || f[key] || '').trim();
  } catch { /* no file */ }
  return v || String(process.env[env] || '').trim();
}
function reviewerName() { return configValue('reviewer', 'CONFLUENCE_REVIEWER'); }
// Team Lead Ops (acknowledges the report). Empty = the box is left to be filled in by hand.
function acknowledgerName() { return configValue('acknowledger', 'CONFLUENCE_ACKNOWLEDGER'); }

const ASSET_FILES = ['bri-logo.png', 'dba-logo.png', 'sqlserver-logo.png'];
function assetPath(name) {
  return [path.join(__dirname, '..', 'assets', name), path.join(__dirname, '..', 'asset', name)].find((f) => fs.existsSync(f)) || null;
}
const hasAsset = (name) => Boolean(assetPath(name));
function getAssetAttachments() {
  return ASSET_FILES.map((name) => {
    const f = assetPath(name);
    return f ? { filename: name, contentType: 'image/png', data: fs.readFileSync(f) } : null;
  }).filter(Boolean);
}
const assetImg = (file, alt, width) => `<ac:image ac:alt="${escapeHtml(alt)}" ac:width="${width}"><ri:attachment ri:filename="${file}" /></ac:image>`;
// Bank logo on top; SQL Server and DBA logos small underneath it.
function logoCell() {
  const top = hasAsset('bri-logo.png') ? `<p>${assetImg('bri-logo.png', 'Bank Rakyat Indonesia', 200)}</p>` : '';
  const small = [
    hasAsset('sqlserver-logo.png') && assetImg('sqlserver-logo.png', 'Microsoft SQL Server', 44),
    hasAsset('dba-logo.png') && assetImg('dba-logo.png', 'DBA', 44),
  ].filter(Boolean).join(' &#160;&#160; ');
  return top + (small ? `<p>${small}</p>` : '');
}
const GROUP_NAME = 'IT Application Support Group';

const SEVERITY_MACRO = { Critical: ['Red', 'CRITICAL'], High: ['Yellow', 'HIGH'], Medium: ['Blue', 'MEDIUM'], Low: ['Grey', 'LOW'] };
const statusMacro = (colour, title) => ({
  html: `<ac:structured-macro ac:name="status"><ac:parameter ac:name="colour">${colour}</ac:parameter><ac:parameter ac:name="title">${escapeHtml(title)}</ac:parameter></ac:structured-macro>`
});
const severityMacro = (sev) => { const [c, t] = SEVERITY_MACRO[sev] || SEVERITY_MACRO.Medium; return statusMacro(c, t); };
const EMOJI = { ok: '🟢', warn: '🟡', crit: '🔴', info: '🔵', nc: '⚪', na: '⚪' };
const TILE = { ok: '#e3fcef', warn: '#fff7d6', crit: '#ffebe6', info: '#deebff', nc: '#f4f5f7', na: '#f4f5f7' };
const bar = (score) => (score == null ? '░░░░░░░░░░' : '█'.repeat(Math.round(score / 10)) + '░'.repeat(10 - Math.round(score / 10)));
const planLink = (file, label = 'Download execution plan (XML)') =>
  `<ac:link><ri:attachment ri:filename="${escapeHtml(file)}" /><ac:plain-text-link-body><![CDATA[${label}]]></ac:plain-text-link-body></ac:link>`;

// ---- SQL Server report page in the layout of "FORM DATABASE HEALTHCHECK v2" ----
// Content from lib/formmodel.js (shared with the Word report); this function only decides how it looks.
const { buildFormModel, RESULT, passOf, isStatusColumn } = require('./formmodel');
const ROW_COLOUR = { warn: '#fffae6', crit: '#ffebe6' };
// a jump target: the Executive Summary links to it with <ac:link ac:anchor="...">
const anchor = (name) => (name ? `<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">${name}</ac:parameter></ac:structured-macro>` : '');
const MAX_VISIBLE = 15;

function buildSqlStorage({ sess, health, pic = '', reviewer, acknowledger = '', date, mentions = {}, plans, prior = null }) {
  const F = buildFormModel({ sess, health, pic, reviewer, acknowledger, date, prior });
  const m = F.m; const f = F.findings;
  const h = (n, text) => `<h${n}>${escapeHtml(text)}</h${n}>`;
  const p = (text, em) => `<p>${em ? '<em>' : ''}${escapeHtml(text)}${em ? '</em>' : ''}</p>`;
  const res = (k) => { const [c, t] = RESULT[k] || RESULT.nc; return statusMacro(c, t); };
  const used = new Set(); // plan files that are linked: the caller attaches them to the page
  const person = (name) => {
    if (String(name || '').includes(' + ')) return String(name).split(' + ').map((n) => person(n.trim())).join(' + ');
    const u = mentions[name];
    if (u && u.accountId) return `<ac:link><ri:user ri:account-id="${escapeHtml(u.accountId)}" /></ac:link>`;
    return u && u.userKey ? `<ac:link><ri:user ri:userkey="${escapeHtml(u.userKey)}" /></ac:link>` : `<strong>${escapeHtml(name)}</strong>`;
  };
  const panel = (title, body) => `<ac:structured-macro ac:name="panel"><ac:parameter ac:name="title">${escapeHtml(title)}</ac:parameter><ac:parameter ac:name="borderColor">#0a74c9</ac:parameter><ac:parameter ac:name="titleBGColor">#e9f2ff</ac:parameter><ac:parameter ac:name="borderStyle">solid</ac:parameter><ac:rich-text-body>${body}</ac:rich-text-body></ac:structured-macro>`;
  const PASS_COLOUR = { ok: 'Green', warn: 'Yellow', crit: 'Red' };
  const cellOf = (v, head) => {
    if (v == null) return '';
    if (Array.isArray(v)) return { html: v.map(escapeHtml).join('<br />') };
    if (typeof v === 'object') return v;
    const t = String(v);
    if (/^[\w.\-]+\.sqlplan$/.test(t) && plans && plans.has && plans.has(t)) { used.add(t); return { html: planLink(t) }; }
    if (isStatusColumn(head)) { const z = passOf(t); if (z) return statusMacro(PASS_COLOUR[z.key], z.text); }
    return t;
  };
  const tableOf = (t, label = 'rows') => {
    if (!t || !t.rows.length) return '';
    const html = table(t.columns, t.rows.map((r) => r.map((v, i) => cellOf(v, t.columns[i]))))
      + (t.total > t.rows.length ? p(`Showing ${t.rows.length} of ${t.total} ${label}.`, true) : '');
    return t.rows.length > MAX_VISIBLE ? confluenceExpand(`Show the table (${t.rows.length} ${label}): click to open`, html) : html;
  };
  const extraOf = (c) => [
    c.advice ? `<p><strong>Recommendation:</strong> ${escapeHtml(c.advice)}</p>` : '',
    c.script ? confluenceExpand('Remediation script (review before running): click to open', codeMacro(c.script)) : '',
  ].join('');
  const keyTable = (head, rows) => table(head, rows.map(([k, ...v]) => [{ html: `<strong>${escapeHtml(k)}</strong>` }, ...v.map((x) => cellOf(x))]));
  const out = [];

  // ===== header
  out.push(`<table data-layout="full-width" style="width: 100%;"><colgroup><col style="width: 230px;" /><col /><col style="width: 220px;" /></colgroup><tbody><tr>`
    + `<td>${logoCell()}</td>`
    + `<td><h1>${escapeHtml(F.form.title)}</h1><p><strong>${escapeHtml(F.form.group)}</strong></p><p><strong>${escapeHtml(F.form.unit)}</strong></p><p><em>${escapeHtml(F.serverLine)}</em></p></td>`
    + `<td><p><strong>${escapeHtml(F.form.code)}</strong></p><p>${escapeHtml(F.form.rev)}</p><p><strong>Tanggal:</strong> ${confluenceDate(F.date)}</p></td>`
    + `</tr></tbody></table>`);

  // ===== Server Information, Database Information
  out.push(h(3, 'Server Information'), keyTable(F.server.columns, F.server.rows));
  // the database list can be very long: one line with the count, the names folded under it
  const dbRows = F.database.map(([k, v]) => (k === 'Database Name' && F.userDbs.length
    ? [k, { html: `${escapeHtml(v)}${confluenceExpand('Show the database names', `<p>${F.userDbs.map(escapeHtml).join(', ')}</p>`)}` }] : [k, v]));
  out.push(h(3, 'Database Information'), keyTable(['Database Information', ''], dbRows));

  // ===== Executive Summary
  out.push(h(3, 'Executive Summary'));
  const T = F.tally;
  const INK = { ok: '#006644', warn: '#974f0c', crit: '#bf2600', info: '#0747a6', nc: '#42526e', na: '#42526e' };
  const tile = (k, big, small, label, wide) => `<td class="highlight-${TILE[k]}" data-highlight-colour="${TILE[k]}"${wide ? ' style="width: 22%;"' : ''}><p style="text-align: center;"><span style="font-size: 12px;"><strong>${escapeHtml(label)}</strong></span></p><h2 style="text-align: center;"><span style="color: ${INK[k]};">${escapeHtml(big)}</span></h2><p style="text-align: center;"><span style="font-size: 12px;">${escapeHtml(small)}</span></p></td>`;
  out.push(`<table data-layout="full-width" style="width: 100%;"><tbody><tr>${[
    tile(F.score.key in TILE ? F.score.key : 'info', F.score.value == null ? 'Not rated' : `${F.score.value} / 100`, F.score.rating || '', 'HEALTH SCORE', true),
    ...T.tiles.map((t) => tile(t.key, String(t.value), `of ${T.total} items`, t.label)),
  ].join('')}</tr></tbody></table>`);
  const th = (x) => `<th style="background:#f0f2f5;padding:8px;border:1px solid #d9dce1;text-align:left">${x}</th>`;
  const exRows = F.exec.map((r) => {
    const bg = ROW_COLOUR[r.key];
    const td = (html) => `<td${bg ? ` class="highlight-${bg}" data-highlight-colour="${bg}"` : ''} style="padding:8px;border:1px solid #d9dce1;vertical-align:top">${html}</td>`;
    const label = r.anchor ? `<ac:link ac:anchor="${r.anchor}"><ac:plain-text-link-body><![CDATA[${r.label}]]></ac:plain-text-link-body></ac:link>` : escapeHtml(r.label);
    return `<tr>${td(String(r.no))}${td(`<strong>${label}</strong>`)}${td(escapeHtml(r.rec))}${td(escapeHtml(r.result))}${td(res(r.key).html)}</tr>`;
  }).join('');
  out.push(`<table data-layout="full-width" style="width: 100%;"><tbody><tr>${['No', 'Section', 'Recommendation', 'Result', 'Status'].map(th).join('')}</tr>${exRows}</tbody></table>`);
  out.push(p(`${F.followUp} ${F.scoreNote}`, true));
  if (F.scoreDetail && F.scoreDetail.rows.length) {
    out.push(confluenceExpand('Score detail: points per check: click to open', `${p(F.scoreDetail.how)}${table(F.scoreDetail.columns,
      F.scoreDetail.rows.map((r) => [r.group, r.title, res(r.key === 'na' ? 'nc' : r.key), r.dbs, r.points, r.cap]))}`));
  }

  // ===== Summary Penyelesaian Temuan
  const C = F.completion;
  out.push(h(1, 'Summary Penyelesaian Temuan'));
  out.push(keyTable(['Keterangan', 'Jumlah'], [
    ['Belum dilakukan (OPEN)', String(C.open)], ['Sedang dikerjakan (IN PROGRESS)', String(C.progress)], ['Selesai (DONE)', String(C.done)],
    ['Jumlah Temuan', { html: `<strong>${C.total}</strong>` }], ['% Penyelesaian Temuan', { html: `<strong>${C.pct}%</strong>` }],
  ]));
  out.push(p('These numbers are counted when the page is published. After the PIC updates the Status column below, press Update dashboards in the Health Check tool: the Executive and Remediation dashboards recount from that column.', true));
  if (!F.tracked.length) {
    out.push(p(f.emptyText));
  } else {
    const STATE_COLOUR = { open: 'Grey', progress: 'Yellow', done: 'Green' };
    // the dashboards read this table back: keep the No, Severity, PIC and Status headers
    out.push(table(['No', 'Finding', 'Severity', 'Remediation steps', 'PIC', 'Target date', 'Status'],
      F.tracked.map((i) => [String(i.no), i.text, severityMacro(i.severity), i.steps, { html: person(i.pic) }, i.dueText, statusMacro(STATE_COLOUR[i.state] || 'Grey', i.statusText)])));
    out.push(p(f.dueNote, true), p('Update the Status lozenge (click it, then type IN PROGRESS or DONE).', true));
    if (f.reminder) out.push(noteMacro('note', `<p><strong>Reminder:</strong> ${escapeHtml(f.reminder)}</p>`));
  }
  if (F.resolved.length) {
    out.push(h(3, 'Resolved since an earlier run (verified by re-check)'), table(['Finding', 'Severity', 'PIC', 'Status'],
      F.resolved.map((t) => [t.text, severityMacro(t.severity), { html: person(t.pic && t.pic !== '-' ? t.pic : f.pic) }, statusMacro('Green', String(t.statusText || 'DONE').toUpperCase())])));
  }
  out.push(`<p><strong>PIC Health Check:</strong> ${person(f.pic)}</p>`, p(f.commit, true));

  // ===== SQL Server Health Check Report
  out.push(h(1, 'SQL Server Health Check Report'));
  for (const s of F.sections) {
    const parts = [anchor(s.anchor), h(2, `${s.no}. ${s.title}`)];
    if (s.rec || s.note) parts.push(noteMacro('info', `${s.rec ? `<p><strong>Recommended:</strong> ${escapeHtml(s.rec)}</p>` : ''}${s.note ? `<p><strong>Noted:</strong> ${escapeHtml(s.note)}</p>` : ''}`));
    parts.push(`<p>${res(s.key).html} &#160;${escapeHtml(s.result)}</p>`);
    for (const x of s.parts) parts.push((x.title ? h(4, x.title) : '') + tableOf(x.table));
    for (const c of s.checks) parts.push(extraOf(c));
    out.push(parts.join(''));
  }
  if (F.other.length) {
    out.push(h(2, `${F.sections.length + 1}. Other Checks`));
    out.push(p('Checks that the form has no section for. Each line opens to the detail.', true));
    for (const c of F.other) {
      const body = [`<p>${res(c.key).html} &#160;${escapeHtml(c.summary || '')}</p>`, tableOf(c.table), c.basis ? `<p><strong>Basis:</strong> ${escapeHtml(c.basis)}</p>` : '', extraOf(c)].join('');
      out.push(anchor(c.anchor) + confluenceExpand(`${EMOJI[c.key] || EMOJI.na} ${c.title} (${(RESULT[c.key] || RESULT.nc)[1]})`, body));
    }
  }

  // ===== PIC / sign-off
  out.push(h(1, 'PIC'));
  const signLine = '<p><span style="color: #6b778c;">Signature / date:</span></p><p>&#160;</p>';
  const nameOrBlank = (name) => (name ? `<p>${person(name)}</p>` : '<p><em>(name to be filled in)</em></p>');
  out.push(`<table data-layout="full-width" style="width: 100%;"><colgroup><col style="width: 33%;" /><col style="width: 33%;" /><col style="width: 34%;" /></colgroup><tbody><tr><td>${panel('PIC Health Check', `<p>${person(F.pic)}</p>${signLine}`)}</td><td>${panel('Reviewed by Team Lead DBA', `${nameOrBlank(F.reviewer)}${signLine}`)}</td><td>${panel('Acknowledged by Team Lead Ops', `${nameOrBlank(acknowledger)}${signLine}`)}</td></tr></tbody></table>`);
  out.push(p(F.checksLine, true));

  // Data used by the Executive and Remediation dashboards (they read it back from this page).
  const e = m.exec;
  const data = {
    hcData: 1, server: m.server, host: m.host, label: sess.label || '', date: m.date.toISOString(), pic: m.pic,
    score: e.nums.score == null ? null : Number(e.nums.score), rating: e.nums.rating || '', level: e.score.key,
    counts: { crit: e.nums.crit, warn: e.nums.warn, ok: e.nums.ok, total: e.nums.total },
    findings: f.items.map((i) => ({ no: i.no, title: i.title, text: i.text, severity: i.severity, due: i.dueIso, ...(i.ratio ? { ratio: i.ratio } : {}) })),
    // status of every check in this run (o ok, w warning, c critical, i info, n not checked): lets the dashboards tell "fixed" from "not checked this time"
    checks: Object.fromEntries(m.groups.flatMap((g) => g.checks).map((c) => [c.title, { ok: 'o', warn: 'w', crit: 'c', info: 'i', nc: 'n' }[c.key] || 'n'])),
  };
  // earlier runs of this server in this quarter (oldest first), with the statuses typed on their page:
  // the page is updated on a re-run, so this keeps the history the dashboards follow.
  if (prior && Array.isArray(prior.history) && prior.history.length) data.history = prior.history;
  out.push(confluenceExpand('Dashboard data (generated, do not edit)', codeMacro(JSON.stringify(data), 'none')));

  return { html: out.join('\n'), planFiles: [...used], data };
}

// ============================================================
// PERFMON / STORAGE HEALTH CHECK REPORT
// ============================================================

function buildStorage(report) {
  const server = report.server || {};
  const collection = report.collection || {};
  const charts = report.charts || [];
  const findings = buildFindings(charts);

  const overall = charts.reduce((level, chart) => {
    const rank = {
      na: 0,
      ok: 1,
      warn: 2,
      crit: 3
    };

    return (rank[chart.level] || 0) > (rank[level] || 0)
      ? chart.level
      : level;
  }, 'na');

  const metricRows = buildMetricRows(charts);
  const thresholdRows = buildThresholdRows(charts);

  const when = new Date();
  const pic = String(report.pic || '').trim();

  const topFindings = pic
    ? findingsBlock({
        items: findings.map((item) => ({
          text: `${item.metric} (average ${item.average} ${item.unit}, maximum ${item.maximum} ${item.unit}, latest ${item.latest} ${item.unit})`,
          steps: item.recommendation,
          critical:
            item.severity === 'CRIT' ||
            item.severity === 'CRITICAL'
        })),
        pic,
        date: when
      })
    : '';

  const chartSections = charts.map((chart) => {
    const rows = (chart.series || []).map((series) => [
      series.name,
      fmt(series.avg),
      fmt(series.max),
      fmt(series.last),
      levelLabel(series.level)
    ]);

    return `
      <h3>
        ${escapeHtml(chart.group)} - ${escapeHtml(chart.title)}
      </h3>

      <p>
        Status:
        <strong>${escapeHtml(levelLabel(chart.level))}</strong>
        &#160; | &#160;
        Unit: ${escapeHtml(chart.unit || '-')}
      </p>

      ${table(
        ['Series', 'Average', 'Maximum', 'Latest', 'Status'],
        rows
      )}

      <p>
        <em>
          Threshold reference: ${escapeHtml(chart.src || 'Informational')}
        </em>
      </p>
    `;
  }).join('');

  return `
    <h1>SQL Server Performance Monitoring Report</h1>
    <h2>Divisi Application Management and Operations</h2>
    <p>Report date: ${confluenceDate(when)}</p>

    <p>
      <strong>
        Server ${escapeHtml(server.hostname || server.host || '-')}
        ${report.label ? ` (${escapeHtml(report.label)})` : ''}
      </strong>
    </p>

    <p>
      Automatically generated by Web-Based SQL Server Health Check.
    </p>

    ${
      pic
        ? `<h2>Findings Classification and Remediation Commitment</h2>${topFindings}`
        : ''
    }

    <h2>1. Executive Summary</h2>

    <p>
      Overall monitoring status:
      <strong style="background:${levelColor(overall)};padding:5px 10px">
        ${escapeHtml(levelLabel(overall))}
      </strong>
    </p>

    <p>
      Total samples: ${escapeHtml(report.samples ?? 0)}.
      Total metric series: ${metricRows.length}.
      Findings requiring attention: ${findings.length}.
    </p>

    <h2>2. Server Information</h2>

    ${table(
      ['Parameter', 'Value'],
      [
        ['Hostname', server.hostname || server.host || '-'],
        ['IP Address', server.ip || '-'],
        ['SQL Server Version', server.version || '-'],
        ['SQL Server Edition', server.edition || '-'],
        ['SQL Instance', server.instance || 'Default instance'],
        ['Logical CPU', server.cpuCount || '-']
      ]
    )}

    <h2>3. Collection Information</h2>

    ${table(
      ['Parameter', 'Value'],
      [
        ['Collector', collection.collector || '-'],
        ['CSV File', collection.file || '-'],
        ['Duration', collection.duration || '-'],
        [
          'Sampling Interval',
          collection.intervalSec
            ? `${collection.intervalSec} seconds`
            : '-'
        ],
        ['Start Time', dateText(collection.startedAt)],
        ['End Time', dateText(collection.endedAt)],
        ['Report Generated', dateText(Date.now())]
      ]
    )}

    <h2>4. Performance Metrics Summary</h2>

    ${
      metricRows.length
        ? table(
            [
              'Group',
              'Metric',
              'Counter',
              'Average',
              'Maximum',
              'Latest',
              'Status'
            ],
            metricRows
          )
        : '<p>No performance metrics available.</p>'
    }

    <h2>5. Detailed Metric Analysis</h2>

    ${chartSections || '<p>No chart data available.</p>'}

    <h2>6. Threshold Reference</h2>

    ${
      thresholdRows.length
        ? table(
            ['Metric', 'Threshold', 'Severity', 'Reference'],
            thresholdRows
          )
        : '<p>No thresholds configured.</p>'
    }

    <h2>7. Notes</h2>

    <ul>
      <li>Average, maximum, and latest values are calculated from the collected Perfmon samples.</li>
      <li>Warning and Critical classifications use the configured thresholds in the SQL Health Check application.</li>
      <li>Threshold status is an indicator for investigation, not a definitive diagnosis of a bottleneck.</li>
      <li>Validate findings against SQL Server wait statistics, query execution plans, and workload characteristics before making changes.</li>
    </ul>

    <hr/>

    <p>
      <em>
        Generated automatically by SQL Server Health Check.
      </em>
    </p>
  `;
}

// ============================================================
// HTTP CLIENT
// ============================================================

function httpCall(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;

    const req = lib.request(
      u,
      {
        method,
        headers,
        ...(CA && u.protocol === 'https:' ? { ca: CA } : {}),
        timeout: 30000
      },
      (res) => {
        const chunks = [];

        res.on('data', (d) => chunks.push(d));

        res.on('end', () => {
          resolve({
            status: res.statusCode,
            statusText: res.statusMessage,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(
        Object.assign(
          new Error('Confluence did not answer within 30 seconds.'),
          { code: 'ETIMEDOUT' }
        )
      );
    });

    req.on('error', reject);

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

async function request(method, endpoint, body) {
  const payload = body ? JSON.stringify(body) : null;

  const response = await httpCall(
    method,
    `${BASE_URL}${endpoint}`,
    {
      Authorization: authHeader(),
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(payload
        ? { 'Content-Length': Buffer.byteLength(payload) }
        : {})
    },
    payload
  );

  const text = response.text;
  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {
      message: text
    };
  }

  if (response.status < 200 || response.status >= 300) {
    const location = response.headers && response.headers.location;
    const detail =
      data.message ||
      data.messageKey ||
      (response.status >= 300 && response.status < 400
        ? response.statusText
        : text || response.statusText);

    const error = new Error(
      `Confluence API HTTP ${response.status}: ${detail || 'Request failed'}` +
      (location ? `; Redirect Location: ${location}` : '')
    );

    error.status = response.status;
    error.location = location || null;
    throw error;
  }

  return data;
}

// ============================================================
// ERROR EXPLANATION
// ============================================================

function explain(err) {
  const m = String((err && err.message) || err);

  if (err && err.code === 'NOT_CONFIGURED') {
    return `Confluence is not configured. ${m}`;
  }

  if (err && err.code === 'PARENT_PAGE_NOT_FOUND') {
    return m;
  }

  if (err && err.status === 401) {
    return 'Confluence rejected the credentials (HTTP 401). Check the token (Cloud: email + API token) or the user and password in config\\confluence.json.';
  }

  if (err && err.status === 403) {
    return 'The Confluence account has no permission to create or edit pages in this space (HTTP 403).';
  }

  if (err && err.status === 404) {
    return 'Confluence answered "not found" (HTTP 404). Check baseUrl (including any context path such as /confluence), spaceKey and parentId.';
  }

  if (err && err.status === 400 && /parent|ancestor/i.test(m)) {
    return 'Confluence refused the parent page. Check parentId.';
  }

  if (err && /ENOTFOUND|EAI_AGAIN/.test(err.code || '')) {
    return `The Confluence host name could not be resolved (${BASE_URL}). Check baseUrl and the DNS or VPN connection.`;
  }

  if (
    err &&
    /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH/.test(err.code || '')
  ) {
    return 'The Confluence server cannot be reached from this computer. Check the network, firewall or proxy.';
  }

  if (err && err.code === 'ETIMEDOUT') {
    return 'Confluence did not answer in time. Check the network, firewall or proxy.';
  }

  if (err && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/i.test(err.code || m)) {
    return 'The Confluence certificate is not trusted. Set "caFile" in config\\confluence.json to the company root CA certificate (.pem).';
  }

  return `Confluence request failed: ${m.slice(0, 200)}`;
}

// ============================================================
// CONFIG VALIDATION
// ============================================================

function validateConfig() {
  refresh();

  if (!BASE_URL) {
    throw notConfigured(
      'Fill "baseUrl" in config\\confluence.json (for example https://confluence.company.co.id).'
    );
  }

  if (!/^https?:\/\//i.test(BASE_URL)) {
    throw notConfigured(
      '"baseUrl" must start with https:// (or http://).'
    );
  }

  if (!SPACE_KEY) {
    throw notConfigured(
      'Fill "spaceKey" in config\\confluence.json.'
    );
  }

  authHeader();
}

// ============================================================
// CONFLUENCE PAGE HELPERS
// ============================================================

function pageUrl(page) {
  const base = page._links?.base || BASE_URL;
  const webui = page._links?.webui;

  return webui
    ? `${base}${webui}`
    : `${BASE_URL}/pages/viewpage.action?pageId=${page.id}`;
}

async function findPages(title) {
  const params = new URLSearchParams({
    spaceKey: SPACE_KEY,
    title,
    type: 'page',
    status: 'current',
    expand: 'ancestors',
    limit: '100'
  });

  const result = await request(
    'GET',
    `/rest/api/content?${params.toString()}`
  );

  return (result.results || []).filter((page) => page.title === title);
}

async function findPage(title) {
  const pages = await findPages(title);
  return pages[0] || null;
}

// Resolve the root page from the Confluence space homepage. The Space Key
// (for example DBA) is not necessarily the homepage's page title.
async function findSpaceHomepage() {
  const space = await request(
    'GET',
    `/rest/api/space/${encodeURIComponent(SPACE_KEY)}?expand=homepage`
  );

  const homepageId = space.homepage && space.homepage.id;

  if (!homepageId) {
    const error = new Error(
      `Confluence space "${SPACE_KEY}" does not have an accessible homepage page. ` +
      'Verify the space key and the account permission to view its homepage.'
    );
    error.code = 'PARENT_PAGE_NOT_FOUND';
    error.missingPage = 'space homepage';
    throw error;
  }

  // Fetch the complete page so its title, status, and space can be validated.
  const homepage = await request(
    'GET',
    `/rest/api/content/${encodeURIComponent(homepageId)}?expand=space,ancestors`
  );

  if (
    homepage.type !== 'page' ||
    homepage.status !== 'current' ||
    !homepage.space ||
    String(homepage.space.key) !== String(SPACE_KEY)
  ) {
    const error = new Error(
      `The homepage returned for Confluence space "${SPACE_KEY}" is not a current page in that space.`
    );
    error.code = 'PARENT_PAGE_NOT_FOUND';
    error.missingPage = 'valid space homepage';
    throw error;
  }

  return homepage;
}

// Find an existing page only when it is an immediate child of parentId.
// Confluence's ancestors array is ordered from the highest ancestor to
// the immediate parent, so the final item is the direct parent.
async function findChildPage(title, parentId) {
  const pages = await findPages(title);
  return pages.find((page) => {
    const ancestors = Array.isArray(page.ancestors) ? page.ancestors : [];
    const directParent = ancestors.length
      ? String(ancestors[ancestors.length - 1].id)
      : '';
    return directParent === String(parentId);
  }) || null;
}

// Calendar quarter and year (Jakarta time) that decide the target folder and the page title.
function reportPeriod(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year').value);
  const month = Number(parts.find((p) => p.type === 'month').value);
  return { year, q: Math.floor((month - 1) / 3) + 1 };
}

async function resolveReportParent(period = reportPeriod()) {
  // parentMode "parentId": the reports go straight under the page in parentId (used for a
  // personal/test space that does not have the BRI page hierarchy).
  if (PARENT_MODE === 'parentId') {
    if (!PARENT_ID) {
      throw notConfigured(`Target "${TARGET_NAME}" uses parentMode "parentId": fill "parentId" in config\\confluence.json.`);
    }
    let page;
    try {
      page = await request('GET', `/rest/api/content/${encodeURIComponent(PARENT_ID)}?expand=space`);
    } catch (err) {
      if (err && err.status === 404) {
        const error = new Error(`Parent page ${PARENT_ID} was not found in Confluence target "${TARGET_NAME}" (or the account cannot see it).`);
        error.code = 'PARENT_PAGE_NOT_FOUND';
        throw error;
      }
      throw err;
    }
    if (page.space && page.space.key && String(page.space.key) !== String(SPACE_KEY)) {
      const error = new Error(`Parent page ${PARENT_ID} is in space "${page.space.key}", not "${SPACE_KEY}". Fix "spaceKey" or "parentId" for target "${TARGET_NAME}".`);
      error.code = 'PARENT_PAGE_NOT_FOUND';
      throw error;
    }
    return page;
  }
  // In this Confluence space, the homepage is titled
  // "DBA (Database Administrator)". Resolve it dynamically instead of
  // incorrectly searching for a page literally titled "DBA".
  let parentPage = await findSpaceHomepage();

  const hierarchy = [
    'Database Enhancement and Tuning Configuration',
    'Health Check Database',
    String(period.year),
    `Health Check Q${period.q} Tahun ${period.year}`
  ];

  for (const title of hierarchy) {
    const page = await findChildPage(title, parentPage.id);

    if (!page) {
      const error = new Error(
        `Required Confluence page "${title}" was not found directly under ` +
        `"${parentPage.title}" (Page ID: ${parentPage.id}) in space ` +
        `"${SPACE_KEY}". Create or verify the complete parent hierarchy manually; ` +
        'this application does not create parent pages.'
      );
      error.code = 'PARENT_PAGE_NOT_FOUND';
      error.missingPage = title;
      error.expectedParent = parentPage.title;
      error.expectedParentId = String(parentPage.id);
      throw error;
    }

    parentPage = page;
  }

  return parentPage;
}

async function uploadAttachment(pageId, filename, contentType, data) {
  const boundary = `----SQLHC${require('node:crypto').randomBytes(12).toString('hex')}`;
  const safeName = String(filename).replace(/[\"\r\n]/g, '_');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"${safeName}\"\r\nContent-Type: ${contentType}\r\n\r\n`, 'utf8'),
    Buffer.isBuffer(data) ? data : Buffer.from(data),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  ]);
  const response = await httpCall(
    'POST',
    `${BASE_URL}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`,
    {
      Authorization: authHeader(),
      Accept: 'application/json',
      'X-Atlassian-Token': 'no-check',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length
    },
    body
  );
  if (response.status < 200 || response.status >= 300) {
    const error = new Error(`Confluence attachment upload failed for ${safeName}: HTTP ${response.status} ${response.text || response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return true;
}

function getLogoAttachment() {
  const candidates = [
    path.join(__dirname, '..', 'assets', 'bri-logo.png'),
    path.join(__dirname, '..', 'asset', 'bri-logo.png')
  ];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  return file ? { filename: 'bri-logo.png', contentType: 'image/png', data: fs.readFileSync(file) } : null;
}

// ============================================================
// PUBLISH REPORT
//
// Both report types use the same parent:
// Health Check Q4 Tahun 2026
//
// Parent page is resolved dynamically from the existing space homepage
// and the required child-page hierarchy. No parent page is created.
// Title is supplied by server.js.
// ============================================================

async function nextReportSequence(parentId, period = reportPeriod()) {
  const limit = 100;
  let start = 0;
  let highest = 0;
  while (true) {
    const result = await request(
      'GET',
      `/rest/api/content/${encodeURIComponent(parentId)}/child/page?limit=${limit}&start=${start}`
    );
    const pages = result.results || [];
    for (const page of pages) {
      const match = String(page.title || '').match(new RegExp(`^SQL Server\\s+(\\d+)\\.\\s+Q${period.q}\\s+${period.year}\\b`, 'i'));
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    if (pages.length < limit) break;
    start += pages.length;
  }
  return highest + 1;
}

// Show the page at the full browser width (Confluence page properties; best effort).
async function setFullWidth(pageId) {
  for (const key of ['content-appearance-published', 'content-appearance-draft']) {
    const base = `/rest/api/content/${encodeURIComponent(pageId)}/property`;
    try {
      await request('POST', base, { key, value: 'full-width' });
    } catch {
      try {
        const cur = await request('GET', `${base}/${key}`);
        await request('PUT', `${base}/${key}`, { key, value: 'full-width', version: { number: Number(cur.version.number) + 1 } });
      } catch { /* the page simply keeps the default width */ }
    }
  }
}

async function publishInternal({ title, report, html, parentId, attachments = [], ownLogo = false, pageId = null }) {
  validateConfig();

  if (!title || typeof title !== 'string') {
    throw new Error('Invalid report title.');
  }

  // Both report types resolve the same existing quarter page from the
  // required hierarchy. The legacy parentId argument/config is intentionally
  // not used: placement is determined only by the verified page hierarchy.
  const period = reportPeriod();
  const quarterPage = await resolveReportParent(period);
  const ancestor = String(quarterPage.id);

  // Resolve the next sequence from existing direct child report pages immediately
  // before the create/update decision. All report types share this sequence.
  let finalTitle = title;
  if (finalTitle.includes('{{SEQ}}')) {
    const sequence = await nextReportSequence(ancestor, period);
    finalTitle = finalTitle.replace('{{SEQ}}', String(sequence).padStart(3, '0'));
  }

  // Find existing report page: the page of an earlier run of the same server (pageId), else by exact final title.
  const existing = pageId ? { id: String(pageId) } : await findPage(finalTitle);

  // Use supplied HTML or build the Perfmon/Storage report.
  const logo = getLogoAttachment();
  const assets = getAssetAttachments();
  const sourceHtml = html || buildStorage(report || {});
  const logoMacro = '<p><ac:image ac:alt=\"Bank Rakyat Indonesia\" ac:width=\"180\"><ri:attachment ri:filename=\"bri-logo.png\" /></ac:image></p>';
  const storage = {
    value: `${logo && !ownLogo ? logoMacro : ''}${sourceHtml}`,
    representation: 'storage'
  };

  let page;

  if (existing) {
    // Update existing page.
    const current = await request(
      'GET',
      `/rest/api/content/${encodeURIComponent(existing.id)}?expand=version`
    );

    const payload = {
      id: String(current.id),
      type: 'page',
      title: finalTitle,
      space: {
        key: SPACE_KEY
      },
      version: {
        number: Number(current.version.number) + 1
      },
      ancestors: [
        {
          id: ancestor
        }
      ],
      body: {
        storage
      }
    };

    page = await request(
      'PUT',
      `/rest/api/content/${encodeURIComponent(existing.id)}`,
      payload
    );
  } else {
    // Create new page under the configured parent.
    const payload = {
      type: 'page',
      title: finalTitle,
      space: {
        key: SPACE_KEY
      },
      ancestors: [
        {
          id: ancestor
        }
      ],
      body: {
        storage
      }
    };

    page = await request(
      'POST',
      '/rest/api/content',
      payload
    );
  }

  const uploadList = [
    ...assets,
    ...(Array.isArray(attachments) ? attachments : [])
  ];
  for (const attachment of uploadList) {
    try {
      await uploadAttachment(page.id, attachment.filename, attachment.contentType, attachment.data);
    } catch (err) {
      // An updated page already has these files; only a first upload is fatal.
      if (!existing) throw err;
    }
  }
  await setFullWidth(page.id);

  return {
    id: page.id,
    title: page.title || finalTitle,
    url: pageUrl(page),
    updated: Boolean(existing)
  };
}


// Serialize numbered report publication inside this application process so two
// simultaneous requests do not reserve the same sequence number.
let numberedPublishQueue = Promise.resolve();
async function publish(options) {
  const title = options && options.title;
  if (typeof title !== 'string' || !title.includes('{{SEQ}}')) {
    return publishInternal(options);
  }
  const run = () => publishInternal(options);
  const pending = numberedPublishQueue.then(run, run);
  numberedPublishQueue = pending.then(() => undefined, () => undefined);
  return pending;
}

// ============================================================
// MODULE EXPORTS
// ============================================================

module.exports = {
  internals: {
    targetName: () => TARGET_NAME,
    request, findPage, findPages, uploadAttachment, setFullWidth, validateConfig, pageUrl,
    table, lozenge, statusMacro, severityMacro, confluenceExpand, codeMacro, noteMacro,
    getAssetAttachments, logoCell, dayText, bar, GROUP_NAME, spaceKey: () => SPACE_KEY,
  },
  publish,
  withTarget,
  listTargets,
  explain,
  resolveReportParent,
  reportPeriod,
  buildSqlStorage,
  resolveMentions,
  reviewerName,
  acknowledgerName,
  buildStorage,
  escapeHtml
};
