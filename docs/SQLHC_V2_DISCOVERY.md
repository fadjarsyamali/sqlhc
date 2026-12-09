# SQLHC V2: Phase 1 discovery report

Branch: `v2` (V1 stays on `main`, unchanged). Nothing in V1 has been modified yet.

## 1. Current architecture (V1)

- **Runtime**: Node.js (laptop v24; Prod version to confirm), Express 4, single process `server.js` (~1,600 lines). No build step, no framework on the frontend.
- **Dependencies**: `express`, `mssql` (tedious, SQL logins), `docx` (Word), `chart.js` (served from `node_modules` at `/vendor/chart.umd.js`). Prod has no internet: every new dependency must ship inside the deploy zip (`deploy.ps1 -WithNodeModules`).
- **Hosting**: Windows service via NSSM (`service.ps1`), `HOST=0.0.0.0`, port 3000. Deploy = zip built on the office PC, copied over RDP.
- **Security headers**: strict CSP `default-src 'self'` (no inline scripts, no eval). V2 must follow it.
- **No application login**: anyone who reaches port 3000 can use the saved credentials. A per-browser session token (`x-session`, 24 random bytes) is created on connect and kept in memory.

## 2. V1 entry points, routes and modules

- **Static**: `/` serves `public/index.html` (one-page wizard: Connect, Choose checks, Health Check) + `public/app.js`; `/assets/*`, `/vendor/chart.umd.js`.
- **APIs (32 routes, all under `/api/...`, no version prefix)**:
  - config and servers: `GET /api/config`, `GET|POST|PUT|DELETE /api/servers`
  - connect: `POST /api/connect/start`, `POST /api/os/connect`, `GET /api/connect/job/:id`, `DELETE /api/session`, `POST /api/abort`
  - OS Perfmon (logman): `/api/perfmon/status|start|stop|delete|data`, `POST /api/report/docx`, `POST /api/confluence/publish`
  - SQL instance: `GET /api/sql/topology|checks|run|active|health|plan/:name`, `POST /api/sql/health`, `POST /api/sql/report/docx`, `POST /api/sql/confluence/publish`
  - Confluence: `GET /api/confluence/targets`, `POST /api/confluence/dashboards`
  - history (v1.12): `GET /api/history`, `/api/history/:id`, `/api/history/:id/plan/:name`
- **Modules (`lib/`)**: `sql.js` (pool, server info), `sqlhealth.js` (≈40 read-only checks, catalog, runner), `score.js` (V1 scoring), `perfmon.js` + `charts.js` + `recommend.js` (OS Perfmon via logman/WinRM/net use), `topology.js` + `logins.js` (AG/mirroring discovery, login precheck), `whoisactive.js` (live activity), `reportmodel.js` + `formmodel.js` (shared report model) + `report.js` (Word) + `confluence.js` (pages, numbering, mentions) + `dashboards.js` (Executive/Remediation dashboards), `creds.js` (credential file), `servers.js` (server list), `history.js` (saved results).

## 3. Persistence

Files only, no database:
- `config/credentials.json` (OS/SQL logins, read server-side), `config/confluence.json` (targets, tokens): out of Git.
- `data/servers.json` (server list), `data/plans/<address>_<yyyymmddhhmm>/health.json` + `.sqlplan` (every SQL result, immutable per run).
- Sessions, jobs and runs are in memory (lost on restart).

## 4. SQL connection and Confluence design

- SQL: `mssql` pools per session; credentials come from `credentials.json` by server, never from the browser. Checks run read-only with `requestTimeout 0` for heavy checks (opt-in).
- Confluence: Data Center REST with PAT per target (`confluence.json`), page hierarchy `<space>/.../Qn YYYY`, numbering `SQL Server NNN. Qn YYYY <label> - <score>%`, re-run updates the same page; dashboards read the report pages back (findings table + CDATA `hcData` block).

## 5. Frontend

Plain HTML/CSS + one `app.js` (≈1,300 lines, IIFE), `<dialog>` windows, Chart.js for Perfmon charts. CSS variables, light/dark aware.

## 6. Tests

None. No test runner, no mocks. Verification so far was manual (browser, rendered Word/Confluence output).

## 7. Proposed V2 architecture

Separate module tree, V1 untouched except a backward-compatible entry change:

