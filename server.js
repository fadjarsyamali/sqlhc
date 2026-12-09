
'use strict';

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

// Every child process (logman, net use, powershell) is tracked so "Abort all" can force-kill them.
// This must run before ./lib/perfmon is loaded, because that module destructures these functions.
const childProcess = require('node:child_process');
const liveChildren = new Set();
for (const fn of ['spawn', 'execFile']) {
  const orig = childProcess[fn];
  childProcess[fn] = function tracked(...args) {
    const child = orig.apply(this, args);
    if (child && child.pid) {
      liveChildren.add(child);
      child.once('close', () => liveChildren.delete(child));
      child.once('error', () => liveChildren.delete(child));
    }
    return child;
  };
}
function killChildren() {
  let n = 0;
  for (const child of [...liveChildren]) {
    try {
      // /T kills the whole tree (cmd -> logman), /F forces it
      childProcess.execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      child.kill('SIGKILL');
      n += 1;
    } catch { /* already gone */ }
  }
  liveChildren.clear();
  return n;
}

const cfg = require('./lib/config');
const { ApiError } = require('./lib/errors');
const charts = require('./lib/charts');
const pm = require('./lib/perfmon');
const topology = require('./lib/topology');
const logins = require('./lib/logins');
const sqlMod = require('./lib/sql');
const confluence = require('./lib/confluence');
const dashboards = require('./lib/dashboards');
const { longDate } = require('./lib/reportmodel');
const team = require('./lib/team');
const servers = require('./lib/servers');
const creds = require('./lib/creds');
const sqlHealth = require('./lib/sqlhealth');
const history = require('./lib/history');
const whoIsActive = require('./lib/whoisactive');

if (process.platform !== 'win32') {
  console.error(
    'This service must run on Windows: it uses logman.exe and the administrative share (\\\\server\\C$) of the target server.'
  );
  process.exit(1);
}

const app = express();

app.disable('x-powered-by');

const jsonSmall = express.json({ limit: '20kb' });
const jsonReport = express.json({ limit: '15mb' });
app.use((req, res, next) => (req.path === '/api/report/docx' ? jsonReport : jsonSmall)(req, res, next));

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });

  if (req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store');
  }

  next();
});

app.use('/assets', express.static(path.join(__dirname, 'assets'), { etag: false, lastModified: false, index: false, setHeaders: (res) => res.set('Cache-Control', 'no-store') }));
// Version selector (v2 branch): "/" shows V1 / V2 cards, V1 is unchanged and also served at /sqlhc/v1
// (its page uses relative "assets/..." paths, so /sqlhc/assets is served too).
const noStore = (res) => res.set('Cache-Control', 'no-store');
const page = (file) => (req, res) => { noStore(res); res.sendFile(path.join(__dirname, 'public', file)); };
app.get('/', page('landing.html'));
app.get(['/sqlhc', '/sqlhc/'], (req, res) => res.redirect('/'));
app.get(['/sqlhc/v1', '/sqlhc/v1/'], page('index.html'));
app.get(['/sqlhc/v2', '/sqlhc/v2/'], page('v2/index.html'));
app.use('/sqlhc/assets', express.static(path.join(__dirname, 'assets'), { etag: false, lastModified: false, index: false, setHeaders: noStore }));
// SQLHC V2 API (separate module, see v2/ and docs/SQLHC_V2_DISCOVERY.md)
app.use('/api/v2', require('./v2/routes')({ ApiError }));
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false, setHeaders: (res) => res.set('Cache-Control', 'no-store') }));

app.get('/vendor/chart.umd.js', (req, res) => {
  res.sendFile(
    path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js')
  );
});

// ============================================================
// SESSION MANAGEMENT
// OS credentials are kept in memory only.
// Never write OS credentials or SQL passwords to disk or logs.
// ============================================================

const sessions = new Map();

setInterval(() => {
  const now = Date.now();

  for (const [key, sess] of sessions) {
    const sqlActive = sess.sqlRun && (sess.sqlRun.state === 'scheduled' || sess.sqlRun.state === 'running');
    if (!sqlActive && now - sess.last > cfg.SESSION_TTL_MS) {
      sessions.delete(key);
      whoIsActive.closeFor(key);
    }
  }
}, 60000).unref();

function osSession(req) {
  const sess = session(req);

  if (!sess.osReady) {
    throw new ApiError(
      409,
      'OS_NOT_READY',
      'Health Check OS has not been opened. Select the Health Check OS menu and enter an OS user first.'
    );
  }

  return sess;
}

function session(req) {
  const token = req.get('x-session') || '';
  const sess = sessions.get(token);

  if (!sess) {
    throw new ApiError(
      401,
      'SESSION',
      'Session expired. Run the health check again.'
    );
  }

  sess.last = Date.now();

  return sess;
}

// ============================================================
// SESSION QUEUE
// One request at a time per session.
// Important because Perfmon CSV cache is incremental.
// ============================================================

const queue = (sess, fn) => {
  const p = (sess.lock || Promise.resolve()).then(fn, fn);

  sess.lock = p.catch(() => {});

  return p;
};

// ============================================================
// RATE LIMIT
// ============================================================

const hits = new Map();

function limit(req) {
  const now = Date.now();

  const list = (hits.get(req.ip) || []).filter(
    (time) => now - time < 300000
  );

  list.push(now);

  hits.set(req.ip, list);

  if (list.length > 15) {
    throw new ApiError(
      429,
      'RATE',
      'Too many connection attempts. Wait a few minutes.'
    );
  }
}

// ============================================================
// COMMON HELPERS
// ============================================================

const log = (...args) => {
  console.log(new Date().toISOString(), ...args);
};

const wrap = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res)).catch(next);
};

process.on('uncaughtException', (err) => {
  console.error(
    new Date().toISOString(),
    'uncaughtException:',
    err && err.message
  );
});

process.on('unhandledRejection', (err) => {
  console.error(
    new Date().toISOString(),
    'unhandledRejection:',
    err && err.message
  );
});

const str = (value, max) => {
  return typeof value === 'string'
    ? value.trim().slice(0, max)
    : '';
};

// ============================================================
// PERFMON STATE SUMMARY
// ============================================================

function summarize(st) {
  const now = Date.now();

  const meta = st.meta;

  const state = st.exists
    ? st.running
      ? 'running'
      : 'stopped'
    : 'none';

  const out = {
    state,
    hasData: !!st.file,
    collector: cfg.NAME,
    dir: cfg.DIR,
    serverTime: now,
    meta: meta || null,
    progress: null,
    completed: false,
  };

  if (meta) {
    const total = meta.endsAt - meta.startedAt;

    const endTs =
      state === 'running'
        ? now
        : (
            meta.stoppedAt ||
            (st.file && st.file.mtimeMs) ||
            Math.min(now, meta.endsAt)
          );

    const pct = total > 0
      ? Math.max(
          0,
          Math.min(100, ((endTs - meta.startedAt) / total) * 100)
        )
      : 0;

    out.progress = { pct };

    out.completed = state === 'stopped' && pct >= 98;

    out.endedAt = state === 'stopped' ? endTs : null;
  }

  return out;
}

// ============================================================
// REPORT HELPERS
// ============================================================

function reportTimestamp(meta) {
  const value =
    meta && meta.startedAt
      ? new Date(meta.startedAt)
      : new Date();

  if (Number.isNaN(value.getTime())) {
    return new Date().toISOString().replace(/[:.]/g, '-');
  }

  return value.toISOString().replace(/[:.]/g, '-');
}

function buildConfluenceReport(sess, st, parsed, chartData) {
  const meta = st.meta || {};

  const startedAt = meta.startedAt
    ? new Date(meta.startedAt).toISOString()
    : null;

  let endedAt = null;

  if (meta.stoppedAt) {
    endedAt = new Date(meta.stoppedAt).toISOString();
  } else if (st.file && st.file.mtimeMs) {
    endedAt = new Date(st.file.mtimeMs).toISOString();
  } else if (meta.endsAt) {
    endedAt = new Date(meta.endsAt).toISOString();
  }

  return {
    server: {
      host: sess.host,
      edition: sess.info.edition,
      version: sess.info.version,
      productVersion: sess.info.productVersion,
      productLevel: sess.info.productLevel,
      cpuCount: sess.info.cpuCount,
      memoryGB: sess.info.memoryGB,
    },

    collection: {
      collector: cfg.NAME,
      directory: cfg.DIR,
      duration: meta.label || null,
      intervalSec: meta.intervalSec || null,
      startedAt,
      endedAt,
      stoppedAt: meta.stoppedAt
        ? new Date(meta.stoppedAt).toISOString()
        : null,
      file: st.file ? st.file.name : null,
    },

    samples: parsed ? parsed.rows.length : 0,

    charts: chartData,

    generatedAt: new Date().toISOString(),
  };
}

