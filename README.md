# SQL Server Health Check (Perfmon edition)

Web UI + Node.js backend. All screens and reports are in English.

## Start
- `npm start`: only this machine, http://127.0.0.1:3000
- `npm run start:lan`: also reachable from the network, http://<this-machine-IP>:3000 (sets `HOST=0.0.0.0`). Windows Firewall must allow inbound TCP 3000. The app has no login of its own and uses the saved credentials, so anyone who can reach the port can run checks with them.
- Run as a Windows service (Prod, visible in services.msc as `sqlhc`): in PowerShell as Administrator, from C:\sqlhc: `powershell -ExecutionPolicy Bypass -File .\service.ps1 -Install`. It uses NSSM from `C:\nssm\win64\nssm.exe` (other path: `-Nssm <path>`), startup Automatic, account LocalSystem, `HOST=0.0.0.0`, restarts node if it stops, and opens inbound TCP 3000 in Windows Firewall. Other switches: `-Status`, `-Restart` (after extracting a new deploy zip), `-Stop`, `-Start`, `-Uninstall`. Log: `logs\sqlhc.log` (rotated at 10 MB). Nothing to download, so it works without internet.

## Previous results without a new check (v1.12)

The start page has **View previous results**: a list of every saved SQL Server Instance result (newest first, searchable by server name or IP), read from `data/plans/<address>_<time>/health.json`. Click a node to open the same score cards (Critical / Needs attention / OK, score legend, execution plan downloads) read-only, without connecting. Nodes of one run are grouped (runs saved before v1.12 show one row per node). Delete a folder in `data/plans` to remove a result. Export report (Word) is now a normal button, not highlighted.

Latest backups is never critical: backups are the task of the application operations team, so a missing or old backup is NOT OK with severity Medium (due date 3 months). The same holds for Latest DBCC CHECKDB (planned maintenance): never critical, NOT OK with severity Medium.

## Flow
1. **START HEALTH CHECK** -> server popup (IP + label) -> **SQL-only** login using the credentials in `config/credentials.json` (progress bar).
2. **Menu** after a successful SQL login:
   - **Health Check OS**: a dialog asks for the **OS user** (default `administrator`, or another user) and **OS password**, typed when the menu is opened. Then: duration (5 min / 1 h / 1 d / 3 d / 7 d) -> Perfmon results (live charts, Stop) -> Word export.
   - **Health Check SQL Server Instance**: uses the SQL login only and runs the checks below, then can be exported to Word.

The OS password is kept in session memory only and never written to disk.

## One page after login (v1.5)
After the SQL login the SQL Server Instance page opens directly. **Health Check OS is now an item in the checklist** (group "Operating system"); tick it and the OS user and password fields appear. The OS login is tested first (port 135/445/5985 diagnosis); if it fails, nothing is started and the reason is shown. With OS only ticked the Perfmon duration page opens; with SQL checks too, the SQL run goes first and the **Open OS Health Check** button appears on the result page.

**HA detection:** right after login the tool looks for Always On, log shipping and database mirroring. If found, a dialog lists the nodes (role, server, IP, technology) and asks whether to health-check all nodes. The same SQL login is used on every node (the default SQL port is used; named instances on other ports are not reachable). Results appear as one tab per node; the Word export gives one report per node (a .zip when there is more than one).

**Report title:** `Server <name> (<label>)`, where the label is the one saved with the server in the list (for other nodes: label - role).

## Simpler start page (v1.7.1)
The start page shows the BRI logo and the DBA logo large, with the start card beside them. The marketing text, the counters and the "What gets collected?" section are gone. Save the logos in the `assets` folder as `bri-logo.png` and `dba-logo.png` (transparent background; `dba-logo.jpg` also works). A missing logo is simply hidden.

