/**
 * 筹码松动 7B-3 登顶评分相关性诊断。
 *
 * 逐事件在 detectedAt 当日同时计算筹码松动总分（chipLooseningDay 冻结口径）
 * 与登顶概率（页面完整口径 topSignal：P0 压力位 + P1 形态/背离 + 动量/量能
 * 五因子加权），输出两套评分的相关系数（Pearson/Spearman）与按登顶评分
 * 档位的分桶差异；只做同源画像与描述统计，不做有效性裁定。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_JSON_BYTES, loadBarsFor, writeCompactTable, writePrettyJson } from './chipScreen.mjs';

const SCRIPT_VERSION = 'diag-chip-top-score-corr-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const SUMMARY_FILE = 'events_top_score_corr.json';
const DETAIL_PREFIX = 'events_top_score_detail';
const PRICE_MODE = 'TR（主池/三专项池/PIT 均总回报口径）';
const GRADE_KEYS = ['低', '中', '高', '极高'];
const CORE_FILES = {
  top: path.resolve('app/src/core/top_scoring.ts'),
  res: path.resolve('app/src/core/resistance.ts'),
  pat: path.resolve('app/src/core/patterns.ts'),
  div: path.resolve('app/src/core/divergence.ts'),
  chip: path.resolve('app/src/core/chipLoosening.ts'),
};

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
    '用法：node --import ./scripts/register-ts.mjs backtest/diag_chip_top_score_corr.mjs [--out-dir DIR]',
    '',
    '7B-3：输出筹码松动事件日总分与登顶概率的相关性及按登顶档位的分桶差异。',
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

function loadFwdMap(outDir) {
  const files = fs.readdirSync(outDir)
    .filter((file) => /^events_future_.+\.json$/.test(file) && file !== 'events_future_performance.json')
    .sort();
  const map = new Map();
  for (const file of files) {
    const table = readTable(path.join(outDir, file));
    const idx = {};
    table.fieldNames.forEach((name, i) => { idx[name] = i; });
    for (const row of table.rows) {
      map.set(`${row[idx.dataset]}:${row[idx.code]}:${row[idx.detectedAt]}`, {
        hit5: row[idx.hit5], hit10: row[idx.hit10], hit20: row[idx.hit20],
        fwdRet5: row[idx.fwdRet5], fwdRet10: row[idx.fwdRet10], fwdRet20: row[idx.fwdRet20],
        fwdDd5: row[idx.fwdDd5], fwdDd10: row[idx.fwdDd10], fwdDd20: row[idx.fwdDd20],
      });
    }
  }
  return map;
}

async function loadCoreFns() {
  const mod = {};
  for (const [key, file] of Object.entries(CORE_FILES)) {
    mod[key] = await import(pathToFileURL(file).href);
  }
  if (typeof mod.top.topSignal !== 'function') throw new Error('top_scoring.ts 未导出 topSignal');
  if (typeof mod.res.resistanceLevels !== 'function') throw new Error('resistance.ts 未导出 resistanceLevels');
  if (typeof mod.pat.detectTopPatterns !== 'function') throw new Error('patterns.ts 未导出 detectTopPatterns');
  if (typeof mod.div.topDivergences !== 'function') throw new Error('divergence.ts 未导出 topDivergences');
  if (typeof mod.chip.chipLooseningDay !== 'function') throw new Error('chipLoosening.ts 未导出 chipLooseningDay');
  return {
    topSignal: mod.top.topSignal,
    resistanceLevels: mod.res.resistanceLevels,
    detectTopPatterns: mod.pat.detectTopPatterns,
    topDivergences: mod.div.topDivergences,
    chipLooseningDay: mod.chip.chipLooseningDay,
  };
}

function gradeOf(probability) {
  return probability >= 75 ? '极高' : probability >= 50 ? '高' : probability >= 25 ? '中' : '低';
}

function meanOf(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function medianOf(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 窗口七指标：n/meanRet/medianRet/downRate/meanDd/medianDd/worstDd（不足窗口已排除） */
function windowMetrics(pairs) {
  const n = pairs.length;
  if (n === 0) {
    return { n: 0, meanRet: null, medianRet: null, downRate: null, meanDd: null, medianDd: null, worstDd: null };
  }
  const rets = pairs.map((p) => p.ret).sort((a, b) => a - b);
  const dds = pairs.map((p) => p.dd).sort((a, b) => a - b);
  return {
    n,
    meanRet: meanOf(rets),
    medianRet: medianOf(rets),
    downRate: pairs.filter((p) => p.ret < 0).length / n,
    meanDd: meanOf(dds),
    medianDd: medianOf(dds),
    worstDd: dds[0],
  };
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const mx = meanOf(xs);
  const my = meanOf(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

/** 平均秩（并列取平均），Spearman 用 */
function ranksWithTies(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k][1]] = avg;
    i = j + 1;
  }
  return ranks;
}

