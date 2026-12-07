'use strict';
// Turns instance info + Perfmon charts into recommendations and a remediation plan.
// Everything here is heuristic and says so: it reads counters, not query plans.

const INT_MAX = 2147483647;
const sum = (a) => a.reduce((x, y) => x + y, 0);
const ok = (v) => Number.isFinite(v);
const byId = (charts, id) => charts.find((c) => c.id === id);
const fmtInt = (v) => Math.round(v).toLocaleString('en-US');
const fmt1 = (v) => (Math.round(v * 10) / 10).toLocaleString('en-US');
const RISK_RANK = { High: 3, Medium: 2, Low: 1 };

// Per-metric advice (moved here so the report and the recommendation section share one source).
const METRIC_RECS = {
  cpu: 'Investigate the queries with the highest CPU time (Query Store or sys.dm_exec_query_stats) and check for missing indexes and inefficient plans. If the load is legitimate, consider adding vCPUs.',
  procq: 'A high processor queue means threads are waiting for CPU. Reduce the parallelism load (MAXDOP and cost threshold for parallelism), tune heavy queries, or add CPU.',
  ple: 'Check for memory pressure: buffer pool size, max server memory, and queries that read a lot of data (large scans). Consider adding RAM or tuning indexes.',
  bchr: 'A low hit ratio means many reads come from disk. Check max server memory, missing indexes, and queries with high physical reads.',
  availmem: 'OS memory is nearly exhausted. Lower max server memory so the OS and other processes have room, or add RAM.',
  grants: 'Queries are waiting for a memory grant. Tune queries that request large grants (sort, hash), check cardinality estimates, and consider Resource Governor.',
  latread: 'Disk read latency is high. Check the storage (available IOPS and throughput), the placement of data and log files, and queries that perform large scans. Coordinate with the storage team.',
  latwrite: 'Disk write latency is high. Move log files to a faster volume, check the storage IOPS capacity, and limit batch processes that write heavily.',
  blocking: 'Blocking or deadlocks are occurring. Identify the head blocker and long-running transactions, fix the object access order, and shorten transactions.',
};

const REMEDY_NAME = {
  cpu: 'Tune the queries with the highest CPU',
  procq: 'Reduce the processor queue (parallelism and heavy queries)',
  ple: 'Resolve buffer pool memory pressure (low PLE)',
  bchr: 'Fix low buffer cache hit ratio',
  availmem: 'Leave memory for the OS (low available memory)',
  grants: 'Tune queries waiting for a memory grant',
  latread: 'Reduce disk read latency',
  latwrite: 'Reduce disk write latency',
  blocking: 'Resolve blocking and deadlocks',
};

// ---------- date: health check date + 1 month (clamped to month end) ----------
function addOneMonth(date) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + 1);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return d;
}

