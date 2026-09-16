/**
 * 筹码松动 7A-3 全池对照日诊断。
 *
 * 按上篇 §8.3 冻结定义匹配预注册对照日：
 * 同股、同自然年、同沪深300周线 MA40 状态、同 position120 十分位、rawState=none，
 * 且排除任一事件前后 20 个交易日；取日历距离最近者，并列取更早日期。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, ensureCore, loadBarsFor, writeCompactTable, writePrettyJson } from './chipScreen.mjs';
import { readCsv, toWeekly } from './portfolio/signals.mjs';

const SCRIPT_VERSION = 'diag-chip-controls-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const SUMMARY_FILE = 'events_control_diagnostics.json';
const HORIZONS = [5, 10, 20];
const RAW_NONE = 0;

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
    '用法：node --import ./scripts/register-ts.mjs backtest/diag_chip_controls.mjs [--out-dir DIR]',
    '',
    '7A-3：匹配预注册对照日，输出匹配率与 5/10/20 日配对差异。',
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

function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function loadMa40Gate() {
  const dir = path.resolve('backtest/data15tr');
  const idxFile = fs.readdirSync(dir).find((f) => /^idx_000300_.*_日K_总回报\.csv$/.test(f));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件，无法匹配 MA40 状态');
  const weekly = toWeekly(readCsv(idxFile));
  const ma40 = sma(weekly.map((b) => b.close), 40);
  return {
    idxFile,
    stateAt(date) {
      const i = weekly.findIndex((b) => b.date > date);
      const j = (i < 0 ? weekly.length : i) - 1;
      return j >= 0 && ma40[j] != null && weekly[j].close > ma40[j] ? 'above' : 'notAbove';
    },
  };
}

function fwdForIndex(bars, t) {
  const ret = {};
  const dd = {};
  const base = bars[t].close;
  for (const h of HORIZONS) {
    if (t + h <= bars.length - 1) {
      ret[h] = bars[t + h].close / base - 1;
      let minLow = Infinity;
      for (let k = t + 1; k <= t + h; k++) if (bars[k].low < minLow) minLow = bars[k].low;
      dd[h] = minLow / base - 1;
    } else {
      ret[h] = null;
      dd[h] = null;
    }
  }
  return { ret, dd };
}

function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function diffStats(rows, pred = () => true) {
  const byHorizon = {};
  for (const h of HORIZONS) {
    const rowsH = rows.filter((r) => pred(r) && r[`pairedRet${h}`] != null && r[`pairedDd${h}`] != null);
    const retDiff = rowsH.map((r) => r[`pairedRet${h}`]).sort((a, b) => a - b);
    const ddDiff = rowsH.map((r) => r[`pairedDd${h}`]).sort((a, b) => a - b);
    const eventRet = rowsH.map((r) => r[`eventRet${h}`]);
    const controlRet = rowsH.map((r) => r[`controlRet${h}`]);
    const eventDd = rowsH.map((r) => r[`eventDd${h}`]);
    const controlDd = rowsH.map((r) => r[`controlDd${h}`]);
    const mean = (vals) => vals.reduce((a, v) => a + v, 0) / vals.length;
    byHorizon[h] = rowsH.length === 0
      ? {
          n: 0, eventMeanRet: null, controlMeanRet: null, meanRetDiff: null, medianRetDiff: null, eventLowerRetShare: null,
          eventMeanDd: null, controlMeanDd: null, meanDdDiff: null, medianDdDiff: null, eventDeeperDdShare: null,
        }
      : {
          n: rowsH.length,
          eventMeanRet: mean(eventRet),
          controlMeanRet: mean(controlRet),
          meanRetDiff: mean(retDiff),
          medianRetDiff: median(retDiff),
          eventLowerRetShare: retDiff.filter((v) => v < 0).length / rowsH.length,
          eventMeanDd: mean(eventDd),
          controlMeanDd: mean(controlDd),
          meanDdDiff: mean(ddDiff),
          medianDdDiff: median(ddDiff),
          eventDeeperDdShare: ddDiff.filter((v) => v < 0).length / rowsH.length,
        };
  }
  return byHorizon;
}

function nearestEventIdx(sorted, idx) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < idx) lo = mid + 1;
    else hi = mid;
  }
  const left = lo > 0 ? Math.abs(idx - sorted[lo - 1]) : Infinity;
  const right = lo < sorted.length ? Math.abs(sorted[lo] - idx) : Infinity;
  return Math.min(left, right);
}

function calendarDistance(a, b) {
  return Math.abs(Date.parse(a) - Date.parse(b));
}

function buildStockContext(core, gate, dataset, code, eventRows) {
  const loaded = loadBarsFor(dataset, code);
  if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（须查明）`);
  const replay = core.buildChipLooseningEvents(loaded.bars, 'TR');
  const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
  const eventIdxs = eventRows.map((r) => idxOf.get(r[2])).sort((a, b) => a - b);
  if (eventIdxs.some((v) => v == null)) throw new Error(`${dataset}/${code} 存在 detectedAt 不在日 K 序列`);
  const candidates = new Map();
  for (let i = 119; i < loaded.bars.length; i++) {
    if (replay.rawLevel[i] !== RAW_NONE || replay.decile[i] === 255) continue;
    if (nearestEventIdx(eventIdxs, i) <= 20) continue;
    const date = loaded.bars[i].date;
    const key = `${date.slice(0, 4)}|${gate.stateAt(date)}|${replay.decile[i]}`;
    const list = candidates.get(key) ?? [];
    list.push(i);
    candidates.set(key, list);
  }
  return { ...loaded, replay, idxOf, candidates };
}

function matchControl(ctx, gate, eventRow) {
  const [, , detectedAt] = eventRow;
  const t = ctx.idxOf.get(detectedAt);
  const decile = ctx.replay.decile[t];
  const key = `${detectedAt.slice(0, 4)}|${gate.stateAt(detectedAt)}|${decile}`;
  const list = ctx.candidates.get(key) ?? [];
  if (!list.length) return { t, controlIdx: null, key, decile, marketState: gate.stateAt(detectedAt) };
  let best = null;
  for (const c of list) {
    const date = ctx.bars[c].date;
    const dist = calendarDistance(date, detectedAt);
    if (!best || dist < best.dist || (dist === best.dist && date < best.date)) {
      best = { idx: c, date, dist };
    }
  }
  return { t, controlIdx: best.idx, key, decile, marketState: gate.stateAt(detectedAt) };
}

function detailRow(dataset, code, eventRow, ctx, matched) {
  const [, , detectedAt, , maxRawState] = eventRow;
  if (matched.controlIdx == null) {
    return { code, dataset, detectedAt, maxRawState, matched: false, marketState: matched.marketState, decile: matched.decile };
  }
  const eventFwd = fwdForIndex(ctx.bars, matched.t);
  const controlFwd = fwdForIndex(ctx.bars, matched.controlIdx);
  const row = {
    code, dataset, detectedAt, maxRawState, matched: true,
    controlAt: ctx.bars[matched.controlIdx].date,
    marketState: matched.marketState,
    decile: matched.decile,
    distanceBars: Math.abs(matched.controlIdx - matched.t),
    distanceDays: Math.round(calendarDistance(ctx.bars[matched.controlIdx].date, detectedAt) / 86400000),
  };
  for (const h of HORIZONS) {
    row[`eventRet${h}`] = eventFwd.ret[h];
    row[`controlRet${h}`] = controlFwd.ret[h];
    row[`pairedRet${h}`] = eventFwd.ret[h] == null || controlFwd.ret[h] == null ? null : eventFwd.ret[h] - controlFwd.ret[h];
    row[`eventDd${h}`] = eventFwd.dd[h];
    row[`controlDd${h}`] = controlFwd.dd[h];
    row[`pairedDd${h}`] = eventFwd.dd[h] == null || controlFwd.dd[h] == null ? null : eventFwd.dd[h] - controlFwd.dd[h];
  }
  return row;
}

function compactRows(rows) {
  return rows.map((r) => [
    r.code, r.dataset, r.detectedAt, r.controlAt, r.maxRawState, r.marketState, r.decile, r.distanceBars, r.distanceDays,
    r.eventRet5, r.controlRet5, r.pairedRet5, r.eventDd5, r.controlDd5, r.pairedDd5,
    r.eventRet10, r.controlRet10, r.pairedRet10, r.eventDd10, r.controlDd10, r.pairedDd10,
    r.eventRet20, r.controlRet20, r.pairedRet20, r.eventDd20, r.controlDd20, r.pairedDd20,
  ]);
}

function tablePayload(meta, rows) {
  return {
    meta,
    fieldNames: [
      'code', 'dataset', 'detectedAt', 'controlAt', 'maxRawState', 'marketState', 'decile', 'distanceBars', 'distanceDays',
      'eventRet5', 'controlRet5', 'pairedRet5', 'eventDd5', 'controlDd5', 'pairedDd5',
      'eventRet10', 'controlRet10', 'pairedRet10', 'eventDd10', 'controlDd10', 'pairedDd10',
      'eventRet20', 'controlRet20', 'pairedRet20', 'eventDd20', 'controlDd20', 'pairedDd20',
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
  if (canFit({ ...metaBase, dataset, rowCount: rows.length }, rows)) {
    writeOne(`events_control_${dataset}.json`, rows, { dataset });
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
    writeOne(`events_control_${dataset}${suffix}.json`, chunk, { dataset, yearRange: range });
    chunk = [];
    years = [];
  };
  for (const year of [...byYear.keys()].sort()) {
    const yearRows = byYear.get(year);
    const merged = chunk.concat(yearRows);
    if (chunk.length && !canFit({ ...metaBase, dataset, yearRange: [years[0], year], rowCount: merged.length }, merged)) flush();
    chunk = chunk.concat(yearRows);
    years.push(year);
  }
  if (chunk.length) flush();
  return files;
}

function summarize(rawRows, matchedRows, pred = () => true) {
  const rawN = rawRows.filter(pred).length;
  const matched = matchedRows.filter(pred);
  const pairedNByHorizon = Object.fromEntries(HORIZONS.map((h) => [
    h,
    matched.filter((r) => r[`pairedRet${h}`] != null && r[`pairedDd${h}`] != null).length,
  ]));
  return {
    rawN,
    matchedN: matched.length,
    unmatchedN: rawN - matched.length,
    matchRate: rawN === 0 ? null : matched.length / rawN,
    pairedNByHorizon,
    byHorizon: diffStats(matched),
  };
}

async function buildDiagnostics(outDir) {
  const eventRows = loadEventRows(outDir);
  const core = await ensureCore();
  const gate = loadMa40Gate();
  const byStock = new Map();
  for (const row of eventRows) {
    const key = `${row[1]}:${row[0]}`;
    const list = byStock.get(key) ?? [];
    list.push(row);
    byStock.set(key, list);
  }
  const allDetails = [];
  for (const [key, rows] of byStock.entries()) {
    const [dataset, code] = key.split(':');
    const ctx = buildStockContext(core, gate, dataset, code, rows);
    for (const row of rows) {
      const matched = matchControl(ctx, gate, row);
      const detail = detailRow(dataset, code, row, ctx, matched);
      if (detail.matched) allDetails.push(detail);
    }
  }
  const byDatasetRows = new Map();
  for (const row of eventRows) {
    const list = byDatasetRows.get(row[1]) ?? [];
    list.push(row);
    byDatasetRows.set(row[1], list);
  }
  const byDatasetMatched = new Map();
  for (const row of allDetails) {
    const list = byDatasetMatched.get(row.dataset) ?? [];
    list.push(row);
    byDatasetMatched.set(row.dataset, list);
  }
  const metaBase = {
    script: 'diag_chip_controls.mjs',
    scriptVersion: SCRIPT_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTask: '7A-3',
    description: '筹码松动预注册对照日配对明细：同股/同年/同沪深300 MA40 状态/同 position120 十分位/rawState=none，排除任一事件前后20交易日',
    dataSource: 'candidate_events_* 分册 + 前端 buildChipLooseningEvents 重放 rawLevel/decile + 沪深300总回报指数周线 MA40 状态',
    ma40IndexFile: gate.idxFile,
    thresholdsChanged: false,
    noVerdict: true,
    maxFileSizeBytes: MAX_JSON_BYTES,
  };
  const files = [];
  for (const [dataset, rows] of [...byDatasetMatched.entries()].sort()) {
    files.push(...writeDatasetFiles(outDir, dataset, rows, metaBase));
  }
  const total = summarize(eventRows, allDetails);
  const datasets = Object.fromEntries([...byDatasetRows.entries()].sort().map(([dataset, rawRows]) => [
    dataset,
    summarize(rawRows, byDatasetMatched.get(dataset) ?? []),
  ]));
  const byMaxState = Object.fromEntries(['watch', 'warning', 'confirmed'].map((state) => [
    state,
    summarize(eventRows, allDetails, (r) => r[4] === state || r.maxRawState === state),
  ]));
  return {
    meta: {
      ...metaBase,
      description: '筹码松动 7A-3 全池对照日诊断索引：预注册对照日匹配率与 5/10/20 日配对差异统计',
      generatedAt: new Date().toISOString(),
    },
    matchPolicy: {
      stock: '同一 dataset+code 内匹配；跨池重复股票不互相借用对照，正式跨池去重属 9D',
      year: 'detectedAt 与 controlAt 同自然年',
      marketState: '同一沪深300总回报指数周线 MA40 状态：above / notAbove；周线聚合复用 backtest/portfolio/signals.mjs::toWeekly 口径',
      decile: '同一 buildChipLooseningEvents().decile，即 position120 十分位 0~9；255 不可计算日不参与',
      rawState: 'controlAt 当日 rawLevel=none；事件日 rawState 非 none，不参与控制候选',
      exclusion: '排除该 dataset+code 任一事件 detectedIdx 前后 20 个交易日（含边界）',
      selection: '合格候选取日历距离 detectedAt 最近者；距离并列取更早日期',
      unmatched: '找不到对照的事件只进入无条件画像，不进入本文件配对差异统计',
    },
    statPolicy: {
      pairedRet: 'pairedRet[h] = eventFwdRet[h] - controlFwdRet[h]',
      pairedDd: 'pairedDd[h] = eventFwdDd[h] - controlFwdDd[h]；更负代表事件窗口回撤更深',
      pairedN: '事件与对照双方均有完整 h 日窗口才进入该窗口配对差异统计',
      noVerdict: '本文件只输出匹配率与配对差异描述统计，不做有效性裁定；三段方向与簇区间属 7C/7E',
    },
    files,
    total,
    datasets,
    byMaxState,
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
  console.log(`已写出 7A-3 对照日诊断索引：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  console.log(`配对分册 ${payload.files.length} 个；全池 rawN=${payload.total.rawN} matchedN=${payload.total.matchedN} matchRate=${(payload.total.matchRate * 100).toFixed(2)}% paired20=${payload.total.pairedNByHorizon[20]} meanRetDiff20=${payload.total.byHorizon[20].meanRetDiff.toFixed(6)} meanDdDiff20=${payload.total.byHorizon[20].meanDdDiff.toFixed(6)}`);
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { SUMMARY_FILE, buildDiagnostics, parseArgs };
