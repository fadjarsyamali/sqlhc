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
  let period = '7d', data = null, openCat = null, chart = null, hosts = [];

  document.querySelectorAll('#period button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('#period button').forEach((x) => x.classList.toggle('on', x === b));
    period = b.dataset.p;
  }));
  $('#run').addEventListener('click', runReal);
  $('#demo').addEventListener('click', runDemo);
  $('#hostq').addEventListener('input', fillHosts);
  $('#target').addEventListener('change', hostChanged);
  $('#dlgClose').addEventListener('click', () => $('#dlg').close());
  $('#dlg').addEventListener('click', (e) => { if (e.target.id === 'dlg') $('#dlg').close(); });

  const api = async (url, opt) => {
    const r = await fetch(url, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
    return j;
  };
  const showErr = (m) => { const e = $('#errBar'); e.hidden = !m; e.textContent = m || ''; };

  function fillHosts() {
    const q = $('#hostq').value.trim().toLowerCase();
    const sel = $('#target'), cur = sel.value;
    const list = hosts.filter((h) => !q || `${h.app} ${h.ip} ${h.dbname} ${h.ops} ${h.sourceName}`.toLowerCase().includes(q));
    const multi = new Set(hosts.map((h) => h.source)).size > 1;
    sel.innerHTML = list.map((h) => `<option value="${esc(h.source)}|${esc(h.ip)}">${multi ? `[${esc(h.sourceName || h.source)}] ` : ''}${esc(h.app || h.ip)} · ${esc(h.ip)}${h.dbname ? ` · ${esc(h.dbname)}` : ''}${h.complete ? '' : ' · windows only'}${h.allUp ? '' : ' · TARGET DOWN'}</option>`).join('');
    if (list.some((h) => `${h.source}|${h.ip}` === cur)) sel.value = cur;
  }
  async function hostChanged() {
    const h = hosts.find((x) => `${x.source}|${x.ip}` === $('#target').value);
    if (!h) return;
    const t = (l, k) => (l[0] ? `${k}: job="${esc(l[0].job)}" ${l[0].up ? 'UP' : 'DOWN'}` : `${k}: none`);
    $('#map').innerHTML = `Prometheus: ${esc(h.sourceName || h.source)}<br>${t(h.windows, 'windows_exporter')}<br>${t(h.sql, 'sql_exporter')}${h.ops ? `<br>ops: ${esc(h.ops)}` : ''}`;
    try {
      const r = await api(`/api/v2/v1-results?ip=${encodeURIComponent(h.ip)}`);
      $('#v1').innerHTML = '<option value="">None (Prometheus history only)</option>' + r.results.map((x) => `<option value="${esc(x.id)}"${x.match ? '' : ' class="other"'}>${x.match ? '✓ ' : ''}${esc(x.label || '')} ${esc(x.name)} (${esc(x.address)}) · ${new Date(x.generatedAt).toLocaleString('en-GB')} · score ${x.score}</option>`).join('');
      const m = r.results.find((x) => x.match);
      $('#v1').value = m ? m.id : '';
    } catch { /* optional */ }
  }

  async function init() {
    loadPast();
    try {
      const st = await api('/api/v2/prometheus/status');
      $('#runinfo').textContent = (st.sources || []).map((x) => `${x.name}: ${x.ready ? `ready ${x.version || ''}` : `NOT reachable${x.error ? ` (${x.error})` : ''}`}`).join(' · ');
      const hr = await api('/api/v2/prometheus/hosts');
      hosts = hr.hosts;
      if (hr.sourceErrors && hr.sourceErrors.length) showErr(`Some Prometheus sources failed: ${hr.sourceErrors.map((x) => `${x.name}: ${x.error}`).join('; ')}`);
      fillHosts();
      $('#runinfo').textContent += `, ${hosts.length} SQL Server hosts`;
    } catch (e) {
      showErr(`Prometheus not reachable: ${e.message}. Use "Show demo" to see the layout.`);
    }
  }
  async function loadPast() {
    try {
      const r = await api('/api/v2/assessments');
      if (!r.assessments.length) return;
      $('#past').innerHTML = r.assessments.slice(0, 30).map((a) => `<div class="past-row" data-id="${esc(a.id)}"><b class="g-${a.grade ? a.grade.grade : ''}">${a.grade ? a.grade.grade : '-'}</b><span>${fmt(a.score)}</span><span>${esc(a.target.label)} (${esc(a.target.ip)})</span><span>${a.period}</span><span>coverage ${fmt(a.coverage * 100, 0)} %</span><span>${new Date(a.createdAt).toLocaleString('en-GB')}</span></div>`).join('');
      document.querySelectorAll('.past-row').forEach((el) => el.addEventListener('click', async () => {
        try { show(await api(`/api/v2/assessments/${encodeURIComponent(el.dataset.id)}`)); } catch (e) { showErr(e.message); }
      }));
    } catch { /* none */ }
  }

  async function runReal() {
    const [source, ip] = ($('#target').value || '').split('|');
    if (!ip) { showErr('Choose a target server first.'); return; }
    const btn = $('#run'); btn.disabled = true; btn.textContent = 'Running… (about 15-60 s)';
    showErr(''); setSteps(5);
    try {
      show(await api('/api/v2/assessments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ip, source, period, v1Id: $('#v1').value || null, sqlDirect: $('#sqlDirect').checked, sqlPort: Number($('#sqlPort').value) || 1433 }) }));
      loadPast();
    } catch (e) { showErr(`Assessment failed: ${e.message}`); setSteps(4); } finally { btn.disabled = false; btn.textContent = 'Run assessment'; }
  }
  async function runDemo() {
    try { show(await api(`/api/v2/demo/assessment?period=${period}`)); } catch (e) { showErr(e.message); }
  }
  async function loadTargets() {
    try {
      const t = (await api('/api/v2/confluence/targets')).targets || [];
      $('#cfTargets').innerHTML = t.length ? t.map((x, i) => `<label><input type="checkbox" class="cft" value="${esc(x.name)}" ${x.default || (i === 0 && !t.some((y) => y.default)) ? 'checked' : ''}> ${esc(x.name)} (${esc(x.spaceKey)})</label>`).join(' ')
        : 'No Confluence target configured (config/confluence.json).';
      $('#publish').disabled = !t.length;
    } catch (e) { $('#cfTargets').textContent = e.message; $('#publish').disabled = true; }
  }
  loadTargets();
  $('#publish').addEventListener('click', async () => {
    if (!data || data.demo) { $('#publishInfo').textContent = 'Demo data is not published.'; return; }
    const targets = [...document.querySelectorAll('.cft:checked')].map((x) => x.value);
    if (!targets.length) { $('#publishInfo').textContent = 'Choose a Confluence target.'; return; }
    const btn = $('#publish'); btn.disabled = true; btn.textContent = 'Publishing...'; $('#publishInfo').textContent = '';
    try {
      const r = await api(`/api/v2/assessments/${encodeURIComponent(data.id)}/confluence`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targets }) });
      $('#publishInfo').innerHTML = r.results.map((x) => (x.ok ? `${esc(x.target)}: published <a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a>` : `${esc(x.target)}: FAILED, ${esc(x.error)}`)).join('<br>');
    } catch (e) { $('#publishInfo').textContent = `Publish failed: ${e.message}`; } finally { btn.disabled = false; btn.textContent = 'Publish to Confluence'; }
  });
  function show(d) { $('#publishInfo').textContent = ''; $('#publish').hidden = !!d.demo; data = d; openCat = null; $('#demoBar').hidden = !d.demo; $('#resultArea').hidden = false; render(); setSteps(6); $('#overview').scrollIntoView({ behavior: 'smooth' }); }
  function setSteps(cur) { document.querySelectorAll('#steps li').forEach((li, i) => { if (li.classList.contains('off')) return; li.className = i + 1 < cur ? 'done' : i + 1 === cur ? 'cur' : ''; }); }

  function render() {
    const d = data, r = d.result;
    $('#runinfo').textContent = `${d.target.label}: ${dt(d.period.start)} to ${dt(d.period.end)} WIB, step ${Math.round(d.period.step / 60)} min${d.durationMs ? `, ran in ${fmt(d.durationMs / 1000)} s` : ''}`;
    const s = d.sources;
    const src = (cls, t, v) => `<div class="src ${cls}"><b>${t}</b><span>${v}</span></div>`;
    const exp = (x) => (!x || x.status === 'missing' ? ['', 'not configured for this server']
      : x.status === 'error' ? ['warn', `error: ${esc(x.error)}`]
        : [x.status === 'up' && x.coverage >= 0.95 ? 'up' : 'warn', `${x.status === 'up' ? 'UP' : 'DOWN'}${x.coverage != null ? `, coverage ${fmt(x.coverage * 100)} %` : ''}${x.metrics != null ? `, ${x.metrics} metrics` : ''}${x.longestGapSeconds ? `, longest gap ${Math.round(x.longestGapSeconds / 60)} min` : ''}${x.gaps && x.gaps.length ? `, gap ${Math.round(x.gaps[0].seconds / 60)} min` : ''}`]);
    const sqlc = s.sqlConnection || {};
    const sqlText = sqlc.status === 'direct' ? `checked now on ${esc(sqlc.server)} as ${esc(sqlc.user)}, ${sqlc.checks} results`
      : sqlc.status === 'error' ? `failed: ${esc(sqlc.error)}`
      : sqlc.status === 'v1-result' ? `V1 result of ${esc(sqlc.server)}, ${sqlc.checks} checks, ${new Date(sqlc.checkedAt).toLocaleString('en-GB')}`
      : sqlc.status === 'none' ? 'not used: point-in-time SQL parameters are NOT AVAILABLE' : esc(sqlc.detail || sqlc.status);
    const [wc, wt] = exp(s.windows_exporter), [sc, stx] = exp(s.sql_exporter);
    $('#sources').innerHTML = `<div class="srcs">
      ${src(['none', 'error'].includes(sqlc.status) ? 'warn' : 'up', 'SQL Server checks', sqlText)}
      ${src(d.demo ? 'demo' : 'up', 'Prometheus', d.demo ? 'simulated data' : `${esc(d.target.sourceName || '')} ${esc(s.prometheus.url || '')}`)}
      ${src(wc, 'windows_exporter', wt)}
      ${src(sc, 'sql_exporter', stx)}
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
        <div class="tile t-cov"><div class="n${r.coverage < 0.6 ? ' cov-low' : ''}">${fmt(r.coverage * 100, 0)} %</div><div class="t">Data coverage (${c.parameters - gaps} of ${c.parameters} parameters)</div></div>
        <div class="tile t-gap"><div class="n">${c.notAvailable}</div><div class="t">Not available</div></div>
        <div class="tile t-gap"><div class="n">${c.insufficient + c.errors}</div><div class="t">Insufficient data / errors</div></div>
        <div class="tile t-na"><div class="n">${c.notApplicable}</div><div class="t">Not applicable</div></div>
        <div class="tile t-na"><div class="n">${c.applicable}</div><div class="t">Scored parameters</div></div>
      </div>`;
    $('#overrides').innerHTML = (r.coverage < 0.6 ? `<div class="alert warn"><b>Low data coverage: the score is based on ${c.applicable} of ${c.parameters} parameters.</b> ${c.notAvailable} parameters have no data source${d.sources && d.sources.sqlConnection && d.sources.sqlConnection.status === 'none' ? '; tick "Run point-in-time SQL checks now" to add the SQL checks' : ''}. Read the grade together with the coverage.</div>` : '') + r.overrides.map((o) => `<div class="alert crit"><b>Critical override: ${esc(o.description)}</b> (grade capped at ${o.maxGrade}). ${esc(o.evidence)}</div>`).join('')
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

  init();
})();
