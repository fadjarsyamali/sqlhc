
'use strict';

// ============================================================
// SQL SERVER HEALTH CHECK - REMOTE PERFMON COLLECTOR
// ============================================================
// Remote Windows Performance Monitor Data Collector Set.
//
// Remote CSV directory:
//   C:\PerfLogs\SQLHC
//
// Access method:
//   \\HOST\C$\PerfLogs\SQLHC
//
// Remote logman authentication:
//   CreateProcessWithLogonW
//   LOGON_NETCREDENTIALS_ONLY
//
// Backend requirement: Windows
// ============================================================

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { NAME, DIR, DURATIONS } = require('./config');
const { ApiError } = require('./errors');
const { counterPaths, prefixOf } = require('./charts');

// ============================================================
// VALIDATION
// ============================================================

if (process.platform !== 'win32') {
  throw new Error('SQLHC remote Perfmon backend must run on Windows.');
}

if (
  typeof DIR !== 'string' ||
  !/^[A-Za-z]:\\/.test(DIR)
) {
  throw new Error(
    'PERFMON_DIR must be an absolute Windows path, e.g. C:\\PerfLogs\\SQLHC'
  );
}

if (
  typeof NAME !== 'string' ||
  !/^[A-Za-z0-9_.-]+$/.test(NAME)
) {
  throw new Error('Invalid PERFMON_NAME configuration.');
}

const DRIVE = DIR.slice(0, 2);
const REMOTE_SUBDIR = DIR.slice(2).replace(/^\\+/, '');

const META_NAME = `${NAME}.meta.json`;

const FILE_RE = new RegExp(
  `^${NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+\\.csv$`,
  'i'
);

const MAX_BUFFER = 4 * 1024 * 1024;

// ============================================================
// COMMAND EXECUTION
// ============================================================

function run(cmd, args, timeout = 45000) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        windowsHide: true,
        timeout,
        maxBuffer: MAX_BUFFER,
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        const output = [
          stdout || '',
          stderr || '',
          err && err.code === 'ETIMEDOUT'
            ? `Process timed out after ${timeout} ms`
            : '',
          err && err.code === 'ENOENT'
            ? `${cmd} executable not found`
            : '',
          err && !stdout && !stderr && err.code !== 'ENOENT'
            ? err.message
            : ''
        ]
          .filter(Boolean)
          .join('\n')
          .trim();

        resolve({
          code: err
            ? (typeof err.code === 'number' ? err.code : 1)
            : 0,
          out: output
        });
      }
    );
  });
}

// ============================================================
// POWERSHELL HELPERS
// ============================================================

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function runPowerShell(script, timeout = 30000) {
  return run(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script
    ],
    timeout
  );
}

async function remotePowerShell(sess, script, label, timeout = 30000) {
  const result = await runPowerShell(script, timeout);

  if (result.code !== 0) {
    throw fail(
      kindOf(result.out),
      `${label}. ${result.out}`,
      sess
    );
  }

  return result.out.trim();
}

// ============================================================
// WINDOWS ALTERNATE NETWORK CREDENTIALS
// ============================================================
//
// Equivalent to:
//
//   runas /netonly /user:DOMAIN\USER cmd
//
// Native API:
//
//   CreateProcessWithLogonW
//
// Flag:
//
//   LOGON_NETCREDENTIALS_ONLY = 0x00000002
//
// The local process keeps the current user's local token,
// but uses the supplied credentials for outbound network
// authentication.
//
// Password is supplied through PowerShell STDIN.
// It is not placed in the PowerShell command line.
// ============================================================

