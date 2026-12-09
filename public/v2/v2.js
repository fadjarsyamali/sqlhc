'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LABEL = { PASS: 'PASS', WARNING: 'WARNING', CRITICAL: 'CRITICAL', NOT_APPLICABLE: 'N/A', NOT_AVAILABLE: 'NOT AVAILABLE', INSUFFICIENT_DATA: 'INSUFFICIENT DATA', COLLECTION_ERROR: 'COLLECTION ERROR' };
  const ORDER = ['CRITICAL', 'WARNING', 'COLLECTION_ERROR', 'INSUFFICIENT_DATA', 'NOT_AVAILABLE', 'PASS', 'NOT_APPLICABLE'];
  const color = (v) => (v == null ? 'var(--na)' : v >= 85 ? 'var(--pass)' : v >= 60 ? 'var(--warn)' : 'var(--crit)');
  const fmt = (v, d = 1) => (v == null || !Number.isFinite(v) ? '-' : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString('en-US'));
  const dt = (t) => new Date(t * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const pill = (s) => `<span class="pill p-${s}">${LABEL[s] || s}</span>`;
  let period = '7d', data = null, openCat = null, chart = null;

  document.querySelectorAll('#period button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('#period button').forEach((x) => x.classList.toggle('on', x === b));
    period = b.dataset.p; run();
  }));
  $('#run').addEventListener('click', run);
  $('#dlgClose').addEventListener('click', () => $('#dlg').close());
  $('#dlg').addEventListener('click', (e) => { if (e.target.id === 'dlg') $('#dlg').close(); });

  async function run() {
    const btn = $('#run'); btn.disabled = true; btn.textContent = 'Running…';
    try {
      const r = await fetch(`/api/v2/demo/assessment?period=${period}`);
      if (!r.ok) throw new Error((await r.json()).error.message);
      data = await r.json();
      render();
      setSteps(6);
    } catch (e) { $('#runinfo').textContent = `Failed: ${e.message}`; } finally { btn.disabled = false; btn.textContent = 'Run assessment'; }
  }
  function setSteps(cur) { document.querySelectorAll('#steps li').forEach((li, i) => { if (li.classList.contains('off')) return; li.className = i + 1 < cur ? 'done' : i + 1 === cur ? 'cur' : ''; }); }

  function render() {
    const d = data, r = d.result;
    const m = d.target.mapping;
    $('#map').innerHTML = `windows_exporter: job="${esc(m.windows_exporter.job)}" instance="${esc(m.windows_exporter.instance)}"<br>sql_exporter: job="${esc(m.sql_exporter.job)}" instance="${esc(m.sql_exporter.instance)}"`;
    $('#runinfo').textContent = `${dt(d.period.start)} to ${dt(d.period.end)} WIB, step ${d.period.step / 60} min`;
    const s = d.sources;
    const src = (cls, t, v) => `<div class="src ${cls}"><b>${t}</b><span>${v}</span></div>`;
    $('#sources').innerHTML = `<div class="srcs">
      ${src('up', 'SQL Server connection', esc(s.sqlConnection.detail))}
      ${src('demo', 'Prometheus', esc(s.prometheus.detail))}
      ${src('up', 'windows_exporter', `UP, coverage ${fmt(s.windows_exporter.coverage * 100)} %, last scrape ${s.windows_exporter.lastScrapeSeconds} s ago`)}
      ${src(s.sql_exporter.gaps.length ? 'warn' : 'up', 'sql_exporter', `UP, coverage ${fmt(s.sql_exporter.coverage * 100)} %, ${s.sql_exporter.gaps.map((g) => `gap ${Math.round(g.seconds / 60)} min at ${dt(g.start)} (${esc(g.reason)})`).join('; ')}`)}
    </div>`;
    const wv = d.weightsValidation;
    $('#weightsWarn').innerHTML = wv && !wv.ok ? `<div class="alert warn"><b>Weight definitions need correction.</b> ${wv.errors.map(esc).join(' ')} The demo scores with them as given; a real assessment will refuse until they total 100.</div>` : '';
    const g = r.finalGrade || { grade: '-', label: '' };
    const c = r.counts;
    const gaps = c.notAvailable + c.insufficient + c.errors;
    $('#overview').innerHTML = `<div class="grade"><div class="g g-${g.grade}">${g.grade}</div><div class="lbl">${esc(g.label)}</div>
        <div class="sc">Score <b>${fmt(r.rawScore, 2)}</b> / 100</div>
        <div class="raw">${!r.overrides.length ? 'No critical override' : r.rawGrade.grade !== g.grade ? `Raw grade ${r.rawGrade.grade}, capped to ${g.grade} by critical override` : `Raw grade ${r.rawGrade.grade}; critical override active (already at or below its cap)`}</div></div>
      <div class="tiles">
        <div class="tile t-pass"><div class="n">${c.pass}</div><div class="t">Pass</div></div>
        <div class="tile t-warn"><div class="n">${c.warning}</div><div class="t">Warning</div></div>
        <div class="tile t-crit"><div class="n">${c.critical}</div><div class="t">Critical</div></div>
        <div class="tile t-cov"><div class="n">${fmt(r.coverage * 100, 0)} %</div><div class="t">Data coverage (${c.parameters - gaps} of ${c.parameters} parameters)</div></div>
        <div class="tile t-gap"><div class="n">${c.notAvailable}</div><div class="t">Not available</div></div>
        <div class="tile t-gap"><div class="n">${c.insufficient + c.errors}</div><div class="t">Insufficient data / errors</div></div>
        <div class="tile t-na"><div class="n">${c.notApplicable}</div><div class="t">Not applicable</div></div>
        <div class="tile t-na"><div class="n">${c.applicable}</div><div class="t">Scored parameters</div></div>
      </div>`;
    $('#overrides').innerHTML = r.overrides.map((o) => `<div class="alert crit"><b>Critical override: ${esc(o.description)}</b> (grade capped at ${o.maxGrade}). ${esc(o.evidence)}</div>`).join('')
      + (r.adjustments.length ? `<div class="alert warn">Weight redistributed: ${r.adjustments.map((a) => `${esc(a.name)} (${a.weight} %, ${esc(a.reason)})`).join(', ')}.</div>` : '');
    renderCats();
    $('#coverage').innerHTML = `<tr><th>Category</th><th>Weight</th><th>Score</th><th>Pass</th><th>Warning</th><th>Critical</th><th>N/A</th><th>Not available</th><th>Insufficient / error</th><th>Coverage</th></tr>`
      + r.categories.map((k) => `<tr class="cov"><td>${esc(k.name)}</td><td class="num">${k.weight} %</td><td class="num"><b style="color:${color(k.score)}">${fmt(k.score)}</b></td>
        <td class="num">${k.counts.pass}</td><td class="num">${k.counts.warning}</td><td class="num">${k.counts.critical}</td><td class="num">${k.counts.notApplicable}</td>
        <td class="num">${k.counts.notAvailable}</td><td class="num">${k.counts.insufficient + k.counts.errors}</td><td class="num">${fmt(k.coverage * 100, 0)} %</td></tr>`).join('');
  }

  function renderCats() {
    const r = data.result;
    let html = '';
    r.categories.forEach((k, i) => {
      html += `<div class="cat ${openCat === k.id ? 'open' : ''}" data-id="${k.id}">
        <div class="row"><h3>${esc(k.name)}</h3><span class="w">weight ${k.weight} %</span></div>
        <div class="row"><span class="score" style="color:${color(k.score)}">${fmt(k.score)}</span><span class="w">${k.applicable} of ${k.total} scored</span></div>
        <div class="bar"><i style="width:${k.score || 0}%;background:${color(k.score)}"></i></div>
        <div class="mini"><span><b>${k.counts.critical}</b> critical</span><span><b>${k.counts.warning}</b> warning</span><span><b>${k.counts.pass}</b> pass</span><span><b>${k.counts.notAvailable + k.counts.insufficient + k.counts.errors}</b> no data</span></div>
      </div>`;
      // detail row after the last card of the visual row that holds the open category
      const idx = r.categories.findIndex((x) => x.id === openCat);
      if (openCat && (i === Math.min(r.categories.length - 1, Math.floor(idx / 3) * 3 + 2))) html += detail(r.categories[idx]);
    });
    $('#cats').innerHTML = html;
    document.querySelectorAll('.cat').forEach((el) => el.addEventListener('click', () => { openCat = openCat === el.dataset.id ? null : el.dataset.id; renderCats(); }));
    document.querySelectorAll('[data-chart]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); showChart(b.dataset.chart); }));
  }

  function detail(k) {
    const rows = [...k.parameters].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.weight - a.weight);
    return `<div class="detail"><table class="tbl"><tr><th>Parameter</th><th>Weight</th><th>Status</th><th>Source</th><th>Evidence</th><th></th></tr>
      ${rows.map((p) => {
        const key = `${k.id}/${p.id}`;
        return `<tr><td><b>${esc(p.name)}</b></td><td>${p.weight}</td><td>${pill(p.status)}</td>
          <td><span class="src-tag">${esc(p.result.source || 'none')}</span><br><span class="src-tag">${esc(p.result.kind || '')}</span></td>
          <td>${esc(p.result.evidence || '')}</td><td>${data.charts[key] ? `<button class="linkbtn" data-chart="${key}">Trend</button>` : ''}</td></tr>`;
      }).join('')}</table></div>`;
  }

  function showChart(key) {
    const ch = data.charts[key];
    const [cid, pid] = key.split('/');
    const p = data.result.categories.find((c) => c.id === cid).parameters.find((x) => x.id === pid);
    const res = p.result;
    $('#dlgTitle').innerHTML = `${esc(res.title || p.name)} ${pill(p.status)}`;
    const palette = ['#0b63ce', '#12b886', '#ae3ec9', '#f76707'];
    const xs = ch.series[0].points.map((q) => q[0]);
    const line = (label, v, col) => ({ label, data: [{ x: xs[0], y: v }, { x: xs[xs.length - 1], y: v }], borderColor: col, borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0, fill: false });
    const sets = ch.series.map((s, i) => ({ label: s.name, data: s.points.map(([x, y]) => ({ x, y })), borderColor: palette[i % 4], backgroundColor: palette[i % 4], borderWidth: 1.3, pointRadius: 0, tension: 0.15, spanGaps: false }));
    if (ch.warn != null) sets.push(line(`Warning (${ch.warn})`, ch.warn, '#e8a400'));
    if (ch.crit != null) sets.push(line(`Critical (${ch.crit})`, ch.crit, '#d6336c'));
    if (chart) chart.destroy();
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    const grid = dark ? '#2a3644' : '#e9ecef', tick = dark ? '#9aa8b8' : '#5b6b7d';
    chart = new Chart($('#chart'), { type: 'line', data: { datasets: sets }, options: {
      animation: false, maintainAspectRatio: false, parsing: false, interaction: { mode: 'nearest', intersect: false, axis: 'x' },
      scales: { x: { type: 'linear', grid: { color: grid }, ticks: { color: tick, maxTicksLimit: 8, callback: (v) => dt(v) } },
        y: { grid: { color: grid }, ticks: { color: tick }, title: { display: !!ch.unit, text: ch.unit, color: tick } } },
      plugins: { legend: { labels: { color: tick, boxWidth: 12 } }, tooltip: { callbacks: { title: (it) => dt(it[0].parsed.x) + ' WIB', label: (it) => `${it.dataset.label}: ${fmt(it.parsed.y, 2)} ${ch.unit}` } } },
    } });
    const u = ch.unit ? ` ${ch.unit}` : '';
    $('#dlgStats').innerHTML = Object.entries(res.stats).map(([name, s]) => {
      const band = s.crit && s.crit.samples ? s.crit : s.warn && s.warn.samples ? s.warn : null;
      return `<h4 style="margin:.8rem 0 .2rem">${esc(name)}</h4><div class="stats">
        <div><span>Average</span><b>${fmt(s.avg)}${u}</b></div><div><span>Median</span><b>${fmt(s.median)}${u}</b></div>
        <div><span>P95</span><b>${fmt(s.p95)}${u}</b></div><div><span>P99</span><b>${fmt(s.p99)}${u}</b></div>
        <div><span>${ch.lower ? 'Minimum' : 'Maximum'}</span><b>${fmt(ch.lower ? s.min : s.max)}${u}</b></div>
        <div><span>Beyond warning</span><b>${fmt(s.warn ? s.warn.percent : 0)} %</b></div><div><span>Beyond critical</span><b>${fmt(s.crit ? s.crit.percent : 0)} %</b></div>
        <div><span>Incidents</span><b>${band ? band.incidents : 0}</b></div><div><span>Longest</span><b>${band ? Math.round(band.longestSeconds / 60) : 0} min</b></div>
        <div><span>Coverage</span><b>${fmt(s.coverage * 100)} %</b></div><div><span>Trend / day</span><b>${fmt(s.trendPerDay, 2)}${u}</b></div>
      </div>${band && band.windows.length ? `<div class="hint">Longest periods beyond threshold: ${band.windows.map((w) => `${dt(w.start)} to ${dt(w.end)} (${Math.round(w.seconds / 60)} min)`).join('; ')}</div>` : ''}`;
    }).join('') + `<p class="hint" style="margin-top:1rem">Thresholds: warning ${res.thresholds.warn}${u}, critical ${res.thresholds.crit}${u} (${esc(res.thresholds.direction)}). Status rule: beyond a threshold for at least 5 % of samples or one period of 30 minutes or more. ${esc(res.note)}</p>
      <div class="hint">Query (${esc(res.source)}), using metric names found on the production Prometheus${res.verify ? '; labels and units of this custom sql_exporter metric still to be confirmed' : ''}:</div><code class="q">${esc(res.promql)}</code>`;
    $('#dlg').showModal();
  }

  run();
})();