## Required logins on every node and Query Store (v1.7.0)
- When Always On, log shipping or mirroring is detected, every node is checked for the logins `sql_exporter` and `sa` (sys.server_principals) before the run. A node without them is **not health-checked**: its tab shows why. The CREATE LOGIN script of `sql_exporter` is taken with `sp_help_revlogin` (in `master`) from a node that has the login and shown with a Copy button. If `sp_help_revlogin` is missing or fails, a warning says so. The script holds a password hash: it appears only in the application, never in Word, Confluence or the saved health.json. The result of this precheck is also a check, "Required logins on all nodes", in the High Availability group of the reports of the nodes that were checked.
- New checks in the Performance group: **Query Store status** (databases with Query Store on: state, capture mode, storage, retention) and **Query Store regressed queries (last 7 days)**: baseline = earlier 6 days, recent = last 24 h; a query is regressed when it ran at least 5 times in both windows, recent average duration is at least 100 ms and at least 2x the baseline. The table shows query text, executions, average duration, CPU, logical and physical reads, plan IDs and whether the plan changed. The recent and baseline execution plans are saved as .sqlplan files (download button in the app). If no database has Query Store on, the check says so and is skipped.

## Confluence page in the "FORM DATABASE HEALTHCHECK v2" layout (v1.11)
The Confluence page follows the form the DBA team already uses (FRM-DBA-HC-01): header with form code, revision and date;
Server Information (one column per node); Database Information; Executive Summary (one row per item, OK / NOT OK);
Summary Penyelesaian Temuan (counts and the findings table whose Status column the dashboards read); then
SQL Server Health Check Report with the 21 sections of the form in their order (SQL Server Info ... List IP Client),
each with a Recommended box, the result and the tables (long tables collapsed), then Other Checks and the PIC sign-off.
New checks for the form: `file_location` (MDF/LDF/tempdb drive), `errorlog` (xp_readerrorlog, needs sysadmin or
securityadmin) and `clients` (client IP and program). The Word report uses the same layout: both read `lib/formmodel.js`.

## Earlier layout (v1.6.2 to v1.10, replaced by the form layout above)
Both outputs are built from one content model (`lib/reportmodel.js`): the same sections, order, numbers and wording
(findings table, 1. Executive Summary, 2. Instance Specification, 3. Check Results by group, 4. Final Conclusion).
Only the look differs (Word styling vs Confluence macros). The Confluence page has an extra table of contents.
The Status column is empty in both for the PIC to fill in; the Indonesian team summary and the "Tim" column were removed.
Policy: SQL Server uptime above 90 days is CRITICAL. It is now a rule inside the `uptime` check, so the score, the UI, Word and Confluence all agree.

## Confluence: three report levels (v1.8.0)
1. **Executive Dashboard Q<q> <year>**: condition of all servers checked this quarter (health score, open findings per severity, completion bar, link to each report) and the overall percentage of findings completed.
2. **Server Health Check Report** (`SQL Server 001. Q4 2026 <label> - <score>%`): the detailed report of one server. Header with the BRI logo, the SQL Server and DBA logos below it, the name **IT Application Support Group**, and three sign-off boxes: PIC Health Check, Reviewed by Team Lead DBA, Acknowledged by Team Lead Ops. Tables use the full page width and the page is set to full-width.
3. **Remediation Dashboard Q<q> <year>**: every finding sorted by severity (Critical, High, Medium, Low) with server, PIC, target date, status, progress and an OVERDUE flag; progress by severity and by PIC.

The dashboards are pages under the same quarter page. They are rebuilt from the report pages (a data block on each page plus its findings table), after every **Publish to Confluence** and with the **Update dashboards** button. The PIC changes the **Status** lozenge in the findings table of the report page to `IN PROGRESS` or `DONE`; the dashboards count OPEN = 0%, IN PROGRESS = 50%, DONE = 100%, and *completion* = findings DONE / all findings. A server checked more than once in a quarter counts with its newest report only.

**Severity:** a Critical check is Critical. A warning is High (High Availability, Availability, Database), Medium (Instance, Storage, Performance) or Low (Index); change `SEVERITY_BY_GROUP` in `lib\reportmodel.js` to rate them differently. Due dates are unchanged: Critical 1 month, the others 3 months.