const NETONLY_PS = String.raw`
$ErrorActionPreference = 'Stop'

$data = $null
$resultFile = $null

function Write-Result($value) {
    $json = ConvertTo-Json -InputObject $value -Compress -Depth 4

    [System.IO.File]::WriteAllText(
        $resultFile,
        $json,
        [System.Text.UTF8Encoding]::new($false)
    )
}

try {
    $jsonInput = [Console]::In.ReadToEnd()
    $data = ConvertFrom-Json -InputObject $jsonInput

    $username = [string]$data.username
    $domain = [string]$data.domain
    $password = [string]$data.password
    $application = [string]$data.application
    $commandLine = [string]$data.commandLine
    $currentDirectory = [string]$data.currentDirectory
    $outputFile = [string]$data.outputFile
    $resultFile = [string]$data.resultFile
    $timeoutMs = [int]$data.timeoutMs

    if ([string]::IsNullOrWhiteSpace($username)) {
        throw 'Windows username is empty.'
    }

    if ([string]::IsNullOrEmpty($password)) {
        throw 'Windows password is empty.'
    }

    if (-not ('SqlhcNetOnly' -as [type])) {

        Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class SqlhcNetOnly
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport(
        "advapi32.dll",
        CharSet = CharSet.Unicode,
        SetLastError = true,
        EntryPoint = "CreateProcessWithLogonW"
    )]
    private static extern bool CreateProcessWithLogonW(
        string username,
        string domain,
        IntPtr password,
        int logonFlags,
        string applicationName,
        StringBuilder commandLine,
        int creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(
        IntPtr handle,
        uint milliseconds
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(
        IntPtr process,
        out uint exitCode
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(
        IntPtr process,
        uint exitCode
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private const int LOGON_NETCREDENTIALS_ONLY = 0x00000002;
    private const int CREATE_NO_WINDOW = 0x08000000;

    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 0x00000102;

    public static object Run(
        string username,
        string domain,
        IntPtr password,
        string application,
        string commandLine,
        string currentDirectory,
        int timeoutMs
    )
    {
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        STARTUPINFO si = new STARTUPINFO();

        bool created = false;
        bool timedOut = false;

        uint exitCode = 1;

        try
        {
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));

            StringBuilder mutableCommandLine =
                new StringBuilder(commandLine);

            created = CreateProcessWithLogonW(
                username,
                domain,
                password,
                LOGON_NETCREDENTIALS_ONLY,
                application,
                mutableCommandLine,
                CREATE_NO_WINDOW,
                IntPtr.Zero,
                currentDirectory,
                ref si,
                out pi
            );

            if (!created)
            {
                throw new System.ComponentModel.Win32Exception(
                    Marshal.GetLastWin32Error()
                );
            }

            uint wait = WaitForSingleObject(
                pi.hProcess,
                (uint)Math.Max(1000, timeoutMs)
            );

            if (wait == WAIT_TIMEOUT)
            {
                timedOut = true;

                TerminateProcess(pi.hProcess, 1460);

                WaitForSingleObject(pi.hProcess, 5000);

                exitCode = 1460;
            }
            else if (wait != WAIT_OBJECT_0)
            {
                throw new System.ComponentModel.Win32Exception(
                    Marshal.GetLastWin32Error()
                );
            }
            else
            {
                if (!GetExitCodeProcess(pi.hProcess, out exitCode))
                {
                    throw new System.ComponentModel.Win32Exception(
                        Marshal.GetLastWin32Error()
                    );
                }
            }

            return new
            {
                exitCode = (int)exitCode,
                timedOut = timedOut
            };
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero)
            {
                CloseHandle(pi.hThread);
            }

            if (pi.hProcess != IntPtr.Zero)
            {
                CloseHandle(pi.hProcess);
            }
        }
    }
}
'@
    }

    $passwordPtr = [Runtime.InteropServices.Marshal]::StringToHGlobalUni(
        $password
    )

    try {
        $processResult = [SqlhcNetOnly]::Run(
            $username,
            $domain,
            $passwordPtr,
            $application,
            $commandLine,
            $currentDirectory,
            $timeoutMs
        )
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode(
            $passwordPtr
        )
    }

    $output = ''

    if (Test-Path -LiteralPath $outputFile) {
        $bytes = [System.IO.File]::ReadAllBytes($outputFile)

        $output = [System.Text.Encoding]::Default.GetString($bytes)
    }

    Write-Result @{
        exitCode = $processResult.exitCode
        timedOut = $processResult.timedOut
        output = $output
    }

    exit 0
}
catch {
    try {
        if ($resultFile) {
            Write-Result @{
                exitCode = 1
                timedOut = $false
                output = $_.Exception.Message
            }
        }
    }
    catch {
        # Do not expose credentials or internal helper data.
    }

    exit 0
}
`;

