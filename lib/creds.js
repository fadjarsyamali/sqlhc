
'use strict';

// ============================================================
// SQL HEALTH CHECK - CREDENTIAL MANAGER
// ============================================================
// Supports:
// 1. Multiple OS username/password combinations
// 2. Multiple SQL username/password combinations
// 3. Per-server credentials
// 4. Global credentials fallback
// 5. Duplicate removal by USER + PASSWORD combination
//
// Credential priority:
//    1. Server-specific credentials
//    2. Global credentials
//
// Passwords are kept in memory only.
// Never log passwords.
// ============================================================

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { ApiError } = require('./errors');

const FILE =
  process.env.SQLHC_CRED_FILE ||
  path.join(__dirname, '..', 'config', 'credentials.json');

// ============================================================
// VALIDATE CREDENTIAL LIST
// ============================================================

function pickList(value, label) {
  if (value == null) return [];

  if (!Array.isArray(value)) {
    throw new ApiError(
      500,
      'CRED_FORMAT',
      `Credential file: "${label}" must be an array.`
    );
  }

  return value.map((x, i) => {
    if (
      !x ||
      typeof x.user !== 'string' ||
      !x.user.trim() ||
      typeof x.password !== 'string' ||
      !x.password
    ) {
      throw new ApiError(
        500,
        'CRED_FORMAT',
        `Credential file: entry ${label}[${i}] must have "user" and "password".`
      );
    }

    const user = x.user.trim();

    if (/[\x00-\x1f"<>|*?]/.test(user) || /^[-/]/.test(user)) {
      throw new ApiError(
        500,
        'CRED_FORMAT',
        `Credential file: invalid user name in ${label}[${i}].`
      );
    }

    return {
      user,
      password: x.password
    };
  });
}

// ============================================================
// REMOVE EXACT DUPLICATES
// ============================================================
// IMPORTANT:
// Same username with different passwords MUST be retained.
//
// Example:
// sqlservice / pass1
// sqlservice / pass2
//
// Both combinations will be tested.
// ============================================================

function dedupe(list) {
  const seen = new Set();

  return list.filter((c) => {
    const key = JSON.stringify([
      c.user.toLowerCase(),
      c.password
    ]);

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

// ============================================================
// LOAD CREDENTIALS
// ============================================================

function load(host) {
  let raw;

  try {
    raw = fs.readFileSync(FILE, 'utf8')
      .replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new ApiError(
        500,
        'CRED_MISSING',
        `Credential file not found (${FILE}).`
      );
    }

    throw new ApiError(
      500,
      'CRED_READ',
      'The service cannot read the credential file. Check the file permissions.'
    );
  }

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new ApiError(
      500,
      'CRED_FORMAT',
      'The credential file is not valid JSON.'
    );
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ApiError(
      500,
      'CRED_FORMAT',
      'The credential file is empty or malformed.'
    );
  }

  // ----------------------------------------------------------
  // GLOBAL CREDENTIALS
  // ----------------------------------------------------------

  const globalSQL = pickList(data.sql, 'sql');

  // ----------------------------------------------------------
  // SERVER-SPECIFIC CREDENTIALS
  // ----------------------------------------------------------

  let own = {};

  if (data.servers != null) {
    if (
      typeof data.servers !== 'object' ||
      Array.isArray(data.servers)
    ) {
      throw new ApiError(
        500,
        'CRED_FORMAT',
        '"servers" must be an object.'
      );
    }

    own = data.servers[host] || {};
  }

  // ----------------------------------------------------------
  // PRIORITY:
  // Server-specific -> Global
  // ----------------------------------------------------------

  const serverSQL = pickList(
    own.sql,
    `servers.${host}.sql`
  );

  const sql = dedupe([
    ...serverSQL,
    ...globalSQL
  ]);

  // OS credentials are no longer read from the file: the person types them
  // when opening the Health Check OS menu.
  return {
    os: [],
    sql
  };
}

// ============================================================
// CREDENTIAL FILE ACL WARNING
// ============================================================

function aclWarning() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve(null);
    }

    execFile(
      'icacls',
      [FILE],
      {
        windowsHide: true,
        timeout: 8000
      },
      (err, stdout) => {
        if (err) {
          return resolve(null);
        }

        resolve(
          /(Everyone|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users):/i.test(
            stdout || ''
          )
            ? 'The credential file is readable by the Users/Everyone group. Restrict the ACL to the service account and administrators only.'
            : null
        );
      }
    );
  });
}

// ============================================================
// EXPORT
// ============================================================

module.exports = {
  load,
  aclWarning,
  FILE
};
