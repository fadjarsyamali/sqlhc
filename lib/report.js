'use strict';
// Builds the Word (.docx) health-check report from the same data the charts use.

const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./config');
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, ShadingType,
  ImageRun, Header, Footer, PageNumber, AlignmentType, HeadingLevel, BorderStyle, PageBreak, TabStopType, TableLayoutType,
} = require('docx');

const BLUE = '00529C';
const ORANGE = 'F37021';
const GREY = '5B6770';
const LINE = 'C9D1D9';
const STATUS = {
  ok: { text: 'Good', fill: 'DFF3E6', color: '176B3A' },
  warn: { text: 'Needs attention', fill: 'FFF1CC', color: '8A5A00' },
  crit: { text: 'Critical', fill: 'FBD9D7', color: '9B1C1C' },
  na: { text: 'Info', fill: 'E8ECF0', color: GREY },
  nc: { text: 'Not checked', fill: 'E8ECF0', color: GREY },
};
const RANK = { na: 0, ok: 1, warn: 2, crit: 3 };
const FONT = 'Calibri';
const CONTENT_W = 9638; // A4 with 2 cm margins, in twips

const recommend = require('./recommend');
const RECS = recommend.METRIC_RECS;

const fmtNum = (v) => (v == null || !Number.isFinite(Number(v)) ? '-' : Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : (Math.round(v * 100) / 100).toLocaleString('en-US'));
const withUnit = (v, unit) => (v == null ? '-' : `${fmtNum(v)}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`);
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' }) : '-');
const gbMax = (mb) => (mb >= 2147483647 ? 'Unlimited (default 2,147,483,647 MB)' : gb(mb));
const gb = (mb) => (mb ? `${(mb / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} GB` : '-');

// ---------- logo ----------
function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { type: 'png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: 'jpg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

function loadLogo() {
  const dir = path.join(__dirname, '..', 'assets');
  const candidates = [process.env.BRI_LOGO, ...['bri-logo.png', 'bri-logo.jpg', 'bri-logo.jpeg'].map((n) => path.join(dir, n))].filter(Boolean);
  for (const f of candidates) {
    try {
      const data = fs.readFileSync(f);
      const s = imageSize(data);
      if (s && s.w && s.h) return { data, type: s.type, w: s.w, h: s.h };
    } catch { /* next */ }
  }
  return null;
}

// ---------- analysis ----------
function breachShare(series, c) {
  const th = (c.thresholds || []).filter((t) => t.level === 'warn' || t.level === 'crit');
  if (!th.length) return null;
  const warnV = Math.min(...th.map((t) => t.v)), critV = (c.thresholds.find((t) => t.level === 'crit') || {}).v;
  const pts = series.data.filter((v) => v != null);
  if (!pts.length) return null;
  const hit = (v, t) => (c.dir === 'low' ? v < t : v >= t);
  const wPct = (pts.filter((v) => hit(v, c.dir === 'low' ? Math.max(...th.map((t) => t.v)) : warnV)).length / pts.length) * 100;
  const cPct = critV != null ? (pts.filter((v) => hit(v, critV)).length / pts.length) * 100 : 0;
  return { warn: wPct, crit: cPct };
}

function conclude(c) {
  if (!c.series.length) {
    const hint = c.id === 'procio' ? ' Collectors created before this feature was added do not include the Process I/O counters; run a new collection so the I/O-heavy processes become visible.' : '';
    return { level: 'na', text: `The counters for this metric were not found in the Perfmon data, so it cannot be analyzed.${hint}` };
  }
  if (c.id === 'procio' && c.procTable && c.procTable.length) {
    const t = c.procTable[0];
    const peak = t.peakAt ? ` at ${t.peakAt}` : '';
    const sql = c.procTable.find((x) => /^sqlservr$/i.test(x.name));
    const others = c.procTable.filter((x) => x !== t && !/^sqlservr$/i.test(x.name)).slice(0, 3).map((x) => `${x.name} (${fmtNum(x.avg)} MB/s)`).join(', ');
    return { level: 'na', text: `The process with the highest average I/O is ${t.name}: ${fmtNum(t.avg)} MB/s (${fmtNum(t.share)}% of measured process I/O), peak ${fmtNum(t.max)} MB/s${peak}.${sql ? ` SQL Server (sqlservr) averages ${fmtNum(sql.avg)} MB/s.` : ''}${others ? ` Other top processes: ${others}.` : ''} This counter covers all process I/O (including network), and processes started after the collection began are not recorded.` };
  }
  const hasTh = (c.thresholds || []).length > 0;
  const parts = c.series.map((s) => `${s.name}: average ${withUnit(s.avg, c.unit)}, peak ${withUnit(s.max, c.unit)}`);
  const stats = parts.join('; ');
  if (!hasTh) {
    return { level: 'na', text: `This metric is informational and has no standard threshold. ${stats}. Compare with the capacity available on the server or storage to judge whether it is sufficient.` };
  }
  const worst = c.series.reduce((w, s) => (RANK[s.level] > RANK[w.level] ? s : w), c.series[0]);
  if (c.level === 'ok') {
    return { level: 'ok', text: `All values stayed within the recommended limits during the observation period. ${stats}. No action is needed.` };
  }
  const share = breachShare(worst, c);
  const label = c.level === 'crit' ? 'the critical threshold' : 'the warning threshold';
  const shareTxt = share ? ` For ${worst.name}, about ${fmtNum(share.warn)}% of samples exceeded the warning limit${share.crit > 0 ? ` and ${fmtNum(share.crit)}% exceeded the critical limit` : ''}.` : '';
  const rec = RECS[c.id] ? ` Recommendation: ${RECS[c.id]}` : '';
  return { level: c.level, text: `The current value of ${worst.name} (${withUnit(worst.avg, c.unit)} average, peak ${withUnit(worst.max, c.unit)}) reaches ${label}.${shareTxt} ${stats}.${rec}`.replace(/\s+/g, ' ') };
}

// ---------- docx helpers ----------
const run = (text, o = {}) => new TextRun({ text: String(text), font: FONT, size: o.size || 21, bold: o.bold, color: o.color, italics: o.italics });
const para = (text, o = {}) => new Paragraph({
  spacing: { after: o.after ?? 120, before: o.before ?? 0, line: 300 },
  alignment: o.align, keepNext: o.keepNext,
  children: Array.isArray(text) ? text : [run(text, o)],
});
const bullet = (text) => new Paragraph({ bullet: { level: 0 }, spacing: { after: 60, line: 290 }, children: [run(text)] });
const h1 = (text) => new Paragraph({ heading: HeadingLevel.HEADING_1, keepNext: true, spacing: { before: 320, after: 160 }, children: [new TextRun({ text, font: FONT, size: 30, bold: true, color: BLUE })], border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: ORANGE, space: 4 } } });
const h2 = (text) => new Paragraph({ heading: HeadingLevel.HEADING_2, keepNext: true, spacing: { before: 240, after: 100 }, children: [new TextRun({ text, font: FONT, size: 25, bold: true, color: BLUE })] });
const h3 = (text) => new Paragraph({ heading: HeadingLevel.HEADING_3, keepNext: true, spacing: { before: 200, after: 80 }, children: [new TextRun({ text, font: FONT, size: 22, bold: true, color: '1B2430' })] });