function quoteWindowsArg(value) {
  const s = String(value);

  if (s.length === 0) {
    return '""';
  }

  if (!/[\s"]/u.test(s)) {
    return s;
  }

  let result = '"';
  let slashes = 0;

  for (const ch of s) {
    if (ch === '\\') {
      slashes++;
      continue;
    }

    if (ch === '"') {
      result += '\\'.repeat(slashes * 2 + 1) + '"';
      slashes = 0;
      continue;
    }

    result += '\\'.repeat(slashes) + ch;
    slashes = 0;
  }

  result += '\\'.repeat(slashes * 2) + '"';

  return result;
}

// Resolve Windows username into domain + username.
//
// Examples:
//
//   WIN-QOIG89SISFF\Administrator
//   DOMAIN\username
//   username@domain.local
//   Administrator
//
// An unqualified username is treated as a local account
// on the remote target computer.

function resolveWindowsUser(value, host) {
  const input = String(value || '').trim();

  if (!input || input.length > 256) {
    throw new Error('Invalid Windows username.');
  }

  if (input.includes('\\')) {
    const index = input.indexOf('\\');

    const domain = input.slice(0, index);
    const username = input.slice(index + 1);

    if (!domain || !username || username.includes('\\')) {
      throw new Error('Invalid Windows DOMAIN\\username format.');
    }

    return { domain, username };
  }

  if (input.includes('@')) {
    return {
      domain: null,
      username: input
    };
  }

  return {
    domain: host,
    username: input
  };
}

// Execute a command with LOGON_NETCREDENTIALS_ONLY.

function runNetOnly(sess, args, timeout = 60000) {
  return new Promise((resolve) => {
    let settled = false;

    const systemRoot = process.env.SystemRoot || 'C:\\Windows';

    const system32 = path.join(
      systemRoot,
      'System32'
    );

    const cmdExe = path.join(
      system32,
      'cmd.exe'
    );

    const logmanExe = path.join(
      system32,
      'logman.exe'
    );

    const outputFile = path.join(
      os.tmpdir(),
      `sqlhc_logman_${crypto.randomBytes(8).toString('hex')}.out`
    );

    const resultFile = path.join(
      os.tmpdir(),
      `sqlhc_logman_${crypto.randomBytes(8).toString('hex')}.json`
    );

    const scriptFile = Buffer
      .from(NETONLY_PS, 'utf16le')
      .toString('base64');

    const identity = resolveWindowsUser(
      sess.os.user,
      sess.host
    );

    const shellCommand = [
      quoteWindowsArg(logmanExe),
      ...args.map(quoteWindowsArg),
      `1>${quoteWindowsArg(outputFile)}`,
      '2>&1'
    ].join(' ');

    // cmd.exe /d /s /c ""logman.exe" ... > output 2>&1"
    const commandLine = [
      quoteWindowsArg(cmdExe),
      '/d',
      '/s',
      '/c',
      `"${shellCommand}"`
    ].join(' ');

    const child = spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        scriptFile
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );

    let stderr = '';

    const finish = async (result) => {
      if (settled) return;

      settled = true;

      clearTimeout(timer);

      await Promise.all([
        fs.unlink(outputFile).catch(() => {}),
        fs.unlink(resultFile).catch(() => {})
      ]);

      resolve(result);
    };

    child.stdout.on('data', () => {
      // Result is written to a temporary JSON file.
      // Do not expose helper output or credentials.
    });

    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');

      if (stderr.length > MAX_BUFFER) {
        stderr = stderr.slice(-MAX_BUFFER);
      }
    });

    child.on('error', err => {
      finish({
        code: 1,
        out: err.code === 'ENOENT'
          ? 'powershell.exe executable not found'
          : err.message
      });
    });

    child.on('close', async code => {
      if (settled) return;

      try {
        const raw = await fs.readFile(
          resultFile,
          'utf8'
        );

        const parsed = JSON.parse(raw);

        await finish({
          code: parsed.timedOut
            ? 1
            : Number(parsed.exitCode),
          out: [
            parsed.output || '',
            parsed.timedOut
              ? `Process timed out after ${timeout} ms`
              : '',
            stderr
          ]
            .filter(Boolean)
            .join('\n')
            .trim()
        });
      } catch (e) {
        await finish({
          code: typeof code === 'number' ? code : 1,
          out: [
            stderr,
            `Alternate-credentials helper failed: ${e.message}`
          ]
            .filter(Boolean)
            .join('\n')
            .trim()
        });
      }
    });

    const timer = setTimeout(() => {
      child.kill();

      finish({
        code: 1,
        out: `Process timed out after ${timeout} ms`
      });
    }, timeout + 15000);

    const payload = {
      username: identity.username,
      domain: identity.domain,
      password: sess.os.password,
      application: cmdExe,
      commandLine,
      currentDirectory: system32,
      outputFile,
      resultFile,
      timeoutMs: timeout
    };

    child.stdin.end(JSON.stringify(payload));
  });
}

// ============================================================
// POWERSHELL REMOTE FILE OPERATIONS
// ============================================================