// ============================================================
// API: CONFIG
// ============================================================

app.get('/api/config', (req, res) => {
  res.json({
    name: cfg.NAME,
    dir: cfg.DIR,
    durations: cfg.DURATIONS,
    pics: team.PIC_LIST,
  });
});

// ============================================================
// API: SERVER REGISTRY (IP address + label, no passwords)
// ============================================================

app.get('/api/servers', wrap(async (req, res) => {
  res.json({ servers: servers.list() });
}));

app.post('/api/servers', wrap(async (req, res) => {
  const b = req.body || {};
  res.status(201).json({ server: await servers.add({ address: str(b.address, 280), label: str(b.label, 120) }) });
}));

app.put('/api/servers/:id', wrap(async (req, res) => {
  const b = req.body || {};
  res.json({ server: await servers.update(String(req.params.id), { address: str(b.address, 280), label: str(b.label, 120) }) });
}));

app.delete('/api/servers/:id', wrap(async (req, res) => {
  await servers.remove(String(req.params.id));
  res.json({ ok: true });
}));

// ============================================================
// API: CONNECT (background job with live progress)
//
// Step 1  POST /api/connect/start   { serverId }          -> { jobId }   (SQL login only)
// Step 2  POST /api/os/connect      { user, password }    -> { jobId }   (Health Check OS menu)
//         GET  /api/connect/job/:id -> { steps[], pct, done, error?, result? }
//
// Login uses the SQL users from the credential file. The Windows (OS) user and password are
// typed by the person when they open the Health Check OS menu; they stay in memory only.
// ============================================================

const jobs = new Map();

const STEP_DEFS = {
  sql: [
    ['cred', 'Reading SQL credential file'],
    ['sql', 'Logging in to SQL Server'],
  ],
  os: [
    ['ports', 'Checking network ports (135 RPC, 445 SMB, 5985 WinRM)'],
    ['os', 'Checking OS user'],
    ['perfmon', 'Checking Perfmon collector'],
    ['data', 'Loading Perfmon data'],
  ],
};

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - job.created > 15 * 60000) jobs.delete(id);
}, 60000).unref();

function newJob(serverItem, kind = 'sql', token = '') {
  const job = {
    id: crypto.randomBytes(12).toString('hex'),
    kind,
    token,
    created: Date.now(),
    server: { id: serverItem.id, label: serverItem.label, address: serverItem.address },
    steps: STEP_DEFS[kind].map(([key, label]) => ({ key, label, state: 'pending', detail: '' })),
    done: false,
    error: null,
    result: null,
    warnings: [],
  };
  jobs.set(job.id, job);
  return job;
}

function step(job, key, state, detail) {
  const s = job.steps.find((x) => x.key === key);
  if (!s) return;
  s.state = state;
  if (detail !== undefined) s.detail = detail;
}

function jobView(job) {
  const total = job.steps.length;
  const weight = job.steps.reduce(
    (n, s) => n + (s.state === 'done' || s.state === 'skipped' ? 1 : s.state === 'active' ? 0.5 : 0),
    0
  );
  const active = job.steps.find((s) => s.state === 'active' || s.state === 'error');
  return {
    id: job.id,
    server: job.server,
    steps: job.steps,
    pct: job.done && !job.error ? 100 : Math.round((weight / total) * 100),
    message: job.error ? job.error.message : active ? `${active.label}${active.detail ? `: ${active.detail}` : ''}…` : '',
    warnings: job.warnings,
    done: job.done,
    error: job.error,
    result: job.result,
  };
}

async function runConnect(job, item) {
  const p = servers.parseHost(item.address);
  const sess = {
    host: p.host, port: p.port, label: item.label, serverId: item.id,
    os: null, osReady: false, sql: null, info: null, sqlHealth: null,
    last: Date.now(), cache: null, mounted: false,
  };

  // 1. credential file (SQL users only)
  step(job, 'cred', 'active');
  const c = creds.load(p.host);
  const warn = await creds.aclWarning();
  if (warn) job.warnings.push(warn);
  step(job, 'cred', 'done', `${c.sql.length} user SQL ditemukan`);
  if (!c.sql.length) throw new ApiError(400, 'CRED_FORMAT', 'The credential file contains no SQL users ("sql" section).');

  // 2. SQL login: try each SQL user in the file
  let info = null;
  let sqlCred = null;
  let lastAuth = null;
  for (const cand of c.sql) {
    step(job, 'sql', 'active', `trying ${cand.user}`);
    try {
      info = await sqlMod.getServerInfo({ host: p.host, port: p.port, user: cand.user, password: cand.password });
      sqlCred = cand;
      break;
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'SQL_AUTH') throw e;
      lastAuth = e;
    }
  }
  if (!info) {
    throw new ApiError(401, 'SQL_AUTH', `All SQL users in the credential file were rejected by ${p.host}. ${lastAuth ? lastAuth.message : ''}`.trim());
  }
  sess.info = info;
  sess.sql = { user: sqlCred.user, password: sqlCred.password };
  step(job, 'sql', 'done', `${info.edition || 'SQL Server'} ${info.version || ''} sebagai ${sqlCred.user}`.trim());

  const token = crypto.randomBytes(24).toString('hex');
  sess.last = Date.now();
  sessions.set(token, sess);
  log(`connect ${p.host}: SQL login succeeded as ${sqlCred.user}`);
  return { token, server: info, sqlUser: sqlCred.user, label: item.label };
}