const border = { style: BorderStyle.SINGLE, size: 4, color: LINE };
const borders = { top: border, bottom: border, left: border, right: border };
function cell(text, w, o = {}) {
  return new TableCell({
    width: { size: w, type: WidthType.DXA }, borders, margins: o.dense ? { top: 50, bottom: 50, left: 70, right: 70 } : { top: 70, bottom: 70, left: 110, right: 110 },
    shading: o.fill ? { type: ShadingType.CLEAR, fill: o.fill, color: 'auto' } : undefined,
    children: [new Paragraph({ alignment: o.align, spacing: { after: 0 }, children: [run(text, { bold: o.bold, color: o.color, size: o.size || 20 })] })],
  });
}
function table(widths, header, rows, o = {}) {
  const total = widths.reduce((a, b) => a + b, 0);
  const dense = o.size && o.size < 20 ? { size: o.size, dense: true } : {};
  const head = header ? [new TableRow({ tableHeader: true, children: header.map((t, i) => cell(t, widths[i], { ...dense, fill: BLUE, color: 'FFFFFF', bold: true, align: i > 0 && o.numFrom != null && i >= o.numFrom ? AlignmentType.RIGHT : undefined })) })] : [];
  const body = rows.map((r) => new TableRow({ cantSplit: true, children: r.map((v, i) => {
    if (v && typeof v === 'object') return cell(v.text, widths[i], { ...dense, ...v });
    return cell(v, widths[i], { ...dense, bold: o.keyCol && i === 0, fill: o.keyCol && i === 0 ? 'EEF3F8' : undefined, align: i > 0 && o.numFrom != null && i >= o.numFrom ? AlignmentType.RIGHT : undefined });
  }) }));
  // fixed layout keeps the table inside the page width: long text wraps instead of running off the page
  return new Table({ width: { size: total, type: WidthType.DXA }, layout: TableLayoutType.FIXED, columnWidths: widths, rows: [...head, ...body] });
}

