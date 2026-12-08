'use strict';
// Wizard: 1 Connect (SQL) -> 2 Menu (OS / SQL Instance) -> 3 Health Check (Perfmon duration + results, or SQL results). Every step owns its own status line,
// so an error is always shown on the page the user is looking at.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const FALLBACK = {
    '5m': { seconds: 300, interval: 5, label: '5 minutes' }, '1h': { seconds: 3600, interval: 15, label: '1 hour' },
    '1d': { seconds: 86400, interval: 60, label: '1 day' }, '3d': { seconds: 259200, interval: 120, label: '3 days' },
    '7d': { seconds: 604800, interval: 300, label: '7 days' },
  };
  const S = {
    token: null, cfg: { name: 'SQLHC_Perf', dir: 'C:\\PerfLogs\\SQLHC', durations: FALLBACK },
    step: 'connect', from: 'connect', replace: false, host: '', server: null, offset: 0, pm: null, prog: null,
    charts: new Map(), groups: new Map(), timers: {}, busy: { status: false, data: false, connect: false, start: false },
    pendingData: false, justStarted: false, osReady: false, conn: null, sqlHealth: null,
  };

  const status = $('#status'), btn = $('#submit-btn'), durStatus = $('#duration-status');
  const startBtn = $('#btn-start-collection'), backBtn = $('#btn-back-connect');
  if (!btn || !$('#srv-dlg') || !$('#dashboard') || !$('#duration-page')) { console.error('SQL Health Check: required HTML elements are missing.'); return; }

  // ---------- helpers ----------
  const fmt = (ms) => (ms && Number.isFinite(Number(ms)) ? new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : 'n/a');
  const dur = (sec) => { sec = Math.max(0, Math.round(sec)); const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`; };
  const num = (v) => (v == null || !Number.isFinite(Number(v)) ? '–' : Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : (Math.round(v * 10) / 10).toLocaleString('en-US'));
  const getDuration = (k) => (S.cfg.durations && S.cfg.durations[k]) || FALLBACK[k] || FALLBACK['5m'];
  const selectedDuration = () => { const c = $('#duration-options input:checked'); return c ? c.value : '5m'; };
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const setBusy = (b, on) => { if (!b) return; b.disabled = on; on ? b.setAttribute('aria-busy', 'true') : b.removeAttribute('aria-busy'); };
  function show(target, message, kind = '') { target.hidden = false; target.className = 'status ' + kind; target.textContent = message; }

  async function api(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(path, { method, cache: 'no-store', signal: AbortSignal.timeout(120000),
        headers: { 'Content-Type': 'application/json', ...(S.token ? { 'x-session': S.token } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw Object.assign(new Error(e && e.name === 'TimeoutError' ? 'The server took more than 2 minutes to answer. Check the service terminal for the last log line.' : 'Cannot reach the Health Check service. Is it still running?'), { code: 'NETWORK' });
    }
    let data = null; try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) { const e = (data && data.error) || {}; throw Object.assign(new Error(e.message || `HTTP ${res.status}`), { code: e.code, extra: e }); }
    return data;
  }

  const probe = el('i', { hidden: true }); document.body.append(probe);
  const color = (v) => { probe.style.color = `var(${v})`; return getComputedStyle(probe).color; };

  // ---------- wizard ----------
  const STEPS = ['connect', 'hub', 'work'];
  const NAV = { connect: 0, hub: 1, duration: 2, results: 2, sql: 1 };
  const SECTIONS = { connect: ['#connect-page'], hub: ['#hub-page'], duration: ['#duration-page'], results: ['#dashboard'], sql: ['#sql-page'] };
  function showStep(step) {
    S.step = step; document.body.dataset.step = step;
    { const k = $('#btn-kill'); if (k) k.hidden = !(S.token && step !== 'connect'); }
    for (const [k, sels] of Object.entries(SECTIONS)) sels.forEach((s) => { const e = $(s); if (e) e.hidden = k !== step; });
    const idx = NAV[step];
    document.querySelectorAll('#steps li').forEach((li, i) => {
      i === idx ? li.setAttribute('aria-current', 'step') : li.removeAttribute('aria-current');
      li.dataset.done = String(i < idx);
    });
    window.scrollTo({ top: 0 });
    const h = { hub: $('#hub-title'), duration: $('#duration-title'), results: $('#dash-title'), sql: $('#sql-title') }[step];
    if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
  }

  // Show an error where the user is currently looking.
  function reportError(title, msg) {
    if (S.step === 'results') setBanner('error', title, msg);
    else show({ duration: durStatus, hub: $('#hub-status'), sql: $('#sql-status') }[S.step] || status, `${title}: ${msg}`, 'error');
  }
  function handleErr(err) {
    if (err.code === 'SESSION') { stopPolling(); S.token = null; reportError('Session expired', 'Connect to the server again. A running Perfmon collector is not affected.'); return; }
    if (err.code === 'OS_NOT_READY') { stopPolling(); S.osReady = false; openHub(); show($('#sql-status'), err.message, 'error'); return; }
    reportError('Something went wrong', err.message || 'An unexpected error occurred.');
  }
  addEventListener('error', (e) => reportError('Script error', e.message));
  addEventListener('unhandledrejection', (e) => reportError('Unexpected error', (e.reason && e.reason.message) || String(e.reason)));

  // ---------- dialog (confirmations only) ----------
  const dlg = $('#dlg');
  function ask({ title, text, ok = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      $('#dlg-title').textContent = title; $('#dlg-body').replaceChildren(el('p', { textContent: text }));
      const okBtn = $('#dlg-ok'); okBtn.textContent = ok; okBtn.classList.toggle('danger', danger);
      dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
      dlg.returnValue = 'cancel'; dlg.showModal();
    });
  }

  // ---------- step 1: start -> server popup -> automatic connect ----------
  const ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9.\-]{0,252}(,\d{2,5})?$/, LAST_KEY = 'sqlhc.lastServer';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const srv = {
    dlg: $('#srv-dlg'), list: $('#srv-list'), empty: $('#srv-empty'), form: $('#srv-form'), ip: $('#srv-ip'), label: $('#srv-label'),
    msg: $('#srv-msg'), save: $('#srv-save'), del: $('#srv-delete'), go: $('#srv-go'), title: $('#srv-form-title'),
    search: $('#srv-search'), searchCount: $('#srv-search-count'), searchClear: $('#srv-search-clear'), noResults: $('#srv-no-results'),
    items: [], sel: null, edit: null,
  };

  // Search: case-insensitive, accent-insensitive, every typed word must appear in the label or the IP address
  // (any order), and punctuation/spaces are ignored in a second pass ("drc sql" finds "DRC-SQL", "172 18" finds 172.18.x).
  function srvNormalize(value) {
    return String(value ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLocaleLowerCase().trim();
  }
  const srvCompact = (v) => srvNormalize(v).replace(/[^a-z0-9]+/g, '');
  function srvMatches(it, query) {
    if (!query) return true;
    const hay = srvNormalize(`${it.label || ''} ${it.address || ''}`);
    const words = query.split(/\s+/).filter(Boolean);
    if (words.every((w) => hay.includes(w))) return true;
    const hayC = srvCompact(hay);
    return words.every((w) => { const c = srvCompact(w); return !c || hayC.includes(c); });
  }
  const srvVisibleButtons = () => Array.from(srv.list.querySelectorAll('li:not([hidden]) .srv-item'));

  function srvApplyFilter() {
    if (!srv.list) return;
    const query = srvNormalize(srv.search && srv.search.value);
    const rows = Array.from(srv.list.children).filter((node) => node.tagName === 'LI');
    let visible = 0;
    rows.forEach((row, i) => {
      const match = srvMatches(srv.items[i] || {}, query);
      row.hidden = !match;
      if (match) visible++;
    });
    if (srv.searchCount) {
      srv.searchCount.textContent = query
        ? `Showing ${visible} of ${srv.items.length} servers`
        : `${srv.items.length} registered server${srv.items.length === 1 ? '' : 's'}`;
    }
    if (srv.searchClear) srv.searchClear.hidden = !query;
    if (srv.noResults) srv.noResults.hidden = !(query && srv.items.length > 0 && visible === 0);
    if (srv.empty) srv.empty.hidden = srv.items.length > 0;
  }

  function srvRender() {
    srv.list.replaceChildren(...srv.items.map((it) => {
      const b = el('button', { type: 'button', className: 'srv-item' }, el('b', { textContent: it.label || '(No label)' }), el('small', { textContent: it.address || '' }));
      b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(it.id === srv.sel));
      b.addEventListener('click', () => srvSelect(it.id));
      b.addEventListener('dblclick', () => { srvSelect(it.id); srv.go.click(); });
      return el('li', { role: 'presentation' }, b);
    }));
    srvApplyFilter();
    srv.go.disabled = !srv.items.some((x) => x.id === srv.sel);
  }

  if (srv.search) {
    srv.search.addEventListener('input', srvApplyFilter);
    srv.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && srv.search.value) { e.preventDefault(); e.stopPropagation(); srv.search.value = ''; srvApplyFilter(); return; }
      if (e.key === 'ArrowDown') { const b = srvVisibleButtons()[0]; if (b) { e.preventDefault(); b.focus(); } return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (srv.search.value.trim()) { const b = srvVisibleButtons()[0]; if (b) b.click(); } // pick the first match
        else if (!srv.go.disabled) srv.go.click();                                         // empty search: start with the selection
      }
    });
    srv.list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const bs = srvVisibleButtons(); const i = bs.indexOf(document.activeElement); if (i < 0) return;
      e.preventDefault();
      if (e.key === 'ArrowUp' && i === 0) srv.search.focus(); else (bs[i + (e.key === 'ArrowDown' ? 1 : -1)] || bs[i]).focus();
    });
  }
  if (srv.searchClear) srv.searchClear.addEventListener('click', () => {
    srv.search.value = '';
    srvApplyFilter();
    srv.search.focus();
  });
  function srvResetForm() {
    srv.edit = null; srv.ip.value = ''; srv.label.value = ''; srv.title.textContent = 'Add new server';
    srv.save.textContent = 'Add server'; srv.del.hidden = true; srv.msg.hidden = true;
  }
  function srvSelect(id) {
    const it = srv.items.find((x) => x.id === id);
    srv.sel = it ? it.id : null;
    if (it) {
      srv.edit = it.id; srv.ip.value = it.address; srv.label.value = it.label; srv.title.textContent = 'Edit server';
      srv.save.textContent = 'Save changes'; srv.del.hidden = false; srv.msg.hidden = true;
      try { localStorage.setItem(LAST_KEY, it.id); } catch { /* storage blocked */ }
    } else srvResetForm();
    srvRender();
  }
  async function srvLoad() { srv.items = ((await api('/api/servers')).servers) || []; }

  btn.addEventListener('click', async () => {
    if (S.busy.connect) return;
    status.hidden = true;
    try { await srvLoad(); } catch (err) { show(status, err.message, 'error'); return; }
    if (srv.search) srv.search.value = '';
    let last = null; try { last = localStorage.getItem(LAST_KEY); } catch { /* ignore */ }
    const pick = srv.items.find((x) => x.id === last) || (srv.items.length === 1 ? srv.items[0] : null);
    pick ? srvSelect(pick.id) : (srv.sel = null, srvResetForm(), srvRender());
    srv.dlg.showModal();
    (srv.items.length && srv.search ? srv.search : srv.ip).focus();
  });
  $('#srv-new').addEventListener('click', () => { srv.sel = null; srvResetForm(); srvRender(); srv.ip.focus(); });
  $('#srv-close').addEventListener('click', () => srv.dlg.close());
  $('#srv-cancel').addEventListener('click', () => srv.dlg.close());

  srv.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const address = srv.ip.value.trim();
    if (!ADDR_RE.test(address)) { show(srv.msg, 'Enter a valid IP address or host name; port is optional (,1433).', 'error'); srv.ip.focus(); return; }
    const body = { address, label: srv.label.value.trim() };
    setBusy(srv.save, true);
    try {
      const r = srv.edit ? await api(`/api/servers/${srv.edit}`, { method: 'PUT', body }) : await api('/api/servers', { method: 'POST', body });
      await srvLoad(); srvSelect(r.server.id);
    } catch (err) { show(srv.msg, err.message, 'error'); } finally { setBusy(srv.save, false); }
  });
  srv.del.addEventListener('click', async () => {
    const it = srv.items.find((x) => x.id === srv.edit); if (!it) return;
    if (!await ask({ title: 'Remove server from the list?', text: `${it.label} (${it.address}) will be removed from the list. The Perfmon collector on that server is not affected.`, ok: 'Remove', danger: true })) return;
    try { await api(`/api/servers/${it.id}`, { method: 'DELETE' }); await srvLoad(); srv.sel = null; srvResetForm(); srvRender(); }
    catch (err) { show(srv.msg, err.message, 'error'); }
  });
  srv.go.addEventListener('click', () => {
    const it = srv.items.find((x) => x.id === srv.sel); if (!it) return;
    srv.dlg.close(); startConnect(it);
  });

  // ---- connection progress ----
  const cp = { box: $('#conn-progress'), title: $('#cp-title'), pct: $('#cp-pct'), bar: $('#cp-bar'), fill: $('#cp-fill'), steps: $('#cp-steps'), msg: $('#cp-msg'), warns: el('div', { className: 'cp-warns' }) };
  cp.msg.before(cp.warns);
  const ICON = { done: '✓', error: '!', skipped: '–', active: '', pending: '' };
  function renderConn(job) {
    cp.box.hidden = false; cp.box.classList.toggle('failed', !!job.error);
    cp.title.textContent = `Connecting to ${job.server.label} (${job.server.address})`;
    cp.pct.textContent = `${job.pct}%`; cp.fill.style.inlineSize = `${job.pct}%`;
    cp.bar.setAttribute('aria-valuenow', String(job.pct)); cp.bar.classList.toggle('running', !job.done);
    cp.steps.replaceChildren(...job.steps.map((st) => {
      const li = el('li', {},
        el('span', { className: 'cp-ic', textContent: ICON[st.state] || '' }),
        el('span', {}, el('b', { textContent: st.label }), ...(st.detail ? [el('small', { textContent: st.detail })] : [])));
      li.dataset.state = st.state;
      return li;
    }));
    cp.warns.replaceChildren(...(job.warnings || []).map((w) => el('p', { className: 'cp-warn', textContent: w })));
    cp.msg.textContent = job.done ? (job.error ? '' : 'Connected successfully.') : job.message;
  }
  async function waitJob(id, render = renderConn) {
    for (let fails = 0; ;) {
      let job;
      try { job = await api(`/api/connect/job/${id}`); fails = 0; } catch (err) { if (err.code === 'NETWORK' && ++fails < 5) { await sleep(1000); continue; } throw err; }
      render(job);
      if (job.done) return job;
      await sleep(600);
    }
  }

  async function startConnect(item) {
    if (S.busy.connect) return;
    S.busy.connect = true; setBusy(btn, true); status.hidden = true;
    try {
      if (S.token) { try { await api('/api/session', { method: 'DELETE' }); } catch { /* expired */ } }
      stopPolling(); destroyCharts(); S.token = null; S.pm = null; S.prog = null; S.justStarted = false; S.osReady = false; S.sqlHealth = null; S.sqlResults = null; S.topoFor = null; clearSql();
      renderConn({ server: item, steps: [{ key: 'cred', label: 'Preparing connection', state: 'active', detail: '' }], pct: 2, warnings: [], done: false, message: 'Starting…' });

      const { jobId } = await api('/api/connect/start', { method: 'POST', body: { serverId: item.id } });
      const job = await waitJob(jobId);
      if (job.error) { show(status, job.error.message, 'error'); return; }

      const r = job.result;
      S.token = r.token; S.host = item.address; S.label = item.label; S.server = r.server; S.pm = null; S.conn = { os: null, sql: r.sqlUser };
      S.osReady = false; S.sqlHealth = null; S.sqlResults = null; S.topoFor = null; S.offset = 0;
      showServer(r.server);
      openHub();
    } catch (err) {
      show(status, err.message, 'error');
    } finally { S.busy.connect = false; setBusy(btn, false); }
  }

  // ---------- step 2: duration ----------
  function renderDurations() {
    const wrap = $('#duration-options'), current = $('#duration-options input:checked') ? selectedDuration() : '5m';
    wrap.replaceChildren();
    for (const [key, d] of Object.entries(S.cfg.durations || FALLBACK)) {
      wrap.append(el('label', { className: 'radio-card' },
        el('input', { type: 'radio', name: 'duration', value: key, checked: key === current }),
        el('span', {}, el('b', { textContent: d.label }), el('small', { textContent: `sample every ${d.interval} s` }))));
    }
    if (!wrap.querySelector('input:checked')) { const first = wrap.querySelector('input'); if (first) first.checked = true; }
    updateWarning();
  }
  function updateWarning() {
    const d = getDuration(selectedDuration());
    let t = `A Perfmon collector "${S.cfg.name}" will be created on ${S.host || 'the server'} and will run automatically for ${d.label} (one sample every ${d.interval} seconds), then stop on its own. Log files are written to ${S.cfg.dir} on that server. You can stop it at any time from the results page.`;
    if (S.replace) t += ' The existing collector and its collected data will be replaced.';
    $('#duration-warning-text').textContent = t;
  }
  $('#duration-options').addEventListener('change', updateWarning);

  function openDuration({ replace, from }) {
    S.replace = replace; S.from = from;
    $('#duration-server-name').textContent = S.label ? `${S.label} (${S.host})` : S.host;
    const v = S.server || {};
    $('#duration-server-meta').textContent = [v.serverName, v.version && `SQL Server ${v.version}`, v.edition].filter(Boolean).join(' · ');
    backBtn.textContent = from === 'results' ? 'Back to results' : 'Back to checks';
    durStatus.hidden = true; updateWarning(); showStep('duration');
  }
  backBtn.addEventListener('click', () => {
    if (S.from === 'results') { showStep('results'); return; }
    openHub();
  });

  startBtn.addEventListener('click', async () => {
    if (S.busy.start) return;
    if (!S.token) { show(durStatus, 'Session expired. Go back and connect again.', 'error'); return; }
    setBusy(startBtn, true); backBtn.disabled = true;
    show(durStatus, `Creating the collector on ${S.host}… this can take up to a minute.`, 'busy');
    const r = await startCollect(selectedDuration(), S.replace);
    setBusy(startBtn, false); backBtn.disabled = false;
    if (!r.ok) show(durStatus, r.message, 'error'); else durStatus.hidden = true;
  });

  async function startCollect(key, replace) {
    S.busy.start = true;
    try {
      const pm = await api('/api/perfmon/start', { method: 'POST', body: { duration: key, replace } });
      if (!pm || pm.state !== 'running') throw new Error('The collector was created but is not running. Check the service log.');
      S.justStarted = true; destroyCharts(); applyPm(pm, { fresh: true }); showStep('results');
      await pollData().catch(handleErr); startPolling();
      return { ok: true };
    } catch (err) {
      if (err.code === 'ALREADY_RUNNING' || err.code === 'ALREADY_EXISTS') { // someone created it meanwhile: show what is there
        try {
          const pm = await api('/api/perfmon/status'); S.justStarted = false; destroyCharts(); applyPm(pm, { fresh: true }); showStep('results');
          await pollData().catch(handleErr); startPolling(); return { ok: true };
        } catch { /* fall through to the original error */ }
      }
      if (err.code === 'SESSION') S.token = null;
      return { ok: false, message: err.message };
    } finally { S.busy.start = false; }
  }

  // ---------- step 3: results actions ----------
  const on = (id, ev, fn) => { const e = $('#' + id); if (e) e.addEventListener(ev, fn); };
  on('btn-stop', 'click', async () => {
    if (!await ask({ title: 'Stop Perfmon now?', text: 'The collector stops immediately. Data collected so far is kept and stays visible here.', ok: 'Stop collection', danger: true })) return;
    try { const pm = await api('/api/perfmon/stop', { method: 'POST' }); stopPolling(); applyPm(pm); await pollData(); } catch (err) { handleErr(err); }
  });
  on('btn-new', 'click', () => openDuration({ replace: !!S.pm && S.pm.state !== 'none', from: 'results' }));
  on('btn-delete', 'click', async () => {
    if (!await ask({ title: 'Delete collector?', text: `This removes the collector set "${S.cfg.name}" and its CSV log from the server.`, ok: 'Delete collector and data', danger: true })) return;
    try { stopPolling(); const pm = await api('/api/perfmon/delete', { method: 'POST' }); destroyCharts(); applyPm(pm, { fresh: true }); } catch (err) { handleErr(err); }
  });
  on('btn-refresh', 'click', async () => { try { await pollData(); if (S.pm && S.pm.state === 'running') startPolling(); } catch (err) { handleErr(err); } });
  async function disconnectAll() {
    try { await api('/api/session', { method: 'DELETE' }); } catch { /* expired */ }
    resetDashboard(); clearSql(); S.token = null; S.host = ''; S.server = null; S.osReady = false; S.conn = null;
    showStep('connect'); show(status, 'Disconnected. A running Perfmon collector keeps running on the server.');
  }
  on('btn-disconnect', 'click', disconnectAll);
  on('hub-disconnect', 'click', disconnectAll);
  on('btn-menu', 'click', () => { stopPolling(); openHub(); });
  on('sql-menu', 'click', () => disconnectAll());
  on('sql-open-os', 'click', () => enterOs());

  // ---------- step 2: menu ----------
  // The separate menu is gone: after login the SQL Server Instance page opens directly and
  // Health Check OS is one of its checklist items.
  function openHub() { return openSql(); }

  // ---------- Health Check OS: ask for the OS login, then connect ----------
  const osd = { dlg: $('#os-dlg'), form: $('#os-form'), sel: $('#os-user-sel'), other: $('#os-user-other'), otherField: $('#os-other-field2'),
    pass: $('#os-pass'), steps: $('#os-steps'), msg: $('#os-status'), go: $('#os-go'), cancel: $('#os-cancel') };
  function osUserValue() { return osd.sel.value === '__other' ? osd.other.value.trim() : osd.sel.value; }
  osd.sel.addEventListener('change', () => { const o = osd.sel.value === '__other'; osd.otherField.hidden = !o; if (o) osd.other.focus(); });
  function openOsDialog() {
    osd.msg.hidden = true; osd.steps.hidden = true; osd.steps.replaceChildren(); osd.dlg.dataset.busy = 'false';
    osd.pass.value = ''; setBusy(osd.go, false); osd.cancel.disabled = false;
    osd.dlg.showModal(); osd.pass.focus();
  }
  osd.cancel.addEventListener('click', () => { if (S.busy.os) abortAll(); else osd.dlg.close(); });
  osd.dlg.addEventListener('cancel', (e) => { if (S.busy.os) e.preventDefault(); });
  function renderOsJob(job) {
    osd.steps.hidden = false;
    osd.steps.replaceChildren(...job.steps.map((st) => {
      const li = el('li', {}, el('span', { className: 'cp-ic', textContent: ICON[st.state] || '' }),
        el('span', {}, el('b', { textContent: st.label }), ...(st.detail ? [el('small', { textContent: st.detail })] : [])));
      li.dataset.state = st.state; return li;
    }));
  }
  osd.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (S.busy.os) return;
    const user = osUserValue(), password = osd.pass.value;
    if (!user) { show(osd.msg, 'Enter the OS user.', 'error'); osd.other.focus(); return; }
    if (!password) { show(osd.msg, 'Enter the OS user password.', 'error'); osd.pass.focus(); return; }
    if (!S.token) { show(osd.msg, 'Session expired. Connect to the server again.', 'error'); return; }
    S.busy.os = true; setBusy(osd.go, true); osd.cancel.textContent = 'Abort'; osd.dlg.dataset.busy = 'true'; osd.msg.hidden = true;
    try {
      const { jobId } = await api('/api/os/connect', { method: 'POST', body: { user, password } });
      const job = await waitJob(jobId, renderOsJob);
      osd.pass.value = '';
      if (job.error) { show(osd.msg, job.error.message, 'error'); return; }
      const r = job.result || {};
      S.osReady = true; S.conn = { ...(S.conn || {}), os: r.osUser };
      S.pm = r.perfmon || null;
      if (!S.pm) S.pm = await api('/api/perfmon/status');
      S.offset = S.pm && S.pm.serverTime ? S.pm.serverTime - Date.now() : 0; showServer(S.server);
      osd.dlg.close();
      await enterOs();
    } catch (err) {
      if (err.code === 'SESSION') { osd.dlg.close(); handleErr(err); } else show(osd.msg, err.message, 'error');
    } finally { S.busy.os = false; setBusy(osd.go, false); osd.cancel.textContent = 'Cancel'; osd.cancel.disabled = false; osd.dlg.dataset.busy = 'false'; }
  });

  // Same flow the app had before: no collector -> choose a duration; otherwise show the data.
  async function enterOs() {
    if (!S.pm) { try { S.pm = await api('/api/perfmon/status'); } catch (err) { handleErr(err); return; } }
    if (S.pm.state === 'none') { applyPm(S.pm, { fresh: true }); openDuration({ replace: false, from: 'hub' }); return; }
    applyPm(S.pm, { fresh: true }); showStep('results');
    await pollData().catch(handleErr); startPolling();
  }

  // ---------- Health Check SQL Server Instance ----------
  const sqlRes = $('#sql-result'), sqlStatus = $('#sql-status'), sqlRun = $('#sql-run'), sqlExp = $('#sql-export'), sqlConf = $('#sql-confluence'), sqlDash = $('#sql-dashboards');
  const SQL_LABEL = { ok: 'Good', warn: 'Needs attention', crit: 'Critical', info: 'Info', na: 'Not checked' };
  function clearSql() { if (sqlRes) { stopSqlPoll(); sqlRes.replaceChildren(); sqlExp.hidden = true; sqlConf.hidden = true; sqlDash.hidden = true; sqlStatus.hidden = true; S.sqlCatalog = null; } }
  // The page has three states: setup (choose checks + when), progress (running or scheduled), result.
  const sqlSetup = $('#sql-setup'), sqlProg = $('#sql-progress'), sqlAbort = $('#sql-abort');
  function sqlView(v) {
    sqlSetup.hidden = v !== 'setup'; sqlProg.hidden = v !== 'progress';
    sqlRes.hidden = v !== 'result'; sqlExp.hidden = v !== 'result'; sqlConf.hidden = v !== 'result'; sqlDash.hidden = v !== 'result'; sqlRun.hidden = v !== 'result';
    $('#sql-tabs').hidden = v !== 'result' || !(S.sqlResults && S.sqlResults.length > 1);
    $('#sql-open-os').hidden = v !== 'result' || !S.osReady;
    sqlStatus.hidden = true;
  }
  function stopSqlPoll() { clearInterval(S.timers.sql); S.timers.sql = null; if (typeof wiaStop === 'function') wiaStop(); }
  async function openSql() {
    $('#sql-line').textContent = `${S.label ? S.label + ' · ' : ''}${S.host}`;
    showStep('sql');
    let d;
    try { d = await api('/api/sql/run'); } catch (err) { handleErr(err); return; }
    const run = d.run;
    if (run && (run.state === 'running' || run.state === 'scheduled')) { showSqlProgress(run); startSqlPoll(); return; }
    if (d.results) { showResults(d.results); if (run && run.state === 'error' && run.error) show(sqlStatus, run.error.message, 'error'); return; }
    await showSqlSetup();
    detectTopology();
    if (run && (run.state === 'aborted' || run.state === 'error') && run.error) show(sqlStatus, run.error.message, run.state === 'error' ? 'error' : 'warn');
  }

  // ----- setup: checklist and run mode -----
  async function showSqlSetup() {
    sqlView('setup');
    if (!S.sqlCatalog) {
      try { S.sqlCatalog = (await api('/api/sql/checks')).checks; } catch (err) { handleErr(err); return; }
      const groups = new Map();
      for (const c of S.sqlCatalog) { if (!groups.has(c.group)) groups.set(c.group, []); groups.get(c.group).push(c); }
      groups.set('Operating system', [{ id: OS_ID, group: 'Operating system', title: 'Health Check OS: Perfmon collection (CPU, memory, disk, network) with report', heavy: false }]);
      $('#sql-checks').replaceChildren(...[...groups].map(([g, list]) => {
        const gcb = el('input', { type: 'checkbox', checked: g !== 'Operating system' && !list.every((c) => c.heavy) });
        const items = el('div', { className: 'items' }, ...list.map((c) => {
          const cb = el('input', { type: 'checkbox', checked: c.id !== OS_ID && !c.heavy }); cb.dataset.id = c.id; // heavy checks are off by default
          cb.addEventListener('change', () => { gcb.checked = [...items.querySelectorAll('input')].every((x) => x.checked); sqlCount(); });
          return el('label', {}, cb, el('span', { textContent: c.title }), ...(c.heavy ? [el('span', { className: 'heavy', textContent: 'heavy' })] : []));
        }));
        gcb.addEventListener('change', () => { items.querySelectorAll('input').forEach((x) => { x.checked = gcb.checked; }); sqlCount(); });
        return el('div', { className: 'sql-grp' }, el('label', { className: 'grp' }, gcb, el('span', { textContent: g })), items);
      }));
    }
    sqlCount();
  }
  const OS_ID = '__os';
  const sqlBoxes = () => [...$('#sql-checks').querySelectorAll('.items input')];
  const osBox = () => sqlBoxes().find((x) => x.dataset.id === OS_ID);
  function sqlCount() {
    const all = sqlBoxes(), on = all.filter((x) => x.checked).length;
    $('#sql-count').textContent = `${on} of ${all.length} checks selected`;
    $('#sql-start').disabled = on === 0;
    const memBox = sqlBoxes().find((x) => x.dataset.id === 'memory'); $('#sql-mem').hidden = !(memBox && memBox.checked);
    const wantOs = !!(osBox() && osBox().checked);
    $('#sql-os').hidden = !wantOs;
    $('#sql-os-host').textContent = S.label ? `${S.label} (${S.host})` : S.host;
  }
  $('#sql-os-sel').addEventListener('change', () => { const o = $('#sql-os-sel').value === '__other'; $('#sql-os-other-f').hidden = !o; if (o) $('#sql-os-other').focus(); });
  on('sql-all', 'click', () => { $('#sql-checks').querySelectorAll('input').forEach((x) => { x.checked = true; }); sqlCount(); });
  on('sql-none', 'click', () => { $('#sql-checks').querySelectorAll('input').forEach((x) => { x.checked = false; }); sqlCount(); });
  // Health Check OS inside the checklist: connect with the OS login typed in the setup panel.
  function renderOsSteps(job) {
    const box = $('#sql-os-steps'); box.hidden = false;
    box.replaceChildren(...job.steps.map((st) => {
      const li = el('li', { className: 'st-' + st.state }, el('i', { className: 'dot' }),
        el('span', {}, el('b', { textContent: st.label }), ...(st.detail ? [el('small', { textContent: st.detail })] : [])));
      return li;
    }));
  }
  async function connectOsInline() {
    const sel = $('#sql-os-sel').value, user = sel === '__other' ? $('#sql-os-other').value.trim() : sel, password = $('#sql-os-pass').value;
    if (!user) { show(sqlStatus, 'Enter the OS user for Health Check OS.', 'error'); $('#sql-os-other').focus(); return false; }
    if (!password) { show(sqlStatus, 'Enter the OS user password for Health Check OS.', 'error'); $('#sql-os-pass').focus(); return false; }
    S.busy.os = true;
    try {
      const { jobId } = await api('/api/os/connect', { method: 'POST', body: { user, password } });
      const job = await waitJob(jobId, renderOsSteps);
      $('#sql-os-pass').value = '';
      if (job.error) { show(sqlStatus, `Health Check OS: ${job.error.message}`, 'error'); return false; }
      const r = job.result || {};
      S.osReady = true; S.conn = { ...(S.conn || {}), os: r.osUser };
      S.pm = r.perfmon || null;
      if (!S.pm) S.pm = await api('/api/perfmon/status');
      S.offset = S.pm && S.pm.serverTime ? S.pm.serverTime - Date.now() : 0;
      return true;
    } catch (err) { if (err.code === 'SESSION') { handleErr(err); } else show(sqlStatus, `Health Check OS: ${err.message}`, 'error'); return false; }
    finally { S.busy.os = false; }
  }

  sqlSetup.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (S.busy.sql) return;
    const ids = sqlBoxes().filter((x) => x.checked).map((x) => x.dataset.id);
    const wantOs = ids.includes(OS_ID), checks = ids.filter((x) => x !== OS_ID);
    if (!ids.length) return;
    const mode = (sqlSetup.querySelector('input[name="sql-mode"]:checked') || {}).value || 'now';
    const nodes = [...$('#sql-nodes-list').querySelectorAll('input:checked:not(:disabled)')].map((x) => x.value);
    S.busy.sql = true; setBusy($('#sql-start'), true); sqlStatus.hidden = true;
    try {
      if (wantOs && !S.osReady) { if (!await connectOsInline()) return; }
      if (checks.length) {
        const d = await api('/api/sql/health', { method: 'POST', body: { checks, mode, nodes, memPct: Number($('#sql-mempct').value) || 70 } });
        showSqlProgress(d.run); startSqlPoll();
        if (wantOs && mode === 'schedule') { S.osAfter = false; await enterOs(); }
      } else if (wantOs) { await enterOs(); }
    } catch (err) { handleErr(err); } finally { S.busy.sql = false; setBusy($('#sql-start'), false); }
  });
  on('sql-run', 'click', () => { showSqlSetup(); });


  // ----- live activity (sp_WhoIsActive) while the SQL check runs -----
  const wia = { timer: null, busy: false, node: null, manual: false, nodesKey: '', n: 0 };
  const wiaEl = { box: $('#wia'), live: $('#wia-live'), node: $('#wia-node'), banner: $('#wia-banner'), body: $('#wia-body'), note: $('#wia-note'), src: $('#wia-src'), foot: $('#wia-foot') };
  function wiaNodes(run) {
    const nodes = (run && run.nodes) || [];
    const key = nodes.map((n) => n.address).join('|');
    if (key !== wia.nodesKey) {
      wia.nodesKey = key; wia.manual = false;
      wiaEl.node.replaceChildren(...nodes.map((n) => el('option', { value: n.address, textContent: `${n.name}${n.role ? ` (${n.role})` : ''}` })));
    }
    wiaEl.node.hidden = nodes.length < 2;
    if (!wia.manual && nodes[run.nodeIndex || 0]) { wia.node = nodes[run.nodeIndex || 0].address; wiaEl.node.value = wia.node; }
  }
  function wiaStart(run) {
    wiaEl.box.hidden = false; wiaNodes(run);
    if (wia.timer) return;
    wia.timer = setInterval(wiaTick, 1000); wiaTick();
  }
  function wiaStop() { clearInterval(wia.timer); wia.timer = null; wia.busy = false; wiaEl.box.hidden = true; }
  async function wiaTick() {
    if (wia.busy || !wiaEl.live.checked || !S.token) return;
    wia.busy = true;
    try {
      const d = await api(`/api/sql/active${wia.node ? `?node=${encodeURIComponent(wia.node)}` : ''}`);
      renderWia(d);
    } catch (err) {
      if (err.code === 'SESSION') { wiaStop(); handleErr(err); return; }
      renderWia({ ok: false, error: err.message, rows: [], summary: { blockedSessions: 0, leaders: [] } });
    } finally { wia.busy = false; }
  }
  const dash = (v) => (v === '' || v == null || v === 0 || v === '0' ? '' : String(v));
  function renderWia(d) {
    wiaEl.src.textContent = d.source ? `· source: ${d.source === 'DMV' ? 'DMVs (sp_WhoIsActive not installed)' : 'sp_WhoIsActive'}${d.node ? ` · ${d.node}` : ''}` : '';
    wiaEl.note.hidden = !d.note; wiaEl.note.textContent = d.note || '';
    const b = wiaEl.banner;
    if (!d.ok) {
      b.dataset.state = 'error'; b.textContent = `Live view unavailable: ${d.error || 'unknown error'}. The health check itself is not affected.`;
    } else if (d.summary.blockedSessions > 0) {
      b.dataset.state = 'block';
      const lead = d.summary.leaders[0];
      b.replaceChildren(`BLOCKING: ${d.summary.blockedSessions} session(s) waiting${d.summary.longestWaitMs ? `, longest ${(d.summary.longestWaitMs / 1000).toFixed(1)} s` : ''}.`,
        ...(lead ? [el('small', { textContent: `Lead blocker: session ${lead.session} (${lead.login || 'unknown login'}${lead.program ? `, ${lead.program}` : ''}), blocking ${lead.blocked} session(s)${lead.tran ? `, ${lead.tran} open transaction(s)` : ''}${lead.sql ? `: ${lead.sql.slice(0, 160)}` : ''}` })] : []));
    } else {
      b.dataset.state = 'ok'; b.textContent = `No blocking. ${d.rows.length} active session(s).`;
    }
    const lead = new Set((d.summary.leaders || []).map((x) => x.session));
    const rows = (d.rows || []).map((r) => {
      const kind = lead.has(r.session) ? 'leader' : r.blocking > 0 ? 'blocked' : r.ours ? 'ours' : '';
      const tr = el('tr', {}); if (kind) tr.dataset.kind = kind;
      const prog = el('td', { textContent: r.program || '' });
      if (r.ours) prog.append(el('span', { className: 'tagx', textContent: 'health check' }));
      tr.append(el('td', { textContent: r.session }), el('td', { textContent: r.elapsed }), el('td', { textContent: r.status }),
        el('td', { textContent: dash(r.blocking) }), el('td', { textContent: dash(r.blocked) }), el('td', { textContent: r.wait }),
        el('td', { textContent: r.login }), prog, el('td', { textContent: r.db }), el('td', { textContent: r.cpu }), el('td', { textContent: r.reads }),
        el('td', { textContent: dash(r.tran) }), el('td', { className: 'sqltxt', textContent: r.sql, title: r.sql }));
      return tr;
    });
    wiaEl.body.replaceChildren(...(rows.length ? rows : [el('tr', { className: 'wia-empty' }, el('td', { colSpan: 13, textContent: d.ok ? 'Nothing is running right now.' : '' }))]));
    wia.n += 1;
    wiaEl.foot.textContent = d.ok ? `Updated ${new Date(d.at).toLocaleTimeString('en-GB')} (query took ${d.tookMs} ms). Red = lead blocker, amber = blocked. Read-only; uses its own connection.` : '';
  }
  wiaEl.node.addEventListener('change', () => { wia.node = wiaEl.node.value; wia.manual = true; wiaTick(); });
  wiaEl.live.addEventListener('change', () => { if (wiaEl.live.checked) wiaTick(); else wiaEl.banner.textContent = 'Paused. Tick the box to resume.'; });

  // ----- progress: bar, current check, abort / cancel schedule -----
  const ICON_SQL = { pending: '○', active: '●', done: '✓' };
  function fmtIn(ms) { const m = Math.max(0, Math.round(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; }
  function showSqlProgress(run) {
    sqlView('progress');
    const sched = run.state === 'scheduled';
    const bar = $('#sql-bar'); bar.dataset.wait = String(sched);
    bar.setAttribute('aria-valuenow', String(run.pct)); bar.firstElementChild.style.inlineSize = `${run.pct}%`;
    const multi = run.nodes && run.nodes.length > 1;
    $('#sql-prog-title').textContent = sched ? `Scheduled for ${fmt(run.runAt)}` : multi ? `Running Health Check · node ${run.nodeIndex + 1} of ${run.nodes.length}: ${run.nodeName}` : 'Running Health Check on the instance';
    $('#sql-prog-pct').textContent = sched ? `starts in ${fmtIn(run.runAt - Date.now())}` : `${run.pct}%  (${run.doneCount} of ${run.total} checks)`;
    $('#sql-prog-now').textContent = sched
      ? `${run.total} checks${run.nodes && run.nodes.length > 1 ? ` on ${run.nodes.length} nodes` : ''} will run automatically. Keep the Health Check service and this page open. You can close the dialog and come back: the schedule stays on the service.`
      : run.current ? `Now: ${run.current}${run.note ? ` · ${run.note}` : ''}` : 'Starting…';
    $('#sql-steps').replaceChildren(...run.steps.map((st) => {
      const li = el('li', {}, el('span', { className: 'ic', textContent: ICON_SQL[st.state] || '○' }), el('span', { textContent: st.title }));
      li.dataset.state = st.state; return li;
    }));
    sched ? wiaStop() : wiaStart(run);
    sqlAbort.textContent = sched ? 'Cancel schedule' : 'Abort'; sqlAbort.disabled = false;
    $('#btn-kill').hidden = false;
  }
  function startSqlPoll() {
    stopSqlPoll();
    const tick = async () => {
      let d; try { d = await api('/api/sql/run'); } catch (err) { stopSqlPoll(); handleErr(err); return; }
      const run = d.run;
      if (!run) { stopSqlPoll(); await showSqlSetup(); return; }
      if (run.state === 'running' || run.state === 'scheduled') { showSqlProgress(run); return; }
      stopSqlPoll();
      if (d.results && (run.state === 'done' || run.state === 'error')) { showResults(d.results); if (run.state === 'error' && run.error) show(sqlStatus, run.error.message, 'error'); return; }
      await showSqlSetup();
      show(sqlStatus, run.error ? run.error.message : 'The run did not finish.', run.state === 'aborted' ? 'warn' : 'error');
    };
    S.timers.sql = setInterval(tick, 1500); tick();
  }
  sqlAbort.addEventListener('click', async () => {
    const sched = sqlAbort.textContent.startsWith('Cancel');
    if (!await ask({ title: sched ? 'Cancel the scheduled run?' : 'Abort the Health Check?', text: sched ? 'The 00:30 run will not start.' : 'Running queries are cancelled and the SQL connection is closed. Results of this run are discarded.', ok: sched ? 'Cancel schedule' : 'Abort now', danger: true })) return;
    sqlAbort.disabled = true;
    try { await api('/api/abort', { method: 'POST', body: { scope: 'sql' } }); } catch (err) { handleErr(err); }
  });

  // ----- Abort all: cancel SQL queries and force-kill every Windows process started by HC -----
  async function abortAll() {
    if (!S.token) return;
    if (!await ask({ title: 'Abort everything?', text: 'Cancels the running SQL Instance check or schedule, force-kills every Windows process Health Check started (logman, net use, powershell) and cancels pending OS connections. A Perfmon collector already running on the server is NOT stopped; use Stop for that.', ok: 'Abort all', danger: true })) return;
    try {
      const r = await api('/api/abort', { method: 'POST', body: { scope: 'all' } });
      show(sqlStatus, `Aborted. SQL run stopped: ${r.sql ? 'yes' : 'none was active'}; processes killed: ${r.killedProcesses}; connections cancelled: ${r.jobs}.`, 'warn');
    } catch (err) { handleErr(err); }
  }
  on('btn-kill', 'click', abortAll);
  // A cell that names a .sqlplan file becomes a download button; long text wraps.
  function sqlCell(x) {
    if (/^[A-Za-z0-9_.-]+\.sqlplan$/.test(x)) {
      const b = el('button', { type: 'button', className: 'btn-sec plan-btn', textContent: 'Download plan' });
      b.title = x; b.addEventListener('click', () => downloadPlan(x, b));
      return el('td', {}, b);
    }
    return el('td', { textContent: x, className: String(x).length > 60 ? 'wrap' : '' });
  }
  async function downloadPlan(name, btn) {
    const hid = HIST.id && $('#hist-dlg') && $('#hist-dlg').open ? HIST.id : null;
    if (!S.token && !hid) return;
    setBusy(btn, true);
    try {
      const res = hid
        ? await fetch(`/api/history/${encodeURIComponent(hid)}/plan/${encodeURIComponent(name)}`, { cache: 'no-store' })
        : await fetch(`/api/sql/plan/${encodeURIComponent(name)}?node=${encodeURIComponent(S.sqlNode || 'n0')}`, { cache: 'no-store', headers: { 'x-session': S.token } });
      if (!res.ok) { let m = `HTTP ${res.status}`; try { const d = await res.json(); if (d && d.error && d.error.message) m = d.error.message; } catch { /* not JSON */ } throw new Error(m); }
      const url = URL.createObjectURL(await res.blob()), a = el('a', { href: url, download: name });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) { show(sqlStatus, err.message, 'error'); } finally { setBusy(btn, false); }
  }
  // Score cards by status: overall score, then Critical / Needs attention / OK.
  // A status card opens a floating window with the details of its checks.
  function scoreCards(h) {
    const by = { crit: [], warn: [], ok: [], other: [] };
    for (const c of h.checks || []) (by[c.status] || by.other).push(c);
    const rated = by.crit.length + by.warn.length + by.ok.length;
    const cards = [];
    const sc = h.score && h.score.overall;
    if (sc) {
      const c = el('article', { className: 'score-card overall' });
      const how = el('button', { type: 'button', className: 'score-how', textContent: 'ⓘ How the score is calculated' });
      how.addEventListener('click', () => openScoreLegend(sc));
      c.dataset.level = sc.score == null ? 'na' : sc.level; c.style.setProperty('--p', String(sc.score == null ? 0 : sc.score));
      c.append(el('div', { className: 'ring' }, el('span', {}, el('b', { textContent: sc.score == null ? '–' : String(sc.score) }), el('small', { textContent: 'of 100' }))),
        el('div', {}, el('h3', { textContent: 'Overall health score' }), el('div', { className: 'score-rate', textContent: sc.label }),
          el('div', { className: 'score-meta', textContent: `${rated} rated checks · run ${fmt(Date.parse(h.generatedAt))} · ${(h.durationMs / 1000).toFixed(1)} s` }), how));
      c.setAttribute('aria-label', `Overall health score: ${sc.score == null ? 'not rated' : `${sc.score} out of 100, ${sc.label}`}`);
      cards.push(c);
    }
    const status = (key, title, list, extra = []) => {
      const c = el('button', { type: 'button', className: 'score-card stat-card' });
      c.dataset.level = list.length ? key : 'na';
      c.style.setProperty('--p', String(rated ? Math.round(list.length / rated * 100) : 0));
      c.append(el('h3', { textContent: title }),
        el('div', { className: 'score-num' }, document.createTextNode(String(list.length)), el('small', { textContent: list.length === 1 ? ' check' : ' checks' })),
        el('div', { className: 'score-bar' }, el('i')),
        el('div', { className: 'score-meta', textContent: list.length ? 'Click for details' : 'Nothing here' + (extra.length ? ' · click for info' : '') }));
      c.setAttribute('aria-label', `${title}: ${list.length} checks. Open details.`);
      c.addEventListener('click', () => openChecks(title, key, list, extra));
      return c;
    };
    cards.push(status('crit', 'Critical', by.crit), status('warn', 'Needs attention', by.warn), status('ok', 'OK', by.ok, by.other));
    return el('div', { className: 'sqlr-score' }, el('div', { className: 'score-cards' }, ...cards));
  }
  // ----- previous results (data/plans/*/health.json), without connecting or running a check -----
  const HIST = { id: null, runs: [] };
  const lvlKey = (k) => (k === 'crit' || k === 'warn' || k === 'ok' ? k : 'na');
  function histDialog() {
    let dlg = $('#hist-dlg');
    if (dlg) return dlg;
    dlg = el('dialog', { id: 'hist-dlg', className: 'chk-dlg hist-dlg' });
    dlg.setAttribute('aria-labelledby', 'hist-dlg-title');
    const close = el('button', { type: 'button', className: 'btn-sec', textContent: 'Close' });
    close.addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', () => { HIST.id = null; });
    dlg.append(el('div', { className: 'chk-dlg-head' }, el('h3', { id: 'hist-dlg-title', textContent: 'Previous results' }), close), el('div', { className: 'chk-dlg-body' }));
    document.body.append(dlg);
    return dlg;
  }
  async function openHistory() {
    const dlg = histDialog();
    dlg.dataset.level = 'na';
    const body = dlg.querySelector('.chk-dlg-body');
    dlg.querySelector('#hist-dlg-title').textContent = 'Previous results';
    body.replaceChildren(el('p', { className: 'lg-lead', textContent: 'Loading…' }));
    if (!dlg.open) dlg.showModal();
    HIST.id = null;
    try { HIST.runs = (await api('/api/history')).runs || []; } catch (err) { body.replaceChildren(el('p', { className: 'status error', textContent: err.message })); return; }
    histList('');
  }
  function histList(q) {
    const dlg = histDialog(), body = dlg.querySelector('.chk-dlg-body');
    dlg.dataset.level = 'na'; HIST.id = null;
    dlg.querySelector('#hist-dlg-title').textContent = 'Previous results';
    const search = el('input', { type: 'search', className: 'hist-search', placeholder: 'Search server name or IP', value: q });
    search.setAttribute('aria-label', 'Search server name or IP');
    const holder = el('div');
    const draw = () => {
      const t = search.value.trim().toLowerCase();
      const runs = HIST.runs.filter((r) => !t || [r.label, ...r.nodes.flatMap((n) => [n.address, n.name, n.role])].join(' ').toLowerCase().includes(t));
      if (!runs.length) { holder.replaceChildren(el('p', { className: 'lg-lead', textContent: HIST.runs.length ? 'No result matches the search.' : 'No saved results yet. Results are saved after every SQL Server Instance check.' })); return; }
      holder.replaceChildren(el('div', { className: 'tbl-wrap' }, el('table', { className: 'hist-tbl' },
        el('thead', {}, el('tr', {}, ...['Checked on', 'Server', 'Nodes (click to open)', 'Confluence'].map((x) => el('th', { textContent: x })))),
        el('tbody', {}, ...runs.map((r) => el('tr', {},
          el('td', { className: 'nowrap', textContent: fmt(Date.parse(r.generatedAt)) }),
          el('td', {}, el('b', { textContent: r.label || r.nodes[0].name || r.nodes[0].address })),
          el('td', {}, el('div', { className: 'hist-nodes' }, ...r.nodes.map((n) => {
            const b = el('button', { type: 'button', className: 'hist-node' },
              el('span', { className: `pill ${lvlKey(n.level)}`, textContent: n.score == null ? '–' : String(n.score) }),
              el('span', {}, el('b', { textContent: n.name || n.address }), el('small', { textContent: [n.name && n.name !== n.address ? n.address : '', n.role, `${n.counts.crit} critical · ${n.counts.warn} attention`].filter(Boolean).join(' · ') })));
            b.addEventListener('click', () => histShow(r, n.id, search.value));
            return b;
          }))),
          el('td', {}, histLinks(r.nodes, r.nodes.length > 1))))))));
    };
    search.addEventListener('input', draw);
    body.replaceChildren(search, holder);
    draw();
    body.scrollTop = 0;
    search.focus();
  }
  // Links to the Confluence report pages of the nodes (set when the result was published).
  function histLinks(nodes, named) {
    const links = nodes.flatMap((n) => (n.confluence || []).map((l) => ({ n, l })));
    if (!links.length) return el('span', { className: 'muted', textContent: 'Not published' });
    return el('div', { className: 'hist-links' }, ...links.map(({ n, l }) => {
      const a = el('a', { href: l.url, target: '_blank', rel: 'noopener', textContent: [named ? (n.name || n.address) : '', l.target || 'Confluence'].filter(Boolean).join(' · ') + ' ↗' });
      a.title = l.title || l.url;
      return a;
    }));
  }
  async function histShow(run, id, q) {
    const dlg = histDialog(), body = dlg.querySelector('.chk-dlg-body');
    const n = run.nodes.find((x) => x.id === id) || run.nodes[0];
    body.replaceChildren(el('p', { className: 'lg-lead', textContent: 'Loading…' }));
    let h;
    try { h = (await api(`/api/history/${encodeURIComponent(n.id)}`)).health; } catch (err) { body.replaceChildren(el('p', { className: 'status error', textContent: err.message })); return; }
    HIST.id = n.id;
    dlg.dataset.level = lvlKey(n.level);
    dlg.querySelector('#hist-dlg-title').textContent = `${run.label || n.name || n.address} · ${n.address}`;
    const back = el('button', { type: 'button', className: 'btn-sec', textContent: '← All results' });
    back.addEventListener('click', () => histList(q));
    const tabs = run.nodes.length > 1 ? el('div', { className: 'node-tabs hist-tabs' }, ...run.nodes.map((x) => {
      const t = el('button', { type: 'button', className: 'hist-tab' + (x.id === n.id ? ' on' : '') }, document.createTextNode(x.name || x.address), el('small', { textContent: ` ${x.role || ''}` }));
      t.addEventListener('click', () => { if (x.id !== n.id) histShow(run, x.id, q); });
      return t;
    })) : null;
    body.replaceChildren(el('div', { className: 'hist-top' }, back, el('span', { className: 'lg-lead', textContent: `${h.serverName || n.name || ''} · checked ${fmt(Date.parse(h.generatedAt))} · read-only view of the saved result` }),
      ...((n.confluence || []).length ? [histLinks([n], false)] : [])),
      ...(tabs ? [tabs] : []), scoreCards(h));
    body.scrollTop = 0;
  }
  on('hist-btn', 'click', openHistory);
  // Floating window: legend of the score weights (lib/score.js) and the points of this run.
  function openScoreLegend(sc) {
    let dlg = $('#score-dlg');
    if (!dlg) {
      dlg = el('dialog', { id: 'score-dlg', className: 'chk-dlg score-dlg' });
      dlg.setAttribute('aria-labelledby', 'score-dlg-title');
      const close = el('button', { type: 'button', className: 'btn-sec', textContent: 'Close' });
      close.addEventListener('click', () => dlg.close());
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
      dlg.append(el('div', { className: 'chk-dlg-head' }, el('h3', { id: 'score-dlg-title', textContent: 'How the health score is calculated' }), close), el('div', { className: 'chk-dlg-body' }));
      document.body.append(dlg);
    }
    dlg.dataset.level = sc && sc.score != null ? sc.level : 'na';
    const tbl = (cols, rows) => el('div', { className: 'tbl-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, ...cols.map((x) => el('th', { textContent: x })))),
      el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((x) => (x instanceof Node ? el('td', {}, x) : el('td', { textContent: x }))))))));
    const pill = (k, t) => el('span', { className: `pill ${k}`, textContent: t });
    const step = (n, title, ...kids) => el('section', { className: 'lg-step' }, el('h4', {}, el('span', { className: 'lg-n', textContent: String(n) }), document.createTextNode(title)), ...kids);
    const parts = [
      el('p', { className: 'lg-lead', textContent: 'Every rated check has the same weight. The score is the average of the points of all rated checks, then held down by a cap when something is not OK, so one serious finding cannot hide behind many good checks.' }),
      step(1, 'Points per check (max 100)',
        tbl(['Status', 'Points', 'Counted in the score'], [
          [pill('ok', 'OK'), '100', 'Yes'], [pill('warn', 'NOT OK'), '75', 'Yes'], [pill('crit', 'CRITICAL'), '25', 'Yes'],
          [pill('info', 'INFO'), '-', 'No'], [pill('na', 'NOT CHECKED'), '-', 'No']]),
        el('p', { textContent: 'Checks that judge each database (backup, CHECKDB, database properties, auto growth, VLF, Query Store) count in proportion: databases that pass earn 100, failing ones the points of the check status. Example: a NOT OK check where 5 of 10 databases fail = 100 × 5/10 + 75 × 5/10 = 87.5 points.' })),
      step(2, 'Average', el('p', { textContent: 'Average of the points of all rated checks. There is no weight per category: a category with more checks (Performance has the most) counts more.' })),
      step(3, 'Cap (the lowest cap of all failing checks applies)',
        tbl(['Worst finding', 'Score at most', 'Per-database check'], [
          [pill('crit', 'CRITICAL'), '79', '60 to 79, by the share of databases fixed'],
          [pill('warn', 'NOT OK'), '94', '85 to 94, by the share of databases fixed'],
          [pill('ok', 'All OK'), '100', '-']])),
      step(4, 'Rating', el('div', { className: 'lg-scale' },
        ...[['crit', '0 to 49', 'Poor'], ['warn', '50 to 74', 'Fair'], ['ok', '75 to 89', 'Good'], ['ok', '90 to 100', 'Excellent']]
          .map(([k, r, t]) => el('div', { className: `lg-band ${k}` }, el('b', { textContent: t }), el('small', { textContent: r }))))),
    ];
    if (sc && sc.score != null) {
      const capTxt = sc.cap ? `capped at ${sc.cap.value} by "${sc.cap.by}" (${sc.cap.status === 'crit' ? 'CRITICAL' : 'NOT OK'})` : 'no cap below the average';
      const detail = (sc.detail || []).slice().sort((a, b) => a.points - b.points);
      parts.push(step(5, 'This run',
        el('p', { className: 'lg-calc' }, el('span', { textContent: `Average ${sc.average} of ${sc.judged} rated checks, ${capTxt}, so the score is ` }), el('b', { textContent: `${sc.score} / 100 (${sc.label})` }), el('span', { textContent: '.' })),
        detail.length ? tbl(['Check', 'Group', 'Status', 'Databases OK', 'Points', 'Cap'], detail.map((d) => [
          d.title || d.id || '', d.group || '', pill(d.status, d.status === 'ok' ? 'OK' : d.status === 'warn' ? 'NOT OK' : 'CRITICAL'),
          d.unit && d.total ? `${d.ok} of ${d.total}` : '-', `${d.points} / 100`, d.cap == null ? '-' : String(d.cap)])) : el('span')));
    }
    const body = dlg.querySelector('.chk-dlg-body');
    body.replaceChildren(...parts);
    body.scrollTop = 0;
    if (!dlg.open) dlg.showModal();
  }
  // Floating window with the checks of one status.
  function openChecks(title, key, list, extra = []) {
    let dlg = $('#chk-dlg');
    if (!dlg) {
      dlg = el('dialog', { id: 'chk-dlg', className: 'chk-dlg' });
      dlg.setAttribute('aria-labelledby', 'chk-dlg-title');
      const close = el('button', { type: 'button', className: 'btn-sec', textContent: 'Close' });
      close.addEventListener('click', () => dlg.close());
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
      dlg.append(el('div', { className: 'chk-dlg-head' }, el('h3', { id: 'chk-dlg-title' }), close), el('div', { className: 'chk-dlg-body' }));
      document.body.append(dlg);
    }
    dlg.dataset.level = key;
    dlg.querySelector('#chk-dlg-title').textContent = `${title} (${list.length})`;
    const body = dlg.querySelector('.chk-dlg-body');
    const parts = list.length ? list.map((c) => chkEl(c, key !== 'ok')) : [el('p', { textContent: 'No checks in this category.' })];
    if (extra.length) parts.push(el('h4', { className: 'chk-dlg-sub', textContent: `Info and not checked (${extra.length})` }), ...extra.map((c) => chkEl(c, false)));
    body.replaceChildren(...parts);
    body.scrollTop = 0;
    if (!dlg.open) dlg.showModal();
  }
  const hasSqlData = () => !!(S.sqlHealth || (S.sqlResults || []).some((r) => r.health));
  // ----- several nodes: one tab per node -----
  function showResults(results) {
    S.sqlResults = results;
    const tabs = $('#sql-tabs');
    const withData = results.filter((r) => r.health);
    if (results.length > 1) {
      tabs.hidden = false;
      tabs.replaceChildren(...results.map((r) => {
        const b = el('button', { type: 'button', role: 'tab' }, document.createTextNode(r.name), el('small', { textContent: r.error ? 'failed' : r.role }));
        b.dataset.key = r.key; b.addEventListener('click', () => selectNode(r.key)); return b;
      }));
    } else tabs.hidden = true;
    selectNode((withData[0] || results[0]).key);
    sqlView('result');
    $('#sql-open-os').hidden = !S.osReady;
  }
  function selectNode(key) {
    const r = (S.sqlResults || []).find((x) => x.key === key); if (!r) return;
    S.sqlNode = key; S.sqlHealth = r.health || null;
    $('#sql-tabs').querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.key === key)));
    if (r.health) renderSql(r.health);
    else {
      const parts = [el('div', { className: 'status error', textContent: `${r.name}: ${r.error || 'not checked'}` })];
      if (r.login) {
        (r.login.warnings || []).forEach((w) => parts.push(el('div', { className: 'status warn', textContent: w })));
        if (r.login.script) parts.push(...scriptBlock(`CREATE LOGIN script for sql_exporter from ${r.login.scriptFrom || 'a node that has it'} (sp_help_revlogin; contains a password hash)`, r.login.script));
      }
      sqlRes.replaceChildren(...parts);
    }
  }

  // ----- detect Always On / log shipping / mirroring right after login -----
  async function detectTopology() {
    if (S.topoFor === S.token) return;
    S.topoFor = S.token;
    $('#sql-nodes').hidden = true;
    let t;
    try { t = await api('/api/sql/topology'); } catch { return; }
    const others = (t.nodes || []).filter((n) => !n.self);
    if (!t.types.length || !others.length) return;
    const tbody = $('#node-rows');
    tbody.replaceChildren(...t.nodes.map((n) => el('tr', {}, ...[n.role + (n.self ? ' (this server)' : ''), n.name, n.ip || '-', n.via].map((x) => el('td', { textContent: x })))));
    $('#node-text').textContent = `This database server uses ${t.types.join(', ')}. Nodes found:`;
    const dlg = $('#node-dlg');
    const choice = await new Promise((resolve) => { dlg.addEventListener('close', () => resolve(dlg.returnValue), { once: true }); dlg.showModal(); });
    const all = choice === 'all';
    $('#sql-nodes-title').textContent = `Nodes to check (${t.types.join(', ')})`;
    $('#sql-nodes-list').replaceChildren(...t.nodes.map((n) => {
      const cb = el('input', { type: 'checkbox', checked: n.self || all, disabled: n.self }); cb.value = n.address;
      return el('label', {}, cb, el('b', { textContent: n.name }), el('small', { textContent: `${n.role}${n.ip ? ' · ' + n.ip : ''}${n.self ? ' · this server' : ''}${n.named ? ' · named instance: default port is used' : ''}` }));
    }));
    $('#sql-nodes').hidden = false;
  }

  // a script with a Copy button, as two elements: header row and the code block
  function scriptBlock(title, text) {
    const pre = el('pre', { className: 'chk-script', textContent: text });
    const copy = el('button', { type: 'button', className: 'btn-sec', textContent: 'Copy script' });
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { const r = document.createRange(); r.selectNodeContents(pre); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); copy.textContent = 'Selected: press Ctrl+C'; } setTimeout(() => { copy.textContent = 'Copy script'; }, 2500); });
    return [el('div', { className: 'chk-script-head' }, el('b', { textContent: title }), copy), pre];
  }
  const sqlPill = (st, text) => el('span', { className: 'pill ' + st, textContent: text || SQL_LABEL[st] || st });
  // One check as an expandable block.
  function chkEl(c, open) {
    const body = el('div', { className: 'chk-body' }, el('p', { className: 'chk-sum', textContent: c.summary }));
    if (c.advice) body.append(el('p', { className: 'chk-advice', textContent: `Advice: ${c.advice}` }));
    if (c.table && c.table.rows.length) {
      body.append(el('div', { className: 'tbl-wrap' }, el('table', {}, el('thead', {}, el('tr', {}, ...c.table.columns.map((x) => el('th', { textContent: x })))),
        el('tbody', {}, ...c.table.rows.map((r) => el('tr', {}, ...r.map((x) => sqlCell(x))))))));
      if (c.table.total > c.table.rows.length) body.append(el('p', { className: 'chk-basis', textContent: `Showing ${c.table.rows.length} of ${c.table.total} rows.` }));
    }
    if (c.script) body.append(...scriptBlock('Remediation script', c.script));
    if (c.scriptSecret) body.append(...scriptBlock('CREATE LOGIN script from sp_help_revlogin (contains a password hash; shown here only, not in the reports)', c.scriptSecret));
    if (c.basis) body.append(el('p', { className: 'chk-basis', textContent: `Basis: ${c.basis}` }));
    const d = el('details', { className: 'chk' }, el('summary', {}, el('b', { textContent: c.title }), el('small', { className: 'chk-grp', textContent: c.group || '' }), sqlPill(c.status)), body);
    d.dataset.status = c.status; d.open = !!open;
    return d;
  }
  function renderSql(h) {
    sqlRes.replaceChildren(scoreCards(h)); sqlExp.hidden = false; sqlConf.hidden = false; sqlDash.hidden = false;
  }
  on('sql-export', 'click', async () => {
    if (S.busy.sqlx || !S.token || !hasSqlData()) return;
    const pic = await askExport(); if (!pic) return;
    S.busy.sqlx = true; setBusy(sqlExp, true);
    show(sqlStatus, 'Generating Word report… this can take a few seconds.', 'busy');
    try {
      let res;
      try { res = await fetch('/api/sql/report/docx', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(180000), headers: { 'Content-Type': 'application/json', 'x-session': S.token }, body: JSON.stringify({ pic, commit: true }) }); }
      catch { throw new Error('Cannot reach the Health Check service. Is it still running?'); }
      if (!res.ok) { let m = `HTTP ${res.status}`; try { const d = await res.json(); if (d && d.error && d.error.message) m = d.error.message; } catch { /* not JSON */ } throw new Error(m); }
      const blob = await res.blob();
      const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'SQLHC_Instance.docx';
      const url = URL.createObjectURL(blob), a = el('a', { href: url, download: name });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
      const noLogo = res.headers.get('X-Logo-Found') === '0';
      show(sqlStatus, `Report ${name} downloaded.` + (noLogo ? ' BRI logo not found: save the logo file in the assets folder as bri-logo.png and export again.' : ''), noLogo ? 'warn' : 'ok');
    } catch (err) { show(sqlStatus, err.message, 'error'); }
    finally { S.busy.sqlx = false; setBusy(sqlExp, false); }
  });


  // ---------- export report (Word): PIC name + commitment are required ----------
  const exd = { dlg: $('#exp-dlg'), form: $('#exp-form'), pic: $('#exp-pic'), commit: $('#exp-commit'), go: $('#exp-go'), msg: $('#exp-msg') };
  const PIC_KEY = 'sqlhc.pic';
  function fillPics(list) {
    const sel = $('#exp-pic'); if (!sel || !Array.isArray(list)) return;
    sel.replaceChildren(el('option', { value: '', textContent: 'Select the PIC…' }), ...list.map((n) => el('option', { value: n, textContent: n })));
  }
  // ---------- Confluence targets (config\\confluence.json "targets": e.g. BRI and Pribadi) ----------
  const TARGETS_KEY = 'sqlhc.confluenceTargets';
  let confTargets = [];
  const exdTargetsBox = $('#exp-targets'), exdTargetList = $('#exp-target-list');
  let exdPickTargets = false;
  async function loadTargets() {
    try { confTargets = (await api('/api/confluence/targets')).targets || []; } catch { confTargets = []; }
  }
  loadTargets();
  function savedTargets() {
    let saved = []; try { saved = JSON.parse(localStorage.getItem(TARGETS_KEY) || '[]'); } catch { /* storage blocked */ }
    const names = confTargets.map((t) => t.name);
    const keep = (Array.isArray(saved) ? saved : []).filter((n) => names.includes(n));
    if (keep.length) return keep;
    const def = confTargets.filter((t) => t.default).map((t) => t.name);
    return def.length ? def : names.slice(0, 1);
  }
  function chosenTargets() { return [...exdTargetList.querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value); }
  function fillTargets() {
    const sel = savedTargets();
    exdTargetList.replaceChildren(...confTargets.map((t) => {
      const box = el('input', { type: 'checkbox', value: t.name }); box.checked = sel.includes(t.name);
      box.addEventListener('change', exdSync);
      return el('label', {}, box, document.createTextNode(` ${t.name} `), el('small', { textContent: `(${t.type === 'cloud' ? 'Cloud' : 'Data Center'}${t.host ? ', ' + t.host : ''}${t.spaceKey ? ', space ' + t.spaceKey : ''})` }));
    }));
  }
  const exdValid = () => exd.pic.value.trim().length >= 2 && exd.commit.checked && (!exdPickTargets || chosenTargets().length > 0);
  const exdSync = () => { exd.go.disabled = !exdValid(); };
  exd.pic.addEventListener('input', exdSync); exd.pic.addEventListener('change', exdSync); exd.commit.addEventListener('change', exdSync);
  $('#exp-cancel').addEventListener('click', () => exd.dlg.close('cancel'));
  // pickTargets: show the Confluence target checkboxes (only when more than one target is configured).
  // The chosen names are left in askExport.targets.
  function askExport(title = 'Export report to Word', goLabel = 'Export', pickTargets = false) {
    $('#exp-title').textContent = title; exd.go.textContent = goLabel;
    exdPickTargets = Boolean(pickTargets) && confTargets.length > 1;
    exdTargetsBox.hidden = !exdPickTargets; if (exdPickTargets) fillTargets();
    askExport.targets = exdPickTargets ? null : savedTargets();
    return new Promise((resolve) => {
      let saved = ''; try { saved = localStorage.getItem(PIC_KEY) || ''; } catch { /* storage blocked */ }
      exd.pic.value = saved; exd.commit.checked = false; exd.msg.hidden = true; exdSync();
      const done = () => { exd.dlg.removeEventListener('close', done); exd.form.removeEventListener('submit', submit); resolve(exd.dlg.returnValue === 'ok' && exdValid() ? exd.pic.value.trim() : null); };
      const submit = (e) => {
        e.preventDefault();
        if (!exdValid()) { show(exd.msg, exdPickTargets && !chosenTargets().length ? 'Choose at least one Confluence target.' : 'Enter the PIC name and tick the commitment.', 'error'); return; }
        try { localStorage.setItem(PIC_KEY, exd.pic.value.trim()); } catch { /* ignore */ }
        if (exdPickTargets) { askExport.targets = chosenTargets(); try { localStorage.setItem(TARGETS_KEY, JSON.stringify(askExport.targets)); } catch { /* ignore */ } }
        exd.dlg.close('ok');
      };
      exd.dlg.addEventListener('close', done); exd.form.addEventListener('submit', submit);
      exd.dlg.returnValue = 'cancel'; exd.dlg.showModal(); (saved ? exd.commit : exd.pic).focus();
    });
  }

  // ---------- publish to Confluence (Data Center) ----------
  function dashLinks(statusEl, d, prefix = '') {
    const box = el('div', {}, document.createTextNode(`${prefix}Dashboards updated (${d.completion != null ? d.completion + '% of findings done' : 'ok'}): `));
    [['Executive Dashboard', d.executive], ['Remediation Dashboard', d.remediation]].forEach(([label, pg], i) => {
      if (i) box.append(document.createTextNode(' · '));
      box.append(pg && /^https?:\/\//i.test(pg.url || '') ? el('a', { href: pg.url, target: '_blank', rel: 'noopener', textContent: label }) : document.createTextNode(label));
    });
    statusEl.append(box);
  }
  on('sql-dashboards', 'click', async () => {
    if (S.busy.sqld || !S.token) return; S.busy.sqld = true; setBusy(sqlDash, true);
    show(sqlStatus, 'Updating the Executive and Remediation dashboards… they are read back from the report pages in Confluence.', 'busy');
    try {
      if (!confTargets.length) await loadTargets();
      const d = await api('/api/confluence/dashboards', { method: 'POST', body: { targets: savedTargets() } });
      const results = d.results || [{ target: '', ok: true, ...d }];
      const many = results.length > 1;
      show(sqlStatus, many ? '' : `${d.servers} server${d.servers === 1 ? '' : 's'}, ${d.findings} finding${d.findings === 1 ? '' : 's'}. `, 'ok');
      results.forEach((r) => {
        if (!r.ok) { sqlStatus.append(el('div', { className: 'target-result', textContent: `${r.target}: failed: ${r.error}` })); return; }
        dashLinks(sqlStatus, r, many ? `${r.target}: ${r.servers} server${r.servers === 1 ? '' : 's'}, ${r.findings} finding${r.findings === 1 ? '' : 's'}. ` : '');
      });
      sqlStatus.append(el('div', { className: 'target-result', textContent: 'Note: the dashboards read the published report pages. After a re-check, press Publish to Confluence first: the server\'s page is then updated and the fixed findings count as DONE or IN PROGRESS.' }));
    } catch (err) { show(sqlStatus, err.message, 'error'); }
    finally { S.busy.sqld = false; setBusy(sqlDash, false); }
  });
  async function publishConfluence(url, extra, btn, statusEl) {
    if (!confTargets.length) await loadTargets();
    const pic = await askExport('Publish report to Confluence', 'Publish', true); if (!pic) return;
    const targets = askExport.targets || [];
    setBusy(btn, true); show(statusEl, 'Publishing to Confluence… this can take a few seconds.', 'busy');
    try {
      let res;
      try { res = await fetch(url, { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(180000), headers: { 'Content-Type': 'application/json', 'x-session': S.token }, body: JSON.stringify({ ...extra, pic, commit: true, ...(targets.length ? { targets } : {}) }) }); }
      catch { throw new Error('Cannot reach the Health Check service. Is it still running?'); }
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((d && d.error && d.error.message) || `HTTP ${res.status}`);
      const results = d.results || [{ target: '', ok: true, ...d }];
      const many = results.length > 1;
      show(statusEl, many ? `Published to ${results.filter((r) => r.ok).length} of ${results.length} Confluence targets.` : '', results.every((r) => r.ok) ? 'ok' : 'error');
      results.forEach((r) => {
        const box = many ? el('div', { className: 'target-result' }) : statusEl;
        if (many) { box.append(el('strong', { textContent: `${r.target}: ` })); statusEl.append(box); }
        if (!r.ok) { box.append(document.createTextNode(`failed: ${r.error}`)); return; }
        const pages = r.pages || (r.page ? [r.page] : []);
        box.append(document.createTextNode(`${pages.length > 1 ? 'Pages' : 'Page'} ${pages.length && pages[0].updated ? 'updated' : 'created'} in Confluence: `));
        pages.forEach((p, i) => {
          if (i) box.append(document.createTextNode(' · '));
          if (/^https?:\/\//i.test(p.url || '')) box.append(el('a', { href: p.url, target: '_blank', rel: 'noopener', textContent: p.node ? `${p.node}: ${p.title}` : p.title }));
          else box.append(document.createTextNode(p.title || ''));
        });
        (r.failed || []).forEach((f) => box.append(document.createTextNode(` · ${f.node} failed: ${f.message}`)));
        (r.warnings || []).forEach((w) => box.append(el('div', { textContent: `Note: ${w}` })));
        if (r.dashboards) dashLinks(box, r.dashboards);
      });
    } catch (err) { show(statusEl, err.message, 'error'); }
    finally { setBusy(btn, false); }
  }
  on('sql-confluence', 'click', () => { if (S.busy.sqlc || !S.token || !hasSqlData()) return; S.busy.sqlc = true; publishConfluence('/api/sql/confluence/publish', {}, sqlConf, sqlStatus).finally(() => { S.busy.sqlc = false; }); });
  on('btn-confluence', 'click', () => { if (S.busy.osc || !S.token) return; S.busy.osc = true; publishConfluence('/api/confluence/publish', {}, $('#btn-confluence'), $('#export-status')).finally(() => { S.busy.osc = false; }); });

  // ---------- export report (Word) ----------
  function chartImages() {
    const out = {};
    S.charts.forEach((h, id) => {
      try {
        const src = h.chart.canvas; if (!src || !src.width) return;
        const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
        const x = c.getContext('2d');
        x.fillStyle = getComputedStyle(h.card).backgroundColor || '#fff';
        if (/rgba\(.*,\s*0\)$/.test(x.fillStyle)) x.fillStyle = '#fff';
        x.fillRect(0, 0, c.width, c.height); x.drawImage(src, 0, 0);
        out[id] = c.toDataURL('image/png');
      } catch { /* chart skipped; the report still has its numbers */ }
    });
    return out;
  }
  const exportBtn = $('#btn-export'), exportStatus = $('#export-status');
  on('btn-export', 'click', async () => {
    if (S.busy.export || !S.token) return;
    const pic = await askExport(); if (!pic) return;
    S.busy.export = true; setBusy(exportBtn, true);
    show(exportStatus, 'Generating Word report… this can take a few seconds.', 'busy');
    try {
      let res;
      try {
        res = await fetch('/api/report/docx', { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(180000),
          headers: { 'Content-Type': 'application/json', 'x-session': S.token }, body: JSON.stringify({ images: chartImages(), pic, commit: true }) });
      } catch { throw new Error('Cannot reach the Health Check service. Is it still running?'); }
      if (!res.ok) { let m = `HTTP ${res.status}`; try { const d = await res.json(); if (d && d.error && d.error.message) m = d.error.message; } catch { /* not JSON */ } throw new Error(m); }
      const blob = await res.blob();
      const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'SQLHC_report.docx';
      const url = URL.createObjectURL(blob), a = el('a', { href: url, download: name });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
      show(exportStatus, `Report ${name} downloaded.` + (res.headers.get('X-Logo-Found') === '0' ? ' BRI logo not found: save the logo file in the assets folder as bri-logo.png and export again.' : ''), res.headers.get('X-Logo-Found') === '0' ? 'warn' : 'ok');
    } catch (err) { show(exportStatus, err.message, 'error'); }
    finally { S.busy.export = false; setBusy(exportBtn, false); }
  });

  // ---------- rendering ----------
  function setBanner(kind, title, text) {
    const b = $('#pm-banner'); b.className = 'banner ' + kind;
    b.replaceChildren(el('strong', { textContent: title }), document.createTextNode(text));
  }

  function applyPm(pm, { fresh = false } = {}) {
    if (!pm) return;
    const was = S.pm; S.pm = pm;
    if (pm.serverTime) S.offset = pm.serverTime - Date.now();
    const m = pm.meta, name = pm.collector || S.cfg.name;
    if (pm.state === 'running') {
      const msg = m ? `Started ${fmt(m.startedAt)}, runs for ${m.label} and ends ${fmt(m.endsAt)}. It stops automatically; you can also stop it manually.` : 'It was not started by this tool, so its schedule is unknown. You can stop it manually.';
      S.justStarted
        ? setBanner('ok', 'Perfmon created and running', `Collector "${name}" on ${S.host} was created and started automatically. ${msg}`)
        : setBanner('info', 'Perfmon already available', `Collector "${name}" already exists on ${S.host} and is running. No new collector was created. ${msg}`);
    } else if (pm.state === 'stopped') {
      const how = pm.completed ? `completed its ${m ? m.label : ''} run` : 'was stopped before the planned end';
      if (fresh && !S.justStarted) setBanner('warn', 'Perfmon already available', `Collector "${name}" already exists on ${S.host} and is not running; it ${how}${pm.endedAt ? ` (${fmt(pm.endedAt)})` : ''}. Showing the data it collected. Use "Start new collection" to replace it.`);
      else if (was && was.state === 'running') setBanner(pm.completed ? 'ok' : 'warn', pm.completed ? 'Collection completed' : 'Collection stopped', `Collector "${name}" ${how}. The charts show everything it recorded.`);
    } else if (pm.state === 'none') {
      setBanner('info', 'No Perfmon collector on this server', `Collector "${name}" does not exist on ${S.host}. Use "Start new collection" to create one.`);
    }
    $('#btn-stop').hidden = pm.state !== 'running';
    $('#btn-new').hidden = pm.state === 'running';
    $('#btn-delete').hidden = pm.state !== 'stopped';
    $('#btn-export').hidden = !pm.hasData; $('#btn-confluence').hidden = !pm.hasData;
    $('#tz-note').hidden = !pm.hasData;
    renderProgress(pm);
  }

  function showServer(v) {
    if (!v) return;
    $('#srv-line').textContent = `${S.label ? S.label + ' · ' : ''}${v.serverName} · SQL Server ${v.version} ${v.level || ''}`.trim();
    const gb = (mb) => (mb ? `${(mb / 1024).toFixed(1)} GB` : 'n/a');
    const items = [['Edition', v.edition], ['Logical CPUs', v.cpuCount ?? 'n/a'], ['Physical memory', gb(v.memoryMb)], ['Max server memory', gb(v.maxServerMemoryMb)],
      ['Always On', v.hadr ? 'Enabled' : 'Off'], ['Started', v.startTime ? fmt(Date.parse(v.startTime)) : 'n/a']];
    if (S.conn) { if (S.conn.os) items.push(['User OS', S.conn.os]); items.push(['User SQL', S.conn.sql]); }
    if (v.limited) items.push(['Note', 'No VIEW SERVER STATE: CPU and memory details unavailable']);
    $('#srv-chips').replaceChildren(...items.map(([k, val]) => el('div', {}, el('dt', { textContent: k }), el('dd', { textContent: String(val) }))));
  }

  function renderProgress(pm) {
    const box = $('#progress'), m = pm.meta;
    if (!m) { box.hidden = true; S.prog = null; return; }
    S.prog = { start: m.startedAt, end: m.endsAt, running: pm.state === 'running', pct: pm.progress ? pm.progress.pct : 0 };
    box.hidden = false;
    $('#prog-bar').classList.toggle('running', S.prog.running);
    $('#prog-meta').textContent = `Collector ${pm.collector} · started ${fmt(m.startedAt)} · planned end ${fmt(m.endsAt)} · sample every ${m.intervalSec} s`;
    tick();
  }
  function tick() {
    const g = S.prog; if (!g) return;
    const now = Date.now() + S.offset;
    const pct = g.running ? Math.min(100, Math.max(0, (now - g.start) / (g.end - g.start) * 100)) : g.pct;
    $('#prog-fill').style.inlineSize = pct.toFixed(2) + '%';
    $('#prog-bar').setAttribute('aria-valuenow', String(Math.round(pct)));
    $('#prog-label').textContent = g.running ? `Collecting · ${pct.toFixed(1)}%` : S.pm && S.pm.completed ? 'Completed · 100%' : `Stopped at ${pct.toFixed(1)}%`;
    $('#prog-time').textContent = g.running ? `${dur((g.end - now) / 1000)} remaining` : '';
    if (g.running && now >= g.end + 20000 && !S.timers.status) pollStatus(); // planned end passed: re-check the server
  }
  setInterval(tick, 1000);

  // ---------- polling ----------
  function stopPolling() { clearInterval(S.timers.status); clearInterval(S.timers.data); S.timers.status = S.timers.data = null; }
  function startPolling() {
    stopPolling(); if (!S.pm || S.pm.state !== 'running') return;
    S.timers.status = setInterval(pollStatus, 5000);
    S.timers.data = setInterval(() => pollData().catch(handleErr), Math.min(30000, Math.max(5000, ((S.pm.meta && S.pm.meta.intervalSec) || 15) * 1000)));
  }
  async function pollStatus() {
    if (S.busy.status || !S.token) return; S.busy.status = true;
    try {
      const pm = await api('/api/perfmon/status'), was = S.pm && S.pm.state === 'running';
      applyPm(pm);
      if (was && pm.state !== 'running') { stopPolling(); await pollData(); }
    } catch (err) { handleErr(err); } finally { S.busy.status = false; }
  }
  async function pollData() {
    if (!S.token) return;
    if (S.busy.data) { S.pendingData = true; return; }
    S.busy.data = true;
    const first = S.charts.size === 0;
    if (first) { $('#load-box').hidden = false; $('#load-sub').textContent = 'fetching data and building charts'; }
    try {
      do {
        S.pendingData = false;
        const d = await api('/api/perfmon/data?max=500'), was = S.pm && S.pm.state === 'running';
        applyPm(d.perfmon); renderCharts(d.charts || []);
        if (was && d.perfmon.state !== 'running') stopPolling();
      } while (S.pendingData && S.token);
    } finally { S.busy.data = false; $('#load-box').hidden = true; }
  }

  // ---------- charts ----------
  const PALETTE = ['#3b82f6', '#10b981', '#a855f7', '#f97316', '#14b8a6', '#ec4899', '#84cc16', '#eab308'];
  const LEVEL = { ok: 'Within threshold', warn: 'Warning', crit: 'Critical', na: 'Waiting for data' };

  function destroyCharts() {
    S.charts.forEach((h) => h.chart.destroy()); S.charts.clear(); S.groups.clear();
    $('#charts').replaceChildren(); $('#refs').hidden = true; $('#refs-body').replaceChildren();
  }
  function resetDashboard() {
    stopPolling(); destroyCharts(); S.pm = null; S.prog = null; S.justStarted = false; S.pendingData = false; S.busy.status = S.busy.data = false;
  }
  function groupEl(name) {
    if (!S.groups.has(name)) {
      const grid = el('div', { className: 'cgrid' });
      $('#charts').append(el('section', { className: 'grp' }, el('h3', { textContent: name }), grid)); S.groups.set(name, grid);
    }
    return S.groups.get(name);
  }
  function renderCharts(list) {
    if (!list.length) return;
    if (typeof Chart === 'undefined') { setBanner('error', 'Chart.js unavailable', 'Chart.js could not be loaded. Check /vendor/chart.umd.js.'); return; }
    for (const c of list) {
      let h = S.charts.get(c.id);
      if (!h) {
        const pill = el('span'), canvas = el('canvas', { role: 'img' }), table = el('table', { className: 'stats-t' }), proc = el('div', { className: 'proc-wrap' });
        canvas.setAttribute('aria-label', `${c.title} chart`);
        const card = el('article', { className: 'chart' + (c.id === 'procio' ? ' wide' : '') }, el('header', {}, el('h4', { textContent: `${c.title}${c.unit ? ` (${c.unit})` : ''}` }), pill),
          el('div', { className: 'cwrap' }, canvas), table, proc, el('p', { className: 'cnote', textContent: c.src }));
        groupEl(c.group).append(card);
        h = { card, pill, table, proc, canvas, multi: false, chart: new Chart(canvas, { type: 'line', data: { labels: [], datasets: [] }, options: baseOptions(c, () => h) }) };
        S.charts.set(c.id, h);
      }
      updateChart(h, c);
    }
    renderRefs(list);
  }
  function baseOptions(c, getH) {
    return {
      animation: false, responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 12, boxHeight: 3 } },
        tooltip: { filter: (i) => !i.dataset.isThreshold, callbacks: { label: (i) => `${i.dataset.label}: ${num(i.parsed.y)}${c.unit ? ' ' + c.unit : ''}` } } },
      scales: {
        x: { ticks: { maxTicksLimit: 7, autoSkip: true, maxRotation: 0, callback(v) { const s = this.getLabelForValue(v) || ''; return getH().multi ? s.slice(5, 16) : s.slice(11, 19); } }, grid: {} },
        y: { beginAtZero: c.yMin === undefined, suggestedMin: c.yMin, max: c.yMax, title: { display: !!c.unit, text: c.unit }, grid: {} },
      },
    };
  }
  function theme(h) {
    const m = color('--muted'), g = color('--border'), o = h.chart.options;
    o.plugins.legend.labels.color = o.scales.x.ticks.color = o.scales.y.ticks.color = o.scales.y.title.color = m;
    o.scales.x.grid.color = o.scales.y.grid.color = g;
  }
  function updateChart(h, c) {
    const hidden = new Set(h.chart.data.datasets.map((d, i) => (h.chart.isDatasetVisible(i) ? null : d.label)).filter(Boolean));
    h.multi = c.labels.length > 1 && c.labels[0].slice(0, 10) !== c.labels[c.labels.length - 1].slice(0, 10);
    const sets = c.series.map((s, i) => ({ label: s.name, data: s.data, borderColor: PALETTE[i % PALETTE.length], backgroundColor: PALETTE[i % PALETTE.length],
      borderWidth: 1.8, pointRadius: 0, pointHoverRadius: 3, tension: 0.2, spanGaps: true, hidden: hidden.has(s.name) }));
    for (const t of c.thresholds) sets.push({ label: t.label, data: c.labels.map(() => t.v), isThreshold: true, borderColor: t.level === 'crit' ? '#e5484d' : '#d99a00',
      borderDash: [6, 4], borderWidth: 1.3, pointRadius: 0, pointHoverRadius: 0, fill: false, order: -1, hidden: hidden.has(t.label) });
    theme(h);
    h.chart.data.labels = c.labels; h.chart.data.datasets = sets; h.chart.update('none');

    h.pill.className = 'pill ' + c.level; h.pill.textContent = LEVEL[c.level] || LEVEL.na;
    const head = el('thead', {}, el('tr', {}, ...['Series', 'Last', 'Avg', 'Max'].map((t) => el('th', { textContent: t }))));
    const body = el('tbody', {}, ...c.series.map((s) => el('tr', {}, ...[s.name, num(s.last), num(s.avg), num(s.max)].map((t) => el('td', { textContent: t })))));
    h.table.replaceChildren(head, body);
    if (c.id === 'procio') renderProc(h, c);
  }
  function renderProc(h, c) {
    const t = c.procTable || [];
    if (!t.length) {
      h.proc.replaceChildren(el('p', { className: 'cnote', textContent: 'No per-process I/O data yet. Collectors created before this feature was added do not include the Process I/O counters; start a new collection (Start New Collection).' }));
      return;
    }
    const cols = ['Process', 'Average', 'Max', 'Read', 'Write', 'Share %', 'Peak time'];
    h.proc.replaceChildren(el('table', { className: 'proc-t' },
      el('caption', { textContent: 'Top processes by I/O (MB/s)' }),
      el('thead', {}, el('tr', {}, ...cols.map((x) => el('th', { textContent: x })))),
      el('tbody', {}, ...t.map((r) => el('tr', {}, ...[r.name, num(r.avg), num(r.max), num(r.read), num(r.write), num(r.share), r.peakAt || '–'].map((x) => el('td', { textContent: x })))))));
  }
  function renderRefs(list) {
    if ($('#refs-body').childElementCount) return;
    $('#refs').hidden = false;
    for (const c of list) {
      const w = c.thresholds.find((t) => t.level === 'warn'), k = c.thresholds.find((t) => t.level === 'crit');
      $('#refs-body').append(el('tr', {}, ...[`${c.title}${c.unit ? ` (${c.unit})` : ''}`, w ? w.label : '–', k ? k.label : '–', c.src].map((t) => el('td', { textContent: t }))));
    }
  }
  if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => S.charts.forEach((h) => { theme(h); h.chart.update('none'); }));

  // ---------- init ----------
  showStep('connect');
  renderDurations();
  api('/api/config').then((c) => { S.cfg = { ...S.cfg, ...c, durations: c.durations || FALLBACK }; renderDurations(); fillPics(c.pics); })
    .catch((err) => console.warn('Using default configuration:', err.message));
})();
