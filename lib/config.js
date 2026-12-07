'use strict';

const DIR = process.env.PERFMON_DIR || 'C:\\PerfLogs\\SQLHC';
if (!/^[A-Za-z]:\\[A-Za-z0-9_ .\\-]*[A-Za-z0-9_.-]$/.test(DIR)) {
  throw new Error('PERFMON_DIR must look like C:\\PerfLogs\\SQLHC (no trailing backslash).');
}
const NAME = process.env.PERFMON_NAME || 'SQLHC_Perf';
if (!/^[A-Za-z0-9_]{1,40}$/.test(NAME)) throw new Error('PERFMON_NAME may only contain letters, digits and _');

module.exports = {
  NAME,
  DIR,
  SESSION_TTL_MS: 12 * 3600 * 1000,
  // seconds = how long the collector runs, interval = sample interval in seconds
  DURATIONS: {
    '5m': { seconds: 300,    interval: 5,   label: '5 minutes' },
    '1h': { seconds: 3600,   interval: 15,  label: '1 hour' },
    '1d': { seconds: 86400,  interval: 60,  label: '1 day' },
    '3d': { seconds: 259200, interval: 120, label: '3 days' },
    '7d': { seconds: 604800, interval: 300, label: '7 days' },
  },
};