```
server.js                       + mount ./v2/routes (one line) and the landing page
public/index.html               unchanged (V1), also served at /sqlhc/v1
public/landing.html             new: V1 / V2 cards at /
public/v2/                      new: index.html, app.js, v2.css (own UI)
v2/
  routes.js                     /api/v2/* (Express Router)
  config.js                     loads config/v2.json (+ env overrides), validates weights at startup
  prometheus/client.js          instant/range/labels/series, auth, TLS, timeout, retry, concurrency limit
  prometheus/discovery.js       metric names, targets (up{}), last scrape, coverage
  prometheus/mapper.js          server -> windows_exporter / sql_exporter labels (config + manual mapping screen)
  prometheus/registry.js        metric definitions from config/v2-metrics.json (check id, PromQL, type, unit, thresholds)
  prometheus/stats.js           min/max/avg/p95/p99, time above threshold, recurrence, gaps, trend
  assess/windows.js, assess/sqlTelemetry.js   historical checks
  assess/sqlDirect.js           point-in-time read-only SQL checks (reuses lib/sql.js pool helpers, not lib/sqlhealth.js scoring)
  assess/engine.js              async job, progress, cancel
  scoring/engine.js, scoring/override.js, scoring/coverage.js
  store/assessments.js          data/v2/assessments/<id>/assessment.json (immutable) + remediation.json (mutable)
  report/docx.js, report/confluence.js   separate V2 template and naming
config/v2.example.json, config/v2-metrics.example.json, config/v2-thresholds.example.json   (placeholders only)
test/                           node:test (built in, no new dependency) + mocked Prometheus responses
```

Storage choice: JSON files per assessment (same convention as V1, no native module to ship to Prod). `node:sqlite` is possible later if Prod runs Node 22.5+.

## 8. Files to create or modify

- **Modify (minimal, backward compatible)**: `server.js` (serve landing at `/`, V1 also at `/sqlhc/v1`, mount V2 router, allow `/api/v2`), `deploy.ps1` (exclude `data/v2`), `.gitignore` (`config/v2*.json` except examples, `data/v2`), `README.md`, `package.json` (`"test": "node --test"`).
- **Create**: everything under `v2/`, `public/landing.html`, `public/v2/*`, `config/v2*.example.json`, `test/*`, `docs/SQLHC_V2_*.md`.
- **Not touched**: all of `lib/`, `public/app.js`, `public/index.html` (V1 logic, scoring, Perfmon, reports, Confluence).

## 9. Risks to V1 and mitigation

| Risk | Mitigation |
|---|---|
| `/` now shows the selector, bookmarks to `/` open it instead of V1 | V1 one click away, `/sqlhc/v1` direct; option to keep `/` = V1 and put the selector at `/sqlhc` |
| V1 uses absolute paths (`/app.js`, `/api/...`); serving it under `/sqlhc/v1` | absolute paths keep working from any URL, no V1 change needed |
| Shared `lib/sql.js` changed for V2 | V2 wraps it, never edits it |
| Load on Prometheus or SQL Server | server-side PromQL from config only, concurrency limit, step >= scrape interval, heavy SQL checks opt-in |
| New dependency missing on Prod | none planned (Node built-ins: fetch, node:test) |
| Secrets leaking | credentials only in `config/v2.json` (gitignored), redacted in logs and API answers |
| Scope: many parameters have no source today (event log, antivirus exclusion, restore test, TLS, WSFC, RTO) | shown as NOT AVAILABLE (excluded from score, visible), never PASS |

## 10. Values that cannot be found in the repository

1. Prometheus base URL, auth type (none / basic / bearer), TLS (http or https, own CA?) and whether Prod 172.18.42.169 can reach it.
2. Output of `GET /api/v1/label/__name__/values` and one series per exporter with all labels (for example `up{}` for both jobs, one `mssql_*` and one `windows_cpu_*`), to build the metric registry and the label mapping.
3. Scrape interval of both jobs (`/api/v1/status/config` or the job names).
4. Node.js version on Prod (`node -v`).
5. Business hours and time zone (assume Asia/Jakarta, 08:00-17:00 Monday-Friday?).
6. Environment per server (Production / UAT / DR): new field in the server list or in the V2 mapping?
7. V2 Confluence destination (space and parent page) and page naming.
8. Landing at `/` (as asked) or keep `/` = V1 and put the selector elsewhere?

