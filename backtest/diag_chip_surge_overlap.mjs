/**
 * 筹码松动 7B-1 巨量滞涨同日重叠率诊断。
 *
 * 逐事件取 detectedAt 当日前缀，复用前端 topSignal 的量能因子口径判断
 * “巨量滞涨”是否同日命中；只输出同源重叠画像，不做有效性裁定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, loadBarsFor, writeCompactTable, writePrettyJson } from './chipScreen.mjs';

const SCRIPT_VERSION = 'diag-chip-surge-overlap-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const SUMMARY_FILE = 'events_surge_overlap.json';
const DETAIL_PREFIX = 'events_surge_overlap_hits';
const TOP_FILE = path.resolve('app/src/core/top_scoring.ts');
const SURGE_LABEL = '巨量滞涨';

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
    '用法：node --import ./scripts/register-ts.mjs backtest/diag_chip_surge_overlap.mjs [--out-dir DIR]',
    '',
    '7B-1：输出筹码松动事件与既有登顶评分量能因子“巨量滞涨”的同日重叠率。',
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

async function loadTopSignal() {
  const mod = await import(pathToFileURL(TOP_FILE).href);
  if (typeof mod.topSignal !== 'function') throw new Error('top_scoring.ts 未导出 topSignal');
  return mod.topSignal;
}

function dayMetrics(bars, t) {
  if (t < 24) return { avgVol20: null, volumeRatio20: null, chgPct: null, bearish: null };
  const win = bars.slice(t - 19, t + 1);
  const avgVol20 = win.reduce((a, b) => a + b.volume, 0) / 20;
  const last = bars[t];
  const prev = bars[t - 1];
  return {
    avgVol20,
    volumeRatio20: avgVol20 > 0 ? last.volume / avgVol20 : null,
    chgPct: prev.close > 0 ? (last.close - prev.close) / prev.close : null,
    bearish: last.close < last.open,
  };
}

function emptyGroup() {
  return {
    rawN: 0,
    overlapN: 0,
    overlapRate: null,
    byMaxState: {
      watch: { rawN: 0, overlapN: 0, overlapRate: null },
      warning: { rawN: 0, overlapN: 0, overlapRate: null },
      confirmed: { rawN: 0, overlapN: 0, overlapRate: null },
    },
  };
}

function finalizeGroup(group) {
  group.overlapRate = group.rawN === 0 ? null : group.overlapN / group.rawN;
  for (const st of Object.keys(group.byMaxState)) {
    const sub = group.byMaxState[st];
    sub.overlapRate = sub.rawN === 0 ? null : sub.overlapN / sub.rawN;
  }
  return group;
}

function summarize(rows, hitKeys) {
  const total = emptyGroup();
  const datasets = new Map();
  const years = new Map();
  const bump = (group, row, hit) => {
    const state = row[4];
    group.rawN += 1;
    group.byMaxState[state].rawN += 1;
    if (hit) {
      group.overlapN += 1;
      group.byMaxState[state].overlapN += 1;
    }
  };
  for (const row of rows) {
    const [code, dataset, detectedAt] = row;
    const hit = hitKeys.has(`${dataset}:${code}:${detectedAt}`);
    bump(total, row, hit);
    const ds = datasets.get(dataset) ?? emptyGroup();
    bump(ds, row, hit);
    datasets.set(dataset, ds);
    const year = detectedAt.slice(0, 4);
    const y = years.get(year) ?? emptyGroup();
    bump(y, row, hit);
    years.set(year, y);
  }
  return {
    total: finalizeGroup(total),
    datasets: Object.fromEntries([...datasets.entries()].sort().map(([k, v]) => [k, finalizeGroup(v)])),
    byYear: Object.fromEntries([...years.entries()].sort().map(([k, v]) => [k, finalizeGroup(v)])),
  };
}

function compactRows(rows) {
  return rows.map((r) => [
    r.code, r.dataset, r.detectedAt, r.maxRawState, r.volumeScore, r.volumeDetail,
    r.volumeRatio20, r.chgPct, r.bearish,
  ]);
}

function tablePayload(meta, rows) {
  return {
    meta,
    fieldNames: [
      'code', 'dataset', 'detectedAt', 'maxRawState', 'volumeScore', 'volumeDetail',
      'volumeRatio20', 'chgPct', 'bearish',
    ],
    rows: compactRows(rows),
  };
}

function canFit(meta, rows) {
  return Buffer.byteLength(`${JSON.stringify(tablePayload(meta, rows))}\n`) <= MAX_JSON_BYTES;
}

function writeHitFiles(outDir, rows, metaBase) {
  const files = [];
  const writeOne = (file, partRows, extraMeta = {}) => {
    const bytes = writeCompactTable(path.join(outDir, file), tablePayload({ ...metaBase, ...extraMeta, rowCount: partRows.length }, partRows));
    files.push({ file, rowCount: partRows.length, bytes, dataset: extraMeta.dataset ?? null, yearRange: extraMeta.yearRange ?? null });
  };
  const byDataset = new Map();
  for (const row of rows) {
    const list = byDataset.get(row.dataset) ?? [];
    list.push(row);
    byDataset.set(row.dataset, list);
  }
  for (const [dataset, dsRows] of [...byDataset.entries()].sort()) {
    if (canFit({ ...metaBase, dataset, rowCount: dsRows.length }, dsRows)) {
      writeOne(`${DETAIL_PREFIX}_${dataset}.json`, dsRows, { dataset });
      continue;
    }
    const byYear = new Map();
    for (const row of dsRows) {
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
      writeOne(`${DETAIL_PREFIX}_${dataset}${suffix}.json`, chunk, { dataset, yearRange: range });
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
  }
  return files;
}

async function buildDiagnostics(outDir) {
  const topSignal = await loadTopSignal();
  const eventRows = loadEventRows(outDir);
  const byStock = new Map();
  for (const row of eventRows) {
    const key = `${row[1]}:${row[0]}`;
    const list = byStock.get(key) ?? [];
    list.push(row);
    byStock.set(key, list);
  }
  const hits = [];
  const hitKeys = new Set();
  for (const [key, rows] of byStock.entries()) {
    const [dataset, code] = key.split(':');
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（须查明）`);
    const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
    for (const row of rows) {
      const t = idxOf.get(row[2]);
      if (t == null) throw new Error(`事件 detectedAt=${row[2]} 不在 ${dataset}/${code} 日 K 序列中（须查明）`);
      const prefix = loaded.bars.slice(0, t + 1);
      const signal = topSignal(prefix, [], [], []);
      const volume = signal.factors.find((f) => f.key === 'volume');
      const hit = volume?.detail?.includes(SURGE_LABEL) ?? false;
      if (!hit) continue;
      const m = dayMetrics(loaded.bars, t);
      const detail = {
        code, dataset, detectedAt: row[2], maxRawState: row[4],
        volumeScore: volume.score,
        volumeDetail: volume.detail,
        volumeRatio20: m.volumeRatio20,
        chgPct: m.chgPct,
        bearish: m.bearish,
      };
      hits.push(detail);
      hitKeys.add(`${dataset}:${code}:${row[2]}`);
    }
  }
  const metaBase = {
    script: 'diag_chip_surge_overlap.mjs',
    scriptVersion: SCRIPT_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTask: '7B-1',
    description: '筹码松动事件与既有登顶评分量能因子“巨量滞涨”的同日重叠明细；只做同源重叠画像',
    dataSource: 'candidate_events_* 分册 + app/src/core/top_scoring.ts::topSignal 量能因子',
    overlapWindow: 'same-day',
    thresholdsChanged: false,
    noVerdict: true,
    maxFileSizeBytes: MAX_JSON_BYTES,
  };
  const files = writeHitFiles(outDir, hits, metaBase);
  const summary = summarize(eventRows, hitKeys);
  return {
    meta: {
      ...metaBase,
      description: '筹码松动 7B-1 巨量滞涨同日重叠率诊断索引：全池/分池/年份/状态分布 + 命中明细分册',
      generatedAt: new Date().toISOString(),
    },
    overlapPolicy: {
      definition: '同日重叠：筹码事件 detectedAt 当日前缀调用 topSignal，量能因子 detail 包含“巨量滞涨”',
      sourceFormula: 'top_scoring.ts 既有口径：末根量 > 最近20根均量 2 倍，且涨幅 < 1% 或收阴；本脚本复用 topSignal，不重写前端评分因子',
      nonOverlap: '未同日命中不代表无量价同源，只表示未命中既有“巨量滞涨”标签；背离/形态属 7B-2，登顶评分相关性属 7B-3',
    },
    files,
    ...summary,
    results: null,
    verdict: null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const payload = await buildDiagnostics(args.outDir);
  const file = path.join(args.outDir, SUMMARY_FILE);
  const bytes = writePrettyJson(file, payload);
  console.log(`已写出 7B-1 巨量滞涨重叠率：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  console.log(`全池 rawN=${payload.total.rawN} overlapN=${payload.total.overlapN} overlapRate=${(payload.total.overlapRate * 100).toFixed(2)}%，命中分册 ${payload.files.length} 个`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { SUMMARY_FILE, buildDiagnostics, parseArgs };