// Column widths from the content (header and longest cells), always summing to the page width.
function autoWidths(cols, rows, total = CONTENT_W) {
  const weight = cols.map((h, i) => {
    const longest = rows.reduce((m, r) => Math.max(m, String(r[i] == null ? '' : r[i]).length), 0);
    const word = Math.max(...String(h).split(/\s+/).map((x) => x.length)) + 3; // widest header word: headers must not break mid-word
    return Math.max(6, word, Math.min(46, Math.max(String(h).length * 0.8, Math.min(longest, 46))));
  });
  const n = cols.length;
  if (!n) return [];
  const sum = weight.reduce((a, b) => a + b, 0);
  // Very wide tables (many columns) cannot give every column 640 twips: lower the floor so that every width
  // stays a positive integer and the widths still add up to the page width.
  const min = Math.max(1, Math.min(640, Math.floor(total / n)));
  const w = weight.map((x) => Math.max(min, Math.floor((x / sum) * total)));
  let over = w.reduce((a, b) => a + b, 0) - total;
  while (over > 0) {
    const k = w.indexOf(Math.max(...w));
    const cut = Math.min(over, w[k] - min);
    if (cut <= 0) break; // every column is already at the floor
    w[k] -= cut; over -= cut;
  }
  if (over < 0) { const k = w.indexOf(Math.max(...w)); w[k] -= over; }
  return w;
}
const fontFor = (n) => (n >= 8 ? 15 : n >= 6 ? 16 : n >= 5 ? 18 : 20);
const statusCell = (lvl) => ({ text: STATUS[lvl].text, fill: STATUS[lvl].fill, color: STATUS[lvl].color, bold: true });
const gap = () => new Paragraph({ spacing: { after: 120 }, children: [] });

function chartImage(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  const s = imageSize(buf);
  if (!s || s.type !== 'png' || !s.w || !s.h) return null;
  const width = 600;
  return new Paragraph({ alignment: AlignmentType.CENTER, keepNext: true, spacing: { after: 100 },
    children: [new ImageRun({ type: 'png', data: buf, transformation: { width, height: Math.round((width * s.h) / s.w) }, altText: { title: 'Chart', description: 'Perfmon metric chart', name: 'chart' } })] });
}


const codeBlock = (text) => new Paragraph({
  spacing: { after: 120, line: 260 }, shading: { type: ShadingType.CLEAR, fill: 'F3F5F7', color: 'auto' },
  border: { left: { style: BorderStyle.SINGLE, size: 12, color: GREY, space: 6 } },
  children: String(text).split('\n').map((line, i) => new TextRun({ text: line, font: 'Consolas', size: 18, break: i ? 1 : undefined })),
});
const RISK_STYLE = { High: 'crit', Medium: 'warn', Low: 'ok' };
const riskCell = (r) => statusCellRaw(r, RISK_STYLE[r] || 'na');
function statusCellRaw(text, lvl) { return { text, fill: STATUS[lvl].fill, color: STATUS[lvl].color, bold: true }; }
const dateOnly = (d) => (d ? new Date(d).toLocaleDateString('en-US', { dateStyle: 'long' }) : '-');
const scoring = require('./score');
const { buildSqlModel } = require('./reportmodel');

// ---------- findings classification + PIC + due dates (placed at the very start of both reports) ----------
const COMMIT_TEXT = 'I commit to resolving critical health check findings within 1 month, and non-critical findings within 3 months at the latest.';
function addMonths(date, n) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return d;
}
// items: [{ text, steps, critical }] ; critical items are due in 1 month, all others in 3 months.
// The Status column is left empty on purpose: the PIC fills it in while working through the findings.
function findingsSection({ items, pic, date }) {
  const out = [];
  out.push(new Paragraph({ spacing: { before: 120, after: 80 }, children: [new TextRun({ text: 'Findings Classification and Remediation Commitment', font: FONT, size: 28, bold: true, color: BLUE })] }));
  if (!items.length) {
    out.push(para('No finding requires remediation based on this health check.', { after: 100 }));
  } else {
    const rows = items.map((f, i) => [String(i + 1), f.text,
      f.critical ? statusCellRaw('Critical', 'crit') : statusCellRaw('Non-critical', 'warn'),
      f.steps || 'Review the detail of this finding in the report and correct it.',
      pic, dateOnly(addMonths(date, f.critical ? 1 : 3)), '']);
    out.push(table([420, 2150, 1150, 2900, 1000, 1150, 868], ['No', 'Finding', 'Classification', 'Remediation steps', 'PIC', 'Remediation due date', 'Status'], rows, { size: 16 }));
    out.push(para(`Due dates are counted from the health check date (${dateOnly(date)}): critical findings 1 month, non-critical findings 3 months. The Status column is for the PIC to fill in.`, { italics: true, color: GREY, size: 19, before: 60, after: 60 }));
    out.push(recheckNote(items, date));
  }
  out.push(para([run('PIC Health Check: ', { bold: true }), run(pic)], { before: 60, after: 20 }));
  out.push(para(COMMIT_TEXT, { italics: true, after: 160 }));
  return out;
}
// Reminder to run the health check again on the day after each due date.
function recheckNote(items, date) {
  const dayAfter = (n) => { const d = addMonths(date, n); d.setDate(d.getDate() + 1); return dateOnly(d); };
  const parts = [];
  if (items.some((f) => f.critical)) parts.push(`${dayAfter(1)} (after the critical findings are due)`);
  if (items.some((f) => !f.critical)) parts.push(`${dayAfter(3)} (after the non-critical findings are due)`);
  return new Paragraph({
    spacing: { before: 60, after: 100, line: 290 }, shading: { type: ShadingType.CLEAR, fill: 'FFF1CC', color: 'auto' },
    border: { left: { style: BorderStyle.SINGLE, size: 24, color: ORANGE, space: 6 } },
    children: [run('Reminder: ', { bold: true, color: '8A5A00' }), run(`run the Health Check again on or after ${parts.join(' and on or after ')} to verify that the remediation is complete.`)],
  });
}
function scoreRow(sc) { return ['Health score', { text: sc.score == null ? 'Not rated' : `${sc.score} / 100 (${sc.label})`, fill: STATUS[sc.level] ? STATUS[sc.level].fill : undefined, color: STATUS[sc.level] ? STATUS[sc.level].color : undefined, bold: true }]; }