function corrSummary(details) {
  const xs = details.map((d) => d.chipScore);
  const ys = details.map((d) => d.topProbability);
  const n = details.length;
  const mx = n ? meanOf(xs) : null;
  const my = n ? meanOf(ys) : null;
  const sd = (vals, m) => (vals.length ? Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length) : null);
  return {
    n,
    chipScoreMean: mx,
    chipScoreStd: sd(xs, mx),
    topProbMean: my,
    topProbStd: sd(ys, my),
    pearson: pearson(xs, ys),
    spearman: pearson(ranksWithTies(xs), ranksWithTies(ys)),
  };
}

/** 单分组分桶：四档 × 状态分布 × 三窗口七指标 */
function bucketSummary(details) {
  const buckets = {};
  for (const grade of GRADE_KEYS) {
    const sub = details.filter((d) => d.topGrade === grade);
    buckets[grade] = {
      rawN: sub.length,
      chipScoreMean: sub.length ? meanOf(sub.map((d) => d.chipScore)) : null,
      topProbMean: sub.length ? meanOf(sub.map((d) => d.topProbability)) : null,
      byMaxState: {
        watch: sub.filter((d) => d.maxRawState === 'watch').length,
        warning: sub.filter((d) => d.maxRawState === 'warning').length,
        confirmed: sub.filter((d) => d.maxRawState === 'confirmed').length,
      },
      h5: windowMetrics(sub.filter((d) => d.hit5).map((d) => ({ ret: d.fwdRet5, dd: d.fwdDd5 }))),
      h10: windowMetrics(sub.filter((d) => d.hit10).map((d) => ({ ret: d.fwdRet10, dd: d.fwdDd10 }))),
      h20: windowMetrics(sub.filter((d) => d.hit20).map((d) => ({ ret: d.fwdRet20, dd: d.fwdDd20 }))),
    };
  }
  return buckets;
}

const DETAIL_FIELDS = [
  'code', 'dataset', 'detectedAt', 'maxRawState', 'chipScore', 'topProbability', 'topGrade',
  'factorPattern', 'factorResistance', 'factorDivergence', 'factorMomentum', 'factorVolume',
  'hit5', 'hit10', 'hit20',
  'fwdRet5', 'fwdRet10', 'fwdRet20', 'fwdDd5', 'fwdDd10', 'fwdDd20',
];

function compactRows(details) {
  return details.map((d) => [
    d.code, d.dataset, d.detectedAt, d.maxRawState, d.chipScore, d.topProbability, d.topGrade,
    d.factorPattern, d.factorResistance, d.factorDivergence, d.factorMomentum, d.factorVolume,
    d.hit5, d.hit10, d.hit20,
    d.fwdRet5, d.fwdRet10, d.fwdRet20, d.fwdDd5, d.fwdDd10, d.fwdDd20,
  ]);
}

function tablePayload(meta, details) {
  return { meta, fieldNames: DETAIL_FIELDS, rows: compactRows(details) };
}

function canFit(meta, details) {
  return Buffer.byteLength(`${JSON.stringify(tablePayload(meta, details))}\n`) <= MAX_JSON_BYTES;
}

