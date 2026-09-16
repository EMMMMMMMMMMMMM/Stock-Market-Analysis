/**
 * 筹码松动 7A-2 全池未来表现诊断。
 *
 * 读取 5B-1 候选事件分册，复用 chipFwd.computeFwd 计算 5/10/20 日收益与最大回撤，
 * 按数据池/年份分册落盘事件级明细，并输出汇总索引；不写配对对照、不做有效性裁定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, writeCompactTable, writePrettyJson } from './chipScreen.mjs';
import { computeFwd } from './chipFwd.mjs';

const SCRIPT_VERSION = 'diag-chip-fwd-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const SUMMARY_FILE = 'events_future_performance.json';
const HORIZONS = [5, 10, 20];

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

function printHelp() {
  console.log([
    '用法：node backtest/diag_chip_fwd.mjs [--out-dir DIR]',
    '',
    '7A-2：输出事件级 5/10/20 日收益与最大回撤分册，以及汇总索引。',
  ].join('\n'));
}

function readTable(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.fieldNames) || !Array.isArray(parsed.rows)) {
    throw new Error(`${file} 不是 fieldNames + rows 两段式 JSON`);
  }
  return parsed;
}

function loadEventRows(outDir) {
  const files = fs.readdirSync(outDir).filter((file) => /^candidate_events_.+\.json$/.test(file)).sort();
  const rows = [];
  for (const file of files) rows.push(...readTable(path.join(outDir, file)).rows);
  return rows;
}

function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function statsFor(rows) {
  const byHorizon = {};
  for (const h of HORIZONS) {
    const retKey = `fwdRet${h}`;
    const ddKey = `fwdDd${h}`;
    const vals = rows.filter((r) => r[retKey] != null && r[ddKey] != null);
    const rets = vals.map((r) => r[retKey]).sort((a, b) => a - b);
    const dds = vals.map((r) => r[ddKey]).sort((a, b) => a - b);
    byHorizon[h] = vals.length === 0
      ? { n: 0, meanRet: null, medianRet: null, downRate: null, meanDd: null, medianDd: null, worstDd: null }
      : {
          n: vals.length,
          meanRet: rets.reduce((a, v) => a + v, 0) / vals.length,
          medianRet: median(rets),
          downRate: rets.filter((v) => v < 0).length / vals.length,
          meanDd: dds.reduce((a, v) => a + v, 0) / vals.length,
          medianDd: median(dds),
          worstDd: dds[0],
        };
  }
  return byHorizon;
}

function toDetailRows(fwdRows) {
  return fwdRows.map((r) => ({
    code: r.code,
    dataset: r.dataset,
    detectedAt: r.detectedAt,
    maxRawState: r.maxRawState,
    hit5: r.ret[5] != null,
    hit10: r.ret[10] != null,
    hit20: r.ret[20] != null,
    fwdRet5: r.ret[5],
    fwdRet10: r.ret[10],
    fwdRet20: r.ret[20],
    fwdDd5: r.dd[5],
    fwdDd10: r.dd[10],
    fwdDd20: r.dd[20],
  }));
}

function compactRows(rows) {
  return rows.map((r) => [
    r.code, r.dataset, r.detectedAt, r.maxRawState,
    r.hit5, r.hit10, r.hit20,
    r.fwdRet5, r.fwdRet10, r.fwdRet20,
    r.fwdDd5, r.fwdDd10, r.fwdDd20,
  ]);
}

function tablePayload(meta, rows) {
  return {
    meta,
    fieldNames: [
      'code', 'dataset', 'detectedAt', 'maxRawState',
      'hit5', 'hit10', 'hit20',
      'fwdRet5', 'fwdRet10', 'fwdRet20',
      'fwdDd5', 'fwdDd10', 'fwdDd20',
    ],
    rows: compactRows(rows),
  };
}

function canFit(meta, rows) {
  return Buffer.byteLength(`${JSON.stringify(tablePayload(meta, rows))}\n`) <= MAX_JSON_BYTES;
}

function writeDatasetFiles(outDir, dataset, rows, metaBase) {
  const files = [];
  const writeOne = (file, partRows, extraMeta = {}) => {
    const bytes = writeCompactTable(path.join(outDir, file), tablePayload({ ...metaBase, ...extraMeta, rowCount: partRows.length }, partRows));
    files.push({ file, dataset, rowCount: partRows.length, bytes, yearRange: extraMeta.yearRange ?? null });
  };
  const wholeMeta = { dataset };
  if (canFit({ ...metaBase, ...wholeMeta, rowCount: rows.length }, rows)) {
    writeOne(`events_future_${dataset}.json`, rows, wholeMeta);
    return files;
  }
  const byYear = new Map();
  for (const row of rows) {
    const y = row.detectedAt.slice(0, 4);
    const list = byYear.get(y) ?? [];
    list.push(row);
    byYear.set(y, list);
  }
  let chunk = [];
  let years = [];
  const flush = () => {
    const range = [years[0], years[years.length - 1]];
    const suffix = range[0] === range[1] ? `_${range[0]}` : `_${range[0]}-${range[1]}`;
    writeOne(`events_future_${dataset}${suffix}.json`, chunk, { dataset, yearRange: range });
    chunk = [];
    years = [];
  };
  for (const year of [...byYear.keys()].sort()) {
    const merged = chunk.concat(byYear.get(year));
    if (chunk.length && !canFit({ ...metaBase, dataset, yearRange: [years[0], year], rowCount: merged.length }, merged)) flush();
    chunk = chunk.concat(byYear.get(year));
    years.push(year);
  }
  if (chunk.length) flush();
  return files;
}

function buildDiagnostics(outDir) {
  const eventRows = loadEventRows(outDir);
  const fwdRows = toDetailRows(computeFwd(eventRows));
  const byDataset = new Map();
  for (const row of fwdRows) {
    const list = byDataset.get(row.dataset) ?? [];
    list.push(row);
    byDataset.set(row.dataset, list);
  }
  const metaBase = {
    script: 'diag_chip_fwd.mjs',
    scriptVersion: SCRIPT_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTask: '7A-2',
    description: '筹码松动事件级未来表现诊断分册：5/10/20 日收益与最大回撤；纯描述性画像，不含配对对照或有效性裁定',
    dataSource: 'candidate_events_* 分册 + chipFwd.computeFwd（复用 5C-3 冻结口径）',
    thresholdsChanged: false,
    noVerdict: true,
    maxFileSizeBytes: MAX_JSON_BYTES,
  };
  const files = [];
  for (const [dataset, rows] of [...byDataset.entries()].sort()) {
    files.push(...writeDatasetFiles(outDir, dataset, rows, metaBase));
  }
  const datasets = Object.fromEntries([...byDataset.entries()].sort().map(([dataset, rows]) => [
    dataset,
    { rawN: rows.length, byHorizon: statsFor(rows) },
  ]));
  const total = { rawN: fwdRows.length, byHorizon: statsFor(fwdRows) };
  const summary = {
    meta: {
      ...metaBase,
      description: '筹码松动 7A-2 全池未来表现诊断索引：事件级分册清单 + 全池/分池 5/10/20 日收益与最大回撤描述统计',
      generatedAt: new Date().toISOString(),
    },
    statPolicy: {
      fwdRet: 'fwdRet[h] = close[t+h]/close[t]-1，t=detectedAt 序列 index；窗口不足为 null',
      fwdDd: 'fwdDd[h] = min(low[t+1..t+h])/close[t]-1；窗口不足为 null',
      downRate: 'fwdRet[h] < 0 的事件占比，描述性统计，非交易胜率',
      pairedControl: '配对对照日与配对差异属 7A-3，本文件只输出无条件未来表现画像',
    },
    files,
    total,
    datasets,
    results: null,
    verdict: null,
  };
  return summary;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const payload = buildDiagnostics(args.outDir);
  const file = path.join(args.outDir, SUMMARY_FILE);
  const bytes = writePrettyJson(file, payload);
  console.log(`已写出 7A-2 未来表现诊断索引：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  console.log(`事件级分册 ${payload.files.length} 个；全池 rawN=${payload.total.rawN} hit20=${payload.total.byHorizon[20].n} meanRet20=${payload.total.byHorizon[20].meanRet.toFixed(6)} worstDd20=${payload.total.byHorizon[20].worstDd.toFixed(6)}`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { SUMMARY_FILE, buildDiagnostics, parseArgs };