function procTable(rows) {
  return table([2200, 1100, 1100, 1000, 1000, 1000, 2238], ['Process', 'Average (MB/s)', 'Peak (MB/s)', 'Read', 'Write', 'Share (%)', 'Peak time'],
    rows.map((r) => [r.name, fmtNum(r.avg), fmtNum(r.max), fmtNum(r.read), fmtNum(r.write), fmtNum(r.share), { text: r.peakAt || '-' }]), { numFrom: 1 });
}

// ---------- main ----------
async function buildDocx({ sess, st, charts, images = {}, partial = false, pic = '' }) {
  const info = sess.info || {};
  const meta = (st && st.meta) || {};
  const generated = new Date();
  const logo = loadLogo();

  // overall status uses only metrics that have thresholds
  const judged = charts.filter((c) => (c.thresholds || []).length && c.series.length);
  const counts = { ok: 0, warn: 0, crit: 0 };
  judged.forEach((c) => { counts[c.level] = (counts[c.level] || 0) + 1; });
  const overall = counts.crit ? 'crit' : counts.warn ? 'warn' : 'ok';
  const findings = judged.filter((c) => c.level === 'warn' || c.level === 'crit').sort((a, b) => RANK[b.level] - RANK[a.level]);
  const samples = charts.reduce((n, c) => Math.max(n, (c.labels || []).length), 0);

  const R = recommend.build({ info, charts, healthDate: generated });
  const startMs = meta.startedAt || null;
  const endMs = meta.stoppedAt || (st && st.file && st.file.mtimeMs) || meta.endsAt || null;

  const children = [];

  // ----- title block -----
  children.push(new Paragraph({ spacing: { before: 200, after: 40 }, children: [new TextRun({ text: 'SQL SERVER HEALTH CHECK REPORT', font: FONT, size: 40, bold: true, color: BLUE })] }));
  children.push(new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: `Server ${info.serverName || sess.host}${sess.label ? ` (${sess.label})` : ''}`, font: FONT, size: 28, color: '1B2430' })] }));
  children.push(new Paragraph({ spacing: { after: 200 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: ORANGE, space: 6 } },
    children: [run(`Generated ${fmtDate(generated.getTime())} using Windows Performance Monitor (Perfmon)`, { color: GREY, size: 20 })] }));

  // ----- findings classification + PIC (first table of the document) -----
  const osItems = R.plan.map((r) => ({ text: r.name, steps: r.steps, critical: r.risk === 'High' }));
  children.push(...findingsSection({ items: osItems, pic, date: generated }));

  // ----- 1. executive summary -----
  children.push(h1('1. Executive Summary'));
  const osScore = scoring.score(judged.map((c) => c.level));
  children.push(table([2600, CONTENT_W - 2600], null, [
    ['Overall status', statusCell(overall)],
    scoreRow(osScore),
    ['Health check date', dateOnly(generated)],
    ['Server', `${sess.label ? `${sess.label} - ` : ''}${info.serverName || '-'} (${sess.host})`],
    ['SQL Server', `${info.edition || '-'}, version ${info.version || '-'} ${info.level || ''}`.trim()],
    ['Observation period', startMs ? `${fmtDate(startMs)} to ${fmtDate(endMs)}` : '-'],
    ['Interval and sample count', `${meta.intervalSec ? `${meta.intervalSec} seconds` : '-'}, ${samples.toLocaleString('en-US')} data points`],
    ['Metric results', `${counts.ok} good, ${counts.warn} need attention, ${counts.crit} critical (out of ${judged.length} metrics with thresholds)`],
  ], { keyCol: true }));
  children.push(gap());
  if (partial) children.push(para('Note: the Perfmon collection was still running when the report was generated, so the report only covers the data collected so far.', { italics: true, color: '8A5A00' }));

  const sumTxt = findings.length
    ? `Based on the Perfmon data during the observation period, ${findings.length} metric(s) require follow-up. The summary of findings and recommendations is below.`
    : 'Based on the Perfmon data during the observation period, all metrics with thresholds are in good condition. No significant CPU, memory, disk, or blocking pressure was found.';
  children.push(para(sumTxt));
  if (findings.length) {
    children.push(h3('Key findings'));
    findings.forEach((c) => {
      const w = c.series.reduce((x, s) => (RANK[s.level] > RANK[x.level] ? s : x), c.series[0]);
      children.push(bullet(`${c.title} (${STATUS[c.level].text}): ${w.name} average ${withUnit(w.avg, c.unit)}, peak ${withUnit(w.max, c.unit)}.`));
    });
    children.push(h3('Priority recommendations'));
    findings.filter((c) => RECS[c.id]).forEach((c) => children.push(bullet(`${c.title}: ${RECS[c.id]}`)));
  }

  const cfgActions = R.config.filter((r) => r.action);
  if (cfgActions.length) {
    children.push(h3('Configuration recommendations'));
    cfgActions.forEach((r) => children.push(bullet(`${r.title}: currently ${r.current}, recommended ${r.recommended}.`)));
  }

  // ----- 2. server spec & config -----
  children.push(h1('2. Server Specification and Configuration'));
  children.push(h2('2.1 SQL Server Instance'));
  const uptimeDays = info.startTime ? Math.max(0, (generated.getTime() - Date.parse(info.startTime)) / 86400000) : null;
  children.push(table([3200, CONTENT_W - 3200], ['Parameter', 'Value'], [
    ['Server name', info.serverName || '-'],
    ['Connection address', sess.host],
    ['Machine name', info.machineName || '-'],
    ['Instance', info.instance || 'Default instance'],
    ['Edition', info.edition || '-'],
    ['Version / service level', `${info.version || '-'} / ${info.level || '-'}`],
    ['Logical CPU', info.cpuCount ?? 'Not available'],
    ['Physical memory', gb(info.memoryMb)],
    ['Max server memory', gbMax(info.maxServerMemoryMb)],
    ['Always On Availability Groups', info.hadr ? 'Enabled' : 'Disabled'],
    ['SQL Server started', info.startTime ? `${fmtDate(Date.parse(info.startTime))} (${Math.floor(uptimeDays)} days)` : '-'],
  ], { keyCol: true }));

  children.push(h2('2.2 Perfmon collection configuration'));
  children.push(table([3200, CONTENT_W - 3200], ['Parameter', 'Value'], [
    ['Data Collector Set', cfg.NAME],
    ['Planned duration', meta.label || '-'],
    ['Sample interval', meta.intervalSec ? `${meta.intervalSec} seconds` : '-'],
    ['Start', fmtDate(startMs)],
    ['End', fmtDate(endMs)],
    ['Data file (CSV)', st && st.file ? st.file.name : '-'],
    ['Number of data points', samples.toLocaleString('en-US')],
  ], { keyCol: true }));

  children.push(h2('2.3 Configuration notes'));
  const notes = [];
  if (info.maxServerMemoryMb && info.memoryMb) {
    const ratio = info.maxServerMemoryMb / info.memoryMb;
    if (info.maxServerMemoryMb >= 2147483647 || ratio >= 0.95) notes.push('Max server memory is not capped or is almost equal to physical memory. Leave memory for the OS (usually at least 10 percent or 4 GB) to avoid paging.');
    else notes.push(`Max server memory is ${gbMax(info.maxServerMemoryMb)} of ${gb(info.memoryMb)} physical memory (${fmtNum(ratio * 100)}%), leaving room for the OS.`);
  }
  if (info.hadr) notes.push('Always On Availability Groups is enabled on this instance. Make sure metrics from the secondary replicas are monitored separately.');
  if (info.limited) notes.push('The login used does not have VIEW SERVER STATE, so instance CPU and memory data is limited.');
  if (uptimeDays != null && uptimeDays < 1) notes.push('SQL Server restarted less than one day ago. The buffer pool is not warm yet, so PLE and hit ratio may not reflect normal conditions.');
  if (!notes.length) notes.push('No specific configuration notes.');
  notes.forEach((n) => children.push(bullet(n)));

  // ----- 3. metrics -----
  children.push(new Paragraph({ children: [new PageBreak()] }));
  children.push(h1('3. Metric Results and Conclusions'));
  children.push(para('Each metric comes with a chart, statistics over the observation period, reference thresholds, and a conclusion. Status is calculated from the average of roughly the last 10 percent of the data against the thresholds.', { color: GREY }));
  let group = '';
  const summaryRows = [];
  for (const c of charts) {
    const concl = conclude(c);
    summaryRows.push([c.group, c.title, c.series.length ? statusCell(concl.level) : statusCell('na')]);
    if (c.group !== group) { group = c.group; children.push(h2(`3.${[...new Set(charts.map((x) => x.group))].indexOf(group) + 1} ${group}`)); }
    children.push(h3(`${c.title}${c.unit ? ` (${c.unit})` : ''}`));
    const img = chartImage(images[c.id]);
    if (img) children.push(img);
    if (c.series.length) {
      children.push(table([3600, 1400, 1400, 1400, 1838], ['Series', 'Average', 'Maximum', 'Last', 'Status'],
        c.series.map((s) => [s.name, fmtNum(s.avg), fmtNum(s.max), fmtNum(s.last), statusCell((c.thresholds || []).length ? s.level : 'na')]), { numFrom: 1 }));
    }
    if (c.procTable && c.procTable.length) {
      children.push(para('Processes with the highest I/O during the observation period', { bold: true, before: 140, after: 60, keepNext: true }));
      children.push(procTable(c.procTable));
    }
    const thTxt = (c.thresholds || []).length ? c.thresholds.map((t) => t.label).join('; ') : 'None (informational)';
    children.push(para([run('Thresholds: ', { bold: true }), run(thTxt)], { before: 100, after: 60 }));
    children.push(para([run('Basis: ', { bold: true }), run(c.src || '-', { color: GREY })], { after: 60 }));
    children.push(new Paragraph({ spacing: { after: 160, line: 300 }, shading: { type: ShadingType.CLEAR, fill: STATUS[concl.level].fill, color: 'auto' },
      border: { left: { style: BorderStyle.SINGLE, size: 24, color: STATUS[concl.level].color, space: 6 } },
      children: [run('Conclusion: ', { bold: true, color: STATUS[concl.level].color }), run(concl.text)] }));
  }

  // ----- 4. recommendations -----
  children.push(h1('4. Recommendations'));
  children.push(para('Recommendations are derived from the instance configuration and Perfmon trends. The suggested values are guideline starting points; test them first outside peak hours or in a non-production environment, then monitor the impact.', { color: GREY }));

  children.push(h2('4.1 Workload character'));
  const W = R.workload;
  children.push(para([run('Analysis result: ', { bold: true }), run(W.type === 'Undetermined' ? W.type : `Leans ${W.type}`, { bold: true, color: BLUE }), run(`  (confidence ${W.confidence.toLowerCase()})`, { color: GREY })], { after: 80 }));
  children.push(para(W.summary));
  if (W.evidence.length) {
    children.push(table([2900, 1700, 1100, 3938], ['Indicator', 'Value', 'Leans', 'Explanation'],
      W.evidence.map((e) => [e.label, e.value, e.lean, e.note]), { keyCol: true }));
    children.push(para('This classification is heuristic and based on Perfmon counters, not query analysis. Use it as a starting point and validate it with Query Store or wait statistics.', { italics: true, color: GREY, size: 19, before: 80 }));
  }

  children.push(h2('4.2 Instance configuration'));
  R.config.forEach((r) => {
    children.push(h3(r.title));
    children.push(table([2200, 3719, 3719], ['', 'Current', 'Recommended'], [[ 'Value', r.current, r.recommended ], [ 'Risk level', riskCell(r.risk), r.action ? 'Action required' : 'No action' ]], { keyCol: true }));
    children.push(para(r.detail, { before: 80 }));
    if (r.action && r.tsql) children.push(codeBlock(r.tsql));
  });

  children.push(h2('4.3 Perfmon findings'));
  const findingsRecs = [...R.metrics, ...(R.proc && R.proc.action ? [R.proc] : [])];
  if (findingsRecs.length) {
    findingsRecs.forEach((r) => children.push(bullet(`${r.title} (${r.risk.toLowerCase()} risk): ${r.detail}`)));
  } else {
    children.push(para('No Perfmon metric exceeded its threshold and no non-SQL Server process dominates I/O.'));
  }
  if (R.proc && !R.proc.action) children.push(para(`Per-process I/O: ${R.proc.detail}`, { color: GREY }));

  // ----- 5. remediation plan -----
  children.push(h1('5. Remediation Plan'));
  children.push(para(`Health check date: ${dateOnly(R.healthDate)}. Critical (High risk) items are due 1 month after that date (${dateOnly(addMonths(R.healthDate, 1))}); all other items are due 3 months after it (${dateOnly(addMonths(R.healthDate, 3))}). PIC: ${pic}.`, { color: GREY }));
  if (R.plan.length) {
    children.push(table([450, 2100, 950, 2900, 1000, 1500, 738], ['No', 'Remediation', 'Risk Level', 'Remediation steps', 'PIC', 'Due Date', 'Status'],
      R.plan.map((r) => [String(r.no), r.name, riskCell(r.risk), r.steps || '-', pic, dateOnly(addMonths(R.healthDate, r.risk === 'High' ? 1 : 3)), '']), { size: 16 }));
    children.push(recheckNote(R.plan.map((r) => ({ critical: r.risk === 'High' })), R.healthDate));
  } else {
    children.push(para('No remediation is required based on this observation data.'));
  }

  // ----- 6. conclusion -----
  children.push(h1('6. Final Conclusion'));
  children.push(table([2400, 4838, 2400], ['Group', 'Metric', 'Status'], summaryRows));
  children.push(gap());
  children.push(para(findings.length
    ? `Overall condition: ${STATUS[overall].text}. Prioritize follow-up on ${findings.slice(0, 3).map((c) => c.title.toLowerCase()).join(', ')}${findings.length > 3 ? ' and the other flagged metrics' : ''}, then re-run the health check to verify the fixes.`
    : 'Overall condition: Good. Run the health check periodically, especially during peak load hours, to monitor trends.'));
  children.push(para('Most thresholds reflect common practice, not official Microsoft figures. Adjust them to the workload characteristics and server capacity.', { italics: true, color: GREY, size: 19 }));

  // ----- header / footer -----
  const logoRun = logo
    ? new ImageRun({ type: logo.type, data: logo.data, transformation: { height: 40, width: Math.round((40 * logo.w) / logo.h) }, altText: { title: 'Logo BRI', description: 'Logo Bank Rakyat Indonesia', name: 'logo' } })
    : new TextRun({ text: 'BANK RAKYAT INDONESIA', font: FONT, size: 26, bold: true, color: BLUE });
  const header = new Header({ children: [new Paragraph({
    tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_W }], spacing: { after: 80 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: ORANGE, space: 4 } },
    children: [logoRun, new TextRun({ text: '\tSQL Server Health Check', font: FONT, size: 18, color: GREY })],
  })] });
  const footer = new Footer({ children: [new Paragraph({
    tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_W }],
    children: [new TextRun({ text: `${info.serverName || sess.host} | ${generated.toLocaleDateString('en-US', { dateStyle: 'long' })}`, font: FONT, size: 16, color: GREY }),
      new TextRun({ children: ['\tPage ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], font: FONT, size: 16, color: GREY })],
  })] });

  const doc = new Document({
    creator: 'SQL Health Check', title: `SQL Server Health Check - ${info.serverName || sess.host}`,
    styles: { default: { document: { run: { font: FONT, size: 21 } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1300, bottom: 1100, left: 1134, right: 1134, header: 500, footer: 500 } } },
      headers: { default: header }, footers: { default: footer }, children,
    }],
  });
  return { buffer: await Packer.toBuffer(doc), logoFound: !!logo };
}