## Phase 2 status (version selector)

- Done on branch `v2`: `public/landing.html` at `/`, V1 at `/sqlhc/v1` (same `public/index.html` and `app.js`, no V1 file changed), `/sqlhc/assets/*` for the relative logo paths of V1, `/sqlhc/v2` shows a "not available yet" page (no feature claimed), `/sqlhc` redirects to `/`.
- Checked: `/`, `/sqlhc/v1`, `/sqlhc/v2`, `/assets/*`, `/sqlhc/assets/*`, `/app.js`, `/api/servers`, `/index.html` all answer 200; V1 opens and renders under `/sqlhc/v1` with its logos; the browser console shows only the two CSP messages V1 already had before.
- Not yet: automated regression tests (phase 3 adds `node --test`), real health check run through `/sqlhc/v1` (needs a SQL Server).

## Phase 3 status (Prometheus foundation)

Built (branch `v2`, no V1 file changed except one mount line in `server.js` and the test script in `package.json`):
- `v2/config.js`: defaults < `config/v2.json` (gitignored, example in `config/v2.example.json`) < `PROMETHEUS_*` environment variables; `publicView()` never returns credentials; `validateWeights()` reports wrong totals and never normalises.
- `v2/prometheus/client.js`: readiness, build info, instant and range queries (POST), label values, series; auth none/basic/bearer; https with `tlsVerify` and own CA; timeout; bounded retries (network, timeout, 429, 5xx only); concurrency limit; response size limit; step widened automatically to stay under 11,000 points; label values escaped in selectors.
- `v2/prometheus/discovery.js`: metric names grouped by exporter family, targets from `up` with exporter kind, freshness (`time() - timestamp(up)`) and stale flag, data coverage of a target (samples, expected, gaps, down time).
- `v2/stats.js`: min, max, avg, median, p95, p99, time and percent beyond warning/critical, incidents and longest incident, longest gap, coverage, trend per day, first/second half averages, counter rate with resets, days to exhaustion. No interpolation.
- `v2/scoring.js`: PASS 100 / WARNING 50 / CRITICAL 0; NOT APPLICABLE, NOT AVAILABLE, INSUFFICIENT DATA, COLLECTION ERROR excluded and counted; a parameter without result is NOT AVAILABLE (never PASS); weighted category and overall score; categories without data redistributed and disclosed; grades A to E; critical overrides from configuration, raw and final grade both kept.
- API: `GET /api/v2/health`, `GET /api/v2/weights`, `GET /api/v2/prometheus/status`, `POST /api/v2/prometheus/test-connection`, `GET /api/v2/prometheus/metrics`, `GET /api/v2/prometheus/targets`, `GET /api/v2/prometheus/coverage?job=&instance=&period=24h|3d|7d|14d` (only targets Prometheus reported; no free PromQL from the browser).

Tests: `npm test` (node:test, no new dependency), 31 tests, all passing: client (auth failure, timeout, unavailable, malformed, rejected query, retry, concurrency, size limit, step, escaping, config errors), stats (percentiles, threshold duration, sustained peak vs average, gaps, no data, lower-is-worse, counter reset, trend), scoring (weights, categories, unavailable never PASS, redistribution, override, unknown status, historical status), discovery and API with a mocked Prometheus (no credentials in any answer), and a V1 smoke regression (landing, `/sqlhc/v1`, V1 assets and APIs, 401 without session).

Finding: the weights in the specification do not all total 100. OS Health parameters total 105, Database Health 103, Performance 105 (the other six categories and the category weights are correct; 138 parameters in all). Scoring refuses to run until they are corrected in `v2/defaults/weights.json`.

Not built yet: metric registry (needs the real metric names), target mapping screen, the checks themselves, UI, storage, reports.

## Production Prometheus findings (from `query?query=up`, 2026-12-09; host details stay out of Git)