function writeDetailFiles(outDir, details, metaBase) {
  const files = [];
  const writeOne = (file, part, extraMeta = {}) => {
    const bytes = writeCompactTable(path.join(outDir, file), tablePayload(
      { ...metaBase, ...extraMeta, rowCount: part.length }, part,
    ));
    files.push({ file, rowCount: part.length, bytes, dataset: extraMeta.dataset ?? null, yearRange: extraMeta.yearRange ?? null });
  };
  const byDataset = new Map();
  for (const d of details) {
    const list = byDataset.get(d.dataset) ?? [];
    list.push(d);
    byDataset.set(d.dataset, list);
  }
  for (const [dataset, dsRows] of [...byDataset.entries()].sort()) {
    if (canFit({ ...metaBase, dataset, rowCount: dsRows.length }, dsRows)) {
      writeOne(`${DETAIL_PREFIX}_${dataset}.json`, dsRows, { dataset });
      continue;
    }
    const byYear = new Map();
    for (const d of dsRows) {
      const y = d.detectedAt.slice(0, 4);
      const list = byYear.get(y) ?? [];
      list.push(d);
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
  const fns = await loadCoreFns();
  const eventRows = loadEventRows(outDir);
  const fwdMap = loadFwdMap(outDir);
  const byStock = new Map();
  for (const row of eventRows) {
    const key = `${row[1]}:${row[0]}`;
    const list = byStock.get(key) ?? [];
    list.push(row);
    byStock.set(key, list);
  }
  const details = [];
  let doneEvents = 0;
  for (const [key, rows] of byStock.entries()) {
    const [dataset, code] = key.split(':');
    const loaded = loadBarsFor(dataset, code);
    if (!loaded) throw new Error(`事件股票 ${dataset}/${code} 源文件缺失（须查明）`);
    const idxOf = new Map(loaded.bars.map((b, i) => [b.date, i]));
    for (const row of rows) {
      const t = idxOf.get(row[2]);
      if (t == null) throw new Error(`事件 detectedAt=${row[2]} 不在 ${dataset}/${code} 日 K 序列中（须查明）`);
      const prefix = loaded.bars.slice(0, t + 1);
      const resLevels = fns.resistanceLevels(prefix);
      const pats = fns.detectTopPatterns(prefix);
      const divs = fns.topDivergences(prefix);
      const top = fns.topSignal(prefix, resLevels, pats, divs);
      const chip = fns.chipLooseningDay(loaded.bars, t, PRICE_MODE);
      const fwd = fwdMap.get(`${dataset}:${code}:${row[2]}`);
      if (!fwd) throw new Error(`事件 ${dataset}/${code}@${row[2]} 缺未来窗口明细（须查明）`);
      const fs_ = (k) => top.factors.find((f) => f.key === k)?.score ?? null;
      details.push({
        code, dataset, detectedAt: row[2], maxRawState: row[4],
        chipScore: chip.score,
        topProbability: top.probability,
        topGrade: gradeOf(top.probability),
        factorPattern: fs_('pattern'),
        factorResistance: fs_('resistance'),
        factorDivergence: fs_('divergence'),
        factorMomentum: fs_('momentum'),
        factorVolume: fs_('volume'),
        hit5: fwd.hit5, hit10: fwd.hit10, hit20: fwd.hit20,
        fwdRet5: fwd.fwdRet5, fwdRet10: fwd.fwdRet10, fwdRet20: fwd.fwdRet20,
        fwdDd5: fwd.fwdDd5, fwdDd10: fwd.fwdDd10, fwdDd20: fwd.fwdDd20,
      });
      doneEvents++;
      if (doneEvents % 10000 === 0) console.log(`已处理 ${doneEvents}/${eventRows.length} 事件…`);
    }
  }
  const metaBase = {
    script: 'diag_chip_top_score_corr.mjs',
    scriptVersion: SCRIPT_VERSION,
    generatedAt: new Date().toISOString(),
    sourceTask: '7B-3',
    description: '筹码松动事件日总分与登顶概率的逐事件相关明细；只做同源画像，不做有效性裁定',
    dataSource: 'candidate_events_* 分册 + events_future_* 分册 + 前端 top_scoring/resistance/patterns/divergence/chipLoosening 直接 import',
    priceMode: PRICE_MODE,
    thresholdsChanged: false,
    noVerdict: true,
    maxFileSizeBytes: MAX_JSON_BYTES,
  };
  const files = writeDetailFiles(outDir, details, metaBase);
  const byDatasetDetails = new Map();
  for (const d of details) {
    const list = byDatasetDetails.get(d.dataset) ?? [];
    list.push(d);
    byDatasetDetails.set(d.dataset, list);
  }
  const datasetSummary = (list) => ({ correlation: corrSummary(list), buckets: bucketSummary(list) });
  const pooled = datasetSummary(details);
  return {
    meta: {
      ...metaBase,
      description: '筹码松动 7B-3 登顶评分相关性诊断索引：相关系数 + 登顶档位分桶差异 + 逐事件明细分册',
      generatedAt: new Date().toISOString(),
    },
    scorePolicy: {
      chipScore: '事件 detectedAt 当日 chipLooseningDay(bars, t).score（chip-loosening-v1 冻结口径，priceMode 与事件生成一致）',
      topScore: '同一前缀（末根=事件日）页面完整口径 topSignal(prefix, resistanceLevels(prefix), detectTopPatterns(prefix), topDivergences(prefix)).probability',
      bucket: '登顶评分页面四档：极高≥75 / 高50~74 / 中25~49 / 低<25',
      fwdJoin: '未来收益按 dataset+code+detectedAt 关联 events_future_* 明细，不足窗口按 hit* 排除',
      correlation: 'Pearson 为线性相关、Spearman 为平均秩相关；名义样本口径，未做股票×年份簇修正，簇区间见 7C-3',
      caveat: '本项只度量两套评分的同源相关与分桶描述差异，不构成增量价值或规则裁定',
    },
    files,
    pooled,
    byDataset: Object.fromEntries([...byDatasetDetails.entries()].sort().map(([k, v]) => [k, datasetSummary(v)])),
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
  console.log(`已写出 7B-3 登顶评分相关性：${path.relative(process.cwd(), file)}（${bytes} bytes）`);
  const c = payload.pooled.correlation;
  console.log(`全池 n=${c.n} pearson=${c.pearson.toFixed(4)} spearman=${c.spearman.toFixed(4)}，明细分册 ${payload.files.length} 个`);
  for (const grade of GRADE_KEYS) {
    const b = payload.pooled.buckets[grade];
    console.log(`  桶[${grade}] rawN=${b.rawN} chipScoreMean=${b.chipScoreMean.toFixed(1)} topProbMean=${b.topProbMean.toFixed(1)} h20.n=${b.h20.n} meanRet=${(b.h20.meanRet * 100).toFixed(2)}%`);
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();

export { SUMMARY_FILE, buildDiagnostics, parseArgs };
