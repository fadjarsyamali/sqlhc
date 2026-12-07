
'use strict';

// ============================================================
// SQL SERVER HEALTH CHECK - PERFMON CHART CONFIGURATION
//
// Single source of truth:
// - Windows / SQL Server counters
// - Chart definitions
// - Thresholds
// - Metric status calculation
// - Overall Perfmon status aggregation
//
// Existing scoring methodology is preserved.
// This implementation produces status levels, NOT numeric 0-100.
// ============================================================

// ============================================================
// SCALE
// ============================================================

const SCALE = {
  x1000: (v) => v * 1000,             // seconds -> milliseconds
  perCpu: (v, c) => (c ? v / c : v), // Process(sqlservr): 0..100*cores
  kbToMb: (v) => v / 1024,
  bytesToMb: (v) => v / 1048576
};

// ============================================================
// CHART DEFINITIONS
// ============================================================

const CHARTS = [
  {
    id: 'cpu',
    group: 'CPU',
    title: 'CPU usage',
    unit: '%',
    dir: 'high',
    yMax: 100,
    series: [
      {
        obj: 'Processor',
        inst: '_Total',
        ctr: '% Processor Time',
        label: 'Total CPU'
      },
      {
        obj: 'Process',
        inst: 'sqlservr',
        ctr: '% Processor Time',
        label: 'SQL Server process',
        scale: 'perCpu'
      }
    ],
    thresholds: [
      { v: 80, level: 'warn', label: 'Warning 80%' },
      { v: 90, level: 'crit', label: 'Critical 90%' }
    ],
    src: 'Sustained CPU above ~80% is the commonly cited Microsoft guideline for CPU pressure; the 90% critical line is practice.'
  },

  {
    id: 'procq',
    group: 'CPU',
    title: 'Processor queue length',
    unit: '',
    dir: 'high',
    series: [
      {
        obj: 'System',
        ctr: 'Processor Queue Length',
        label: 'Queue length'
      }
    ],
    thresholds: (ctx) =>
      ctx.cpu
        ? [
            {
              v: 2 * ctx.cpu,
              level: 'warn',
              label: `Warning ${2 * ctx.cpu} (2 per logical CPU)`
            }
          ]
        : [],
    src: 'Sustained more than 2 threads per logical processor (Windows performance guidance).'
  },

  {
    id: 'ple',
    group: 'Memory',
    title: 'Page life expectancy',
    unit: 's',
    dir: 'low',
    series: [
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Page life expectancy',
        label: 'PLE'
      }
    ],
    thresholds: [
      { v: 300, level: 'crit', label: 'Minimum 300 s' }
    ],
    src: 'Microsoft does not publish one fixed value. 300 s is the long-standing minimum; larger buffer pools need a higher value (community rule of thumb: buffer pool GB / 4 x 300).'
  },

  {
    id: 'bchr',
    group: 'Memory',
    title: 'Buffer cache hit ratio',
    unit: '%',
    dir: 'low',
    yMin: 80,
    yMax: 100,
    series: [
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Buffer cache hit ratio',
        label: 'Hit ratio'
      }
    ],
    thresholds: [
      { v: 95, level: 'warn', label: 'Warning 95%' },
      { v: 90, level: 'crit', label: 'Critical 90%' }
    ],
    src: 'Common practice values; a healthy OLTP system normally stays above 95%.'
  },

  {
    id: 'availmem',
    group: 'Memory',
    title: 'Available memory (OS)',
    unit: 'MB',
    dir: 'low',
    series: [
      {
        obj: 'Memory',
        ctr: 'Available MBytes',
        label: 'Available MBytes'
      }
    ],
    thresholds: [
      { v: 500, level: 'warn', label: 'Warning 500 MB' },
      { v: 100, level: 'crit', label: 'Critical 100 MB' }
    ],
    src: 'Common practice values; adjust to the size of the server.'
  },

  {
    id: 'sqlmem',
    group: 'Memory',
    title: 'SQL Server memory',
    unit: 'MB',
    dir: 'high',
    series: [
      {
        obj: 'SQL:Memory Manager',
        ctr: 'Total Server Memory (KB)',
        label: 'Total server memory',
        scale: 'kbToMb'
      },
      {
        obj: 'SQL:Memory Manager',
        ctr: 'Target Server Memory (KB)',
        label: 'Target server memory',
        scale: 'kbToMb'
      }
    ],
    thresholds: [],
    src: 'Informational. Total persistently below Target means SQL Server is still ramping up or is constrained.'
  },

  {
    id: 'grants',
    group: 'Memory',
    title: 'Memory grants pending',
    unit: '',
    dir: 'high',
    series: [
      {
        obj: 'SQL:Memory Manager',
        ctr: 'Memory Grants Pending',
        label: 'Grants pending'
      }
    ],
    thresholds: [
      { v: 1, level: 'warn', label: 'Warning >= 1' }
    ],
    src: 'Any sustained value above 0 means queries wait for a workspace memory grant (practice).'
  },

  {
    id: 'latread',
    group: 'Disk I/O',
    title: 'Disk read latency',
    unit: 'ms',
    dir: 'high',
    series: [
      {
        obj: 'PhysicalDisk',
        inst: '*',
        ctr: 'Avg. Disk sec/Read',
        scale: 'x1000'
      }
    ],
    thresholds: [
      { v: 20, level: 'warn', label: 'Warning 20 ms' },
      { v: 50, level: 'crit', label: 'Critical 50 ms' }
    ],
    src: 'Microsoft CSS I/O guidance: under 10 ms is good, 10-20 ms acceptable, 20-50 ms slow, above 50 ms a serious bottleneck. Log files should aim for lower (about 5 ms).'
  },

  {
    id: 'latwrite',
    group: 'Disk I/O',
    title: 'Disk write latency',
    unit: 'ms',
    dir: 'high',
    series: [
      {
        obj: 'PhysicalDisk',
        inst: '*',
        ctr: 'Avg. Disk sec/Write',
        scale: 'x1000'
      }
    ],
    thresholds: [
      { v: 20, level: 'warn', label: 'Warning 20 ms' },
      { v: 50, level: 'crit', label: 'Critical 50 ms' }
    ],
    src: 'Same guidance as read latency.'
  },

  {
    id: 'mbps',
    group: 'Disk I/O',
    title: 'I/O throughput',
    unit: 'MB/s',
    dir: 'high',
    series: [
      {
        obj: 'PhysicalDisk',
        inst: '*',
        ctr: 'Disk Bytes/sec',
        scale: 'bytesToMb'
      }
    ],
    thresholds: [],
    src: 'Informational. Compare with the rated throughput of the storage / VM disk.'
  },

  {
    id: 'iops',
    group: 'Disk I/O',
    title: 'IOPS (transfers/sec)',
    unit: 'IO/s',
    dir: 'high',
    series: [
      {
        obj: 'PhysicalDisk',
        inst: '*',
        ctr: 'Disk Transfers/sec'
      }
    ],
    thresholds: [],
    src: 'Informational. Compare with the provisioned IOPS of the storage / VM disk.'
  },

  {
    id: 'procio',
    group: 'Disk I/O',
    title: 'Per-process I/O (top processes)',
    unit: 'MB/s',
    dir: 'high',
    custom: 'procio',
    series: [
      {
        obj: 'Process',
        inst: '*',
        ctr: 'IO Data Bytes/sec'
      },
      {
        obj: 'Process',
        inst: '*',
        ctr: 'IO Read Bytes/sec'
      },
      {
        obj: 'Process',
        inst: '*',
        ctr: 'IO Write Bytes/sec'
      }
    ],
    thresholds: [],
    src: 'Informational. The Process\\IO Data Bytes/sec counter covers all process I/O (file, network, device), not just disk. Processes with the same name are summed. The CSV collector uses the process list at the time the collector starts, so processes started afterwards are not recorded.'
  },

  {
    id: 'bufio',
    group: 'SQL Server',
    title: 'Buffer manager I/O',
    unit: 'pages/s',
    dir: 'high',
    series: [
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Page reads/sec',
        label: 'Page reads'
      },
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Page writes/sec',
        label: 'Page writes'
      },
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Lazy writes/sec',
        label: 'Lazy writes'
      },
      {
        obj: 'SQL:Buffer Manager',
        ctr: 'Checkpoint pages/sec',
        label: 'Checkpoint pages'
      }
    ],
    thresholds: [],
    src: 'Informational. Constant lazy writes indicate buffer pool memory pressure.'
  },

  {
    id: 'sqlact',
    group: 'SQL Server',
    title: 'Batch requests and compilations',
    unit: '/s',
    dir: 'high',
    series: [
      {
        obj: 'SQL:SQL Statistics',
        ctr: 'Batch Requests/sec',
        label: 'Batch requests'
      },
      {
        obj: 'SQL:SQL Statistics',
        ctr: 'SQL Compilations/sec',
        label: 'Compilations'
      },
      {
        obj: 'SQL:SQL Statistics',
        ctr: 'SQL Re-Compilations/sec',
        label: 'Re-compilations'
      }
    ],
    thresholds: [],
    src: 'Informational. Compilations should stay well below ~10% of batch requests.'
  },

  {
    id: 'conn',
    group: 'SQL Server',
    title: 'User connections',
    unit: '',
    dir: 'high',
    series: [
      {
        obj: 'SQL:General Statistics',
        ctr: 'User Connections',
        label: 'User connections'
      }
    ],
    thresholds: [],
    src: 'Informational.'
  },

  {
    id: 'blocking',
    group: 'SQL Server',
    title: 'Blocking and deadlocks',
    unit: '',
    dir: 'high',
    series: [
      {
        obj: 'SQL:General Statistics',
        ctr: 'Processes blocked',
        label: 'Processes blocked'
      },
      {
        obj: 'SQL:Locks',
        inst: '_Total',
        ctr: 'Number of Deadlocks/sec',
        label: 'Deadlocks/sec'
      }
    ],
    thresholds: [
      { v: 1, level: 'warn', label: 'Warning >= 1' }
    ],
    src: 'Any sustained blocked process or any deadlock deserves investigation (practice).'
  }
];