// ---------- workload: OLTP vs OLAP from the Perfmon trend ----------
function parseLabel(label) {
  const t = Date.parse(String(label || '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

function hourProfile(chart, series) {
  if (!chart || !series || !chart.labels) return null;
  const hours = Array.from({ length: 24 }, () => ({ s: 0, n: 0 }));
  chart.labels.forEach((lb, i) => {
    const v = series.data[i];
    const h = Number(String(lb).slice(11, 13));
    if (ok(v) && Number.isInteger(h) && h >= 0 && h < 24) { hours[h].s += v; hours[h].n++; }
  });
  const avgOf = (list) => { const s = sum(list.map((h) => h.s)), n = sum(list.map((h) => h.n)); return n ? s / n : null; };
  const day = avgOf(hours.slice(7, 18));
  const night = avgOf([...hours.slice(19), ...hours.slice(0, 6)]);
  return day != null && night != null && night > 0 ? { day, night, ratio: day / night } : null;
}

function analyzeWorkload(charts, info) {
  const ev = [];
  let oltp = 0, olap = 0;
  const push = (label, value, lean, note) => ev.push({ label, value, lean, note });

  const first = charts.find((c) => c.labels && c.labels.length > 1);
  let days = 0;
  if (first) {
    const a = parseLabel(first.labels[0]), b = parseLabel(first.labels[first.labels.length - 1]);
    if (a != null && b != null) days = Math.max(0, (b - a) / 86400000);
  }

  // 1. average I/O size = throughput / IOPS
  const iops = sum(((byId(charts, 'iops') || {}).series || []).map((s) => s.avg || 0));
  const mbps = sum(((byId(charts, 'mbps') || {}).series || []).map((s) => s.avg || 0));
  if (iops > 1 && mbps > 0) {
    const kb = (mbps * 1024) / iops;
    const lean = kb < 64 ? 'OLTP' : kb >= 128 ? 'OLAP' : 'neutral';
    if (lean === 'OLTP') oltp += 2; else if (lean === 'OLAP') olap += 2;
    push('Average I/O size', `${fmtInt(kb)} KB per transfer`, lean, 'Small I/O (under 64 KB) is typical of OLTP; large I/O (128 KB and up) is typical of analytic scans.');
  }

  // 2. physical pages read per batch request
  const batch = ((byId(charts, 'sqlact') || {}).series || []).find((s) => /batch/i.test(s.name));
  const reads = ((byId(charts, 'bufio') || {}).series || []).find((s) => /page reads/i.test(s.name));
  if (batch && reads && batch.avg > 5 && ok(reads.avg)) {
    const r = reads.avg / batch.avg;
    const lean = r < 3 ? 'OLTP' : r >= 20 ? 'OLAP' : 'neutral';
    if (lean === 'OLTP') oltp += 1; else if (lean === 'OLAP') olap += 1;
    push('Page reads per batch request', fmt1(r), lean, 'Small, frequent batches that read few pages indicate OLTP; batches that read many pages indicate large scans (OLAP).');
  }

  // 3. CPU steadiness
  const cpu = ((byId(charts, 'cpu') || {}).series || [])[0];
  if (cpu && cpu.avg >= 10 && cpu.max > 0) {
    const r = cpu.max / cpu.avg;
    const lean = r >= 6 ? 'OLAP' : r <= 3 ? 'OLTP' : 'neutral';
    if (lean === 'OLTP') oltp += 1; else if (lean === 'OLAP') olap += 1;
    push('Peak-to-average CPU ratio', fmt1(r), lean, 'A steady load points to OLTP; sharp spikes point to analytic queries or batch jobs.');
  }

  // 4. daily rhythm of batch requests (working hours vs night)
  const prof = hourProfile(byId(charts, 'sqlact'), batch);
  if (prof && days >= 0.9) {
    const lean = prof.ratio >= 1.5 ? 'OLTP' : prof.ratio <= 0.8 ? 'OLAP' : 'neutral';
    if (lean === 'OLTP') oltp += 1; else if (lean === 'OLAP') olap += 1;
    push('Batch requests during working hours (07-18) vs night', `${fmt1(prof.ratio)}x`, lean, 'A peak during working hours indicates user transactions (OLTP); a peak at night indicates batch jobs, ETL, or reporting.');
  }

  // 5. memory grants
  const grants = ((byId(charts, 'grants') || {}).series || [])[0];
  if (grants && ok(grants.max)) {
    if (grants.max > 0) { olap += 1; push('Memory grants pending', `maximum ${fmtInt(grants.max)}`, 'OLAP', 'Queries waiting for workspace memory (large sorts/hashes) are common in analytic workloads.'); }
    else push('Memory grants pending', '0', 'neutral', 'No queries are waiting for a memory grant.');
  }

  const diff = oltp - olap;
  let type = 'Mixed';
  if (ev.length === 0) type = 'Undetermined';
  else if (diff >= 2) type = 'OLTP';
  else if (diff <= -2) type = 'OLAP';

  let confidence = 'Medium';
  if (ev.length < 3 || days < 1) confidence = 'Low';
  else if (Math.abs(diff) >= 4 && days >= 3) confidence = 'High';

  const span = days >= 1 ? `${Math.round(days)} days` : 'less than 1 day';
  let summary;
  if (type === 'Undetermined') {
    summary = 'There is not enough Perfmon data to determine the workload character. Run a longer collection (7 days recommended) and make sure the SQL Server counters are available.';
  } else {
    const label = type === 'OLTP' ? 'OLTP (transaksional)' : type === 'OLAP' ? 'OLAP (analytics/reporting)' : 'mixed OLTP and OLAP';
    summary = `Based on the load trend over ${span}, this server tends to behave as ${label}. OLTP score ${oltp}, OLAP score ${olap}, confidence level ${confidence.toLowerCase()}.`;
    if (confidence === 'Low') summary += ' Confidence is low because the data period is short or few counters could be assessed; repeat with a 7-day collection before changing the parallelism configuration.';
  }
  return { type, oltp, olap, confidence, days, evidence: ev, summary, cpuCount: info && info.cpuCount };
}

// ---------- instance configuration ----------
function memoryRec(info) {
  if (!info.memoryMb) return null;
  const target = Math.floor((info.memoryMb * 0.8) / 128) * 128;
  const gb = (mb) => `${(mb / 1024).toLocaleString('en-US', { maximumFractionDigits: 1 })} GB`;
  const cur = info.maxServerMemoryMb;
  const tsql = `EXEC sp_configure 'show advanced options', 1; RECONFIGURE;\nEXEC sp_configure 'max server memory (MB)', ${target}; RECONFIGURE;`;
  const recommended = `${fmtInt(target)} MB (80% of ${gb(info.memoryMb)} OS memory)`;
  if (cur == null) return { id: 'maxmem', title: 'Max server memory', current: 'Unreadable (requires VIEW SERVER STATE)', recommended, risk: 'Medium', action: false, detail: 'The current value cannot be read, so it cannot be assessed.' };
  const unlimited = cur >= INT_MAX;
  const ratio = cur / info.memoryMb;
  if (unlimited || ratio >= 0.95) {
    return { id: 'maxmem', title: 'Max server memory', current: unlimited ? 'Not set (default 2,147,483,647 MB)' : `${fmtInt(cur)} MB (${fmt1(ratio * 100)}% of OS memory)`,
      recommended, risk: 'High', action: true, name: `Set max server memory to ${fmtInt(target)} MB (80% of OS memory)`,
      detail: 'Without a limit, SQL Server can consume memory until the OS and other processes are starved, causing paging and instability. A value of 80% leaves room for the OS, thread stacks, and other processes. For very large RAM, this value can be adjusted upward after monitoring available memory.', tsql };
  }
  if (ratio < 0.5) {
    return { id: 'maxmem', title: 'Max server memory', current: `${fmtInt(cur)} MB (${fmt1(ratio * 100)}% of OS memory)`, recommended, risk: 'Low', action: true,
      name: `Review max server memory (currently ${fmt1(ratio * 100)}% of OS memory)`,
      detail: 'The memory limit is far below physical memory, so the buffer pool may be smaller than needed. Review together with PLE and available memory data before raising it.', tsql };
  }
  return { id: 'maxmem', title: 'Max server memory', current: `${fmtInt(cur)} MB (${fmt1(ratio * 100)}% of OS memory)`, recommended, risk: 'Low', action: false,
    detail: 'Already capped and leaves room for the OS. No action needed.' };
}

function parallelismRecs(info, wl) {
  const cpu = info.cpuCount;
  if (!cpu) return [];
  const nodes = info.numaNodes && info.numaNodes > 0 ? info.numaNodes : 1;
  const perNode = Math.max(1, Math.floor(cpu / nodes));
  const type = wl.type === 'Undetermined' ? 'Mixed' : wl.type;
  let dop, ctfp, basis;
  if (type === 'OLTP') {
    dop = cpu <= 4 ? cpu : cpu <= 16 ? 4 : 8; ctfp = 50;
    basis = 'An OLTP workload is dominated by short queries; parallelism is limited so a single query does not consume many cores, and the cost threshold is raised so only genuinely expensive queries run in parallel.';
  } else if (type === 'OLAP') {
    dop = Math.min(8, cpu); ctfp = 25;
    basis = 'An OLAP workload contains large queries that benefit from higher parallelism; the cost threshold does not need to be as high as for OLTP.';
  } else {
    dop = cpu <= 4 ? cpu : cpu <= 8 ? 4 : 8; ctfp = 40;
    basis = 'Mixed workload: a middle value between the OLTP and OLAP profiles.';
  }
  dop = Math.max(1, Math.min(dop, perNode, 8));
  const note = `Based on ${cpu} logical CPUs${info.numaNodes ? ` and ${info.numaNodes} NUMA nodes (${perNode} CPUs per node)` : ''}; MAXDOP does not exceed the number of CPUs per NUMA node and is capped at 8.`;
  const out = [];

  const curDop = info.maxdop;
  const dopOk = curDop === dop;
  const dopRisk = curDop === 0 && cpu > 8 ? 'Medium' : 'Low';
  out.push({ id: 'maxdop', title: 'MAX DEGREE OF PARALLELISM (MAXDOP)',
    current: curDop == null ? 'Unreadable' : curDop === 0 ? '0 (all CPUs)' : String(curDop), recommended: String(dop),
    risk: dopRisk, action: curDop != null && !dopOk, name: `Set MAXDOP to ${dop} (${type} workload)`,
    detail: `${basis} ${note}`, tsql: `EXEC sp_configure 'show advanced options', 1; RECONFIGURE;\nEXEC sp_configure 'max degree of parallelism', ${dop}; RECONFIGURE;` });

  const curC = info.ctfp;
  out.push({ id: 'ctfp', title: 'COST THRESHOLD FOR PARALLELISM (CTFP)',
    current: curC == null ? 'Unreadable' : curC === 5 ? '5 (default)' : String(curC), recommended: String(ctfp),
    risk: curC === 5 ? 'Medium' : 'Low', action: curC != null && curC !== ctfp, name: `Set cost threshold for parallelism to ${ctfp} (${type} workload)`,
    detail: 'The default value of 5 dates from the 1990s and causes even small queries to go parallel. This starting value should be verified by monitoring CXPACKET/CXCONSUMER waits after the change.',
    tsql: `EXEC sp_configure 'show advanced options', 1; RECONFIGURE;\nEXEC sp_configure 'cost threshold for parallelism', ${ctfp}; RECONFIGURE;` });
  return out;
}

// ---------- findings from Perfmon metrics ----------
function metricRecs(charts) {
  const out = [];
  for (const c of charts) {
    if (!(c.thresholds || []).length || !c.series.length) continue;
    if (c.level !== 'warn' && c.level !== 'crit') continue;
    if (!METRIC_RECS[c.id]) continue;
    out.push({ id: `metric-${c.id}`, title: c.title, current: c.level === 'crit' ? 'Critical' : 'Needs attention', recommended: 'See description', risk: c.level === 'crit' ? 'High' : 'Medium',
      action: true, name: REMEDY_NAME[c.id] || `Follow up on ${c.title}`, detail: METRIC_RECS[c.id] });
  }
  return out;
}

function processIoRec(charts) {
  const c = byId(charts, 'procio');
  const t = c && c.procTable;
  if (!t || !t.length) return null;
  const top = t[0];
  const others = t.filter((x) => !/^sqlservr$/i.test(x.name));
  const otherShare = sum(others.map((x) => x.share || 0));
  const foreign = others[0];
  if (!foreign || !(foreign.avg >= 5) || !(foreign.share >= 25)) {
    const small = foreign && foreign.share >= 25 && foreign.avg < 5;
    return { id: 'procio', title: 'Per-process I/O', current: `Top process: ${top.name} (${fmt1(top.avg)} MB/s)`, recommended: 'No action', risk: 'Low', action: false,
      detail: small
        ? `Process ${foreign.name} has a ${fmt1(foreign.share)}% share of process I/O, but its volume is small (average ${fmt1(foreign.avg)} MB/s, below the 5 MB/s limit), so no action is needed.`
        : `Non-SQL Server processes do not dominate I/O (total ${fmt1(otherShare)}% of measured process I/O).` };
  }
  return { id: 'procio', title: 'Per-process I/O', current: `${foreign.name}: ${fmt1(foreign.avg)} MB/s average (${fmt1(foreign.share)}% of process I/O), peak ${fmt1(foreign.max)} MB/s${foreign.peakAt ? ` at ${foreign.peakAt}` : ''}`,
    recommended: 'Reschedule or limit this process', risk: 'Medium', action: true, name: `Investigate and rearrange the I/O load of process ${foreign.name}`,
    detail: `A process other than SQL Server uses a large share of I/O and competes with the database. Check scheduling (backup agent, antivirus, defrag, file copy), antivirus exclusions for database files, and move it outside peak hours.` };
}

// ---------- public API ----------
function build({ info = {}, charts = [], healthDate = new Date() }) {
  const workload = analyzeWorkload(charts, info);
  const config = [memoryRec(info), ...parallelismRecs(info, workload)].filter(Boolean);
  const metrics = metricRecs(charts);
  const proc = processIoRec(charts);
  const all = [...config, ...metrics, ...(proc ? [proc] : [])];

  const due = addOneMonth(healthDate);
  const plan = all.filter((r) => r.action)
    .sort((a, b) => RISK_RANK[b.risk] - RISK_RANK[a.risk])
    .map((r, i) => ({ no: i + 1, name: r.name || r.title, risk: r.risk, steps: r.detail || '', pic: '', due }));
  return { workload, config, metrics, proc, plan, healthDate, due };
}

module.exports = { build, analyzeWorkload, addOneMonth, METRIC_RECS };
