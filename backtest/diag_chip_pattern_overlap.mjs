/**
 * 筹码松动 7B-2 量价背离/顶部形态同日重叠率诊断。
 *
 * 逐事件取 detectedAt 当日前缀，直接复用前端 divergence.ts / patterns.ts。
 * 主口径：量价背离 date 同日，或顶部形态 detectedAt/confirmedAt 同日。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, loadBarsFor, writeCompactTable, writePrettyJson } from './chipScreen.mjs';

const SCRIPT_VERSION = 'diag-chip-pattern-overlap-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const SUMMARY_FILE = 'events_pattern_overlap.json';
const DETAIL_PREFIX = 'events_pattern_overlap_hits';
const DIVERGENCE_FILE = path.resolve('app/src/core/divergence.ts');
const PATTERNS_FILE = path.resolve('app/src/core/patterns.ts');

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
    '用法：node --import ./scripts/register-ts.mjs backtest/diag_chip_pattern_overlap.mjs [--out-dir DIR]',
    '',
    '7B-2：输出筹码松动事件与量价背离、顶部形态的同日重叠率。',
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

async function loadCoreFns() {
  const div = await import(pathToFileURL(DIVERGENCE_FILE).href);
  const pat = await import(pathToFileURL(PATTERNS_FILE).href);
  if (typeof div.topDivergences !== 'function') throw new Error('divergence.ts 未导出 topDivergences');
  if (typeof pat.detectTopPatterns !== 'function') throw new Error('patterns.ts 未导出 detectTopPatterns');
  return { topDivergences: div.topDivergences, detectTopPatterns: pat.detectTopPatterns };
}

function emptyGroup() {
  return {
    rawN: 0,
    volumeDivergenceN: 0,
    patternActionN: 0,
    eitherN: 0,
    volumeDivergenceRate: null,
    patternActionRate: null,
    eitherRate: null,
    byMaxState: {
      watch: { rawN: 0, volumeDivergenceN: 0, patternActionN: 0, eitherN: 0, volumeDivergenceRate: null, patternActionRate: null, eitherRate: null },
      warning: { rawN: 0, volumeDivergenceN: 0, patternActionN: 0, eitherN: 0, volumeDivergenceRate: null, patternActionRate: null, eitherRate: null },
      confirmed: { rawN: 0, volumeDivergenceN: 0, patternActionN: 0, eitherN: 0, volumeDivergenceRate: null, patternActionRate: null, eitherRate: null },
    },
  };
}

function finalizeBucket(bucket) {
  bucket.volumeDivergenceRate = bucket.rawN === 0 ? null : bucket.volumeDivergenceN / bucket.rawN;
  bucket.patternActionRate = bucket.rawN === 0 ? null : bucket.patternActionN / bucket.rawN;
  bucket.eitherRate = bucket.rawN === 0 ? null : bucket.eitherN / bucket.rawN;
  return bucket;
}

function finalizeGroup(group) {
  finalizeBucket(group);
  for (const st of Object.keys(group.byMaxState)) finalizeBucket(group.byMaxState[st]);
  return group;
}

function summarize(rows, hitMap) {
  const total = emptyGroup();
  const datasets = new Map();
  const years = new Map();
  const bump = (group, row, hit) => {
    const state = row[4];
    group.rawN += 1;
    group.byMaxState[state].rawN += 1;
    if (hit.volumeDivergence) {
      group.volumeDivergenceN += 1;
      group.byMaxState[state].volumeDivergenceN += 1;
    }
    if (hit.patternAction) {
      group.patternActionN += 1;
      group.byMaxState[state].patternActionN += 1;
    }
    if (hit.either) {
      group.eitherN += 1;
      group.byMaxState[state].eitherN += 1;
    }
  };
  for (const row of rows) {
    const [code, dataset, detectedAt] = row;
    const hit = hitMap.get(`${dataset}:${code}:${detectedAt}`) ?? { volumeDivergence: false, patternAction: false, either: false };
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
    r.code, r.dataset, r.detectedAt, r.maxRawState,
    r.volumeDivergence, r.patternAction, r.anyDivergence,
    r.divergenceKinds, r.patternTypes, r.patternStatuses,
    r.volumeDivergenceStrengthMax, r.patternStrengthMax,
  ]);
}

function tablePayload(meta, rows) {
  return {
    meta,
    fieldNames: [
      'code', 'dataset', 'detectedAt', 'maxRawState',
      'volumeDivergence', 'patternAction', 'anyDivergence',
      'divergenceKinds', 'patternTypes', 'patternStatuses',
      'volumeDivergenceStrengthMax', 'patternStrengthMax',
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

function maxStrength(list) {
  return list.length ? Math.max(...list.map((x) => x.strength ?? 0)) : null;
}

async function buildDiagnostics(outDir) {
  const { topDivergences, detectTopPatterns } = await loadCoreFns();
  const eventRows = loadEventRows(outDir);
  const byStock = new Map();
  for (const row of eventRows) {
    const key = `${row[1]}:${row[0]}`;
    const list = byStock.get(key) ?? [];
    list.push(row);
    byStock.set(key, list);
  }
  const hitDetails = [];
  const hitMap = new Map();
  for (const [key, rows] of byStock.entries()) {
    const [dataset, code] = key.split(':');
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（须查明）`);
    const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
    for (const row of rows) {
      const t = idxOf.get(row[2]);
      if (t == null) throw new Error(`事件 detectedAt=${row[2]} 不在 ${dataset}/${code} 日 K 序列中（须查明）`);
      const prefix = loaded.bars.slice(0, t + 1);
      const divs = topDivergences(prefix);
      const pats = detectTopPatterns(prefix);
      const sameDayDivs = divs.filter((d) => d.date === row[2]);
      const volumeDivs = sameDayDivs.filter((d) => d.kind === 'volume');
      const patternActions = pats.filter((p) => p.detectedAt === row[2] || p.confirmedAt === row[2]);
      const detail = {
        code, dataset, detectedAt: row[2], maxRawState: row[4],
        volumeDivergence: volumeDivs.length > 0,
        patternAction: patternActions.length > 0,
        anyDivergence: sameDayDivs.length > 0,
        divergenceKinds: sameDayDivs.map((d) => `${d.kind}:${d.status}`).join('|') || null,
        patternTypes: patternActions.map((p) => p.type).join('|') || null,
        patternStatuses: patternActions.map((p) => p.status).join('|') || null,
        volumeDivergenceStrengthMax: maxStrength(volumeDivs),
        patternStrengthMax: maxStrength(patternActions),
      };
      const hit = {
        volumeDivergence: detail.volumeDivergence,
        patternAction: detail.patternAction,
        either: detail.volumeDivergence || detail.patternAction,
      };
      hitMap.set(`${dataset}:${code}:${row[2]}`, hit);
      if (hit.either || detail.anyDivergence) hitDetails.push(detail);
    }
  }
  const metaBase = {
    script: 'diag_chip_pattern_overlap.mjs',
    scriptVersion: SCRIPT_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTask: '7B-2',
    description: '筹码松动事件与量价背离/顶部形态的同日重叠明细；直接复用前端 divergence.ts 与 patterns.ts',
    dataSource: 'candidate_events_* 分册 + app/src/core/divergence.ts::topDivergences + app/src/core/patterns.ts::detectTopPatterns',
    overlapWindow: 'same-day',
    thresholdsChanged: false,
    noVerdict: true,
    maxFileSizeBytes: MAX_JSON_BYTES,
  };
  const files = writeHitFiles(outDir, hitDetails, metaBase);
  const summary = summarize(eventRows, hitMap);
  return {
    meta: {
      ...metaBase,
      description: '筹码松动 7B-2 量价背离/顶部形态同日重叠率诊断索引：全池/分池/年份/状态分布 + 命中明细分册',
      generatedAt: new Date().toISOString(),
    },
    overlapPolicy: {
      volumeDivergence: '量价背离同日：topDivergences(事件日前缀) 中 kind=volume 且 date=detectedAt',
      patternAction: '顶部形态同日：detectTopPatterns(事件日前缀) 中 detectedAt=detectedAt 或 confirmedAt=detectedAt；pivotDate 同日不单独计入主口径，避免把早已可见的结构再次算作同日动作',
      anyDivergenceDetail: '明细额外保留 MACD/RSI/量价任一背离同日命中，主重叠率只使用量价背离',
      nonOverlap: '未同日命中不代表无形态/背离历史同源；本项只度量同日标签重叠，登顶评分整体相关性属 7B-3',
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
  console.log(`已写出 7B-2 背离/形态重叠率：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  console.log(`全池 rawN=${payload.total.rawN} volumeDivergenceN=${payload.total.volumeDivergenceN} patternActionN=${payload.total.patternActionN} eitherN=${payload.total.eitherN} eitherRate=${(payload.total.eitherRate * 100).toFixed(2)}%，命中分册 ${payload.files.length} 个`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { SUMMARY_FILE, buildDiagnostics, parseArgs };