// ============================================================
// COUNTER PATH HELPERS
// ============================================================

const prefixOf = (instance) =>
  instance ? `MSSQL$${instance}` : 'SQLServer';

const pathOf = (s, prefix) =>
  `\\${s.obj.replace(/^SQL:/, `${prefix}:`)}${s.inst ? `(${s.inst})` : ''}\\${s.ctr}`;

function counterPaths(prefix) {
  const set = new Set();

  CHARTS.forEach((chart) => {
    chart.series.forEach((series) => {
      set.add(pathOf(series, prefix));
    });
  });

  return [...set];
}

// ============================================================
// PERFMON CSV HEADER PARSER
// Example:
// \\HOST\SQLServer:Locks(_Total)\Lock Waits/sec
// ============================================================

function parseHeader(col) {
  const m = /^\\\\[^\\]+\\([^\\(]+?)(?:\((.+)\))?\\([^\\]+)$/.exec(
    String(col || '').trim()
  );

  if (!m) return null;

  return {
    obj: m[1]
      .replace(/^(SQLServer|MSSQL\$[^:]+):/i, 'SQL:')
      .toLowerCase(),
    inst: m[2] || '',
    ctr: m[3].toLowerCase()
  };
}

function matches(h, s) {
  if (!h) return false;

  if (
    h.obj !== s.obj.toLowerCase() ||
    h.ctr !== s.ctr.toLowerCase()
  ) {
    return false;
  }

  if (s.inst === '*') {
    return h.inst !== '' && h.inst.toLowerCase() !== '_total';
  }

  return (s.inst || '').toLowerCase() === h.inst.toLowerCase();
}

// ============================================================
// THRESHOLD / STATUS ENGINE
// ============================================================

function resolveThresholds(chart, ctx) {
  return typeof chart.thresholds === 'function'
    ? chart.thresholds(ctx)
    : chart.thresholds;
}

function levelOf(value, chart, thresholds) {
  if (!Number.isFinite(value)) {
    return 'na';
  }

  const hit = (threshold) =>
    chart.dir === 'low'
      ? value < threshold.v
      : value >= threshold.v;

  if (
    thresholds.some(
      (threshold) =>
        threshold.level === 'crit' && hit(threshold)
    )
  ) {
    return 'crit';
  }

  if (
    thresholds.some(
      (threshold) =>
        threshold.level === 'warn' && hit(threshold)
    )
  ) {
    return 'warn';
  }

  return 'ok';
}

const RANK = {
  na: 0,
  ok: 1,
  warn: 2,
  crit: 3
};

function worstLevel(levels) {
  return levels.reduce(
    (worst, current) =>
      (RANK[current] ?? 0) > (RANK[worst] ?? 0)
        ? current
        : worst,
    'na'
  );
}

// ============================================================
// OVERALL PERFMON STATUS
//
// Preserves existing scoring methodology:
// - Uses each chart's existing level.
// - Overall status = worst chart status.
// - Does not invent a numeric score conversion.
// ============================================================

function summarize(charts) {
  const list = Array.isArray(charts) ? charts : [];

  const overallLevel = worstLevel(
    list.map((chart) => chart.level || 'na')
  );

  const counts = {
    ok: 0,
    warn: 0,
    crit: 0,
    na: 0
  };

  for (const chart of list) {
    const level = chart.level || 'na';

    if (Object.prototype.hasOwnProperty.call(counts, level)) {
      counts[level]++;
    } else {
      counts.na++;
    }
  }

  const label = {
    ok: 'OK',
    warn: 'WARNING',
    crit: 'CRITICAL',
    na: 'NO DATA'
  }[overallLevel];

  return {
    level: overallLevel,
    label,
    counts,
    totalCharts: list.length
  };
}

// ============================================================
// TIME / NUMBER HELPERS
// ============================================================

function fmtTime(raw) {
  const value = String(raw || '');

  const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}:\d{2}:\d{2})/.exec(
    value
  );

  return m
    ? `${m[3]}-${m[1]}-${m[2]} ${m[4]}`
    : value;
}

