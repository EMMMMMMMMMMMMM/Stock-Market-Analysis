/**
 * 筹码松动 7C-1 三段方向诊断。
 *
 * 从 7A-2（events_future_* 事件级未来表现）与 7A-3（events_control_* 预注册
 * 对照配对明细）落盘分册读取逐事件数据，按 chipSplits.mjs 冻结三段边界
 * （development/validation/recentEvaluation）分解：
 * - 各段无条件画像（5/10/20 日收益与最大回撤七指标，5C-3 口径）；
 * - 各段配对差异（相对预注册对照日的 pairedRet/pairedDd，7A-3 口径）；
 * - 预注册端点（h20 meanRetDiff / meanDdDiff）的三段符号与一致性事实。
 * 只输出描述统计与方向事实，不做有效性裁定（属 7E）；
 * 簇区间与 effectiveN 属 7C-3，本脚本不涉及。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, writePrettyJson } from './chipScreen.mjs';
import { SPLIT, SPLIT_NAMES, splitOf } from './chipSplits.mjs';

const SCRIPT_VERSION = 'diag-chip-split-direction-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const OUT_FILE = 'events_split_direction.json';
const SPLITS_REF_FILE = 'events_split_counts.json';
const HORIZONS = [5, 10, 20];
const MUTEX_STATES = ['watch', 'warning', 'confirmed'];
const LAYERS = ['all', 'watch', 'warning', 'confirmed', 'warningConfirmed'];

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
    '用法：node backtest/diag_chip_split_direction.mjs [--out-dir DIR]',
    '',
    '7C-1：按冻结三段边界分解无条件画像与配对差异，输出预注册端点三段方向事实。',
  ].join('\n'));
}

function readTable(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.fieldNames) || !Array.isArray(parsed.rows)) {
    throw new Error(`${file} 不是 fieldNames + rows 两段式 JSON`);
  }
  return parsed;
}

function readSplitTables(outDir, pattern, exclude = []) {
  const files = fs.readdirSync(outDir).filter((f) => pattern.test(f) && !exclude.includes(f)).sort();
  if (files.length === 0) throw new Error(`未找到匹配 ${pattern} 的分册`);
  const rows = [];
  for (const f of files) rows.push(...readTable(path.join(outDir, f)).rows);
  return rows;
}

/** 事件级未来表现行 -> 统一内部行（无条件画像数据源） */
function loadFutureRows(outDir) {
  const rows = readSplitTables(outDir, /^events_future_.+\.json$/, ['events_future_performance.json']);
  const fn = ['code', 'dataset', 'detectedAt', 'maxRawState', 'hit5', 'hit10', 'hit20',
    'fwdRet5', 'fwdRet10', 'fwdRet20', 'fwdDd5', 'fwdDd10', 'fwdDd20'];
  return rows.map((r) => {
    if (r.length !== fn.length) throw new Error(`events_future 行字段数异常（${r.length}）`);
    const o = {};
    fn.forEach((k, i) => { o[k] = r[i]; });
    return o;
  });
}

/** 预注册对照配对行 -> 统一内部行（配对差异数据源；字段序按分册 fieldNames 动态解析） */
function loadControlRows(outDir) {
  const files = fs.readdirSync(outDir)
    .filter((f) => /^events_control_.+\.json$/.test(f) && f !== 'events_control_diagnostics.json')
    .sort();
  if (files.length === 0) throw new Error('未找到 events_control_* 分册');
  const rows = [];
  let fieldNames = null;
  for (const f of files) {
    const table = readTable(path.join(outDir, f));
    if (fieldNames === null) fieldNames = table.fieldNames;
    if (JSON.stringify(table.fieldNames) !== JSON.stringify(fieldNames)) {
      throw new Error(`events_control 分册字段不一致：${f}`);
    }
    rows.push(...table.rows);
  }
  const required = ['code', 'dataset', 'detectedAt', 'controlAt', 'maxRawState'];
  const fields = ['eventRet', 'controlRet', 'pairedRet', 'eventDd', 'controlDd', 'pairedDd'];
  for (const h of HORIZONS) for (const f of fields) required.push(`${f}${h}`);
  for (const k of required) {
    if (!fieldNames.includes(k)) throw new Error(`events_control 分册缺字段 ${k}`);
  }
  const idx = Object.fromEntries(required.map((k) => [k, fieldNames.indexOf(k)]));
  return rows.map((r) => {
    const o = {};
    for (const k of required) o[k] = r[idx[k]];
    return o;
  });
}

function loadEventRows(outDir) {
  return readSplitTables(outDir, /^candidate_events_.+\.json$/);
}

