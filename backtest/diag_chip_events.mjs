/**
 * 筹码松动 7A-1 全池事件数诊断。
 *
 * 只读取 5B-1 候选事件分册，输出事件数、状态分布、股票数和年份分布；
 * 不重新计算算法、不写胜率/期望/收益等结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writePrettyJson, MAX_JSON_BYTES } from './chipScreen.mjs';

const SCRIPT_VERSION = 'diag-chip-events-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const OUTPUT_FILE = 'events_count_diagnostics.json';
const STATE_ORDER = ['watch', 'warning', 'confirmed'];

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return args;
}

function printHelp() {
  console.log([
    '用法：node backtest/diag_chip_events.mjs [--out-dir DIR]',
    '',
    '7A-1：读取 candidate_events_* 分册，输出事件数、状态分布、股票数、年份分布诊断。',
  ].join('\n'));
}

function readTable(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.fieldNames) || !Array.isArray(parsed.rows)) {
    throw new Error(`${file} 不是 fieldNames + rows 两段式 JSON`);
  }
  return parsed;
}

function emptyGroup() {
  return {
    rawN: 0,
    stockN: 0,
    dedupStockN: 0,
    byMaxState: { watch: 0, warning: 0, confirmed: 0 },
    openN: 0,
    confirmedAtN: 0,
  };
}

function summarizeRows(rows, stockKey) {
  const group = emptyGroup();
  const stocks = new Set();
  const dedupStocks = new Set();
  const byYearMap = new Map();
  for (const row of rows) {
    const [code, dataset, detectedAt, confirmedAt, maxRawState, , open] = row;
    if (!STATE_ORDER.includes(maxRawState)) {
      throw new Error(`非法 maxRawState=${maxRawState}：${dataset}/${code}@${detectedAt}`);
    }
    const year = detectedAt.slice(0, 4);
    group.rawN += 1;
    group.byMaxState[maxRawState] += 1;
    if (open === true) group.openN += 1;
    if (confirmedAt != null) group.confirmedAtN += 1;
    stocks.add(stockKey(row));
    dedupStocks.add(code);

    const y = byYearMap.get(year) ?? {
      year,
      rawN: 0,
      stockSet: new Set(),
      dedupStockSet: new Set(),
      byMaxState: { watch: 0, warning: 0, confirmed: 0 },
      openN: 0,
      confirmedAtN: 0,
    };
    y.rawN += 1;
    y.byMaxState[maxRawState] += 1;
    if (open === true) y.openN += 1;
    if (confirmedAt != null) y.confirmedAtN += 1;
    y.stockSet.add(stockKey(row));
    y.dedupStockSet.add(code);
    byYearMap.set(year, y);
  }
  group.stockN = stocks.size;
  group.dedupStockN = dedupStocks.size;
  const mutex = group.byMaxState.watch + group.byMaxState.warning + group.byMaxState.confirmed;
  if (mutex !== group.rawN) throw new Error(`互斥计数不一致：${mutex} != ${group.rawN}`);
  const byYear = [...byYearMap.values()].sort((a, b) => a.year.localeCompare(b.year)).map((y) => {
    const yMutex = y.byMaxState.watch + y.byMaxState.warning + y.byMaxState.confirmed;
    if (yMutex !== y.rawN) throw new Error(`${y.year} 互斥计数不一致：${yMutex} != ${y.rawN}`);
    return {
      year: y.year,
      rawN: y.rawN,
      stockN: y.stockSet.size,
      dedupStockN: y.dedupStockSet.size,
      byMaxState: y.byMaxState,
      openN: y.openN,
      confirmedAtN: y.confirmedAtN,
    };
  });
  return { ...group, byYear };
}

function loadEventRows(outDir) {
  const files = fs.readdirSync(outDir)
    .filter((file) => /^candidate_events_.+\.json$/.test(file))
    .sort();
  const rows = [];
  const filesMeta = [];
  for (const file of files) {
    const table = readTable(path.join(outDir, file));
    rows.push(...table.rows);
    filesMeta.push({
      file,
      rows: table.rows.length,
      bytes: fs.statSync(path.join(outDir, file)).size,
      yearRange: table.meta?.yearRange ?? null,
    });
  }
  return { files, filesMeta, rows };
}

function buildDiagnostics(outDir) {
  const { files, filesMeta, rows } = loadEventRows(outDir);
  const byDatasetRows = new Map();
  for (const row of rows) {
    const list = byDatasetRows.get(row[1]) ?? [];
    list.push(row);
    byDatasetRows.set(row[1], list);
  }
  const total = summarizeRows(rows, (row) => `${row[1]}:${row[0]}`);
  const datasets = Object.fromEntries([...byDatasetRows.entries()].sort().map(([dataset, dsRows]) => [
    dataset,
    summarizeRows(dsRows, (row) => row[0]),
  ]));
  const poolSum = Object.values(datasets).reduce((acc, d) => ({
    rawN: acc.rawN + d.rawN,
    stockN: acc.stockN + d.stockN,
    watch: acc.watch + d.byMaxState.watch,
    warning: acc.warning + d.byMaxState.warning,
    confirmed: acc.confirmed + d.byMaxState.confirmed,
  }), { rawN: 0, stockN: 0, watch: 0, warning: 0, confirmed: 0 });
  if (poolSum.rawN !== total.rawN || poolSum.stockN !== total.stockN
    || poolSum.watch !== total.byMaxState.watch || poolSum.warning !== total.byMaxState.warning
    || poolSum.confirmed !== total.byMaxState.confirmed) {
    throw new Error('分池求和与全池合计不一致，禁止落盘');
  }
  return {
    meta: {
      script: 'diag_chip_events.mjs',
      scriptVersion: SCRIPT_VERSION,
      generatedAt: new Date().toISOString(),
      sourceTask: '7A-1',
      description: '筹码松动全池事件数诊断：事件数、状态分布、股票数、年份分布；纯描述性计数，不含胜率/期望/收益结论',
      dataSource: 'candidate_events_* 分册（5B-1 同源事件行，每事件一行、以 detectedAt 只计一次）',
      maxFileSizeBytes: MAX_JSON_BYTES,
      thresholdsChanged: false,
      noVerdict: true,
      files: filesMeta,
    },
    countPolicy: {
      rawN: '事件行数；同一连续事件只计一次',
      stockN: '全池按 dataset+code 跨池双计；池内按 code 去重，与 5C-1 同源',
      dedupStockN: '按 code 跨池真实去重，仅描述性参考；正式去重属 9D',
      byYear: '按 detectedAt 年份归属；不代表收益年份或交易退出年份',
    },
    total,
    datasets,
    results: null,
    verdict: null,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const payload = buildDiagnostics(args.outDir);
  const file = path.join(args.outDir, OUTPUT_FILE);
  const bytes = writePrettyJson(file, payload);
  console.log(`已写出 7A-1 事件数诊断：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  console.log(`全池 rawN=${payload.total.rawN} stockN=${payload.total.stockN} dedupStockN=${payload.total.dedupStockN} watch=${payload.total.byMaxState.watch} warning=${payload.total.byMaxState.warning} confirmed=${payload.total.byMaxState.confirmed}`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { OUTPUT_FILE, buildDiagnostics, parseArgs };
