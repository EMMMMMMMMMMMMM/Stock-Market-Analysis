/**
 * 筹码松动 7C-3 簇区间运行诊断。
 *
 * 兑现 5D-4 effective_n_plan.json 的 callMatrix（21 位置）：从 7A-3 对照配对明细
 * 取「warning/confirmed 合并事件且事件与对照均有完整未来20日窗口」的配对行，
 * 复用 chipEffectiveN.mjs::estimatePrimaryPair（内部直调 csi500Research.mjs
 * 权威 twoWayClusterMean，reps=1000/seed=500 冻结，零复制）逐组估计：
 * - 全池 total、四数据池、by_sector 标签逐组展开、三段全池、三段×四数据池；
 * - 每组两端点（pairedRet20/pairedDd20）保留 meanDifference/differenceCi95/
 *   adverseRate/adverseRateCi95/effectiveN，分组 effectiveN 取两端点较小值；
 * - effectiveN 分级表述按上篇 §8.2 表（<30 仅案例等），样本不足只写不足不补参数；
 * - validation/recentEvaluation 两端点簇 95% 区间是否排除零登记为 gateFacts
 *   事实字段（上篇 §8.0 条 3 的机读输入），不写闸门裁定（属 7E-2）；
 * - ENSO 事件簇属 9C-4（eventId 未取样），只保留阻塞登记不冒充独立功效。
 * 锚点互检：配对行总数与 7A-3 diagnostics matchedN/byMaxState pairedNByHorizon
 * 逐位互检，不一致抛错禁止落盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safeReadJson, writePrettyJson, MAX_JSON_BYTES } from './chipScreen.mjs';
import { splitOf, SPLIT_NAMES } from './chipSplits.mjs';
import { buildSectorMaps, sectorOf } from './chipSectors.mjs';
import {
  EFFECTIVE_N_FILE, CLUSTER_CONFIG, EFFECTIVE_N_ENDPOINTS, estimatePrimaryPair,
} from './chipEffectiveN.mjs';

const SCRIPT_VERSION = 'diag-chip-cluster-ci-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const OUT_FILE = 'effective_n_cluster_ci.json';
const CONTROL_DIAG_FILE = 'events_control_diagnostics.json';
const SECTOR_DATASETS = ['csi500Pit', 'techSector', 'bankSector', 'retailSector'];
const ALL_DATASETS = [...SECTOR_DATASETS, 'mainAnchor49'];
// 上篇 §8.2 分级表（机读键 -> 文字表述）。
const GRADE_TABLE = Object.freeze([
  { max: 30, key: 'caseOnly', label: '仅案例，不评价板块有效性' },
  { max: 100, key: 'exploratory', label: '探索画像' },
  { max: 300, key: 'directionScreen', label: '方向初筛' },
  { max: 780, key: 'largerEffectsOnly', label: '仅能筛查较大效应，不能声称验证约10pp差异' },
  { max: Infinity, key: 'basePower', label: '具备约10pp胜率差的基础功效，仍须稳健性检查' },
]);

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
    '用法：node backtest/diag_chip_cluster_ci.mjs [--out-dir DIR]',
    '',
    '7C-3：按 5D-4 callMatrix 逐组运行股票×年份双向 Bayesian 簇重采样，落盘两端点区间与 effectiveN。',
  ].join('\n'));
}

function readTable(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.fieldNames) || !Array.isArray(parsed.rows)) {
    throw new Error(`${file} 不是 fieldNames + rows 两段式 JSON`);
  }
  return parsed;
}

/**
 * 读全部 events_control_* 分册 → 配对行对象（仅保留估计必需字段）。
 * 过滤（5D-4 冻结 sampleFilter）：maxRawState in {'warning','confirmed'}
 * 且 pairedRet20/pairedDd20 均为有限数（事件与对照均有完整未来20日窗口）。
 */
