'use strict';
// Executive Dashboard and Remediation Dashboard (Confluence).
// Both pages are rebuilt from the Server Health Check Report pages of the quarter: every report page carries a
// data block (written by confluence.buildSqlStorage) and a findings table whose Status column the PIC updates.
const confluence = require('./confluence');
const { SEVERITY_ORDER } = require('./reportmodel');

const C = confluence.internals;
const esc = confluence.escapeHtml;
const REPORT_TITLE = /^SQL Server\s+\d+\.\s+Q\d/i;

// ---------- reading the report pages ----------
const decode = (t) => String(t).replace(/&#160;|&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
function cellText(cell) {
  const m = /ac:name="title"[^>]*>([\s\S]*?)<\/ac:parameter>/.exec(cell);
  return decode(m ? m[1] : cell.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
// status text typed by the PIC -> state
function stateOf(text) {
  const t = String(text || '').toLowerCase();
  // IN PROGRESS first: an automatic status such as "IN PROGRESS (5 of 10 DB fixed)" contains "fixed"
  if (/(progress|ongoing|wip|partial|proses|berjalan)/.test(t)) return 'progress';
  if (/\b(done|complete|completed|closed|resolved|fixed|selesai)\b/.test(t)) return 'done';
  return 'open';
}
const PROGRESS = { open: 0, progress: 50, done: 100 };

// storage format of one part of a report page -> { data, statuses: Map(no -> text), pics: Map(no -> text) } or null
function parsePart(storage, page) {
  const m = /<!\[CDATA\[(\{"hcData":1[\s\S]*?)\]\]>/.exec(storage);
  if (!m) return null;
  let data;
  try { data = JSON.parse(m[1]); } catch { return null; }
  const statuses = new Map(), pics = new Map();
  for (const table of storage.match(/<table[\s\S]*?<\/table>/g) || []) {
    const rows = (table.match(/<tr[\s\S]*?<\/tr>/g) || []).map((r) => (r.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/g) || []).map(cellText));
    const head = (rows[0] || []).map((c) => c.toLowerCase());
    const iNo = head.indexOf('no'), iStatus = head.indexOf('status'), iPic = head.indexOf('pic');
    if (iNo < 0 || iStatus < 0 || !head.includes('severity')) continue;
    for (const r of rows.slice(1)) {
      const no = Number(r[iNo]);
      if (!Number.isFinite(no)) continue;
      statuses.set(no, r[iStatus] || 'OPEN');
      if (iPic >= 0 && r[iPic]) pics.set(no, r[iPic]);
    }
  }
  return { id: page.id, title: page.title, data, statuses, pics };
}

// One report page -> one report per server on it. A page of a cluster (Always On, log shipping, mirroring)
// holds every node: each node's part ends with its own data block, so the page is split after each block.
function parseReportPages(page) {
  const storage = (page && page.body && page.body.storage && page.body.storage.value) || '';
  const re = /<!\[CDATA\[\{"hcData":1[\s\S]*?\]\]>/g;
  const out = [];
  let from = 0, m;
  while ((m = re.exec(storage))) {
    const end = m.index + m[0].length;
    const rep = parsePart(storage.slice(from, end), page || {});
    if (rep) out.push(rep);
    from = end;
  }
  return out;
}
// first (or only) server of a report page
function parseReportPage(page) { return parseReportPages(page)[0] || null; }

// ---------- numbers ----------
const todayJakarta = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

// one report per server: when a server was checked more than once in the quarter, the newest run counts
function latestPerServer(reports) {
  const by = new Map();
  for (const r of reports) {
    const k = `${r.data.host}|${r.data.label}`;
    if (!by.has(k) || Date.parse(r.data.date) > Date.parse(by.get(k).data.date)) by.set(k, r);
  }
  return [...by.values()].sort((a, b) => String(a.data.label || a.data.server).localeCompare(String(b.data.label || b.data.server)));
}

const titleOf = (f) => f.title || String(f.text || '').split(': ')[0];
// completion of a list of findings: average progress (DONE 100, IN PROGRESS its share fixed or 50, OPEN 0)
const avgProgress = (list) => (list.length ? Math.round(list.reduce((a, f) => a + (f.progress != null ? f.progress : PROGRESS[f.state] || 0), 0) / list.length) : 0);

// A report page may carry its earlier runs (data.history, written when a re-run updated the page):
// each becomes a run of its own, with the statuses that were typed on the page at that time.
function expandRuns(reports) {
  const toMap = (o) => new Map(Object.entries(o || {}).map(([k, v]) => [Number(k), v]));
  const out = [];
  for (const r of reports) {
    for (const h of (r.data && r.data.history) || []) {
      const { statuses, pics, history, ...data } = h;
      out.push({ id: r.id, title: r.title, data, statuses: toMap(statuses), pics: toMap(pics) });
    }
    out.push({ ...r, page: true });
  }
  return out;
}

// The latest report page of one server in the current quarter of the selected target, with all its runs
// (oldest first). Used by a re-run publish to update that page instead of creating a new one.
async function previousRun({ host, label }) {
  C.validateConfig();
  const quarter = await confluence.resolveReportParent(confluence.reportPeriod());
  const mine = (await listReportPages(quarter.id)).filter((r) => r.data.host === host && String(r.data.label || '') === String(label || ''));
  if (!mine.length) return null;
  const page = mine.sort((a, b) => Date.parse(a.data.date) - Date.parse(b.data.date))[mine.length - 1];
  const seen = new Set();
  const runs = expandRuns(mine).sort((a, b) => Date.parse(a.data.date) - Date.parse(b.data.date))
    .filter((r) => (seen.has(r.data.date) ? false : seen.add(r.data.date)));
  const seq = (/^SQL Server\s+(\d+)\./i.exec(page.title || '') || [])[1] || null;
  return { page, runs, seq };
}
// run -> entry of data.history (plain JSON)
const historyEntry = (r) => { const { history, ...data } = r.data; return { ...data, statuses: Object.fromEntries(r.statuses || []), pics: Object.fromEntries(r.pics || []) }; };
const RANKSTATE = { open: 0, progress: 1, done: 2 };

// Follows every finding of one server through all its runs in the quarter (oldest first):
// - a finding keeps the due date and PIC of the run where it first appeared;
// - the status typed by the PIC on any run is kept (the furthest one wins), so a new run never resets work already done;
// - a finding that is missing from a later run, while that run checked it and found it OK/info, is DONE (verified by re-check);
// - if it comes back in a later run it is reopened.
function trackServer(runs) {
  const tracked = new Map();
  for (const r of runs) {
    const present = new Set();
    for (const f of r.data.findings || []) {
      const key = titleOf(f);
      present.add(key);
      const statusText = r.statuses.get(f.no) || 'OPEN';
      const state = stateOf(statusText);
      const cur = tracked.get(key);
      if (!cur) { tracked.set(key, { ...f, title: key, state, statusText, pic: r.pics.get(f.no) || r.data.pic || '-', firstRun: r.data.date, resolvedBy: '', firstRatio: f.ratio || null, progress: null }); continue; }
      if (cur.state === 'done' && cur.resolvedBy) { cur.state = state; cur.statusText = statusText; cur.resolvedBy = ''; cur.text = f.text; continue; } // reopened
      if (cur.state === 'done' && !cur.resolvedBy) { // marked DONE by hand, but the new run still reports it: not really fixed yet
        cur.state = RANKSTATE[state] > RANKSTATE.progress ? state : 'progress'; cur.statusText = 'IN PROGRESS (still reported by the re-check)';
      } else if (RANKSTATE[state] > RANKSTATE[cur.state]) { cur.state = state; cur.statusText = statusText; }
      cur.text = f.text; // latest wording and numbers
      if (r.pics.get(f.no)) cur.pic = r.pics.get(f.no);
      // per-database finding with fewer failing databases than when it first appeared: IN PROGRESS, progress = share fixed
      if (!cur.firstRatio && f.ratio) cur.firstRatio = f.ratio; // runs published before database counts were stored: baseline from the first run that has them
      const first = cur.firstRatio, now = f.ratio;
      if (first && now && cur.state !== 'done') {
        const failedFirst = Math.max(0, first.total - first.ok);
        const failingNow = Math.max(0, now.total - now.ok);
        const fixed = Math.max(0, failedFirst - failingNow);
        if (failedFirst && fixed) {
          cur.progress = Math.min(99, Math.round((100 * fixed) / failedFirst));
          if (cur.state === 'open' || /\bDB fixed\b/i.test(cur.statusText || '')) {
            cur.state = 'progress';
            cur.statusText = `IN PROGRESS (${fixed} of ${failedFirst} DB fixed)`;
          }
        } else if (/\bDB fixed\b/i.test(cur.statusText || '')) { cur.progress = null; }
      }
    }
    const checks = r.data.checks || null;
    for (const [key, cur] of tracked) {
      if (present.has(key) || cur.state === 'done') continue;
      const st = checks ? checks[key] : 'o';
      if (st === 'o' || st === 'i') { cur.state = 'done'; cur.statusText = `DONE (verified ${String(r.data.date).slice(0, 10)})`; cur.resolvedBy = r.data.date; cur.progress = 100; }
    }
  }
  return [...tracked.values()];
}

// reports: every report page of the quarter (all runs); the newest run of a server gives its score
function summarize(reports, today = todayJakarta()) {
  const servers = [], findings = [];
  const groups = new Map();
  for (const r of expandRuns(reports)) {
    const k = `${r.data.host}|${r.data.label}`;
    if (!groups.has(k)) groups.set(k, []);
    const list = groups.get(k);
    const same = list.findIndex((x) => x.data.date === r.data.date);
    if (same < 0) list.push(r); else if (!list[same].page) list[same] = r; // the page itself wins over its copy in a history
  }
  const sortedGroups = [...groups.values()].map((l) => l.sort((a, b) => Date.parse(a.data.date) - Date.parse(b.data.date)))
    .sort((a, b) => String(a[a.length - 1].data.label || a[a.length - 1].data.server).localeCompare(String(b[b.length - 1].data.label || b[b.length - 1].data.server)));
  for (const runs of sortedGroups) {
    const r = runs[runs.length - 1];
    const own = trackServer(runs).map((f, i) => ({ ...f, no: f.no || i + 1, server: r.data.label || r.data.server, serverTitle: r.title,
      progress: f.state === 'done' ? 100 : f.progress != null ? f.progress : PROGRESS[f.state], overdue: f.state !== 'done' && Boolean(f.due) && f.due < today }));
    findings.push(...own);
    const open = (sev) => own.filter((f) => f.severity === sev && f.state !== 'done').length;
    servers.push({ r, name: r.data.label || r.data.server, score: r.data.score, rating: r.data.rating, level: r.data.level, date: r.data.date,
      runs: runs.length, firstScore: runs[0].data.score, pctDone: avgProgress(own), open: Object.fromEntries(SEVERITY_ORDER.map((s) => [s, open(s)])), total: own.length, done: own.filter((f) => f.state === 'done').length });
  }
  const bySeverity = SEVERITY_ORDER.map((sev) => {
    const l = findings.filter((f) => f.severity === sev);
    const c = (st) => l.filter((f) => f.state === st).length;
    return { sev, total: l.length, open: c('open'), progress: c('progress'), done: c('done'), pct: avgProgress(l) };
  });
  const byPic = [...new Set(findings.map((f) => f.pic))].sort().map((pic) => {
    const l = findings.filter((f) => f.pic === pic);
    const c = (st) => l.filter((f) => f.state === st).length;
    return { pic, total: l.length, open: c('open'), progress: c('progress'), done: c('done'), pct: avgProgress(l) };
  });
  const scored = servers.filter((s) => s.score != null);
  const done = findings.filter((f) => f.state === 'done').length;
  return {
    servers, findings, bySeverity, byPic,
    totals: {
      servers: servers.length, findings: findings.length, done, pct: avgProgress(findings),
      overdue: findings.filter((f) => f.overdue).length,
      avgScore: scored.length ? Math.round(scored.reduce((a, s) => a + s.score, 0) / scored.length) : null,
    },
  };
}

// ---------- building the pages ----------
const lvl = (level) => ({ ok: 'ok', warn: 'warn', crit: 'crit' }[level] || 'na');
const STATE_MACRO = { open: ['Grey', 'OPEN'], progress: ['Yellow', 'IN PROGRESS'], done: ['Green', 'DONE'] };
const stateMacro = (st) => C.statusMacro(...STATE_MACRO[st]);
const link = (title, label) => ({ html: `<ac:link><ri:page ri:content-title="${esc(title)}" /><ac:plain-text-link-body><![CDATA[${label}]]></ac:plain-text-link-body></ac:link>` });
const barText = (p) => ({ html: `<code>${esc(C.bar(p))}</code> ${p}%` });
const TILE = { ok: '#e3fcef', warn: '#fff7d6', crit: '#ffebe6', info: '#deebff', na: '#f4f5f7' };
const tile = (k, big, small, label) => `<td class="highlight-${TILE[k]}" data-highlight-colour="${TILE[k]}"><p style="text-align: center;"><span style="font-size: 12px;">${esc(label)}</span></p><h2 style="text-align: center;">${esc(big)}</h2><p style="text-align: center;">${esc(small)}</p></td>`;
const panel = (title, body) => `<ac:structured-macro ac:name="panel"><ac:parameter ac:name="title">${esc(title)}</ac:parameter><ac:parameter ac:name="borderColor">#0a74c9</ac:parameter><ac:parameter ac:name="titleBGColor">#e9f2ff</ac:parameter><ac:parameter ac:name="borderStyle">solid</ac:parameter><ac:rich-text-body>${body}</ac:rich-text-body></ac:structured-macro>`;
const when = (iso) => new Date(iso).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'Asia/Jakarta' });

function header(title, subtitle) {
  return `<table data-layout="full-width" style="width: 100%;"><colgroup><col style="width: 240px;" /><col /></colgroup><tbody><tr><td>${C.logoCell()}</td><td><h1>${esc(title)}</h1><p><strong>${esc(C.GROUP_NAME)}</strong></p><p><em>${esc(subtitle)}</em></p></td></tr></tbody></table>`;
}
function signOff(reviewer, acknowledger) {
  const name = (n) => (n ? `<p><strong>${esc(n)}</strong></p>` : '<p><em>(name to be filled in)</em></p>');
  const sign = '<p><span style="color: #6b778c;">Signature / date:</span></p><p>&#160;</p>';
  return `<table data-layout="full-width" style="width: 100%;"><colgroup><col style="width: 50%;" /><col style="width: 50%;" /></colgroup><tbody><tr><td>${panel('Reviewed by Team Lead DBA', name(reviewer) + sign)}</td><td>${panel('Acknowledged by Team Lead Ops', name(acknowledger) + sign)}</td></tr></tbody></table>`;
}
const sevSummaryTable = (rows) => C.table(['Severity', 'Total', 'Open', 'In progress', 'Done', 'Completion'],
  rows.map((r) => [C.severityMacro(r.sev), String(r.total), String(r.open), String(r.progress), String(r.done), barText(r.pct)]));

function buildExecutive({ period, sum, generatedAt, reviewer, acknowledger, remediationTitle }) {
  const t = sum.totals, out = [];
  out.push(header(`EXECUTIVE DASHBOARD - SQL SERVER HEALTH CHECK Q${period.q} ${period.year}`, `Generated ${when(generatedAt)}. Condition of all servers checked this quarter and completion of their findings.`));
  const worst = sum.servers.some((s) => s.level === 'crit') ? 'crit' : sum.servers.some((s) => s.level === 'warn') ? 'warn' : sum.servers.length ? 'ok' : 'na';
  out.push(`<table data-layout="full-width" style="width: 100%;"><tbody><tr>${[
    tile('info', String(t.servers), 'with a health check report', 'Servers checked'),
    tile(worst, t.avgScore == null ? '-' : `${t.avgScore} / 100`, 'average of the latest scores', 'Average health score'),
    tile(t.findings ? 'warn' : 'ok', String(t.findings), `${t.done} done`, 'Findings'),
    tile(t.pct >= 80 ? 'ok' : t.pct >= 40 ? 'warn' : t.findings ? 'crit' : 'ok', `${t.pct}%`, `${t.done} of ${t.findings} findings done, the rest counted by progress`, 'Completion'),
    tile(t.overdue ? 'crit' : 'ok', String(t.overdue), 'past target date, not done', 'Overdue'),
  ].join('')}</tr></tbody></table>`);

  out.push('<h2>Server health summary</h2>');
  if (!sum.servers.length) out.push('<p>No Server Health Check Report was found for this quarter yet.</p>');
  else out.push(C.table(['Server', 'Health score', 'Rating', 'Open Critical', 'Open High', 'Open Medium', 'Open Low', 'Completion', 'Checked on', 'Report'],
    sum.servers.map((s) => [
      { html: `<strong>${esc(s.name)}</strong>` },
      C.lozenge(lvl(s.level), s.score == null ? 'NOT RATED' : s.runs > 1 && s.firstScore != null && s.firstScore !== s.score ? `${s.firstScore} → ${s.score} / 100` : `${s.score} / 100`),
      s.rating || '-',
      ...SEVERITY_ORDER.map((sev) => String(s.open[sev])),
      barText(s.pctDone),
      when(s.date),
      link(s.r.title, 'Open report'),
    ])));

  out.push('<h2>Findings by severity</h2>', sevSummaryTable(sum.bySeverity));
  out.push(`<p>Details per finding, PIC and target date: ${link(remediationTitle, remediationTitle).html}.</p>`);
  out.push(C.noteMacro('info', `<p><strong>How the numbers are made:</strong> read from the Status column of the findings table of each report page (OPEN, IN PROGRESS, DONE). Completion = average progress of all findings (DONE 100%, IN PROGRESS the share of databases fixed or 50%, OPEN 0%). When a server is checked again and published, its report page is updated (same number, new score in the title) and findings are followed across its runs: the status you typed is kept (unless the new run still reports it, then a manual DONE becomes IN PROGRESS), a finding that the new run no longer reports (and that was actually checked) becomes DONE automatically, and a finding that comes back is reopened. A per-database finding with fewer failing databases than at first becomes IN PROGRESS (x of y DB fixed). The score is from the newest run (first → latest when the server was re-checked).</p>`));
  out.push('<h2>Approval</h2>', signOff(reviewer, acknowledger));
  return out.join('\n');
}

function buildRemediation({ period, sum, generatedAt, reviewer, acknowledger, executiveTitle }) {
  const out = [];
  out.push(header(`REMEDIATION DASHBOARD - SQL SERVER HEALTH CHECK Q${period.q} ${period.year}`, `Generated ${when(generatedAt)}. Findings by severity with PIC, target date and progress.`));
  out.push('<h2>Progress by severity</h2>', sevSummaryTable(sum.bySeverity));
  if (sum.byPic.length) {
    out.push('<h2>Progress by PIC</h2>', C.table(['PIC', 'Total', 'Open', 'In progress', 'Done', 'Completion'],
      sum.byPic.map((r) => [r.pic, String(r.total), String(r.open), String(r.progress), String(r.done), barText(r.pct)])));
  }
  out.push('<h2>All findings</h2>');
  const rank = (f) => SEVERITY_ORDER.indexOf(f.severity);
  const list = [...sum.findings].sort((a, b) => (rank(a) - rank(b)) || String(a.due).localeCompare(String(b.due)));
  if (!list.length) out.push('<p>No finding was recorded for this quarter.</p>');
  else out.push(C.table(['Severity', 'Server', 'Finding', 'PIC', 'Target date', 'Status', 'Progress', 'Flag'],
    list.map((f) => [
      C.severityMacro(f.severity), link(f.serverTitle, f.server), f.text, f.pic, f.due ? when(`${f.due}T12:00:00+07:00`) : '-',
      stateMacro(f.state), barText(f.progress), f.overdue ? C.statusMacro('Red', 'OVERDUE') : '',
    ])));
  out.push(C.noteMacro('info', `<p><strong>Progress:</strong> OPEN = 0%, IN PROGRESS = share of databases fixed (or 50% when set by hand), DONE = 100% (set by hand or verified by a re-check that no longer reports it). Update the Status column in the Server Health Check Report page, then press <em>Update dashboards</em> in the Health Check tool. See also ${link(executiveTitle, executiveTitle).html}.</p>`));
  out.push('<h2>Approval</h2>', signOff(reviewer, acknowledger));
  return out.join('\n');
}

// ---------- publishing ----------
async function upsertPage({ title, legacyTitle, html, parentId }) {
  // a page made by an older version under the old title is renamed, not duplicated
  const existing = (await C.findPage(title)) || (legacyTitle ? await C.findPage(legacyTitle) : null);
  const body = { storage: { value: html, representation: 'storage' } };
  let page;
  if (existing) {
    const cur = await C.request('GET', `/rest/api/content/${encodeURIComponent(existing.id)}?expand=version`);
    page = await C.request('PUT', `/rest/api/content/${encodeURIComponent(existing.id)}`, {
      id: String(cur.id), type: 'page', title, space: { key: C.spaceKey() }, version: { number: Number(cur.version.number) + 1 },
      ancestors: [{ id: String(parentId) }], body,
    });
  } else {
    page = await C.request('POST', '/rest/api/content', { type: 'page', title, space: { key: C.spaceKey() }, ancestors: [{ id: String(parentId) }], body });
  }
  for (const a of C.getAssetAttachments()) {
    try { await C.uploadAttachment(page.id, a.filename, a.contentType, a.data); } catch (err) { if (!existing) throw err; }
  }
  await C.setFullWidth(page.id);
  return { id: page.id, title: page.title || title, url: C.pageUrl(page), updated: Boolean(existing) };
}

async function listReportPages(parentId) {
  const reports = [];
  for (let start = 0; ; ) {
    const r = await C.request('GET', `/rest/api/content/${encodeURIComponent(parentId)}/child/page?limit=50&start=${start}&expand=body.storage`);
    const list = r.results || [];
    for (const page of list) {
      if (!REPORT_TITLE.test(page.title || '')) continue;
      reports.push(...parseReportPages(page));
    }
    if (list.length < 50) break;
    start += list.length;
  }
  return reports;
}

async function refresh({ reviewer = '', acknowledger = '' } = {}) {
  C.validateConfig();
  const period = confluence.reportPeriod();
  const quarter = await confluence.resolveReportParent(period);
  const reports = await listReportPages(quarter.id); // all runs: summarize follows each finding across them
  const sum = summarize(reports);
  const generatedAt = new Date().toISOString();
  const executiveTitle = `SQL Server 000. Executive Dashboard Q${period.q} ${period.year}`;
  const remediationTitle = `SQL Server 000. Remediation Dashboard Q${period.q} ${period.year}`;
  const executive = await upsertPage({ title: executiveTitle, legacyTitle: `Executive Dashboard Q${period.q} ${period.year}`, parentId: quarter.id,
    html: buildExecutive({ period, sum, generatedAt, reviewer, acknowledger, remediationTitle }) });
  const remediation = await upsertPage({ title: remediationTitle, legacyTitle: `Remediation Dashboard Q${period.q} ${period.year}`, parentId: quarter.id,
    html: buildRemediation({ period, sum, generatedAt, reviewer, acknowledger, executiveTitle }) });
  return { servers: sum.totals.servers, findings: sum.totals.findings, completion: sum.totals.pct, executive, remediation };
}

module.exports = { refresh, parseReportPage, parseReportPages, summarize, latestPerServer, buildExecutive, buildRemediation, stateOf, trackServer, previousRun, historyEntry, expandRuns };