const round = (value) =>
  Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null;

// ============================================================
// PER-PROCESS I/O
// Top processes by average IO Data Bytes/sec
// ============================================================

const baseName = (instance) =>
  instance.replace(/#\d+$/, '');

const MB = 1048576;

const TOP_SERIES = 8;
const TOP_TABLE = 15;

function buildProcIo(
  chart,
  parsed,
  heads,
  starts,
  size,
  labels,
  thresholds
) {
  const kinds = {
    'io data bytes/sec': 'data',
    'io read bytes/sec': 'read',
    'io write bytes/sec': 'write'
  };

  const cols = {
    data: new Map(),
    read: new Map(),
    write: new Map()
  };

  const shown = new Map();

  heads.forEach((header, index) => {
    if (index === 0 || !header || header.obj !== 'process') {
      return;
    }

    const kind = kinds[header.ctr];
    const instance = header.inst.toLowerCase();

    if (
      !kind ||
      !instance ||
      instance === '_total' ||
      instance === 'idle'
    ) {
      return;
    }

    const name = baseName(header.inst);
    const key = name.toLowerCase();

    if (!shown.has(key)) {
      shown.set(key, name);
    }

    if (!cols[kind].has(key)) {
      cols[kind].set(key, []);
    }

    cols[kind].get(key).push(index);
  });

  const empty = {
    id: chart.id,
    group: chart.group,
    title: chart.title,
    unit: chart.unit,
    dir: chart.dir,
    thresholds,
    src: chart.src,
    labels,
    series: [],
    level: 'na',
    procTable: []
  };

  const keys = [...cols.data.keys()];
  const rowCount = parsed.rows.length;

  if (!keys.length || !rowCount) {
    return empty;
  }

  // Sum same-name process instances at one sample row.
  // Result is converted to MB/s.
  const at = (kind, key, rowIndex) => {
    const indexes = cols[kind].get(key);

    if (!indexes) {
      return NaN;
    }

    let sum = 0;
    let any = false;

    for (const index of indexes) {
      const value = parsed.rows[rowIndex][index];

      if (Number.isFinite(value)) {
        sum += value;
        any = true;
      }
    }

    return any ? sum / MB : NaN;
  };

  // Pass 1: average, maximum, peak sample for every process.
  const stat = keys
    .map((key) => {
      let sum = 0;
      let count = 0;
      let max = -1;
      let peak = -1;

      for (let row = 0; row < rowCount; row++) {
        const value = at('data', key, row);

        if (!Number.isFinite(value)) {
          continue;
        }

        sum += value;
        count++;

        if (value > max) {
          max = value;
          peak = row;
        }
      }

      return {
        key,
        avg: count ? sum / count : NaN,
        max: max < 0 ? NaN : max,
        peak
      };
    })
    .filter((item) => Number.isFinite(item.avg));

  stat.sort((a, b) => b.avg - a.avg);

  const totalAvg = stat.reduce(
    (sum, item) => sum + item.avg,
    0
  );

  // Average read/write I/O for a process.
  const avgOf = (kind, key) => {
    let sum = 0;
    let count = 0;

    for (let row = 0; row < rowCount; row++) {
      const value = at(kind, key, row);

      if (Number.isFinite(value)) {
        sum += value;
        count++;
      }
    }

    return count ? sum / count : NaN;
  };

  // Top process table.
  const procTable = stat
    .slice(0, TOP_TABLE)
    .map((item) => ({
      name: shown.get(item.key),
      avg: round(item.avg),
      max: round(item.max),
      read: round(avgOf('read', item.key)),
      write: round(avgOf('write', item.key)),
      share:
        totalAvg > 0
          ? round((item.avg / totalAvg) * 100)
          : null,
      peakAt:
        item.peak >= 0
          ? fmtTime(parsed.rows[item.peak][0])
          : null
    }));

  // Top process time-series.
  const series = stat
    .slice(0, TOP_SERIES)
    .map((item) => {
      const data = starts.map((start) => {
        let sum = 0;
        let count = 0;

        for (
          let row = start;
          row < Math.min(rowCount, start + size);
          row++
        ) {
          const value = at('data', item.key, row);

          if (Number.isFinite(value)) {
            sum += value;
            count++;
          }
        }

        return count ? round(sum / count) : null;
      });

      let last = NaN;

      for (
        let row = rowCount - 1;
        row >= 0 && !Number.isFinite(last);
        row--
      ) {
        last = at('data', item.key, row);
      }

      return {
        name: shown.get(item.key),
        data,
        last: round(last),
        avg: round(item.avg),
        max: round(item.max),
        level: 'na'
      };
    });

  return {
    ...empty,
    series,
    procTable
  };
}

// ============================================================
// MAIN CHART BUILDER
//
// parsed = {
//   header: [string, ...],
//   rows: [[timestamp, value1, value2, ...], ...]
// }
//
// Existing behavior preserved:
// - Recent window = last 10% of samples, minimum 3 samples.
// - Series status uses recent average.
// - Chart status = worst series status.
// ============================================================

function build(parsed, ctx = {}, maxPoints = 500) {
  if (
    !parsed ||
    !Array.isArray(parsed.header) ||
    !Array.isArray(parsed.rows) ||
    !parsed.rows.length
  ) {
    return [];
  }

  const context = {
    ...ctx,
    cpu: Number(ctx.cpu) || 0
  };

  const heads = parsed.header.map(parseHeader);
  const rowCount = parsed.rows.length;

  const safeMaxPoints = Math.max(
    1,
    Number(maxPoints) || 500
  );

  const size = Math.max(
    1,
    Math.ceil(rowCount / safeMaxPoints)
  );

  const starts = [];

  for (let i = 0; i < rowCount; i += size) {
    starts.push(i);
  }

  const labels = starts.map((index) =>
    fmtTime(parsed.rows[index][0])
  );

  const recentFrom = Math.max(
    0,
    rowCount - Math.max(3, Math.ceil(rowCount * 0.1))
  );

  return CHARTS.map((chart) => {
    const thresholds = resolveThresholds(chart, context);

    if (chart.custom === 'procio') {
      return buildProcIo(
        chart,
        parsed,
        heads,
        starts,
        size,
        labels,
        thresholds
      );
    }

    const outputSeries = [];

    for (const definition of chart.series) {
      for (let col = 1; col < heads.length; col++) {
        if (!matches(heads[col], definition)) {
          continue;
        }

        const convert = definition.scale
          ? (value) => {
              const fn = SCALE[definition.scale];

              return fn
                ? fn(value, context.cpu)
                : value;
            }
          : (value) => value;

        const values = parsed.rows.map((row) => {
          const raw = row[col];

          return Number.isFinite(raw)
            ? convert(raw)
            : NaN;
        });

        // Downsample chart data.
        const data = starts.map((start) => {
          let sum = 0;
          let count = 0;

          for (
            let index = start;
            index < Math.min(rowCount, start + size);
            index++
          ) {
            if (Number.isFinite(values[index])) {
              sum += values[index];
              count++;
            }
          }

          return count ? round(sum / count) : null;
        });

        const good = values.filter(Number.isFinite);

        const recent = values
          .slice(recentFrom)
          .filter(Number.isFinite);

        const avg = good.length
          ? good.reduce((sum, value) => sum + value, 0) / good.length
          : NaN;

        const recentAvg = recent.length
          ? recent.reduce((sum, value) => sum + value, 0) / recent.length
          : NaN;

        const name = definition.label
          ? (
              definition.inst === '*'
                ? `${definition.label} ${heads[col].inst}`
                : definition.label
            )
          : heads[col].inst;

        const max = good.length
          ? good.reduce(
              (maximum, value) => Math.max(maximum, value),
              -Infinity
            )
          : NaN;

        outputSeries.push({
          name,
          data,
          last: round(good.length ? good[good.length - 1] : NaN),
          avg: round(avg),
          max: round(max),
          level: levelOf(recentAvg, chart, thresholds)
        });
      }
    }

    const level = worstLevel(
      outputSeries.map((series) => series.level)
    );

    return {
      id: chart.id,
      group: chart.group,
      title: chart.title,
      unit: chart.unit,
      dir: chart.dir,
      yMin: chart.yMin,
      yMax: chart.yMax,
      thresholds,
      src: chart.src,
      labels,
      series: outputSeries,
      level
    };
  });
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  CHARTS,
  SCALE,
  RANK,
  prefixOf,
  counterPaths,
  parseHeader,
  levelOf,
  worstLevel,
  summarize,
  build
};