// Ensure remote directory exists.

async function ensureRemoteDir(remoteDir, sess) {
  const p = psQuote(remoteDir);

  const script = `
$ErrorActionPreference = 'Stop'
$path = ${p}

if (-not (Test-Path -LiteralPath $path -PathType Container)) {
    New-Item -ItemType Directory -Path $path -Force | Out-Null
}

if (-not (Test-Path -LiteralPath $path -PathType Container)) {
    throw "Remote directory is not accessible: $path"
}

Write-Output 'OK'
`;

  await remotePowerShell(
    sess,
    script,
    `Cannot ensure remote directory ${remoteDir}`,
    30000
  );
}

// List remote files and return normalized metadata.

async function listRemoteFilesPs(sess) {
  const dir = psQuote(uncDir(sess));

  const script = `
$ErrorActionPreference = 'Stop'
$dir = ${dir}

if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
    throw "Remote directory not found: $dir"
}

$items = @(
    Get-ChildItem -LiteralPath $dir -File -Force |
    ForEach-Object {
        [PSCustomObject]@{
            Name = $_.Name
            Size = $_.Length
            LastWriteTimeUtc = $_.LastWriteTimeUtc.ToString('o')
        }
    }
)

ConvertTo-Json -InputObject $items -Compress
`;

  const output = await remotePowerShell(
    sess,
    script,
    'Cannot list remote Perfmon directory',
    30000
  );

  if (!output) return [];

  try {
    const parsed = JSON.parse(output);
    const items = Array.isArray(parsed) ? parsed : [parsed];

    return items.map(item => ({
      name: item.Name,
      size: Number(item.Size),
      mtimeMs: Date.parse(item.LastWriteTimeUtc)
    }));
  } catch (e) {
    throw fail(
      'other',
      `Cannot parse remote directory listing: ${e.message}. Output: ${output}`,
      sess
    );
  }
}

// Write a remote file using PowerShell/.NET.

async function writeRemoteFile(sess, filename, content) {
  if (
    path.win32.basename(filename) !== filename ||
    filename.includes('..')
  ) {
    throw new Error('Invalid remote filename.');
  }

  const target = psQuote(remoteFile(sess, filename));

  const encoded = Buffer
    .from(String(content), 'utf8')
    .toString('base64');

  const script = `
$ErrorActionPreference = 'Stop'
$target = ${target}
$base64 = '${encoded}'
$bytes = [Convert]::FromBase64String($base64)
[System.IO.File]::WriteAllBytes($target, $bytes)
Write-Output 'OK'
`;

  await remotePowerShell(
    sess,
    script,
    `Cannot write remote file ${filename}`,
    30000
  );
}

// Delete a remote file using PowerShell/.NET.

async function deleteRemoteFile(sess, filename) {
  if (
    path.win32.basename(filename) !== filename ||
    filename.includes('..')
  ) {
    throw new Error('Invalid remote filename.');
  }

  const target = psQuote(remoteFile(sess, filename));

  const script = `
$ErrorActionPreference = 'Stop'
$target = ${target}
[System.IO.File]::Delete($target)
Write-Output 'OK'
`;

  await remotePowerShell(
    sess,
    script,
    `Cannot delete remote file ${filename}`,
    30000
  );
}

// ============================================================
// TIMEOUT HELPER
// ============================================================

function within(
  promise,
  ms = 25000,
  message = 'Remote operation timed out'
) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(
          Object.assign(new Error(message), {
            code: 'ETIMEDOUT'
          })
        );
      }, ms);
    })
  ]).finally(() => {
    clearTimeout(timer);
  });
}

// ============================================================
// ERROR HANDLING
// ============================================================

function scrub(value, sess) {
  let result = String(value || '');

  if (sess && sess.os && sess.os.password) {
    result = result
      .split(sess.os.password)
      .join('***');
  }

  return result
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
}

function kindOf(value) {
  const text = String(value || '');

  if (/EEXIST|file already exists/i.test(text)) {
    return 'other';
  }

  if (
    /access is denied|0x80070005|logon failure|unknown user name|0x8007052e|0x80070569|multiple connections|system error 1219|error 1219|unauthorizedaccess|account restrictions|error 5\b/i.test(text)
  ) {
    return 'access';
  }

  if (
    /was not found|0x80300002|data collector set was not found|does not exist/i.test(text)
  ) {
    return 'notfound';
  }

  if (
    /rpc server is unavailable|0x800706ba|network path was not found|network name cannot be found|system error 67|system error 53|system error 64|0x80070035|0x80070033|0x800704cf|timed out|etimedout/i.test(text)
  ) {
    return 'rpc';
  }

  return 'other';
}