// Health Check OS: the person types the Windows user and password.
// ---- network diagnosis for the OS menu ----
function probePort(host, port, ms = 4000) {
  return new Promise((resolve) => {
    const sock = require('node:net').connect({ host, port });
    let done = false;
    const end = (r) => { if (!done) { done = true; sock.destroy(); resolve(r); } };
    sock.setTimeout(ms, () => end('blocked'));          // no answer: dropped by a firewall
    sock.once('connect', () => end('open'));
    sock.once('error', (e) => end(e && e.code === 'ECONNREFUSED' ? 'refused' : e && (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') ? 'unreachable' : 'blocked'));
  });
}
const PORT_TEXT = {
  blocked: 'no answer (blocked by a firewall or the host is down)',
  refused: 'connection refused (service not listening)',
  unreachable: 'host unreachable (routing or network problem)',
};

// Turn the Windows error text into a clear cause.
function diagnoseOsError(message, ports) {
  const m = String(message || '');
  const hint = [];
  if (/1326|logon failure|unknown user name|bad password|0x8007052e/i.test(m)) hint.push('Wrong user name or password.');
  else if (/1909|locked out|0x80070775/i.test(m)) hint.push('The account is locked out.');
  else if (/2242|password (has )?expired|0x80070523/i.test(m)) hint.push('The password has expired or must be changed.');
  else if (/1219|multiple connections/i.test(m)) hint.push('Windows already holds a connection to this server with other credentials. On the Health Check host run "net use * /delete" and try again.');
  else if (/system error 67|network name cannot be found|0x80070043/i.test(m)) hint.push('Ports are reachable but the administrative share C$ is missing or disabled on the target.');
  else if (/error 5\b|access is denied|0x80070005/i.test(m)) hint.push('The credentials were understood but the user is not allowed: it needs local administrator rights on the target (for a local non-built-in administrator also check LocalAccountTokenFilterPolicy).');
  else if (/rpc server is unavailable|0x800706ba/i.test(m)) hint.push(ports && ports['135'] === 'open' ? 'Port 135 answers but the RPC call failed: the dynamic RPC ports (49152-65535) are probably blocked, or the RPC/Remote Registry service is stopped.' : 'The RPC server is unavailable (port 135 or the RPC service).');
  return hint.join(' ');
}

async function runOsConnect(job, sess, cred) {
  // network ports first: tells a blocked port apart from a wrong password
  step(job, 'ports', 'active');
  const names = { 135: 'RPC', 445: 'SMB', 5985: 'WinRM' };
  const ports = {};
  await Promise.all([135, 445, 5985].map(async (p) => { ports[p] = await probePort(sess.host, p); }));
  if (job.aborted) throw new ApiError(499, 'ABORTED', 'Aborted by the user.');
  const detail = [135, 445, 5985].map((p) => `${p} ${names[p]}: ${ports[p]}`).join(' | ');
  const fatal = [135, 445].filter((p) => ports[p] !== 'open');
  if (fatal.length) {
    step(job, 'ports', 'error', detail);
    throw new ApiError(
      502,
      'OS_PORT_BLOCKED',
      `Cannot reach ${sess.host} on ${fatal.map((p) => `port ${p} (${names[p]}): ${PORT_TEXT[ports[p]]}`).join('; ')}. This is a network or firewall problem, not a wrong password. Ask the network or server team to open TCP ${fatal.join(' and ')} from this host.`
    );
  }
  step(job, 'ports', 'done', detail + (ports[5985] !== 'open' ? ' (WinRM is optional and is not used by this tool)' : ''));
  sess.ports = ports;


  const given = cred.user;
  const qualified = /^\.\\/.test(given)
    ? `${sess.host}\\${given.slice(2)}`
    : (!given.includes('\\') && !given.includes('@')) ? `${sess.host}\\${given}` : given;
  const variants = [...new Set([given, qualified])];

  step(job, 'os', 'active', `trying ${given}`);
  let state = null;
  let lastDenied = null;
  let used = given;

  for (const user of variants) {
    sess.os = { user, password: cred.password };
    sess.osReady = false;
    await pm.resetAccess(sess);
    try {
      state = await queue(sess, () => pm.getState(sess));
      used = user;
      break;
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'OS_ACCESS') {
        sess.os = null;
        const why = diagnoseOsError(e && e.message, sess.ports);
        if (e instanceof ApiError && why) throw new ApiError(e.status || 502, e.code, `${e.message} Likely cause: ${why}`);
        throw e;
      }
      lastDenied = e;
      log(`os ${sess.host}: user ${user} rejected. ${e.message}`);
    }
  }

  if (!state) {
    sess.os = null;
    sess.osReady = false;
    const reason = lastDenied ? lastDenied.message.replace(/^Windows access denied on [^.]*\.\s*/i, '') : '';
    const why = diagnoseOsError(reason, sess.ports) || 'Wrong user name or password, or the user is not an administrator on the target.';
    throw new ApiError(
      403,
      'OS_NO_ACCESS',
      `Ports 135 and 445 are open, but OS user ${given} was rejected by ${sess.host}. Likely cause: ${why} Detail: ${reason}`.trim(),
      { needOsCredentials: true }
    );
  }
  sess.osReady = true;
  step(job, 'os', 'done', `using user ${used}`);
  log(`os ${sess.host}: user OS = ${used}`);

  step(job, 'perfmon', 'active');
  const perfmon = summarize(state);
  const stateText = { running: 'collector is running', stopped: 'collector exists and is stopped', none: 'collector has not been created' }[perfmon.state];
  step(job, 'perfmon', 'done', `${cfg.NAME}: ${stateText}`);

  if (state.exists && state.file) {
    step(job, 'data', 'active', 'reading CSV file from server');
    const rows = await queue(sess, async () => {
      const st = await pm.getState(sess);
      const parsed = await pm.loadRows(sess, st);
      return parsed ? parsed.rows.length : 0;
    });
    step(job, 'data', 'done', `${rows.toLocaleString('en-US')} samples loaded`);
  } else {
    step(job, 'data', 'skipped', 'no Perfmon data yet');
  }

  return { perfmon, osUser: used };
}

function launch(job, label, fn) {
  fn()
    .then((result) => { job.result = result; })
    .catch((err) => {
      const e = job.aborted ? new ApiError(499, 'ABORTED', 'Aborted by the user.')
        : err instanceof ApiError ? err : new ApiError(500, 'INTERNAL', 'An unexpected error occurred.');
      log(`${label}: failed ${e.code} ${e.message}`);
      const active = job.steps.find((s) => s.state === 'active');
      if (active) { active.state = 'error'; active.detail = e.message; }
      job.error = { code: e.code, message: e.message };
    })
    .finally(() => { job.done = true; });
}

app.post('/api/connect/start', wrap(async (req, res) => {
  limit(req);
  const item = servers.find(str((req.body || {}).serverId, 40));
  if (!item) throw new ApiError(404, 'NOT_FOUND', 'Server not found in the list. Add the server first.');

  const running = [...jobs.values()].find((j) => !j.done && j.kind === 'sql' && j.server.id === item.id);
  if (running) return res.json({ jobId: running.id });

  const job = newJob(item, 'sql');
  log(`connect ${item.address}: job ${job.id} dimulai`);
  launch(job, `connect ${item.address}`, () => runConnect(job, item));
  res.json({ jobId: job.id });
}));

app.post('/api/os/connect', wrap(async (req, res) => {
  limit(req);
  const token = req.get('x-session') || '';
  const sess = session(req);
  const b = req.body || {};
  const user = str(b.user, 256);
  const password = typeof b.password === 'string' ? b.password.slice(0, 256) : '';
  if (!user || /[\x00-\x1f"<>|*?/]/.test(user) || /^-/.test(user)) throw new ApiError(400, 'BAD_INPUT', 'Invalid OS user.');
  if (!password) throw new ApiError(400, 'BAD_INPUT', 'Password user OS wajib diisi.');

  const running = [...jobs.values()].find((j) => !j.done && j.kind === 'os' && j.token === token);
  if (running) return res.json({ jobId: running.id });

  const job = newJob({ id: sess.serverId, label: sess.label, address: sess.host }, 'os', token);
  log(`os ${sess.host}: job ${job.id} dimulai (user ${user})`);
  launch(job, `os ${sess.host}`, () => runOsConnect(job, sess, { user, password }));
  res.json({ jobId: job.id });
}));

app.get('/api/connect/job/:id', wrap(async (req, res) => {
  const job = jobs.get(String(req.params.id));
  if (!job) throw new ApiError(404, 'NOT_FOUND', 'Connection job not found or has expired.');
  res.json(jobView(job));
}));

// ============================================================
// API: PERFMON STATUS
// ============================================================

app.get(
  '/api/perfmon/status',
  wrap(async (req, res) => {
    const sess = osSession(req);

    const result = await queue(
      sess,
      () => pm.getState(sess)
    );

    res.json(summarize(result));
  })
);

// ============================================================
// API: START PERFMON
// ============================================================

app.post(
  '/api/perfmon/start',
  wrap(async (req, res) => {
    const sess = osSession(req);

    const body = req.body || {};
    const key = body.duration;

    if (!cfg.DURATIONS[key]) {
      throw new ApiError(
        400,
        'BAD_INPUT',
        'Unknown duration.'
      );
    }

    const result = await queue(
      sess,
      () => pm.createAndStart(sess, key, !!body.replace)
    );

    res.json(summarize(result));
  })
);

// ============================================================
// API: STOP PERFMON
// ============================================================

app.post(
  '/api/perfmon/stop',
  wrap(async (req, res) => {
    const sess = osSession(req);

    const result = await queue(
      sess,
      () => pm.stop(sess)
    );

    res.json(summarize(result));
  })
);

// ============================================================
// API: DELETE PERFMON
// ============================================================

app.post(
  '/api/perfmon/delete',
  wrap(async (req, res) => {
    const sess = osSession(req);

    await queue(
      sess,
      () => pm.remove(sess, false)
    );

    const result = await queue(
      sess,
      () => pm.getState(sess)
    );

    res.json(summarize(result));
  })
);

// ============================================================
// API: PERFMON DATA
// ============================================================

app.get(
  '/api/perfmon/data',
  wrap(async (req, res) => {
    const sess = osSession(req);

    const max = Math.min(
      1000,
      Math.max(50, Number(req.query.max) || 500)
    );

    const result = await queue(sess, async () => {
      const st = await pm.getState(sess);

      const parsed = await pm.loadRows(sess, st);

      return {
        perfmon: summarize(st),

        samples: parsed
          ? parsed.rows.length
          : 0,

        charts: charts.build(
          parsed,
          { cpu: sess.info.cpuCount },
          max
        ),
      };
    });

    res.json(result);
  })
);

// ============================================================
// CONFLUENCE TARGETS
// config\confluence.json can hold several targets (for example the BRI Data Center and a
// personal Confluence Cloud for testing). Every publish names the targets in body.targets
// (default: the first target). Each target is published on its own: one failing never
// blocks the others, and every target gets its own result.
// ============================================================

function confluenceTargets(req) {
  const all = confluence.listTargets();
  const asked = req.body && Array.isArray(req.body.targets)
    ? req.body.targets.map((n) => String(n).trim()).filter(Boolean)
    : [];
  if (!asked.length) return [all.length ? all[0].name : null];
  const known = new Map(all.map((t) => [t.name.toLowerCase(), t.name]));
  const bad = asked.filter((n) => !known.has(n.toLowerCase()));
  if (bad.length) {
    throw new ApiError(400, 'CONFLUENCE_TARGET', `Unknown Confluence target: ${bad.join(', ')}. Check "targets" in config\\confluence.json.`);
  }
  return [...new Set(asked.map((n) => known.get(n.toLowerCase())))];
}

function confluenceHttpStatus(err) {
  if (err && err.code === 'NOT_CONFIGURED') return 400;
  if (err && err.code === 'PARENT_PAGE_NOT_FOUND') return 409;
  return 502;
}

async function eachConfluenceTarget(targets, fn) {
  const results = [];
  for (const name of targets) {
    const label = name || 'Confluence';
    try {
      const out = await confluence.withTarget(name, () => fn(label));
      results.push({ target: label, ok: true, ...out });
    } catch (err) {
      log(`confluence [${label}] failed: ${err.message}`);
      results.push({
        target: label,
        ok: false,
        status: err instanceof ApiError ? err.status : confluenceHttpStatus(err),
        code: err instanceof ApiError ? err.code : (err && err.code === 'PARENT_PAGE_NOT_FOUND' ? 'CONFLUENCE_PARENT_NOT_FOUND' : 'CONFLUENCE_FAILED'),
        error: err instanceof ApiError ? err.message : confluence.explain(err),
      });
    }
  }
  return results;
}

// One JSON answer for all targets. The fields of the first successful target are also
// copied to the top level, so a caller that knows only one target keeps working.
function confluenceAnswer(results) {
  const okOne = results.find((r) => r.ok);
  if (!okOne) {
    const r = results[0];
    const message = results.length > 1 ? results.map((x) => `${x.target}: ${x.error}`).join(' | ') : r.error;
    throw new ApiError(r.status || 502, results.length > 1 ? 'CONFLUENCE_FAILED' : (r.code || 'CONFLUENCE_FAILED'), message, { results });
  }
  const { target, ok, ...first } = okOne;
  return { ...first, ok: true, results };
}

// Names and types of the configured targets (no credentials), for the target picker.
app.get(
  '/api/confluence/targets',
  wrap(async (req, res) => {
    res.json({ targets: confluence.listTargets().map(({ name, type, host, spaceKey, default: def }) => ({ name, type, host, spaceKey, default: def })) });
  })
);

// ============================================================
// API: PUBLISH REPORT TO CONFLUENCE
//
// Requirements:
// - Perfmon collector must be stopped.
// - CSV data must exist.
// - Chart metrics are generated using charts.build().
// - Confluence credentials are configured in server environment.
// ============================================================

app.post(
  '/api/confluence/publish',
  wrap(async (req, res) => {
    const sess = osSession(req);
    const pic = readCommitment(req);
    const targets = confluenceTargets(req);

    const result = await queue(sess, async () => {
      // ------------------------------------------------------
      // 1. Check current Perfmon state
      // ------------------------------------------------------

      const st = await pm.getState(sess);

      if (!st.exists || !st.file) {
        throw new ApiError(
          400,
          'NO_PERFMON_DATA',
          'No Perfmon collection data found. Run a collection first.'
        );
      }

      if (st.running !== false) {
        throw new ApiError(
          409,
          'PERFMON_RUNNING',
          'Stop the Perfmon collection before publishing the report.'
        );
      }

      // ------------------------------------------------------
      // 2. Load collected CSV data
      // ------------------------------------------------------

      const parsed = await pm.loadRows(sess, st);

      if (!parsed || !parsed.rows || parsed.rows.length === 0) {
        throw new ApiError(
          400,
          'EMPTY_PERFMON_DATA',
          'Perfmon CSV does not contain any samples.'
        );
      }

      // ------------------------------------------------------
      // 3. Build chart metrics
      // ------------------------------------------------------

      const chartData = charts.build(
        parsed,
        { cpu: sess.info.cpuCount },
        500
      );

      if (!chartData || chartData.length === 0) {
        throw new ApiError(
          400,
          'NO_CHART_DATA',
          'Unable to generate performance metrics from Perfmon data.'
        );
      }

      // ------------------------------------------------------
      // 4. Build report payload
      // ------------------------------------------------------

      const report = buildConfluenceReport(
        sess,
        st,
        parsed,
        chartData
      );
      report.pic = pic;
      report.label = sess.label || '';

      // Keep the current Perfmon scoring: overall status is the worst
      // chart status returned by charts.summarize(), with no numeric conversion.
      const perfmonOverall = charts.summarize(chartData);
      const reportLabel = String(
        report.label || report.server.hostname || report.server.host || sess.host || ''
      ).trim();
      const overallScore = String(perfmonOverall.label || 'NO DATA').toUpperCase();
      const title =
        `SQL Server {{SEQ}}. Q${confluence.reportPeriod().q} ${confluence.reportPeriod().year} ${reportLabel} - ${overallScore}`;

      // ------------------------------------------------------
      // 5. Publish to Confluence
      // ------------------------------------------------------

      const results = await eachConfluenceTarget(targets, async (target) => {
        log(
          `confluence [${target}] publish started: server=${sess.host}, samples=${report.samples}`
        );

        // Do not expose internal Confluence details or credentials (eachConfluenceTarget explains errors).
        const page = await confluence.publish({
          title,
          report,
        });

        log(
          `confluence [${target}] publish success: server=${sess.host}, pageId=${page.id}`
        );

        return {
          message: page.updated
            ? 'Confluence report updated successfully.'
            : 'Confluence report created successfully.',
          page,
          pages: [page],
        };
      });

      return confluenceAnswer(results);
    });

    res.json(result);
  })
);

// ============================================================
// API: PUBLISH THE SQL SERVER INSTANCE REPORT TO CONFLUENCE (one page per node)
// Body: { pic, commit:true, node? }
// ============================================================
app.post(
  '/api/sql/confluence/publish',
  wrap(async (req, res) => {
    const sess = session(req);
    const pic = readCommitment(req);
    const all = (sess.sqlResults || []).filter((r) => r.health);
    const only = req.body && req.body.node ? all.filter((r) => r.key === String(req.body.node)) : all;
    if (!only.length) throw new ApiError(400, 'NO_DATA', 'No SQL Server Instance result to publish. Run the health check first.');
    const multi = all.length > 1;
    const targets = confluenceTargets(req);
    const results = await eachConfluenceTarget(targets, (target) => publishSqlToTarget({ sess, pic, only, multi, target }));
    res.json(confluenceAnswer(results));
  })
);

// Publish the SQL Server Instance report pages + dashboards to the target selected by confluence.withTarget().
// Plan file names are the same on every node (qs_<db>_q<id>_...): give each node its own prefix so the
// attachments of one page do not overwrite each other. Returns a copy of the node result.
function prefixPlans(r, prefix) {
  if (!r.plans || !r.plans.size) return r;
  let text = JSON.stringify(r.health);
  const plans = new Map();
  for (const [name, xml] of r.plans) {
    const n2 = `${prefix}_${name}`;
    text = text.split(JSON.stringify(name)).join(JSON.stringify(n2));
    plans.set(n2, xml);
  }
  return { ...r, health: JSON.parse(text), plans };
}

// One Confluence page for all nodes of a cluster: a summary of the nodes, then each node's full report.
// Each node keeps its own data block, so the dashboards and re-run tracking still work per node.
async function publishSqlCluster({ sess, pic, only, target, reviewer, acknowledger, mentions }) {
  const period = confluence.reportPeriod();
  const parts = [];
  const attachments = [];
  let pageId = null, seq = null;
  for (const [i, r0] of only.entries()) {
    const r = prefixPlans(r0, `n${i + 1}`);
    const label = [sess.label, r.role].filter(Boolean).join(' - ');
    const info = r.info || sess.info || {};
    const buildArgs = { sess: { host: r.address, label, info, role: r.role, topology: sess.topology, sqlResults: sess.sqlResults }, health: r.health, pic, reviewer, acknowledger, date: new Date(r.health.generatedAt || Date.now()), mentions, plans: r.plans };
    let built = confluence.buildSqlStorage(buildArgs);
    const prev = await dashboards.previousRun({ host: built.data.host, label: built.data.label });
    if (prev) {
      const runs = [...prev.runs, { data: built.data, statuses: new Map(), pics: new Map() }];
      const tracked = dashboards.trackServer(runs).map((t) => ({ ...t, dueText: t.due ? longDate(`${t.due}T12:00:00+07:00`) : '' }));
      const pics = [...new Set([...prev.runs.map((x) => x.data.pic), pic].flatMap((x) => String(x || '').split(' + ')).map((x) => x.trim()).filter(Boolean))];
      Object.assign(mentions, await confluence.resolveMentions(pics.filter((n) => !(n in mentions))));
      built = confluence.buildSqlStorage({ ...buildArgs, pic: pics.join(' + '), mentions, prior: { history: prev.runs.map(dashboards.historyEntry), tracked } });
      // the cluster page of an earlier run (or the old page of the first node) is updated and keeps its number
      if (!pageId) { pageId = prev.page.id; seq = prev.seq; }
    }
    for (const name of built.planFiles) attachments.push({ filename: name, contentType: 'application/xml', data: Buffer.from(String(r.plans.get(name)), 'utf8') });
    const overall = (r.health.score && r.health.score.overall) || {};
    parts.push({ r, label, info, built, score: overall.score != null ? Number(overall.score) : null, scoreText: overall.score != null ? `${Number(overall.score)}%` : String(overall.label || 'NOT RATED').toUpperCase() });
  }
  // The page title carries the lowest node score: the cluster is only as healthy as its weakest node.
  const scored = parts.filter((p) => p.score != null);
  const worst = scored.length ? scored.reduce((a, p) => (p.score < a.score ? p : a)) : parts[0];
  const name = String(sess.label || (only[0].info || sess.info || {}).serverName || sess.host || '').trim();
  const title = `SQL Server ${seq || '{{SEQ}}'}. Q${period.q} ${period.year} ${name} - ${worst.scoreText}`;
  const esc = confluence.escapeHtml;
  const kind = (sess.topology && sess.topology.types && sess.topology.types.length) ? sess.topology.types.join(' + ') : 'High availability';
  let html = `<h1>${esc(name)}: ${esc(kind)} (${parts.length} nodes)</h1>`;
  html += confluence.internals.table(['Node', 'Role', 'Address', 'SQL Server', 'Score'], parts.map((p, i) => [
    { html: `<ac:link ac:anchor="node-${i + 1}"><ac:plain-text-link-body><![CDATA[Node ${i + 1}]]></ac:plain-text-link-body></ac:link>` }, p.r.role || '-', p.r.address, `${p.info.serverName || ''} ${p.info.version || ''}`.trim() || '-', p.scoreText,
  ]));
  parts.forEach((p, i) => {
    // the jump links inside each node's report get a node prefix, so they stay inside that node's section
    const body = p.built.html
      .replace(/ac:anchor="([^"]+)"/g, `ac:anchor="n${i + 1}-$1"`)
      .replace(/(<ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">)([^<]+)/g, `$1n${i + 1}-$2`);
    html += `<hr /><h1><ac:structured-macro ac:name="anchor"><ac:parameter ac:name="">node-${i + 1}</ac:parameter></ac:structured-macro>Node ${i + 1}: ${esc(p.label)} (${esc(p.r.address)})</h1>${body}`;
  });
  const page = await confluence.publish({ title, html, attachments, ownLogo: true, pageId });
  for (const p of parts) if (p.r.histDir) history.addLink(p.r.histDir, { target, title: page.title, url: page.url });
  log(`confluence [${target}] sql cluster publish success: ${parts.map((p) => p.r.address).join(', ')}, pageId=${page.id}`);
  return page;
}

async function publishSqlToTarget({ sess, pic, only, multi, target }) {
    const pages = [];
    const failed = [];
    const reviewer = confluence.reviewerName() || undefined;
    const acknowledger = confluence.acknowledgerName();
    // PIC, reviewer and Team Lead Ops become real @mentions when they exist as Confluence users
    const mentions = await confluence.resolveMentions([pic, reviewer || 'Boby Anggoro Putro', acknowledger].filter(Boolean));
    const warnings = Object.entries(mentions).filter(([, u]) => !u).map(([n]) => `"${n}" was not found as a Confluence user, so the name is shown as plain text (no mention).`);
    // A cluster (Always On, log shipping, mirroring: more than one node checked) goes on ONE page, a section per node.
    if (multi && only.length > 1) {
      try {
        const page = await publishSqlCluster({ sess, pic, only, target, reviewer, acknowledger, mentions });
        pages.push({ node: only.map((r) => r.name).join(" + "), ...page });
      } catch (err) {
        log(`confluence [${target}] sql cluster publish failed: ${sess.label || sess.host}, ${err.message}`);
        if (err && err.code === 'NOT_CONFIGURED') throw new ApiError(400, 'CONFLUENCE_FAILED', confluence.explain(err));
        if (err && err.code === 'PARENT_PAGE_NOT_FOUND') throw new ApiError(409, 'CONFLUENCE_PARENT_NOT_FOUND', confluence.explain(err));
        failed.push({ node: only.map((r) => r.name).join(', '), message: confluence.explain(err) });
      }
    }
    for (const r of (multi && only.length > 1 ? [] : only)) {
      const label = [sess.label, multi ? r.role : ''].filter(Boolean).join(' - ');
      const info = r.info || sess.info || {};
      const stamp = new Date(r.health.generatedAt || Date.now());
      const pad = (n) => String(n).padStart(2, '0');
      const reportLabel = String(label || info.serverName || r.address || '').trim();
      const overall = (r.health.score && r.health.score.overall) || {};
      const overallScore = overall.score != null
        ? `${Number(overall.score)}%`
        : String(overall.label || 'NOT RATED').toUpperCase();
      const title = `SQL Server {{SEQ}}. Q${confluence.reportPeriod().q} ${confluence.reportPeriod().year} ${reportLabel} - ${overallScore}`;
      try {
        const buildArgs = { sess: { host: r.address, label, info, role: r.role, topology: sess.topology, sqlResults: sess.sqlResults }, health: r.health, pic, reviewer, acknowledger, date: stamp, mentions, plans: r.plans };
        let built = confluence.buildSqlStorage(buildArgs);
        let finalTitle = title;
        let pageId = null;
        // Re-run of a server already reported this quarter (same address and label): update its page, keep its
        // number, carry the typed statuses and PICs over and mark what the re-check shows as fixed.
        const prev = await dashboards.previousRun({ host: built.data.host, label: built.data.label });
        if (prev) {
          const runs = [...prev.runs, { data: built.data, statuses: new Map(), pics: new Map() }];
          const tracked = dashboards.trackServer(runs).map((t) => ({ ...t, dueText: t.due ? longDate(`${t.due}T12:00:00+07:00`) : '' }));
          const pics = [...new Set([...prev.runs.map((x) => x.data.pic), pic].flatMap((x) => String(x || '').split(' + ')).map((x) => x.trim()).filter(Boolean))];
          const picText = pics.join(' + ');
          Object.assign(mentions, await confluence.resolveMentions(pics.filter((n) => !(n in mentions))));
          built = confluence.buildSqlStorage({ ...buildArgs, pic: picText, mentions, prior: { history: prev.runs.map(dashboards.historyEntry), tracked } });
          pageId = prev.page.id;
          if (prev.seq) finalTitle = title.replace('{{SEQ}}', prev.seq);
          log(`confluence [${target}] sql re-run of ${r.address}: updating page ${pageId} (${prev.runs.length} earlier run(s))`);
        }
        // the execution plans linked in the page are attached as XML files (download from the page)
        const attachments = built.planFiles.map((name) => ({ filename: name, contentType: 'application/xml', data: Buffer.from(String(r.plans.get(name)), 'utf8') }));
        const page = await confluence.publish({ title: finalTitle, html: built.html, attachments, ownLogo: true, pageId });
        pages.push({ node: r.name, ...page });
        if (r.histDir) history.addLink(r.histDir, { target, title: page.title, url: page.url });
        log(`confluence [${target}] sql publish success: ${r.address}, pageId=${page.id}`);
      } catch (err) {
        log(`confluence [${target}] sql publish failed: ${r.address}, ${err.message}`);
        if (err && err.code === 'NOT_CONFIGURED') {
          throw new ApiError(400, 'CONFLUENCE_FAILED', confluence.explain(err));
        }
        if (err && err.code === 'PARENT_PAGE_NOT_FOUND') {
          throw new ApiError(409, 'CONFLUENCE_PARENT_NOT_FOUND', confluence.explain(err));
        }
        failed.push({ node: r.name, message: confluence.explain(err) });
      }
    }
    if (!pages.length) throw new ApiError(502, 'CONFLUENCE_FAILED', failed[0].message);
    // The Executive and Remediation dashboards follow the report pages (a failure here never undoes the publish).
    let dash = null;
    try {
      dash = await dashboards.refresh({ reviewer: reviewer || 'Boby Anggoro Putro', acknowledger });
      log(`confluence [${target}] dashboards updated: servers=${dash.servers}, findings=${dash.findings}, completion=${dash.completion}%`);
    } catch (err) {
      log(`confluence [${target}] dashboards failed: ${err.message}`);
      warnings.push(`The report page was published, but the dashboards could not be updated: ${confluence.explain(err)}`);
    }
    return { pages, failed, warnings, dashboards: dash && { executive: dash.executive, remediation: dash.remediation, completion: dash.completion } };
}

// ============================================================
// API: UPDATE THE EXECUTIVE + REMEDIATION DASHBOARDS (reads the report pages of the current quarter back from Confluence)
// ============================================================
app.post(
  '/api/confluence/dashboards',
  wrap(async (req, res) => {
    session(req);
    const targets = confluenceTargets(req);
    const results = await eachConfluenceTarget(targets, async (target) => {
      const d = await dashboards.refresh({ reviewer: confluence.reviewerName() || 'Boby Anggoro Putro', acknowledger: confluence.acknowledgerName() });
      log(`confluence [${target}] dashboards updated: servers=${d.servers}, findings=${d.findings}, completion=${d.completion}%`);
      return d;
    });
    res.json(confluenceAnswer(results));
  })
);

// ============================================================
// API: EXPORT REPORT AS WORD (.docx)
// Body: { images: { <chartId>: "data:image/png;base64,..." } } (optional)
// ============================================================

// Both Word exports require the name of the PIC and the explicit remediation commitment.
function readCommitment(req) {
  const b = req.body || {};
  const pic = team.findPic(typeof b.pic === 'string' ? b.pic.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ') : '');
  if (!pic) throw new ApiError(400, 'PIC_REQUIRED', 'Select the PIC Health Check from the list.');
  if (b.commit !== true) throw new ApiError(400, 'COMMIT_REQUIRED', 'The remediation commitment must be accepted before exporting.');
  return pic;
}

app.post(
  '/api/report/docx',
  wrap(async (req, res) => {
    const sess = osSession(req);
    const pic = readCommitment(req);
    const ids = new Set(charts.CHARTS.map((c) => c.id));
    const images = {};
    const raw = (req.body && req.body.images) || {};
    for (const [k, v] of Object.entries(raw)) {
      if (ids.has(k) && typeof v === 'string' && v.length < 3 * 1024 * 1024) images[k] = v;
    }

    const out = await queue(sess, async () => {
      const st = await pm.getState(sess);
      if (!st.exists || !st.file) {
        throw new ApiError(400, 'NO_PERFMON_DATA', 'No Perfmon collection data found. Run a collection first.');
      }
      const parsed = await pm.loadRows(sess, st);
      if (!parsed || !parsed.rows || parsed.rows.length === 0) {
        throw new ApiError(400, 'EMPTY_PERFMON_DATA', 'Perfmon CSV does not contain any samples.');
      }
      const chartData = charts.build(parsed, { cpu: sess.info.cpuCount }, 500);
      let report;
      try {
        report = require('./lib/report');
      } catch (e) {
        if (e && e.code === 'MODULE_NOT_FOUND') {
          throw new ApiError(500, 'REPORT_MODULE', 'Word export needs the "docx" package. Run "npm install" in the application folder, then restart the service.');
        }
        throw e;
      }
      return report.buildDocx({ sess, st, charts: chartData, images, partial: st.running === true, pic });
    });

    const safe = String(sess.host).replace(/[^A-Za-z0-9.-]/g, '_');
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    log(`report docx: server=${sess.host}, bytes=${out.buffer.length}, logo=${out.logoFound}`);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="SQLHC_${safe}_${stamp}.docx"`,
      'X-Logo-Found': out.logoFound ? '1' : '0',
    });
    res.send(out.buffer);
  })
);

// ============================================================
// API: HEALTH CHECK SQL SERVER INSTANCE (needs only the SQL login)
//   POST /api/sql/health        run all checks, keep the result in the session
//   GET  /api/sql/health        last result of this session (or null)
//   POST /api/sql/report/docx   Word report of the last result
// ============================================================

// ---- SQL Instance run: choose checks, run now or at 00:30, progress, abort ----
function nextMidnightRun() {
  const d = new Date();
  d.setHours(0, 30, 0, 0);
  if (d.getTime() <= Date.now() + 1000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function sqlRunView(run) {
  if (!run) return null;
  const { control, ...rest } = run; // eslint-disable-line no-unused-vars
  return { ...rest, pct: run.total ? Math.round((run.doneCount / run.total) * 100) : 0 };
}

const cleanMsg = (sess, e) => String(e && e.message ? e.message : e).split(sess.sql.password).join('***').slice(0, 300);

async function executeSqlRun(sess, run) {
  run.state = 'running';
  run.startedAt = Date.now();
  run.control = sqlHealth.makeControl();
  log(`sql health ${sess.host}: started (${run.selected.length} checks on ${run.nodes.length} node(s))`);
  const results = [];
  run.doneBase = 0;
  try {
    // Several nodes (Always On, log shipping, mirroring): every node needs the monitoring logins.
    let lc = null;
    const topoNodes = ((sess.topology && sess.topology.types.length && sess.topology.nodes) || []).filter((n) => n.address);
    if (topoNodes.length > 1) {
      run.note = 'Checking required logins on all nodes';
      lc = await logins.precheck({
        nodes: topoNodes, port: sess.port, note: (t) => { run.note = t; },
        // credentials.json order per node; the login that opened this session goes first on its own node
        candidatesFor: (addr) => { const list = creds.load(addr).sql; return addr === sess.host ? [sess.sql, ...list.filter((c) => !(c.user === sess.sql.user && c.password === sess.sql.password))] : list; },
      });
      sess.loginCheck = lc;
      log(`sql health ${sess.host}: login precheck ${lc.nodes.map((n) => `${n.name}:${n.error ? 'error' : n.blocked ? 'missing ' + n.missing.join('+') : 'ok'} as ${n.me || '-'}`).join(', ')}${lc.script ? ', revlogin script taken from ' + lc.scriptFrom : ''}`);
    }
    for (let i = 0; i < run.nodes.length; i += 1) {
      const node = run.nodes[i];
      if (run.control.aborted) { const a = new Error('aborted'); a.code = 'ABORTED'; throw a; }
      run.nodeIndex = i; run.nodeName = node.name;
      const r = { key: node.key, name: node.name, address: node.address, role: node.role, self: node.self, info: null, health: null, plans: null, error: null };
      results.push(r);
      run.current = ''; run.note = '';
      const lcn = lc && lc.byAddress.get(node.address);
      const cred = (lcn && lcn.cred) || sess.sql; // the credential that this node accepted
      if (lcn && lcn.blocked) {
        r.error = logins.blockedText(lcn);
        r.login = { missing: lcn.missing, script: lc.script, scriptFrom: lc.scriptFrom, warnings: lc.warnings };
        run.doneBase += run.selected.length; run.doneCount = run.doneBase;
        log(`sql health ${node.address}: skipped, ${r.error}`);
        continue;
      }
      try {
        r.info = node.self ? sess.info : await sqlMod.getServerInfo({ host: node.address, port: sess.port, user: cred.user, password: cred.password });
        const ids = sqlHealth.applicable(r.info).filter((c) => run.selected.includes(c.id));
        run.steps = ids.map((c) => ({ id: c.id, group: c.group, title: c.title, state: 'pending', status: null }));
        run.total = run.doneBase + ids.length + (run.nodes.length - i - 1) * run.selected.length;
        run.doneCount = run.doneBase;
        const find = (id) => run.steps.find((x) => x.id === id);
        const out = await sqlHealth.run({
          host: node.address, port: sess.port, user: cred.user, password: cred.password, info: r.info,
          selected: run.selected, control: run.control, options: { memPct: run.memPct },
          onProgress: (e) => {
            const st = find(e.id); if (!st) return;
            if (e.type === 'start') { st.state = 'active'; run.current = st.title; run.note = ''; }
            else if (e.type === 'note') { run.note = e.text; }
            else if (e.type === 'done') { st.state = 'done'; st.status = e.status; run.doneCount += 1; run.note = ''; }
          },
        });
        r.health = out.health; r.plans = out.plans;
        if (lc) sqlHealth.appendChecks(r.health, [logins.buildCheck(lc)]);
        run.doneBase += ids.length;
        log(`sql health ${node.address}: finished ${out.health.overall} (${out.health.durationMs} ms), ${out.plans.size} execution plans`);
      } catch (e) {
        if (run.control.aborted || (e && e.code === 'ABORTED')) throw e;
        r.error = cleanMsg(sess, e);
        run.doneBase += run.steps.length; run.doneCount = run.doneBase;
        log(`sql health ${node.address}: failed ${r.error}`);
      }
    }
    const okRes = results.filter((r) => r.health);
    if (!okRes.length) {
      run.state = 'error';
      const blockedN = results.filter((r) => r.login).length;
      run.error = { code: blockedN ? 'LOGIN_MISSING' : 'SQL_CONN', message: blockedN
        ? `The health check was not run: required login missing on ${blockedN} node${blockedN === 1 ? '' : 's'}. ${results.find((r) => r.login).error}`
        : `SQL Server check failed: ${results[0] ? results[0].error : 'no node was checked'}` };
      if (blockedN) sess.sqlResults = results; // so that the page can show the reason and the CREATE LOGIN script
    } else {
      sess.sqlResults = results;
      sess.sqlHealth = okRes[0].health;
      sess.sqlPlans = okRes[0].plans;
      for (const r of okRes) savePlans(sess, r);
      run.state = 'done';
    }
  } catch (e) {
    if (run.control.aborted || (e && e.code === 'ABORTED')) {
      run.state = 'aborted';
      run.error = { code: 'ABORTED', message: 'Aborted by the user. In-flight queries were cancelled and the connection was closed.' };
      log(`sql health ${sess.host}: aborted`);
    } else {
      run.state = 'error';
      run.error = { code: 'SQL_CONN', message: `SQL Server check failed: ${cleanMsg(sess, e)}` };
      log(`sql health ${sess.host}: failed ${run.error.message}`);
    }
  } finally {
    run.finishedAt = Date.now();
    run.current = ''; run.note = '';
    whoIsActive.closeFor(sessTokenOf(sess));
  }
}

app.get('/api/sql/topology', wrap(async (req, res) => {
  const sess = session(req);
  if (!sess.sql) throw new ApiError(401, 'SESSION', 'SQL login is not available in this session. Connect to the server again.');
  if (!sess.topology || req.query.refresh) {
    sess.topology = await topology.detect({ host: sess.host, port: sess.port, user: sess.sql.user, password: sess.sql.password, info: sess.info || {} });
    log(`topology ${sess.host}: ${sess.topology.types.join(', ') || 'standalone'}; ${sess.topology.nodes.length} node(s)`);
  }
  res.json(sess.topology);
}));

app.get('/api/sql/checks', wrap(async (req, res) => {
  const sess = session(req);
  res.json({ checks: sqlHealth.catalog(sess.info || {}) });
}));

app.post('/api/sql/health', wrap(async (req, res) => {
  const sess = session(req);
  if (!sess.sql) throw new ApiError(401, 'SESSION', 'SQL login is not available in this session. Connect to the server again.');
  if (sess.sqlRun && (sess.sqlRun.state === 'running' || sess.sqlRun.state === 'scheduled')) {
    throw new ApiError(409, 'BUSY', 'A SQL Server Instance check is already running or scheduled. Abort it first.');
  }
  const cat = sqlHealth.catalog(sess.info || {});
  const asked = Array.isArray(req.body && req.body.checks) ? req.body.checks.map(String) : cat.map((c) => c.id);
  const selected = cat.filter((c) => asked.includes(c.id));
  if (!selected.length) throw new ApiError(400, 'NO_CHECKS', 'Select at least one check.');
  const mode = req.body && req.body.mode === 'schedule' ? 'schedule' : 'now';
  const memPct = Math.min(95, Math.max(10, Math.round(Number(req.body && req.body.memPct) || 70)));
  const nodes = [{ key: 'n0', name: (sess.info && sess.info.serverName) || sess.host, address: sess.host, role: 'THIS NODE', self: true }];
  const want = Array.isArray(req.body && req.body.nodes) ? req.body.nodes.map(String) : [];
  const known = (sess.topology && sess.topology.nodes) || [];
  for (const n of known) {
    if (n.self || !want.includes(n.address) || nodes.some((x) => x.address === n.address)) continue;
    nodes.push({ key: `n${nodes.length}`, name: n.name, address: n.address, role: n.role, self: false });
  }
  const selfRole = (known.find((n) => n.self) || {}).role;
  if (selfRole && nodes.length > 1) nodes[0].role = selfRole;
  const run = {
    id: crypto.randomBytes(6).toString('hex'), state: 'pending', mode,
    selected: selected.map((c) => c.id), memPct, nodes, nodeIndex: 0, nodeName: nodes[0].name,
    steps: selected.map((c) => ({ id: c.id, group: c.group, title: c.title, state: 'pending', status: null })),
    total: selected.length * nodes.length, doneCount: 0, current: '', note: '', createdAt: Date.now(), startedAt: null, finishedAt: null, runAt: null, error: null,
  };
  sess.sqlRun = run;
  if (mode === 'schedule') {
    run.state = 'scheduled';
    run.runAt = nextMidnightRun();
    run.timer = setTimeout(() => { run.timer = null; if (run.state === 'scheduled') executeSqlRun(sess, run); }, Math.max(0, run.runAt - Date.now()));
    log(`sql health ${sess.host}: scheduled for ${new Date(run.runAt).toString()}`);
  } else {
    executeSqlRun(sess, run);
  }
  res.json({ run: sqlRunView(run) });
}));

app.get('/api/sql/run', wrap(async (req, res) => {
  const sess = session(req);
  const run = sess.sqlRun || null;
  const results = run && (run.state === 'done' || (run.state === 'error' && run.error && run.error.code === 'LOGIN_MISSING')) && sess.sqlResults
    ? sess.sqlResults.map((r) => ({ key: r.key, name: r.name, address: r.address, role: r.role, self: r.self, error: r.error, login: r.login, health: r.health }))
    : null;
  res.json({ run: sqlRunView(run), results });
}));

// Live "what is running" view (sp_WhoIsActive, or DMVs when it is not installed). The page asks for it every
// second while a health check runs. Only the node(s) of the current run / topology can be asked for.
app.get('/api/sql/active', wrap(async (req, res) => {
  const sess = session(req);
  if (!sess.sql) throw new ApiError(401, 'SESSION', 'SQL login is not available in this session. Connect to the server again.');
  const allowed = new Set([sess.host]);
  for (const n of (sess.sqlRun && sess.sqlRun.nodes) || []) allowed.add(n.address);
  for (const n of (sess.topology && sess.topology.nodes) || []) allowed.add(n.address);
  const asked = String(req.query.node || '').trim();
  const address = asked || sess.host;
  if (!allowed.has(address)) throw new ApiError(400, 'BAD_INPUT', 'That node is not part of this health check.');
  const snap = await whoIsActive.snapshot({
    sessionKey: sessTokenOf(sess), address, host: address, port: sess.port, user: sess.sql.user, password: sess.sql.password,
  });
  res.set('Cache-Control', 'no-store');
  res.json({ ...snap, node: address, running: !!(sess.sqlRun && sess.sqlRun.state === 'running') });
}));

// Abort: scope 'sql' = the SQL Instance run or its schedule; scope 'all' = also kill every Windows
// child process (logman, net use, powershell) and cancel pending OS connection jobs.
app.post('/api/abort', wrap(async (req, res) => {
  const sess = session(req);
  const all = !req.body || req.body.scope !== 'sql';
  const out = { sql: false, killedProcesses: 0, jobs: 0 };
  const run = sess.sqlRun;
  if (run && (run.state === 'scheduled' || run.state === 'running')) {
    if (run.timer) { clearTimeout(run.timer); run.timer = null; }
    if (run.state === 'scheduled') { run.state = 'aborted'; run.error = { code: 'ABORTED', message: 'The scheduled run was cancelled.' }; run.finishedAt = Date.now(); }
    else if (run.control) run.control.cancel();
    out.sql = true;
  }
  if (all) {
    for (const job of jobs.values()) if (!job.done && job.token === sessTokenOf(sess)) { job.aborted = true; out.jobs += 1; }
    out.killedProcesses = killChildren();
  }
  log(`abort ${sess.host}: scope=${all ? 'all' : 'sql'} sql=${out.sql} processes=${out.killedProcesses} jobs=${out.jobs}`);
  res.json(out);
}));

function sessTokenOf(sess) {
  for (const [k, v] of sessions) if (v === sess) return k;
  return '';
}

app.get('/api/sql/health', wrap(async (req, res) => {
  const sess = session(req);
  res.json({ health: sess.sqlHealth || null });
}));

// Execution plans of the top-query checks are written to data/plans/<host>_<time>/ as .sqlplan files
// and kept in the session so the UI can download them.
function savePlans(sess, r) {
  const h = r.health;
  try {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const dir = path.join(__dirname, 'data', 'plans', `${String(r.address).replace(/[^A-Za-z0-9.-]/g, '_')}_${stamp}`);
    fs.mkdirSync(dir, { recursive: true });
    r.histDir = path.basename(dir);
    for (const [name, xml] of r.plans || []) fs.writeFileSync(path.join(dir, name), xml, 'utf8');
    if (r.plans && r.plans.size) {
      h.planDir = dir;
      for (const c of h.checks) if (c.id.startsWith('topq_') || c.id.startsWith('qs_')) c.basis += ` Plans were also saved in ${dir}.`;
    }
    const meta = { runId: sess.sqlRun ? sess.sqlRun.id : null, label: sess.label || '', name: r.name || '', role: r.role || '', address: r.address };
    fs.writeFileSync(path.join(dir, 'health.json'), JSON.stringify({ ...h, meta }, (k, v) => (k === 'scriptSecret' ? undefined : v), 2), 'utf8'); // result survives a closed browser page; listed by /api/history
  } catch (e) {
    log(`sql health ${r.address}: could not save plan files: ${e.message}`);
  }
}

app.get('/api/sql/plan/:name', wrap(async (req, res) => {
  const sess = session(req);
  const name = String(req.params.name);
  const node = (sess.sqlResults || []).find((r) => r.key === String(req.query.node || 'n0'));
  const plans = node && node.plans ? node.plans : sess.sqlPlans;
  if (!/^[A-Za-z0-9_.-]{1,80}\.sqlplan$/.test(name) || !plans || !plans.has(name)) {
    throw new ApiError(404, 'NOT_FOUND', 'Execution plan not found. Run the SQL Server Instance check again.');
  }
  res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
  res.send(plans.get(name));
}));



// Earlier results (data/plans/*/health.json), viewable without connecting or running a new check.
app.get('/api/history', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let known = [];
  try { known = servers.list(); } catch { /* no server list */ }
  const labelOf = (addr) => { const a = String(addr || '').toLowerCase(); const hit = known.find((x) => String(x.address).toLowerCase().split(/[,\\]/)[0] === a); return hit ? hit.label : ''; };
  const runs = history.list().map((r) => (r.label ? r : { ...r, label: r.nodes.map((n) => labelOf(n.address)).find(Boolean) || '' }));
  res.json({ runs });
}));

app.get('/api/history/:id', wrap(async (req, res) => {
  const h = history.get(req.params.id);
  if (!h) throw new ApiError(404, 'NOT_FOUND', 'That result was not found (it may have been deleted).');
  res.set('Cache-Control', 'no-store');
  res.json({ health: h });
}));

app.get('/api/history/:id/plan/:name', wrap(async (req, res) => {
  const file = history.planFile(req.params.id, req.params.name);
  if (!file) throw new ApiError(404, 'NOT_FOUND', 'Execution plan not found.');
  res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${path.basename(file)}"` });
  res.send(fs.readFileSync(file, 'utf8'));
}));

app.post('/api/sql/report/docx', wrap(async (req, res) => {
  const sess = session(req);
  const pic = readCommitment(req);
  if (!sess.sqlHealth) throw new ApiError(400, 'NO_DATA', 'Run the SQL Server Instance Health Check first.');
  let report;
  try {
    report = require('./lib/report');
  } catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND') {
      throw new ApiError(500, 'REPORT_MODULE', 'Word export needs the "docx" package. Run "npm install" in the application folder, then restart the service.');
    }
    throw e;
  }
  const all = (sess.sqlResults || []).filter((r) => r.health);
  const only = req.body && req.body.node ? all.filter((r) => r.key === String(req.body.node)) : all;
  const list = only.length ? only : [{ key: 'n0', name: sess.host, address: sess.host, role: '', self: true, info: sess.info, health: sess.sqlHealth }];
  const multi = all.length > 1;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const files = [];
  let logoFound = true;
  for (const r of list) {
    const label = [sess.label, multi ? r.role : ''].filter(Boolean).join(' - ');
    const out = await report.buildSqlDocx({ sess: { host: r.address, label, info: r.info || sess.info, role: r.role, topology: sess.topology, sqlResults: sess.sqlResults }, health: r.health, pic, reviewer: confluence.reviewerName() || undefined, acknowledger: confluence.acknowledgerName(), date: new Date(r.health.generatedAt || Date.now()) });
    logoFound = logoFound && out.logoFound;
    files.push({ name: `SQLHC_Instance_${String(r.address).replace(/[^A-Za-z0-9.-]/g, '_')}_${stamp}.docx`, data: out.buffer });
  }
  res.set({ 'X-Logo-Found': logoFound ? '1' : '0' });
  if (files.length === 1) {
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${files[0].name}"`,
    });
    return res.send(files[0].data);
  }
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="SQLHC_Instance_${String(sess.host).replace(/[^A-Za-z0-9.-]/g, '_')}_${stamp}_all_nodes.zip"` });
  res.send(makeZip(files));
}));

// Minimal ZIP writer (stored, no compression; .docx is already compressed).
function makeZip(files) {
  const table = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), data = f.data, sum = crc(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(sum, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, data);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(sum, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

// ============================================================
// API: DISCONNECT SESSION
// ============================================================

app.delete('/api/session', (req, res) => {
  const token = req.get('x-session') || '';

  whoIsActive.closeFor(token);
  sessions.delete(token);

  res.json({ ok: true });
});

// ============================================================
// API: UNKNOWN ENDPOINT
// ============================================================

app.use('/api', (req, res, next) => {
  next(
    new ApiError(
      404,
      'NOT_FOUND',
      'Unknown endpoint.'
    )
  );
});

// ============================================================
// GLOBAL ERROR HANDLER
// ============================================================

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  log(
    `${req.method} ${req.path} -> ${
      err.status || 500
    } ${err.code || ''} ${err.message}`
  );

  if (!(err instanceof ApiError)) {
    err = new ApiError(
      500,
      'INTERNAL',
      'Unexpected server error.'
    );
  }

  res.status(err.status).json({
    error: {
      code: err.code,
      message: err.message,
      ...err.extra,
    },
  });
});

// ============================================================
// HTTP / HTTPS SERVER
// ============================================================

const HOST = process.env.HOST || '127.0.0.1';

const PORT = Number(process.env.PORT) || 3000;

const onListen = () => {
  console.log(
    `SQL Health Check on ${
      process.env.TLS_CERT ? 'https' : 'http'
    }://${HOST}:${PORT}`
  );
};

if (process.env.TLS_CERT && process.env.TLS_KEY) {
  const fs = require('node:fs');

  require('node:https')
    .createServer(
      {
        cert: fs.readFileSync(process.env.TLS_CERT),
        key: fs.readFileSync(process.env.TLS_KEY),
      },
      app
    )
    .listen(PORT, HOST, onListen);
} else {
  app.listen(PORT, HOST, onListen);
}