**Setup:** put `sqlserver-logo.png` and `dba-logo.png` next to `bri-logo.png` in `assets\` (a missing logo is simply left out), and add `"acknowledger": "<name of Team Lead Ops>"` to `config\confluence.json` (empty = the box shows "name to be filled in"). The PIC is chosen from a list kept in `lib\team.js`.

## Publish to Confluence Data Center (v1.6.1)
Buttons **Publish to Confluence** on the SQL Server Instance result page (one page per node) and on the OS page (Perfmon must be stopped). The PIC and commitment dialog is the same as for Word; the page starts with the findings table (classification, remediation steps, PIC, due date, empty Status) and the re-run reminder. Scripts are published as code macros. If `assets\bri-logo.png` exists it is attached and shown at the top of the page.

**Where the page goes:** the homepage of the space (`spaceKey`), then the existing pages `Database Enhancement and Tuning Configuration` > `Health Check Database` > `<year>` > `Health Check Q<quarter> Tahun <year>`. The year and quarter follow today's date (Jakarta time), so the Q1 2027 folder is used from January 2027. The pages must already exist: the tool does not create parent pages and stops with a clear message naming the missing page. `parentId` in the config is not used.

**Page title:** `SQL Server <NNN>. Q<quarter> <year> <label> - <score>%` (OS report: the status label instead of the score). `<NNN>` is the next free sequence number among the pages already under the quarter page.

Setup: copy `config\confluence.example.json` to `config\confluence.json` (never commit it) and fill:
- `baseUrl`: Confluence address including any context path, for example `https://confluence.company.co.id`
- `spaceKey`: the space key
- `pat`: Personal Access Token (Profile > Personal Access Tokens), or `username` and `password`
- `caFile`: optional path to the company root CA certificate (.pem) when the certificate is internal

The same names can be set as environment variables (`CONFLUENCE_BASE_URL`, `CONFLUENCE_SPACE_KEY`, `CONFLUENCE_PAT`, `CONFLUENCE_USERNAME`, `CONFLUENCE_PASSWORD`); the file wins. The file is read on every publish, so no restart is needed. Proxies are not supported. Test the access first: `curl -H "Authorization: Bearer <PAT>" https://<confluence>/rest/api/space/<SPACEKEY>`.

### Re-check of a server: the report page is updated
Publishing a server that already has a report page this quarter (same address and label, same target) **updates that page** instead of creating a new one: it keeps its number and gets the new score in the title (`SQL Server 001. Q4 2026 Local - 55%` becomes `... - 69%`). The earlier runs are kept in the page's dashboard data block (`history`), with the statuses typed on the page at that time. On the new page:
- a finding the re-check no longer reports (and that was checked: OK or info) is **DONE (verified <date>)** and listed under *Resolved since an earlier run*; best-practice items such as max server memory count the same way;
- a per-database finding with fewer failing databases than at first is **IN PROGRESS (x of y DB fixed)**, progress = x / y;
- a status typed by the PIC is kept (a manual DONE that the re-check still reports becomes IN PROGRESS); a finding that comes back is reopened;
- the target date and PIC of a finding stay those of the run where it first appeared; the PIC box lists every PIC (`A + B`).

Dashboards: Completion = average progress (DONE 100%, IN PROGRESS its share fixed or 50%, OPEN 0%); the Executive Dashboard shows *first score → latest score*. *Update dashboards* reads the published pages only, so publish a re-check first. Older quarters with one page per run keep working (runs are followed across pages).