function fail(kind, value, sess) {
  const detail = scrub(value, sess);

  if (kind === 'access') {
    return new ApiError(
      403,
      'OS_ACCESS',
      `Windows access denied on ${sess.host}. Check Windows credentials and remote permissions. Detail: ${detail}`,
      { needOsCredentials: true }
    );
  }

  if (kind === 'rpc') {
    return new ApiError(
      502,
      'OS_UNREACHABLE',
      `Cannot communicate with ${sess.host} over RPC/SMB. Check firewall, RPC and SMB connectivity. Detail: ${detail}`
    );
  }

  return new ApiError(
    500,
    'PERFMON_FAILED',
    detail || 'Unknown Performance Monitor error'
  );
}

// ============================================================
// REMOTE PATH
// ============================================================

function shareOf(sess) {
  return `\\\\${sess.host}\\${DRIVE[0]}$`;
}

function uncDir(sess) {
  const subdir = REMOTE_SUBDIR
    ? `\\${REMOTE_SUBDIR}`
    : '';

  return `${shareOf(sess)}${subdir}`;
}

function remoteFile(sess, filename) {
  return path.win32.join(
    uncDir(sess),
    filename
  );
}

// ============================================================
// WINDOWS AUTHENTICATION
// ============================================================

function hasOsCredentials(sess) {
  return Boolean(
    sess &&
    sess.os &&
    sess.os.user &&
    sess.os.password
  );
}

// ============================================================
// SMB SESSION MANAGEMENT
// ============================================================

async function disconnectShare(share) {
  return run(
    'net',
    [
      'use',
      share,
      '/delete',
      '/y'
    ],
    15000
  );
}

async function connectShare(sess) {
  const share = shareOf(sess);

  // Check whether an existing SMB connection works.

  const check = await run(
    'cmd',
    ['/d', '/c', 'dir', share],
    15000
  );

  if (check.code === 0) {
    return check;
  }

  if (!hasOsCredentials(sess)) {
    throw fail('access', check.out, sess);
  }

  // Establish SMB connection with supplied credentials.
  //
  // Do not disconnect IPC$ or unrelated SMB connections.

  const result = await run(
    'net',
    [
      'use',
      share,
      sess.os.password,
      `/user:${sess.os.user}`,
      '/persistent:no'
    ],
    30000
  );

  if (result.code !== 0) {
    throw fail('access', result.out, sess);
  }

  const verify = await run(
    'cmd',
    ['/d', '/c', 'dir', share],
    15000
  );

  if (verify.code !== 0) {
    throw fail('access', verify.out, sess);
  }

  return verify;
}

// ============================================================
// PREPARE REMOTE FOLDER
// ============================================================

async function prepareInternal(sess) {
  const share = shareOf(sess);
  const remoteDir = uncDir(sess);

  // 1. Establish SMB access.

  await connectShare(sess);

  // 2. Ensure remote directory exists.

  await ensureRemoteDir(remoteDir, sess);

  // 3. Test remote write permission.

  const probeName =
    `.sqlhc_write_test_${process.pid}_${crypto.randomBytes(4).toString('hex')}.tmp`;

  try {
    await writeRemoteFile(
      sess,
      probeName,
      'SQLHC WRITE TEST'
    );

    await deleteRemoteFile(
      sess,
      probeName
    );
  } catch (e) {
    if (e instanceof ApiError) {
      throw e;
    }

    await deleteRemoteFile(
      sess,
      probeName
    ).catch(() => {});

    throw fail(
      kindOf(e.message),
      `Cannot write to remote directory ${remoteDir}. ${e.code || ''}: ${e.message}`,
      sess
    );
  }

  sess.mounted = true;

  return {
    share,
    remoteDir
  };
}

async function prepare(sess) {
  if (sess.mounted) {
    return;
  }

  if (sess.preparePromise) {
    return sess.preparePromise;
  }

  sess.preparePromise = prepareInternal(sess);

  try {
    return await sess.preparePromise;
  } catch (e) {
    sess.mounted = false;
    throw e;
  } finally {
    sess.preparePromise = null;
  }
}

// ============================================================
// METADATA
// ============================================================