- One shared Prometheus for many platforms (about 950 `up` series): windows_exporter, sql_exporter, node_exporter, mysqld_exporter, redis, grok, postgres, mongodb.
- Job naming: `<ip>-<exporter>-<application>` (some use `_` as separator). The Windows exporter appears as `windows_exporter`, `Win_exporter` and `wmi_exporter`. `instance` is the bare IP (no port), so the Windows and SQL exporter of one server share the same `instance`.
- Extra labels on some targets: `dbname` and `ops` (operations team).
- Pairing by IP gives about 180 SQL Server hosts; a few have windows_exporter only.
- Implemented: `parseJob()`, `kindOfJob()` for this convention (mysql/postgres exporters are not mistaken for sql_exporter), `hosts()` pairing, `GET /api/v2/prometheus/hosts`.
- The file sent as `label/__name__/values` holds table names, Windows service names and exporter names, not metric names (no `windows_*` or `mssql_*` metric). It is the value list of another label. Metric names are still needed.

## Metric registry (from the real metric names, 2026-12-09)

- windows_exporter: standard collectors cpu, cs, logical_disk, physical_disk, memory, net, os, service, system, textfile (220 names).
- sql_exporter: a custom collector set of this installation (about 50 SQL Server metrics, for example `mssql_page_life_expectancy_seconds`, `mssql_ldf_percent_used`, `blocking_count`, `mssql_deadlocks`, `mssql_alwayson_availability_group_*`, `mssql_logshipping_*`, `mssql_job_status`, `count_databases_not_online`). Not the community mssql_exporter set: there are no wait statistics, compilations, memory grants or buffer cache metrics, so those stay point-in-time SQL checks.
- `v2/registry.js` maps 35 entries to weighted parameters; `test/v2/fixtures/metric-names.json` holds the reported names and a test checks every required metric exists. Entries marked `verify` need one sample of their labels and units before thresholds can be trusted.

## Prometheus server facts and one sql_exporter sample (2026-12-09)

- Prometheus 2.45.2. Retention 90 days (not 14) and 2 TiB; query timeout 2 min; max samples 10 million; lookback 5 min. Periods up to 14 days stay the default as specified; 30 or 90 days are possible later.
- One sql_exporter target exposes 53 samples. Labels: `mssql_connections{db}`, `mssql_io_stall_seconds{db,operation=read|write}`, `mssql_io_stall_total_seconds{db}`, `mssql_log_growths{db}`, `mssql_os_memory{state=available|used}`, `mssql_os_page_file{state}`; the rest have no extra labels.
- The metric set differs per server: that target has no AG, log shipping, job or log-usage metrics. So availability is resolved per host (`count by (__name__)` of its own targets), not from the global list. New endpoint `GET /api/v2/prometheus/host-metrics?ip=`.
- Counter or gauge (`mssql_deadlocks`, `mssql_batch_requests`) is decided from the samples (`looksLikeCounter`), not assumed. `mssql_uptime` unit is still unknown, so uptime uses windows_exporter.
- Memory and page file fall back to `mssql_os_memory` / `mssql_os_page_file` when a host has no windows_exporter.
- `count_databases_not_online` gives a warning only (offline or restoring databases can be intentional).

## Several Prometheus servers (2026-12-09)

Each Prometheus watches different servers. `config/v2.json` takes `prometheusSources` (array of `{ id, name, enabled, baseUrl, authType, username, password, bearerToken, tlsVerify, caCertPath, timeoutMs, retentionDays, queryStep, maxConcurrency }`); the old single `prometheus` block still works as source `default`. Discovery merges the targets of every enabled source and tags each host with its source; an unreachable source is reported (`sourceErrors`) and the others keep working. Assessments query only the source that watches the chosen host; the snapshot records the source. Example: `config/v2.example.json`.

## Point-in-time SQL checks in V2 (v2/sqlchecks.js)

An assessment now connects to the SQL Server itself (option "Run point-in-time SQL checks now", on by default).
The SQL user comes from config/credentials.json on the server, exactly as in V1, and never reaches the browser.
It runs the light V1 checks (unless a saved V1 result is chosen) plus about 80 read-only V2 checks:
instance settings, database options, orphaned users, untrusted constraints, heaps, duplicate indexes, statistics,
backup history (destination, compression, frequency, duration, damage), Agent jobs, alerts and operators,
security (sysadmin, sa, password policy, audit, permissions) and HA (AG, listener, WSFC, log shipping, mirroring).
Only SELECT statements and DBCC TRACESTATUS are used. A failed query gives COLLECTION_ERROR, never PASS.
Parameters that nothing can measure here (event log, antivirus exclusions, RPO/RTO targets, ...) are still
NOT AVAILABLE but show the reason. MAXDOP, cost threshold and tempdb files are now also judged from Prometheus.