function meanOf(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function medianOf(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 无条件画像七指标（5C-3 冻结口径：不足窗口已排除） */
function unconditionalStats(rows, h) {
  const hitKey = `hit${h}`;
  const retKey = `fwdRet${h}`;
  const ddKey = `fwdDd${h}`;
  const valid = rows.filter((r) => r[hitKey] === true && r[retKey] != null && r[ddKey] != null);
  const n = valid.length;
  if (n === 0) {
    return { n: 0, meanRet: null, medianRet: null, downRate: null, meanDd: null, medianDd: null, worstDd: null };
  }
  const rets = valid.map((r) => r[retKey]).sort((a, b) => a - b);
  const dds = valid.map((r) => r[ddKey]).sort((a, b) => a - b);
  return {
    n,
    meanRet: meanOf(rets),
    medianRet: medianOf(rets),
    downRate: valid.filter((r) => r[retKey] < 0).length / n,
    meanDd: meanOf(dds),
    medianDd: medianOf(dds),
    worstDd: dds[0],
  };
}

/** 配对差异统计（7A-3 冻结口径：双方窗口完整才入组） */
function pairedStats(rows, h) {
  const retKey = `pairedRet${h}`;
  const ddKey = `pairedDd${h}`;
  const eRet = `eventRet${h}`;
  const cRet = `controlRet${h}`;
  const eDd = `eventDd${h}`;
  const cDd = `controlDd${h}`;
  const valid = rows.filter((r) => r[retKey] != null && r[ddKey] != null
    && r[eRet] != null && r[cRet] != null && r[eDd] != null && r[cDd] != null);
  const n = valid.length;
  if (n === 0) {
    return {
      n: 0, pairedMeanRet: null, pairedMedianRet: null, pairedMeanDd: null, pairedMedianDd: null,
      eventMeanRet: null, controlMeanRet: null, meanRetDiff: null,
      eventMeanDd: null, controlMeanDd: null, meanDdDiff: null,
      eventLowerRetShare: null, eventDeeperDdShare: null,
    };
  }
  const rets = valid.map((r) => r[retKey]).sort((a, b) => a - b);
  const dds = valid.map((r) => r[ddKey]).sort((a, b) => a - b);
  return {
    n,
    pairedMeanRet: meanOf(rets),
    pairedMedianRet: medianOf(rets),
    pairedMeanDd: meanOf(dds),
    pairedMedianDd: medianOf(dds),
    eventMeanRet: meanOf(valid.map((r) => r[eRet])),
    controlMeanRet: meanOf(valid.map((r) => r[cRet])),
    meanRetDiff: meanOf(rets),
    eventMeanDd: meanOf(valid.map((r) => r[eDd])),
    controlMeanDd: meanOf(valid.map((r) => r[cDd])),
    meanDdDiff: meanOf(dds),
    eventLowerRetShare: valid.filter((r) => r[retKey] < 0).length / n,
    eventDeeperDdShare: valid.filter((r) => r[ddKey] < 0).length / n,
  };
}

function layerOf(row) {
  return row.maxRawState;
}

/** 单组（全池或一池）分段统计：段 × 层 × {unconditional, paired} */
function segmentStats(futureRows, controlRows) {
  const segRows = new Map();
  for (const name of SPLIT_NAMES) segRows.set(name, { future: [], control: [] });
  segRows.set('outOfRange', { future: [], control: [] });
  const segOfControl = new Map();
  for (const r of futureRows) {
    const seg = splitOf(r.detectedAt) ?? 'outOfRange';
    segRows.get(seg).future.push(r);
  }
  for (const r of controlRows) {
    const seg = splitOf(r.detectedAt) ?? 'outOfRange';
    segRows.get(seg).control.push(r);
    segOfControl.set(r, seg);
  }
  const result = {};
  for (const seg of [...SPLIT_NAMES, 'outOfRange']) {
    const { future, control } = segRows.get(seg);
    const layers = {
      all: { future, control },
      watch: { future: future.filter((r) => layerOf(r) === 'watch'), control: control.filter((r) => layerOf(r) === 'watch') },
      warning: { future: future.filter((r) => layerOf(r) === 'warning'), control: control.filter((r) => layerOf(r) === 'warning') },
      confirmed: { future: future.filter((r) => layerOf(r) === 'confirmed'), control: control.filter((r) => layerOf(r) === 'confirmed') },
      warningConfirmed: {
        future: future.filter((r) => layerOf(r) === 'warning' || layerOf(r) === 'confirmed'),
        control: control.filter((r) => layerOf(r) === 'warning' || layerOf(r) === 'confirmed'),
      },
    };
    const segOut = { rawN: future.length, pairedMatchedN: control.length };
    for (const layer of LAYERS) {
      const { future: f, control: c } = layers[layer];
      segOut[layer] = {
        rawN: f.length,
        matchedN: c.length,
        unconditional: Object.fromEntries(HORIZONS.map((h) => [h, unconditionalStats(f, h)])),
        paired: Object.fromEntries(HORIZONS.map((h) => [h, pairedStats(c, h)])),
      };
    }
    result[seg] = segOut;
  }
  return result;
}

const signOf = (v) => (v == null ? null : v > 0 ? 1 : v < 0 ? -1 : 0);

/** 预注册端点三段方向事实：h20 meanRetDiff / meanDdDiff 符号与一致性（描述性，非裁定） */
function directionCheck(groupStats) {
  const check = {};
  for (const layer of LAYERS) {
    const perSegment = {};
    for (const seg of SPLIT_NAMES) {
      const p = groupStats[seg][layer].paired['20'];
      perSegment[seg] = {
        n: p.n,
        meanRetDiff: p.meanRetDiff,
        retSign: signOf(p.meanRetDiff),
        meanDdDiff: p.meanDdDiff,
        ddSign: signOf(p.meanDdDiff),
      };
    }
    const retSigns = SPLIT_NAMES.map((s) => perSegment[s].retSign);
    const ddSigns = SPLIT_NAMES.map((s) => perSegment[s].ddSign);
    const allSame = (signs) => signs.every((s) => s != null && s !== 0) && signs.every((s) => s === signs[0]);
    const aligned = (signs) => signs.every((s) => s === -1);
    check[layer] = {
      endpointHorizon: 20,
      perSegment,
      retSignsConsistent: allSame(retSigns),
      ddSignsConsistent: allSame(ddSigns),
      retAlignedWithHypothesis: aligned(retSigns),
      ddAlignedWithHypothesis: aligned(ddSigns),
      note: '假设方向=事件相对对照收益更低（meanRetDiff<0）且回撤更深（meanDdDiff<0）；本块只登记符号事实与三段一致性，是否通过前置闸门属 7E 裁定',
    };
  }
  return check;
}

/** 与 5D-1 events_split_counts.json 分段计数逐位互检（锚点防漂移） */
function crossCheckSplitCounts(totalStats, splitsRef) {
  const problems = [];
  for (const seg of SPLIT_NAMES) {
    const got = totalStats[seg];
    const ref = splitsRef.total.splits[seg];
    if (got.rawN !== ref.rawN) problems.push(`${seg}.rawN ${got.rawN} != ${ref.rawN}`);
    if (got.all.rawN !== ref.rawN) problems.push(`${seg}.all.rawN ${got.all.rawN} != ${ref.rawN}`);
    for (const s of MUTEX_STATES) {
      if (got[s].rawN !== ref.byMaxState[s]) {
        problems.push(`${seg}.${s}.rawN ${got[s].rawN} != ${ref.byMaxState[s]}`);
      }
    }
  }
  const gotOor = totalStats.outOfRange.rawN;
  if (gotOor !== splitsRef.total.outOfRange.rawN) {
    problems.push(`outOfRange.rawN ${gotOor} != ${splitsRef.total.outOfRange.rawN}`);
  }
  if (problems.length) throw new Error(`与 5D-1 分段计数不一致，禁止落盘：${problems.join('；')}`);
}

function buildDiagnostics(outDir) {
  const eventRows = loadEventRows(outDir);
  const futureRows = loadFutureRows(outDir);
  const controlRows = loadControlRows(outDir);
  if (futureRows.length !== eventRows.length) {
    throw new Error(`events_future 行数 ${futureRows.length} != 事件数 ${eventRows.length}，禁止落盘`);
  }
  const splitsRef = JSON.parse(fs.readFileSync(path.join(outDir, SPLITS_REF_FILE), 'utf8'));

  const byDatasetFuture = new Map();
  const byDatasetControl = new Map();
  for (const r of futureRows) {
    const list = byDatasetFuture.get(r.dataset) ?? [];
    list.push(r);
    byDatasetFuture.set(r.dataset, list);
  }
  for (const r of controlRows) {
    const list = byDatasetControl.get(r.dataset) ?? [];
    list.push(r);
    byDatasetControl.set(r.dataset, list);
  }
  const totalStats = segmentStats(futureRows, controlRows);
  crossCheckSplitCounts(totalStats, splitsRef);
  const datasets = {};
  for (const dataset of [...byDatasetFuture.keys()].sort()) {
    datasets[dataset] = segmentStats(byDatasetFuture.get(dataset), byDatasetControl.get(dataset) ?? []);
  }
  // 分池求和与全池合计互检（每段每层 rawN/matchedN）
  for (const seg of [...SPLIT_NAMES, 'outOfRange']) {
    for (const layer of LAYERS) {
      const sumRaw = Object.values(datasets).reduce((a, d) => a + d[seg][layer].rawN, 0);
      const sumMatched = Object.values(datasets).reduce((a, d) => a + d[seg][layer].matchedN, 0);
      if (sumRaw !== totalStats[seg][layer].rawN) {
        throw new Error(`分池 ${seg}/${layer} rawN 求和 ${sumRaw} != 全池 ${totalStats[seg][layer].rawN}，禁止落盘`);
      }
      if (sumMatched !== totalStats[seg][layer].matchedN) {
        throw new Error(`分池 ${seg}/${layer} matchedN 求和 ${sumMatched} != 全池 ${totalStats[seg][layer].matchedN}，禁止落盘`);
      }
    }
  }
  return {
    meta: {
      script: 'diag_chip_split_direction.mjs',
      scriptVersion: SCRIPT_VERSION,
      generatedAt: new Date().toISOString(),
      sourceTask: '7C-1',
      description: '筹码松动 7C-1 三段方向诊断：development/validation/recentEvaluation 分段无条件画像与配对差异 + 预注册端点三段方向事实',
      dataSource: 'events_future_* 分册（7A-2 逐事件未来表现）+ events_control_* 分册（7A-3 预注册对照配对明细）+ events_split_counts.json（5D-1 分段计数锚点互检）',
      priceMode: 'TR',
      thresholdsChanged: false,
      noVerdict: true,
      maxFileSizeBytes: MAX_JSON_BYTES,
    },
    splitPolicy: {
      frozenBoundaries: `development=${SPLIT.development.join('..')} / validation=${SPLIT.validation.join('..')} / recentEvaluation=${SPLIT.recentEvaluation.join('..')}（复用中证500已冻结日期，上篇 §8.1，不因本次结果重新划界；第三段不得称 sealed holdout）`,
      assignKey: '按事件 detectedAt 闭区间归属（chipSplits.mjs::splitOf 复用，与 5D-1 同一实现）；outOfRange 事件只从三段统计排除、保留事件总体身份',
    },
    statPolicy: {
      unconditional: '无条件画像七指标（n/meanRet/medianRet/downRate/meanDd/medianDd/worstDd，5C-3 冻结口径；hit{h}=false 或收益回撤为 null 的不足窗口排除）',
      paired: '配对差异（7A-3 冻结口径：pairedRet=eventRet-controlRet、pairedDd=eventDd-controlDd；双方窗口完整才入组；matchedN 为该段该层有对照的事件数）',
      layers: 'all=全部事件 / watch / warning / confirmed 按 maxRawState 互斥分档 / warningConfirmed=warning+confirmed 合并（上篇 §8.2 前置闸门条件组）',
      directionCheck: '预注册端点=h20 配对 meanRetDiff 与 meanDdDiff；假设方向=事件收益更低（<0）且回撤更深（<0）；输出三段符号与符号一致性事实，不做有效性裁定',
      deferred: '股票×年份簇区间与 effectiveN 属 7C-3；同源重叠排除后的复检属 7E 闸门核对；本文件不含胜率/期望/PF 类结论性判断',
    },
    crossCheck: `与 5D-1 ${SPLITS_REF_FILE} 分段 rawN/byMaxState/outOfRange 逐位互检 + 分池求和与全池合计逐位互检（全部运行时断言，不满足抛错禁止落盘）`,
    total: totalStats,
    directionCheck: { total: directionCheck(totalStats), datasets: Object.fromEntries(Object.keys(datasets).map((k) => [k, directionCheck(datasets[k])])) },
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
  const file = path.join(args.outDir, OUT_FILE);
  const bytes = writePrettyJson(file, payload);
  console.log(`已写出 7C-1 三段方向诊断：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  for (const layer of ['all', 'warningConfirmed']) {
    const c = payload.directionCheck.total[layer];
    console.log(`[${layer}] h20 meanRetDiff 三段：` + SPLIT_NAMES.map((s) => `${s}=${c.perSegment[s].meanRetDiff?.toFixed(4)}`).join(' ')
      + ` 一致=${c.retSignsConsistent} 符合假设方向=${c.retAlignedWithHypothesis}`);
    console.log(`[${layer}] h20 meanDdDiff  三段：` + SPLIT_NAMES.map((s) => `${s}=${c.perSegment[s].meanDdDiff?.toFixed(4)}`).join(' ')
      + ` 一致=${c.ddSignsConsistent} 符合假设方向=${c.ddAlignedWithHypothesis}`);
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();

export { OUT_FILE, buildDiagnostics, parseArgs };