async function readMeta(sess) {
  try {
    const content = await within(
      fs.readFile(
        remoteFile(sess, META_NAME),
        'utf8'
      )
    );

    return JSON.parse(content);
  } catch (e) {
    if (
      e.code === 'ENOENT' ||
      e.code === 'ENOTDIR'
    ) {
      return null;
    }

    if (e instanceof SyntaxError) {
      return null;
    }

    throw fail(
      e.code === 'ETIMEDOUT' ? 'rpc' : 'access',
      `Cannot read Perfmon metadata. ${e.code || ''}: ${e.message}`,
      sess
    );
  }
}

async function writeMeta(sess, meta) {
  const tempName =
    `${META_NAME}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  const temp = psQuote(
    remoteFile(sess, tempName)
  );

  const target = psQuote(
    remoteFile(sess, META_NAME)
  );

  try {
    await writeRemoteFile(
      sess,
      tempName,
      JSON.stringify(meta, null, 2)
    );

    const script = `
$ErrorActionPreference = 'Stop'
Move-Item -LiteralPath ${temp} -Destination ${target} -Force
Write-Output 'OK'
`;

    await remotePowerShell(
      sess,
      script,
      'Cannot replace Perfmon metadata',
      30000
    );
  } catch (e) {
    await deleteRemoteFile(
      sess,
      tempName
    ).catch(() => {});

    if (e instanceof ApiError) {
      throw e;
    }

    throw fail(
      kindOf(e.message),
      `Cannot write Perfmon metadata. ${e.message}`,
      sess
    );
  }
}

// ============================================================
// LIST REMOTE FILES
// ============================================================

async function listRemoteFiles(sess) {
  const dir = uncDir(sess);

  try {
    const names = (await within(
      fs.readdir(dir),
      15000
    )).filter(
      name => FILE_RE.test(name) || name === META_NAME
    );

    const output = [];

    for (const name of names) {
      const stat = await within(
        fs.stat(path.win32.join(dir, name)),
        10000
      );

      if (stat.isFile()) {
        output.push({
          name,
          size: stat.size,
          mtimeMs: stat.mtimeMs
        });
      }
    }

    return output;
  } catch {
    return listRemoteFilesPs(sess);
  }
}

// ============================================================
// FIND LATEST PERFMON CSV
// ============================================================

async function latestFile(sess) {
  const files = await listRemoteFiles(sess);

  const candidates = files
    .filter(file => FILE_RE.test(file.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (candidates.length === 0) {
    return null;
  }

  const best = candidates[0];

  return {
    name: best.name,
    size: best.size,
    mtimeMs: best.mtimeMs
  };
}

// ============================================================
// LOGMAN EXECUTION
// ============================================================

async function logman(sess, args, timeout = 60000) {
  const commandArgs = [
    ...args,
    '-s',
    sess.host
  ];

  if (hasOsCredentials(sess)) {
    return runNetOnly(
      sess,
      commandArgs,
      timeout
    );
  }

  // Fallback to current Windows identity.

  return run(
    'logman',
    commandArgs,
    timeout
  );
}

// ============================================================
// GET COLLECTOR STATUS
// ============================================================

async function getStateUncached(sess) {
  await prepare(sess);

  const q = await logman(
    sess,
    [
      'query',
      NAME
    ]
  );

  let exists = false;
  let running = false;

  if (q.code === 0) {
    exists = true;

    const match = /Status:\s*([^\r\n]+)/i.exec(q.out);

    running = match
      ? /running/i.test(match[1])
      : null;
  } else {
    const kind = kindOf(q.out);

    if (kind !== 'notfound') {
      throw fail(kind, q.out, sess);
    }
  }

  const meta = await readMeta(sess);
  const file = await latestFile(sess);

  // Fallback for localized Windows output.

  if (exists && running === null) {
    const interval = (meta && meta.intervalSec) || 60;

    running = Boolean(
      file &&
      Date.now() - file.mtimeMs <
      Math.max(3 * interval, 30) * 1000
    );
  }

  return {
    exists,
    running,
    meta,
    file
  };
}

async function getState(sess) {
  const cache = sess.stateCache;

  if (
    cache &&
    Date.now() - cache.t < 2000
  ) {
    return cache.v;
  }

  const value = await getStateUncached(sess);

  sess.stateCache = {
    t: Date.now(),
    v: value
  };

  return value;
}

// ============================================================
// DELETE OLD CSV FILES
// ============================================================

async function cleanCsvFiles(sess) {
  const files = await listRemoteFiles(sess);

  for (const file of files) {
    if (!FILE_RE.test(file.name)) {
      continue;
    }

    await deleteRemoteFile(
      sess,
      file.name
    );
  }
}

// ============================================================
// CREATE AND START COLLECTOR
// ============================================================

async function createAndStart(sess, key, replace) {
  sess.stateCache = null;

  const duration = DURATIONS[key];

  if (!duration) {
    throw new ApiError(
      400,
      'INVALID_DURATION',
      `Unsupported collection duration: ${key}`
    );
  }

  await prepare(sess);

  const state = await getState(sess);

  if (state.exists && state.running) {
    throw new ApiError(
      409,
      'ALREADY_RUNNING',
      'A collector is already running. Stop it first.'
    );
  }

  if (state.exists && !replace) {
    throw new ApiError(
      409,
      'ALREADY_EXISTS',
      'A collector already exists on this server.'
    );
  }

  if (state.exists) {
    await remove(sess, true);
  }

  // 1. Clean SQLHC CSV files only.

  await cleanCsvFiles(sess);

  sess.cache = null;

  // 2. Generate temporary counter configuration.

  const configFile = path.join(
    os.tmpdir(),
    `sqlhc_${crypto.randomBytes(8).toString('hex')}.txt`
  );

  const counters = counterPaths(
    prefixOf(sess.info.instance)
  );

  if (!Array.isArray(counters) || counters.length === 0) {
    throw new ApiError(
      500,
      'NO_COUNTERS',
      'No Perfmon counters were generated.'
    );
  }

  try {
    await fs.writeFile(
      configFile,
      counters.join('\r\n') + '\r\n',
      'ascii'
    );

    // 3. Create remote Data Collector Set.

    const created = await logman(
      sess,
      [
        'create',
        'counter',
        NAME,
        '-cf',
        configFile,
        '-si',
        hms(duration.interval),
        '-f',
        'csv',
        '-o',
        `${DIR}\\${NAME}`,
        '-v',
        'nnnnnn',
        '-rf',
        hms(duration.seconds)
      ],
      90000
    );

    if (created.code !== 0) {
      throw fail(
        kindOf(created.out),
        `logman create failed. ${created.out}`,
        sess
      );
    }
  } finally {
    await fs.unlink(configFile).catch(() => {});
  }

  // 4. Start collector.

  const started = await logman(
    sess,
    [
      'start',
      NAME
    ],
    90000
  );

  if (started.code !== 0) {
    // Best-effort cleanup of the collector created by this request.

    await logman(
      sess,
      [
        'delete',
        NAME
      ],
      30000
    );

    throw fail(
      kindOf(started.out),
      `logman start failed. ${started.out}`,
      sess
    );
  }

  // 5. Save metadata.

  const startedAt = Date.now();

  await writeMeta(sess, {
    key,
    label: duration.label,
    intervalSec: duration.interval,
    startedAt,
    endsAt: startedAt + duration.seconds * 1000,
    stoppedAt: null
  });

  sess.stateCache = null;

  return getState(sess);
}

// ============================================================
// STOP COLLECTOR
// ============================================================

async function stop(sess) {
  sess.stateCache = null;

  await prepare(sess);

  const result = await logman(
    sess,
    [
      'stop',
      NAME
    ],
    60000
  );

  if (
    result.code !== 0 &&
    kindOf(result.out) !== 'notfound'
  ) {
    throw fail(
      kindOf(result.out),
      `logman stop failed. ${result.out}`,
      sess
    );
  }

  const meta = await readMeta(sess);

  if (meta && !meta.stoppedAt) {
    await writeMeta(sess, {
      ...meta,
      stoppedAt: Date.now()
    });
  }

  sess.stateCache = null;

  return getState(sess);
}

// ============================================================
// DELETE COLLECTOR
// ============================================================

async function remove(sess, keepFiles = false) {
  sess.stateCache = null;

  await prepare(sess);

  // Stop collector first.

  const stopped = await logman(
    sess,
    [
      'stop',
      NAME
    ],
    45000
  );

  if (
    stopped.code !== 0 &&
    kindOf(stopped.out) !== 'notfound'
  ) {
    const kind = kindOf(stopped.out);

    if (kind === 'rpc' || kind === 'access') {
      throw fail(
        kind,
        `logman stop before delete failed. ${stopped.out}`,
        sess
      );
    }
  }

  // Delete only the configured SQLHC collector.

  const result = await logman(
    sess,
    [
      'delete',
      NAME
    ],
    60000
  );

  if (
    result.code !== 0 &&
    kindOf(result.out) !== 'notfound'
  ) {
    throw fail(
      kindOf(result.out),
      `logman delete failed. ${result.out}`,
      sess
    );
  }

  // Remove only SQLHC-generated files when requested.
  // Other collectors and files are preserved.

  if (!keepFiles) {
    const files = await listRemoteFiles(sess);

    for (const file of files) {
      const name = file.name;

      if (
        !FILE_RE.test(name) &&
        name !== META_NAME
      ) {
        continue;
      }

      await deleteRemoteFile(
        sess,
        name
      );
    }
  }

  sess.stateCache = null;

  return {
    success: true,
    removed: true,
    keepFiles
  };
}

// ============================================================
// CSV PARSER
// ============================================================

// Handles quoted Perfmon CSV fields, commas and escaped quotes.

function splitLine(line) {
  const cells = [];

  let value = '';
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (ch === '"') {
      if (
        quoted &&
        line[i + 1] === '"'
      ) {
        value += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (
      ch === ',' &&
      !quoted
    ) {
      cells.push(value);
      value = '';
    } else {
      value += ch;
    }
  }

  cells.push(value);

  return cells;
}

// ============================================================
// LOAD PERFMON CSV DATA
// ============================================================

async function loadRows(sess, state) {
  if (!state.file) {
    return null;
  }

  let cache = sess.cache;

  if (
    !cache ||
    cache.name !== state.file.name
  ) {
    cache = sess.cache = {
      name: state.file.name,
      offset: 0,
      header: null,
      rows: []
    };
  }

  const filePath = remoteFile(
    sess,
    state.file.name
  );

  let fileHandle;

  try {
    fileHandle = await fs.open(
      filePath,
      'r'
    );
  } catch (e) {
    if (e.code === 'ENOENT') {
      return null;
    }

    throw fail(
      e.code === 'ETIMEDOUT' ? 'rpc' : 'access',
      `Cannot open Perfmon CSV ${state.file.name}. ${e.code || ''}: ${e.message}`,
      sess
    );
  }

  try {
    const stat = await fileHandle.stat();

    const size = stat.size;

    // File was recreated or truncated.

    if (size < cache.offset) {
      cache.offset = 0;
      cache.header = null;
      cache.rows = [];
    }

    if (size > cache.offset) {
      const length = size - cache.offset;

      const buffer = Buffer.alloc(length);

      const readResult = await fileHandle.read(
        buffer,
        0,
        length,
        cache.offset
      );

      const content = buffer
        .subarray(0, readResult.bytesRead)
        .toString('latin1');

      // Only parse complete lines.

      const lastNewline = content.lastIndexOf('\n');

      if (lastNewline >= 0) {
        const complete = content.slice(
          0,
          lastNewline + 1
        );

        cache.offset += Buffer.byteLength(
          complete,
          'latin1'
        );

        const lines = complete
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/);

        for (const line of lines) {
          if (!line.trim()) {
            continue;
          }

          const cells = splitLine(line);

          if (!cache.header) {
            cache.header = cells;
            continue;
          }

          cache.rows.push(
            cells.map((value, index) => {
              if (index === 0) {
                return value;
              }

              const trimmed = value.trim();

              return trimmed === ''
                ? NaN
                : Number(trimmed);
            })
          );
        }
      }
    }

    // Limit memory consumption.

    if (cache.rows.length > 30000) {
      cache.rows.splice(
        0,
        cache.rows.length - 30000
      );
    }

    return cache;
  } catch (e) {
    if (e instanceof ApiError) {
      throw e;
    }

    throw fail(
      e.code === 'ETIMEDOUT' ? 'rpc' : 'access',
      `Cannot read Perfmon CSV. ${e.code || ''}: ${e.message}`,
      sess
    );
  } finally {
    await fileHandle.close().catch(() => {});
  }
}

// ============================================================
// TIME FORMATTING
// ============================================================

function pad(value) {
  return String(value).padStart(2, '0');
}

function hms(seconds) {
  const total = Math.max(
    0,
    Math.floor(seconds)
  );

  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
}

// ============================================================
// EXPORT
// ============================================================

// Forget the SMB/state caches of a session so another OS identity can be tested cleanly.
async function resetAccess(sess) {
  sess.mounted = false;
  sess.preparePromise = null;
  sess.stateCache = null;
  sess.cache = null;
  await disconnectShare(shareOf(sess)).catch(() => {});
}

module.exports = {
  resetAccess,
  prepare,
  getState,
  createAndStart,
  stop,
  remove,
  loadRows
};