// ---------- SQL Server instance health check report ----------
async function buildSqlDocx({ sess, health, pic = '', reviewer, date }) {
  // Same content model as the Confluence page (lib/reportmodel.js): same sections, order, numbers and wording.
  const m = buildSqlModel({ sess, health, pic, reviewer, date: date || new Date() });
  const info = sess.info || {};
  const generated = m.date;
  const logo = loadLogo();
  const lvl = (k) => (k === 'info' ? 'na' : k); // 'nc' and 'na' keep their own fill
  const cellFor = (k, text) => statusCellRaw(text, lvl(k));
  const f = m.findings;
  const e = m.exec;
  const children = [];

  children.push(new Paragraph({ spacing: { before: 200, after: 40 }, children: [new TextRun({ text: m.title, font: FONT, size: 38, bold: true, color: BLUE })] }));
  children.push(new Paragraph({ spacing: { after: 40 }, children: [new TextRun({ text: m.serverLine, font: FONT, size: 28, color: '1B2430' })] }));
  children.push(new Paragraph({ spacing: { after: 200 }, border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: ORANGE, space: 6 } },
    children: [run(m.checksLine, { color: GREY, size: 20 })] }));

  // Two boxes: the PIC and the reviewer
  children.push(table([CONTENT_W / 2, CONTENT_W / 2], ['PIC Health Check', m.reviewerRole], [[{ text: m.pic, bold: true }, { text: m.reviewer, bold: true }]]));
  children.push(gap());

  // Findings classification and remediation commitment
  children.push(new Paragraph({ spacing: { before: 120, after: 80 }, children: [new TextRun({ text: f.heading, font: FONT, size: 28, bold: true, color: BLUE })] }));
  if (!f.items.length) {
    children.push(para(f.emptyText, { after: 100 }));
  } else {
    children.push(table([420, 2150, 1150, 2900, 1000, 1150, 868], ['No', 'Finding', 'Classification', 'Remediation steps', 'PIC', 'Remediation due date', 'Status'],
      f.items.map((i) => [String(i.no), i.text, cellFor(i.critical ? 'crit' : 'warn', i.classification), i.steps, f.pic, i.due, '']), { size: 16 }));
    children.push(para(f.dueNote, { italics: true, color: GREY, size: 19, before: 60, after: 60 }));
    if (f.reminder) children.push(new Paragraph({
      spacing: { before: 60, after: 100, line: 290 }, shading: { type: ShadingType.CLEAR, fill: 'FFF1CC', color: 'auto' },
      border: { left: { style: BorderStyle.SINGLE, size: 24, color: ORANGE, space: 6 } },
      children: [run('Reminder: ', { bold: true, color: '8A5A00' }), run(f.reminder)],
    }));
  }
  children.push(para([run('PIC Health Check: ', { bold: true }), run(f.pic)], { before: 60, after: 20 }));
  children.push(para(f.commit, { italics: true, after: 160 }));

  // 1. Executive summary
  children.push(h1('1. Executive Summary'));
  children.push(table([2600, CONTENT_W - 2600], null, [
    ['Overall status', cellFor(e.overall.key, e.overall.text)],
    ['Health score', { text: e.score.text, fill: STATUS[lvl(e.score.key)] ? STATUS[lvl(e.score.key)].fill : undefined, color: STATUS[lvl(e.score.key)] ? STATUS[lvl(e.score.key)].color : undefined, bold: true }],
    ['Server', e.server],
    ['SQL Server', e.sqlServer],
    ['Check results', e.checkResults],
  ], { keyCol: true }));
  children.push(gap());
  if (e.groups.length) {
    children.push(h3('Score by group'));
    children.push(table([3200, 2000, 1500, 1300, 1638], ['Group', 'Score', 'Rating', 'Warnings', 'Critical'],
      e.groups.map((g) => [g.group, g.score, cellFor(g.level, g.rating), g.warn, g.crit])));
    children.push(para(e.scoreNote, { italics: true, color: GREY, size: 19, before: 60 }));
    children.push(gap());
  }
  if (e.scoreDetail && e.scoreDetail.rows.length) {
    children.push(h3('Score detail: points per check'));
    children.push(para(e.scoreDetail.how));
    children.push(table([1700, 3138, 1500, 1300, 1300, 700], e.scoreDetail.columns,
      e.scoreDetail.rows.map((r) => [r.group, r.title, cellFor(r.key, r.status), r.dbs, r.points, r.cap])));
    children.push(gap());
  }
  children.push(para(e.followUp));
  if (e.keyFindings.length) {
    children.push(h3('Key findings'));
    e.keyFindings.forEach((t) => children.push(bullet(t)));
    children.push(h3('Priority recommendations'));
    e.priority.forEach((t) => children.push(bullet(t)));
  }

  // 2. Instance specification
  children.push(h1('2. Instance Specification'));
  children.push(table([3200, CONTENT_W - 3200], ['Parameter', 'Value'], m.spec, { keyCol: true }));

  // 3. Check results
  children.push(new Paragraph({ children: [new PageBreak()] }));
  children.push(h1('3. Check Results'));
  children.push(para('Each check includes a status, a summary, a detail table, and the basis for its thresholds.', { color: GREY }));
  for (const g of m.groups) {
    children.push(h2(`3.${g.no} ${g.name}`));
    for (const c of g.checks) {
      const L = lvl(c.key);
      children.push(h3(c.title));
      children.push(new Paragraph({ spacing: { after: 160, line: 300 }, shading: { type: ShadingType.CLEAR, fill: STATUS[L].fill, color: 'auto' },
        border: { left: { style: BorderStyle.SINGLE, size: 24, color: STATUS[L].color, space: 6 } },
        children: [run(`${c.statusText}: `, { bold: true, color: STATUS[L].color }), run(c.summary)] }));
      if (c.table) {
        const cols = c.table.columns;
        const widths = autoWidths(cols, c.table.rows);
        children.push(table(widths, cols, c.table.rows, { size: fontFor(cols.length) }));
        if (c.table.total > c.table.rows.length) children.push(para(`Showing ${c.table.rows.length} of ${c.table.total} rows.`, { italics: true, color: GREY, size: 19, before: 60 }));
      }
      children.push(para([run('Basis: ', { bold: true }), run(c.basis, { color: GREY })], { before: 100, after: 60 }));
      if (c.advice) children.push(para([run('Recommendation: ', { bold: true }), run(c.advice)], { after: 160 }));
      if (c.script) { children.push(para([run('Remediation script (review before running):', { bold: true })], { after: 60 })); children.push(codeBlock(c.script)); }
    }
  }

  // 4. Final conclusion
  children.push(h1('4. Final Conclusion'));
  children.push(table([2400, 4838, 2400], ['Group', 'Check', 'Status'], m.conclusion.rows.map(([grp, title, k, text]) => [grp, title, cellFor(k, text)])));
  children.push(gap());
  children.push(para(m.conclusion.text));
  children.push(para(m.conclusion.note, { italics: true, color: GREY, size: 19 }));

  const logoRun = logo
    ? new ImageRun({ type: logo.type, data: logo.data, transformation: { height: 40, width: Math.round((40 * logo.w) / logo.h) }, altText: { title: 'Logo BRI', description: 'Logo Bank Rakyat Indonesia', name: 'logo' } })
    : new TextRun({ text: 'BANK RAKYAT INDONESIA', font: FONT, size: 26, bold: true, color: BLUE });
  const header = new Header({ children: [new Paragraph({
    tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_W }], spacing: { after: 80 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: ORANGE, space: 4 } },
    children: [logoRun, new TextRun({ text: '\tSQL Server Instance Health Check', font: FONT, size: 18, color: GREY })],
  })] });
  const footer = new Footer({ children: [new Paragraph({
    tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_W }],
    children: [new TextRun({ text: `${info.serverName || sess.host} | ${generated.toLocaleDateString('en-US', { dateStyle: 'long' })}`, font: FONT, size: 16, color: GREY }),
      new TextRun({ children: ['\tPage ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], font: FONT, size: 16, color: GREY })],
  })] });
  const doc = new Document({
    creator: 'SQL Health Check', title: `SQL Server Instance Health Check - ${info.serverName || sess.host}`,
    styles: { default: { document: { run: { font: FONT, size: 21 } } } },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1300, bottom: 1100, left: 1134, right: 1134, header: 500, footer: 500 } } },
      headers: { default: header }, footers: { default: footer }, children,
    }],
  });
  return { buffer: await Packer.toBuffer(doc), logoFound: !!logo };
}

module.exports = { buildDocx, buildSqlDocx, addMonths, COMMIT_TEXT };