function loadPairedRows(outDir) {
  const files = fs.readdirSync(outDir)
    .filter((f) => /^events_control_.+\.json$/.test(f) && f !== CONTROL_DIAG_FILE)
    .sort();
  if (files.length === 0) throw new Error('未找到 events_control_* 分册（先运行 7A-3）');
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
  const required = ['code', 'dataset', 'detectedAt', 'maxRawState', 'pairedRet20', 'pairedDd20'];
  for (const k of required) {
    if (!fieldNames.includes(k)) throw new Error(`events_control 分册缺字段 ${k}`);
  }
  const idx = Object.fromEntries(required.map((k) => [k, fieldNames.indexOf(k)]));
  const all = rows.map((r) => Object.fromEntries(required.map((k) => [k, r[idx[k]]])));
  const kept = all.filter((r) => (r.maxRawState === 'warning' || r.maxRawState === 'confirmed')
    && Number.isFinite(r.pairedRet20) && Number.isFinite(r.pairedDd20));
  return { all, kept };
}

// 估计行（对齐 5D-4 inputContract）：retDiff20/ddDiff20 为 7A-3 pairedRet20/pairedDd20 改名。
function toEstimateRow(r, maps) {
  return {
    code: r.code,
    asOf: r.detectedAt,
    dataset: r.dataset,
    sector: sectorOf(maps, r.dataset, r.code),
    split: splitOf(r.detectedAt),
    retDiff20: r.pairedRet20,
    ddDiff20: r.pairedDd20,
  };
}

function gradeOf(effectiveN) {
  const g = GRADE_TABLE.find((x) => effectiveN < x.max);
  return g ? g.key : null;
}

/** 单组估计：n=0 只写不足（不调簇重采样，0 不是有效样本数）；剥 method/口径串到 meta。 */
function estimateGroup(rows) {
  if (rows.length === 0) {
    return { n: 0, effectiveN: null, grade: 'insufficient-sample', note: '无配对样本，只写不足不补参数' };
  }
  const pair = estimatePrimaryPair(rows);
  const compact = (e) => ({
    meanDifference: e.meanDifference,
    differenceCi95: e.differenceCi95,
    adverseRate: e.adverseRate,
    adverseRateCi95: e.adverseRateCi95,
    effectiveN: e.effectiveN,
  });
  return {
    n: rows.length,
    stockN: pair.byEndpoint.pairedRet20.stockN,
    yearN: pair.byEndpoint.pairedRet20.yearN,
    byEndpoint: Object.fromEntries(
      EFFECTIVE_N_ENDPOINTS.map((e) => [e.id, compact(pair.byEndpoint[e.id])]),
    ),
    effectiveN: pair.effectiveN,
    grade: gradeOf(pair.effectiveN),
  };
}