### Several Confluence targets (for example BRI and a personal test site)
`config\confluence.json` may hold a `"targets"` list instead of the single set of fields above (the old single format still works and is treated as one target named `BRI`). See `config\confluence.example.json`. Each target has a `name` and:
- **Data Center** (`"type": "datacenter"`): the fields above (`baseUrl`, `spaceKey`, `pat` or `username`/`password`, `caFile`).
- **Confluence Cloud** (`"type": "cloud"`, or any `*.atlassian.net` address): `baseUrl` ending in `/wiki` (for example `https://your-site.atlassian.net/wiki`), `spaceKey`, `email` (your Atlassian login) and `apiToken` (create it at https://id.atlassian.com/manage-profile/security/api-tokens). @mentions use the Cloud account id.
- `"parentMode": "parentId"` puts the reports and the two dashboards straight under the page `parentId` (handy for a personal space without the BRI page tree). Without it the BRI hierarchy above is used and `parentId` is ignored.
- `reviewer` and `acknowledger` can be set at the top level (all targets) or inside one target.

When more than one target is configured, the Publish dialog shows a checkbox per target (the choice is remembered in the browser). Each chosen target is published on its own: one failing does not stop the others, and the result lists the page links per target. Page numbers (`SQL Server <NNN>.`) and the `SQL Server 000.` dashboards are kept per target. *Update dashboards* uses the targets last chosen in the Publish dialog.

## More remediation scripts (v1.5.4)
- **Transaction log VLF count** (more than 1,000 VLFs, NOT OK, never critical): per database a log shrink, then growth back to the current size in steps of at most 8 GB and a fixed FILEGROWTH (512 MB to 4 GB), with a remediation plan in the advice.
- **Page life expectancy** (below 1,000 seconds, NOT OK, never critical): a remediation plan and read-only diagnostics (PLE per NUMA node, buffer pool per database, top queries by logical reads, memory grants, memory clerks, max server memory).
- **DBCC CHECKDB** (not checked in 30 days): a `DBCC CHECKDB` statement per database (PHYSICAL_ONLY above 500 GB of data) plus a weekly SQL Agent job (Sunday 01:00) that checks all user databases.
- **Database files and auto growth**: `ALTER DATABASE ... MODIFY FILE (... FILEGROWTH = n MB)` per flagged file with a suggested fixed size (data 256/512/1024 MB by file size, log 256 MB or 512 MB above 10 GB). Disabled growth, read-only and offline databases are written as comments.
- **SQL Server Agent stopped**: command prompt, PowerShell and T-SQL options to start the service (named instances use `SQLAgent$<instance>`), set it to automatic start and verify, with troubleshooting hints.

## Backup remediation script (v1.5.3)
When the "Latest backups" check finds databases without a current backup, it generates a T-SQL script: a full backup (with CHECKSUM, compression where the edition allows it, and RESTORE VERIFYONLY) for databases that never had one or whose last full backup is older than 7 days, and a log backup for FULL recovery databases without a recent one. The backup folder defaults to the instance default backup path (change `@path`). The script is shown under the check detail with a Copy button and is printed in the Word report.

## Max server memory check (v1.5.2)
Check "Max server memory" (group Instance) shows the operating system memory, the current max and min server memory and a **recommended max server memory = 70% of OS memory**. The percentage is a field on the setup page (default 70, range 10-95) and is applied to every node of the run. A max above the recommendation or the unlimited default is a warning; a value far below it is informational. The detail table and the remediation step include the `sp_configure 'max server memory (MB)'` script with the recommended value.

## MAXDOP and cost threshold check (v1.5.1)
Group Instance, check "Parallelism: MAXDOP and cost threshold". It shows the current MAXDOP (configured and in use), the NUMA layout SQL Server sees, and a **recommended MAXDOP by the Microsoft guidance** (1 node: up to the processors if 8 or fewer, otherwise 8; several nodes: up to the per-node count if 16 or fewer, otherwise half of it, at most 16). MAXDOP 0 or above the recommendation is a warning; MAXDOP 1 is informational. The cost threshold default of 5 is shown as "to be evaluated" and becomes a warning only when evidence supports it: CXPACKET + CXCONSUMER at least 10% of waits or at least 30% parallel plans in Query Store. SOS_SCHEDULER_YIELD is shown as a CPU-pressure indicator. The remediation step contains the sp_configure statements with the recommended value.

## Confluence layout and dashboards (v1.10.0)
- Order: Executive Summary (big Health Score tile, no Overall status, no Score by group), then Instance Configuration (specification plus High availability and other nodes: Always On, log shipping and mirroring with the role, version, CPU, memory and score of each node), then Final Conclusion. The long Check Results section is gone; every Critical and Warning check is still detailed under Key findings.
- Dashboards now follow findings across runs of the same server in a quarter: the status you typed is kept; a finding that the new run no longer reports (and that was really checked) becomes DONE (verified); a finding that returns is reopened; a manual DONE that the new run still reports becomes IN PROGRESS.
- Index fragmentation is much faster: large indexes (1,000+ pages) are found first from partition stats, heaps are skipped, the 40 largest indexes per database are checked, largest databases first, and the check stops after 3 minutes (the report says so).

## New Confluence page layout (v1.9.0)
- **Header:** the BRI logo on the left, "SQL SERVER INSTANCE HEALTH CHECK REPORT" on the right.
- **Two boxes:** *PIC Health Check* (the name typed in the export prompt) and *Reviewed By DBA Team Leader* (default Boby Anggoro Putro; change it with `"reviewer"` in `config/confluence.json`). Both are real **@mentions** when the person is found in Confluence (searched by full name); otherwise the name is shown as plain text and the publish result says so. Word shows the same two boxes.
- **Executive summary as cards:** overall status, health score, number of findings and checks run, coloured by level. Below them everything is **collapsed** and opens on a click: score per group (with a bar), checks by status, and each key finding with its detail, recommendation and script. The findings table, instance specification, every group and check, and the final conclusion are collapsed too.
- **Execution plans:** every plan shown in a table (top queries, Query Store regressions) is attached to the page as an XML file and linked in the table as "Download execution plan (XML)". The attachment is a `.sqlplan` file; it is plain XML and opens in SSMS.

## Login precheck, how it works (v1.8.2)
- **Opening the session:** the SQL users of `config/credentials.json` are tried one by one in file order (`servers.<ip>.sql` first, then the global `sql` list; exact duplicates removed). The **first login that the server accepts is used and the rest are not tried**. Only a rejected login moves on to the next user; a network error stops at once.
- **Several nodes:** the precheck connects to every node with the same rule (every credential of the file for that node, first accepted wins) and reads `sys.server_principals`. `sql_exporter` (also `DOMAIN\sql_exporter`) and `sa` (also a renamed sa, principal_id 1) must exist. A node that is missing one is skipped; each node then uses the login it accepted.
- **No false alarm:** if the login used has neither sysadmin nor VIEW ANY DEFINITION, SQL Server hides other logins, so the node is not blocked; the check says that the logins cannot be verified.
- When no node can be checked, the page now shows the nodes with the reason and the CREATE LOGIN script instead of only an error line.

## Search in the server list (v1.8.1)
The "Choose a server" window puts the cursor in the search box, so you can type at once (before, the text went to the IP field or nothing). Every typed word must appear in the label or the IP address, in any order, ignoring case and punctuation (`drc sql`, `drcsql`, `172 18`). **Enter** picks the first match (with an empty box it starts the check with the selected server), **Arrow Down/Up** move through the matches, **Esc** clears the search.

## Live activity while the SQL check runs (v1.8)
While a SQL Server Instance check is running, the progress page shows a **Live activity** panel that refreshes **every second** and shows what is running on the instance, so blocking is visible as it happens: a banner says *No blocking* or names the **lead blocker** (session, login, program, open transactions, SQL text) and how many sessions wait and for how long; the table lists sessions with elapsed time, status, blocked-by / blocks, wait, login, program, database, CPU, reads and SQL text (red = lead blocker, amber = blocked, the health check's own sessions are tagged). With several nodes a selector chooses the node (it follows the node being checked until you pick one). The *Live* checkbox pauses it.
- Source: **sp_WhoIsActive** when it exists in `master` (`@find_block_leaders = 1`, no plans); otherwise the same data from `sys.dm_exec_requests` / `sys.dm_exec_sessions`. The tool **never installs** anything on the server. Install sp_WhoIsActive yourself if you want the original output.
- Light and read-only: its own connection (application name `SQLHealthCheck-Monitor`, excluded from the list), `LOCK_TIMEOUT 1000`, low deadlock priority, 5 s query timeout, never two snapshots at once, the connection closes when the run ends or nobody polls for 15 s. Needs `VIEW SERVER STATE`. A failure of the live view never affects the health check.
- Endpoint: `GET /api/sql/active?node=<address>` (only nodes of the current run or topology are accepted).

## Running the SQL Server Instance check
- **Checklist**: choose which checks to run (all groups or single checks). Heavy checks are marked.
- **When**: *Run now* or *Schedule at 00:30 (midnight)*. A scheduled run starts at the next 00:30 by the clock of the Health Check host; the service and the session must stay up (the page may be closed and reopened while the service keeps running; the result is also written to `data/plans/<host>_<time>/health.json`).
- **No query timeout**: queries such as index fragmentation run until they finish.
- **Progress bar** with the current check and, for index checks, the database being scanned.
- **Abort**: *Abort* stops the SQL run (in-flight queries are cancelled and the connection closed), *Cancel schedule* removes a pending run, and **Abort all** (header) also force-kills every Windows process the tool started (logman, net use, powershell) and cancels pending OS connections. An already running Perfmon collector on the server is not stopped: use Stop.

## Health Check OS: connection diagnosis
Before the credentials are tried, the tool probes TCP **135** (RPC), **445** (SMB) and **5985** (WinRM) on the target and reports each one. A blocked 135 or 445 is reported as a network or firewall problem, not as a wrong password (5985 is informational; this tool does not use WinRM). When the ports are open but Windows refuses the login, the message names the likely cause: wrong user or password, locked or expired account, existing connection with other credentials (error 1219), missing C$ share, or a user without administrator rights. If port 135 answers but the RPC call fails, the dynamic RPC range (49152-65535) is probably blocked.

## SQL Server Instance checks
- **Instance**: uptime (start time, flags a restart within 24 hours), version and support lifecycle, configuration.
- **High Availability**: detects whether the server uses Always On, database mirroring, log shipping or a failover cluster instance; lists the Always On **primary and secondary nodes** per availability group (role, availability mode, failover mode, connection, health); database synchronization health.
- **Database / Storage**: database status, latest backups, CHECKDB, files and auto growth, VLF count, tempdb, disk space, file I/O latency.
- **Index**: **missing indexes** (with a suggested CREATE INDEX), **index fragmentation** (REORGANIZE or REBUILD advice), **index usage** (seeks, scans, lookups, updates, size) with **drop candidates highlighted**.
- **Health score**: every run shows an overall score (0-100) and one score card per group (formula in `lib\score.js`):
  - Every rated check (OK, warning, critical; info and not-checked items are left out) has the same weight and is worth at most 100 points. A check without a per-database breakdown earns OK = 100, warning = 75, critical = 25 (v1.12.3, more generous than the earlier 100/50/0).
  - **Per-database checks count in proportion**: Latest backups, Latest DBCC CHECKDB, Database status and properties (online, auto close/shrink, page verify, log reuse wait), Database files and auto growth (a database passes when none of its files is flagged), Transaction log VLF count and Query Store status. Points = 100 x OK/total + (points of the check status) x failing/total. Example: a warning check where 5 of 10 databases fail = 100 x 5/10 + 75 x 5/10 = 87.5 points; all fixed = 100.
  - Score = average of the points, then capped: a critical check caps it at 79 (per-database check: 60 + 19 x OK/total, so 60 to 79), a warning at 94 (per-database check: 85 + 9 x OK/total). The lowest cap of all failing checks applies.
  - **Score detail** (collapsed, in the web page, the Word report and the Confluence Executive Summary) lists per check the status, databases OK / total, points earned / 100 and its cap, and says which check caps the score.
- **Performance**: CPU, memory, wait statistics, **top 10 expensive queries by CPU time, logical reads, physical reads and elapsed time**, each with its **execution plan** (download a `.sqlplan` file from the results page and open it in SSMS; copies are also saved in `data/plans/<host>_<time>/`), blocking, long open transactions.
- **Availability**: SQL Server Agent and failed jobs.

Drop candidates and query rankings come from DMVs that reset on restart, so verify them over a full business cycle before acting.

## Credentials file (SQL only)
Copy `config/credentials.example.json` to `config/credentials.json` (or set `SQLHC_CRED_FILE`) and fill in the SQL passwords (`sa`, `sql_exporter`). The `os` section is ignored: the OS user is typed in the Health Check OS menu. An optional `servers` block overrides the SQL user per server IP. **Restrict the file's ACL to the service account and administrators** (the app warns if Users/Everyone can read it). Do not commit it.

The server list (IP + label, no passwords) is stored in `data/servers.json` (`SQLHC_SERVERS_FILE`).

## Export report (Word)
Exporting asks for the **PIC Health Check** name and a required commitment checkbox (critical findings resolved within 1 month, non-critical within 3 months). Each report then starts with a table of findings (Critical / Non-critical) with remediation steps, the PIC, the remediation due date and an empty Status column, plus a reminder to run the Health Check again after the due dates, followed by the executive summary with the health score. Two separate reports, both in English, with the BRI logo in the header:
- **OS / Perfmon report** (*Export report (Word)* on the Perfmon results page): executive summary, server specification and configuration, every metric (chart, statistics, thresholds, conclusion), **4 Recommendations** (max server memory = 80% of OS memory; OLTP/OLAP/mixed classification from the Perfmon trend, then MAXDOP and Cost Threshold for Parallelism; findings per metric; per-process I/O findings) and **5 Remediation Plan** (No, Fix, Risk level, PIC, Due Date = health-check date + 1 month; PIC left blank). The workload classification is a heuristic over counters, not query analysis.
- **SQL Server Instance report** (*Export report (Word)* on the SQL Instance page): executive summary, status overview, the result of every check with conclusion, advice and supporting tables (plan files are referenced by name).

Put the BRI logo in `assets/bri-logo.png` (or `.jpg`, or set `BRI_LOGO` to a file path); without it the header shows the bank name as text.

## Requirements
- **Backend host: Windows** (uses `logman.exe` and the admin share `\\server\C$`). Node.js 18+.
- Windows account with admin rights on the target server, typed in the Health Check OS dialog. Needed only for the OS menu: Perfmon remote management and the admin share.
- Firewall on the target: *Performance Logs and Alerts (DCOM-In / TCP-In)* and *File and Printer Sharing (SMB-In)*.
- SQL login with `VIEW SERVER STATE` and `VIEW DATABASE STATE` and read access to `msdb` (backup history, Agent jobs, log shipping). The index checks also need to read the catalog of each user database. Checks without access are shown as "Not checked" instead of failing the whole run.

## Run
```
npm install
npm start          :: http://127.0.0.1:3000  (set HOST=0.0.0.0 and TLS_CERT/TLS_KEY to serve other machines)
```
Environment: `PORT`, `HOST`, `TLS_CERT` + `TLS_KEY` (serve HTTPS directly), `PERFMON_DIR` (default `C:\PerfLogs\SQLHC`),
`PERFMON_NAME` (default `SQLHC_Perf`), `SQL_ENCRYPT` / `SQL_TRUST_CERT` (`false` to change defaults: encrypt on, trust cert on), `SQL_TLS_SERVERNAME` (when connecting by IP with `SQL_TRUST_CERT=false`: the name on the server's certificate).

## Security notes
- Binds to 127.0.0.1 by default. Credentials travel from the browser to this service: **put it behind HTTPS** before exposing it.
- OS credentials are kept in memory for the session (12 h idle expiry), never written to disk. SQL password stays in the session only to run the SQL Instance check.
- `logman` receives the OS password as a command-line argument (the only way it accepts one), so it is briefly visible to local
  admins on the backend host. Prefer running the service as an account that already has rights.
- `logman` first runs with the identity of this service (the typed Windows credentials are used for the SMB share). Only if Windows answers "access denied" is it retried with `-u user password`, which also makes the collector run as that account on the target; otherwise it runs as SYSTEM.

## I/O per process
The collector now records `Process(*)\IO Data/Read/Write Bytes/sec`. Results show the top processes over time and a table with average, peak, share and peak time (so you can see e.g. antivirus or a backup agent at 02:00). Same-name instances are summed. The counter covers all process I/O (including network), and CSV logs fix their columns at start, so processes launched after the collector started are not recorded. Collectors created before this version lack these counters: start a new collection.

## Known limits
- Status text from `logman query` is parsed in English; on localised Windows the app falls back to "log file written recently".
- One SQL Server instance per host is assumed for `Process(sqlservr)`.
- The collector, folder and CSV live on the monitored server (`PERFMON_DIR`). "Delete collector" removes them.
- Thresholds are listed with their basis in the page ("Threshold reference"). Several are common practice, not Microsoft-published numbers.