// 锚点互检：配对行总数与 7A-3 diagnostics 逐位一致，不一致抛错。
function anchorCheck(allRows, keptRows, diag) {
  if (allRows.length !== diag.total.matchedN) {
    throw new Error(`配对明细行数 ${allRows.length} != diagnostics total.matchedN ${diag.total.matchedN}`);
  }
  const expectKept = (diag.byMaxState.warning.pairedNByHorizon?.['20'] ?? -1)
    + (diag.byMaxState.confirmed.pairedNByHorizon?.['20'] ?? -2);
  if (keptRows.length !== expectKept) {
    throw new Error(`warningConfirmed h20 完整配对行 ${keptRows.length} != diagnostics byMaxState paired20 之和 ${expectKept}`);
  }
  const byDataset = {};
  for (const r of allRows) byDataset[r.dataset] = (byDataset[r.dataset] ?? 0) + 1;
  for (const ds of ALL_DATASETS) {
    const expect = diag.datasets[ds]?.matchedN ?? 0;
    if (byDataset[ds] !== expect) {
      throw new Error(`${ds} 配对明细 ${byDataset[ds]} != diagnostics matchedN ${expect}`);
    }
  }
  return { byDataset };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); return; }
  const plan = safeReadJson(path.join(args.outDir, EFFECTIVE_N_FILE));
  if (plan.__error || plan.state !== 'blocked-awaiting-paired-controls') {
    throw new Error(`5D-4 骨架 ${EFFECTIVE_N_FILE} 缺失或状态异常（${plan.__error ?? plan.state}）`);
  }
  if (plan.callable !== true || !Array.isArray(plan.callMatrix) || plan.callMatrix.length !== 21) {
    throw new Error('5D-4 callMatrix 形态异常，禁止运行');
  }
  const diag = safeReadJson(path.join(args.outDir, CONTROL_DIAG_FILE));
  if (diag.__error) throw new Error(`7A-3 诊断 ${CONTROL_DIAG_FILE} 缺失`);

  const { all, kept } = loadPairedRows(args.outDir);
  const { byDataset } = anchorCheck(all, kept, diag);
  const maps = buildSectorMaps();
  const rows = kept.map((r) => toEstimateRow(r, maps));

  // 越界配对行（splitOf=null）不进三段组，登记计数（5D-1 口径：outOfRange 只排除不抛错）。
  const outOfRangePairedN = rows.filter((r) => r.split === null).length;
  const inRange = rows.filter((r) => r.split !== null);

  // ① total；② 四数据池（mainAnchor49 只进 total/splits，不进 datasets 板块位）。
  const results = { total: estimateGroup(rows), datasets: {} };
  for (const ds of SECTOR_DATASETS) results.datasets[ds] = estimateGroup(rows.filter((r) => r.dataset === ds));

  // ③ sector 逐标签展开（四池 sectorOf 标签；缺失标签单列 unmapped，顺序按 rawN 降序）。
  const sectors = {};
  for (const ds of SECTOR_DATASETS) {
    const buckets = new Map();
    for (const r of rows.filter((x) => x.dataset === ds)) {
      const key = r.sector ?? 'unmapped';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    const ordered = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
    for (const [label, group] of ordered) sectors[`${ds}:${label}`] = estimateGroup(group);
  }
  results.sectors = sectors;

  // ④ 三段全池；⑤ 三段×四数据池。
  results.splits = {};
  results.splitsByDataset = {};
  for (const sp of SPLIT_NAMES) {
    const spRows = inRange.filter((r) => r.split === sp);
    results.splits[sp] = estimateGroup(spRows);
    results.splitsByDataset[sp] = {};
    for (const ds of SECTOR_DATASETS) {
      results.splitsByDataset[sp][ds] = estimateGroup(spRows.filter((r) => r.dataset === ds));
    }
  }

  // gateFacts：validation/recentEvaluation 两端点簇区间排除零事实（登记不裁定，7E-2 输入）。
  const gateFacts = {};
  for (const sp of ['validation', 'recentEvaluation']) {
    const g = results.splits[sp];
    gateFacts[sp] = {
      n: g.n,
      byEndpoint: Object.fromEntries(EFFECTIVE_N_ENDPOINTS.map((e) => {
        const est = g.byEndpoint?.[e.id];
        if (!est) return [e.id, null];
        const [lo, hi] = est.differenceCi95;
        return [e.id, {
          meanDifference: est.meanDifference,
          differenceCi95: est.differenceCi95,
          ciExcludesZero: lo != null && hi != null && (lo > 0 || hi < 0),
          direction: est.meanDifference == null ? null : Math.sign(est.meanDifference),
        }];
      })),
      note: '只登记两端点区间排除零与方向事实；「至少一个端点排除零且另一端点不反向」整体判定属 7E-2',
    };
  }

  const bySplit = {};
  for (const sp of [...SPLIT_NAMES, 'outOfRange']) {
    bySplit[sp] = sp === 'outOfRange' ? outOfRangePairedN : inRange.filter((r) => r.split === sp).length;
  }
  const sectorGroupN = Object.keys(sectors).length;
  const payload = {
    meta: {
      description: '筹码松动簇区间运行（7C-3）：兑现 5D-4 callMatrix，股票×年份双向 Bayesian 簇重采样逐组估计两端点区间与 effectiveN；样本不足只写不足不补参数',
      scriptVersion: SCRIPT_VERSION,
      generatedAt: new Date().toISOString(),
      planSource: { file: EFFECTIVE_N_FILE, state: plan.state, scriptVersion: plan.meta.scriptVersion },
      implementation: 'chipEffectiveN.mjs::estimatePrimaryPair → csi500Research.mjs::twoWayClusterMean（直接 import，零复制）',
      clusterConfig: CLUSTER_CONFIG,
      endpoints: EFFECTIVE_N_ENDPOINTS,
      method: '股票×年份双向Bayesian簇重采样，1000次，seed=500（固定种子可复现）',
      effectiveNBasis: '差值<0 的二元不利方向率及其 95% 区间半宽折算；连续差值只用于方向与区间，不套用二项方差；分组 effectiveN 取两端点较小值，不择优报告',
      sampleFilter: "maxRawState in {'warning','confirmed'} 且 pairedRet20/pairedDd20 均为有限数（事件与对照均有完整未来20日窗口）；同一事件只以 detectedAt/asOf 计一次",
      sampleSource: '7A-3 events_control_* 配对明细分册（fieldNames+rows 两段式，分册动态解析）',
      groupingPolicy: '5D-4 callMatrix 21 位置：total、四数据池（mainAnchor49 只进 total/splits）、by_sector 标签逐组展开（csi500Pit=一级行业/techSector=科技子行业/bankSector=银行四层/retailSector=零售四子行业，缺失单列 unmapped，组序按 n 降序）、三段全池、三段×四数据池；三段边界复用 chipSplits.mjs 冻结口径',
      gradeTable: GRADE_TABLE,
      gradePolicy: 'effectiveN 分级表述按上篇 §8.2 表；n=0 组 grade=insufficient-sample 且 effectiveN=null，不调用簇重采样不补参数',
      gateFactPolicy: 'validation/recentEvaluation 两端点 ciExcludesZero/direction 为事实字段（上篇 §8.0 条 3 机读输入）；整体闸门判定属 7E-2，本文件不写',
      ensoPolicy: 'ENSO 事件簇须 9C-4 取样 eventId 后另做事件簇重采样，本运行只用股票×年份，不冒充独立事件功效',
      anchorPolicy: '配对明细总行数=7A-3 diagnostics total.matchedN、warningConfirmed h20 行数=byMaxState pairedNByHorizon[20] 之和、各池行数=datasets[].matchedN，逐位互检不一致抛错',
      noVerdict: true,
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    state: 'cluster-ci-computed',
    runTask: '7C-3',
    sampleCounts: {
      matchedRowN: all.length,
      pairedRowN: kept.length,
      byDataset: Object.fromEntries(ALL_DATASETS.map((ds) => [ds, byDataset[ds] ?? 0])),
      bySplit,
    },
    callMatrixN: plan.callMatrix.length,
    sectorGroupN,
    results,
    gateFacts,
    enso: { state: 'blocked-awaiting-9c-4', note: 'ENSO eventId 切片未取样，事件簇重采样待 9C-4，不计算伪值' },
  };
  const outFile = path.join(args.outDir, OUT_FILE);
  const bytes = writePrettyJson(outFile, payload);

  console.log(`已写出 7C-3 簇区间运行：${path.relative(process.cwd(), outFile)}（${bytes} bytes）`);
  const t = results.total;
  console.log(`total：n=${t.n} stockN=${t.stockN} yearN=${t.yearN} effectiveN=${t.effectiveN.toFixed(1)}（${t.grade}）`);
  for (const e of EFFECTIVE_N_ENDPOINTS) {
    const est = t.byEndpoint[e.id];
    console.log(`  ${e.id}：meanDiff=${est.meanDifference.toFixed(4)} ci95=[${est.differenceCi95.map((x) => x.toFixed(4)).join(', ')}] adverseRate=${est.adverseRate.toFixed(4)} effectiveN=${est.effectiveN.toFixed(1)}`);
  }
  for (const sp of SPLIT_NAMES) {
    const g = results.splits[sp];
    console.log(`  split ${sp}：n=${g.n} effectiveN=${g.effectiveN == null ? 'null' : g.effectiveN.toFixed(1)}（${g.grade}）`);
  }
  console.log(`sector 展开组数：${sectorGroupN}（含 unmapped）`);
  console.log('状态：cluster-ci-computed（只登记区间与 effectiveN 事实，闸门整体判定属 7E-2；ENSO 待 9C-4）');
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();
