/**
 * 筹码松动 7C-2 源敏感性运行诊断。
 *
 * 从 5D-3 骨架 source_sensitivity.json 读取 fetchPlan（6 股）与 TR 基线（9 参与样本），
 * 按 chipSourceSens.mjs COMPARE_MODES.qfq 登记协议抓取腾讯前复权日 K（缓存
 * backtest/data15qfq/{code}.json 紧凑两段式 + meta，登记 fetchedAt/sourceHash），
 * 用同一套 sensDay/sensEvent/sensSide/flipsOf 纯函数计算 qfq 侧并输出对照：
 * - TR 侧逐样本重算并与骨架 perSample.tr 逐位互检（锚点自检是采信前提）；
 * - 交易日覆盖差异（trOnly/qfqOnly）登记不翻转；样本日期在任一口径缺失即抛错；
 * - F1~F4 翻转判定 + fieldDiff 全字段差异明细 + flipCounts；
 * - 只登记翻转事实，不写裁定（「翻转→不稳健」最终裁定属 7E-2）。
 * 幂等：qfq 缓存已存在且结构校验通过时直接复用不触网（前复权锚点随抓取日漂移，
 * 重抓破坏可复现性）；--refetch 强制重抓并覆盖缓存。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureCore, loadBarsFor, safeReadJson, writeCompactTable, writePrettyJson, MAX_JSON_BYTES } from './chipScreen.mjs';
import {
  SOURCE_SENS_FILE, COMPARE_MODES, SENS_FIELDS, FLIP_RULES, WATCH_TRIGGER_SCORE, sensSide, flipsOf,
} from './chipSourceSens.mjs';

const SCRIPT_VERSION = 'diag-chip-source-sens-v1';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const OUT_FILE = 'source_sensitivity_qfq.json';
const QFQ_DIR = path.resolve('backtest/data15qfq');
// 腾讯要素序（登记协议）：date/open/close/high/low/volume(手)；与 TR 缓存列序不同，按名映射。
const QFQ_COLS = ['date', 'open', 'close', 'high', 'low', 'volume'];
const DAY_FIELDS = ['quality', 'reason', 'highZone', 'position120', 'distHigh120', 'rawState', 'score'];
const EVENT_FIELDS = ['eventExists', 'detectedAt', 'confirmedAt', 'maxRawState'];
const FLIP_KEYS = ['F1', 'F2', 'F3', 'F4'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 协议同 fetch_bank_pool.mjs 腾讯备选源：UTC 安全的截止日-1（向前滚动分页用）。
const prevDay = (iso) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) - 1)).toISOString().slice(0, 10);

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, refetch: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--refetch') args.refetch = true;
    else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

// 腾讯 fqkline 分页抓取：每段返回 end 前最近 640 根，end ← 首根日期-1 向前滚动，
// 直到不足 640 根或首根 ≤ beg；按日期去重后过滤到 [beg, end] 登记范围。
async function fetchQfqRows(code, beg, end) {
  const tx = (/^[56]/.test(code) ? 'sh' : 'sz') + code;
  const seen = new Map();
  let endC = end;
  for (let seg = 0; seg < 12; seg++) {
    const res = await fetch(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tx},day,${beg},${endC},640,qfq`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error(`${code} 腾讯 HTTP ${res.status}`);
    const j = await res.json();
    const bars = j?.data?.[tx]?.qfqday ?? j?.data?.[tx]?.day ?? [];
    if (!bars.length) break;
    for (const b of bars) seen.set(b[0], [b[0], +b[1], +b[2], +b[3], +b[4], +b[5]]);
    const first = bars[0][0];
    if (bars.length < 640 || first <= beg) break;
    endC = prevDay(first);
    await sleep(300);
  }
  return [...seen.values()].filter((r) => r[0] >= beg && r[0] <= end).sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

// 行结构校验：日期严格升序、均在登记范围内、OHLC 有限、量有限非负。
// 注意：腾讯前复权为加法回溯，高分红股早期价格可为负（实测美的 2013 段/格力 2010 段）——
// 负价是数据源固有属性而非抓取错误，原样保留登记，由前端质量门判 invalid（窗口级/整序列级）。
function validateQfqRows(rows, code, beg, end) {
  if (!rows.length) throw new Error(`${code} qfq 序列为空，数据源异常`);
  let prev = null;
  for (const r of rows) {
    const [d, o, c, h, l, v] = r;
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`${code} qfq 日期非法：${d}`);
    if (prev !== null && d <= prev) throw new Error(`${code} qfq 日期非严格升序：${prev} -> ${d}`);
    if (d < beg || d > end) throw new Error(`${code} qfq 日期越界（登记范围 ${beg}~${end}）：${d}`);
    for (const [label, x] of [['open', o], ['close', c], ['high', h], ['low', l]]) {
      if (!Number.isFinite(x)) throw new Error(`${code} qfq ${d} ${label} 非有限数：${x}`);
    }
    if (!Number.isFinite(v) || v < 0) throw new Error(`${code} qfq ${d} volume 非有限非负：${v}`);
    prev = d;
  }
}

// 负价登记：任一 OHLC ≤ 0 的 bar 计数与首尾日期（前复权加法回溯固有现象，透明登记）。
function negativeBarsOf(rows) {
  const bad = rows.filter((r) => r[1] <= 0 || r[2] <= 0 || r[3] <= 0 || r[4] <= 0);
  return bad.length ? { negativeBarN: bad.length, negativeRange: [bad[0][0], bad[bad.length - 1][0]] } : { negativeBarN: 0, negativeRange: null };
}

// 单股 qfq 缓存读写：已存在且结构合法时复用（幂等不触网），否则抓取后落盘。
async function loadOrFetchQfq(plan, refetch) {
  const file = path.join(QFQ_DIR, `${plan.code}.json`);
  if (!refetch && fs.existsSync(file)) {
    const cached = safeReadJson(file);
    if (cached.__error) throw new Error(`${plan.code} qfq 缓存损坏（${cached.__error}），--refetch 重抓或人工核对`);
    if (JSON.stringify(cached.cols) !== JSON.stringify(QFQ_COLS)) throw new Error(`${plan.code} qfq 缓存列序与登记协议不一致`);
    if (cached.meta?.code !== plan.code || !cached.meta?.adjust?.startsWith('前复权（qfq')) throw new Error(`${plan.code} qfq 缓存 meta 口径不一致（code=${cached.meta?.code} adjust=${cached.meta?.adjust}）`);
    validateQfqRows(cached.rows, plan.code, plan.beg, plan.end);
    const negative = negativeBarsOf(cached.rows);
    if (negative.negativeBarN) console.log(`  qfq 负价登记：${plan.code} ${plan.name} ${negative.negativeBarN} 根（${negative.negativeRange[0]}~${negative.negativeRange[1]}，前复权加法回溯固有）`);
    console.log(`  qfq 缓存复用：${plan.code} ${plan.name}（${cached.rows.length} 根，fetchedAt=${cached.meta.fetchedAt}）`);
    return { rows: cached.rows, fetchedAt: cached.meta.fetchedAt, file, negative };
  }
  const rows = await fetchQfqRows(plan.code, plan.beg, plan.end);
  validateQfqRows(rows, plan.code, plan.beg, plan.end);
  const negative = negativeBarsOf(rows);
  const fetchedAt = new Date().toISOString();
  const payload = {
    meta: {
      desc: '筹码松动源敏感性前复权对照缓存（7C-2）：腾讯 ifzq fqkline 前复权日 K，抓取范围=对应 TR 序列首尾日期',
      source: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get（param={sz|sh}{code},day,{beg},{end},640,qfq；UA: Mozilla/5.0；每段返回 end 前最近 640 根、向前滚动截止日分页——协议同 fetch_bank_pool.mjs 腾讯备选源）',
      fetchedAt,
      adjust: '前复权（qfq，锚定抓取时点回溯全部历史除权，锚点随抓取日漂移属口径固有属性）',
      volumeUnit: '手（腾讯原始口径浮点原样保留，未取整未换算；A/D 因子仅用成交量比值或加权占比，与 TR 股口径相差固定 100 倍不改变结果）',
      code: plan.code,
      name: plan.name,
      requestRange: [plan.beg, plan.end],
      actualRange: [rows[0][0], rows[rows.length - 1][0]],
      count: rows.length,
      negativePrice: negative,
      negativePriceNote: '腾讯前复权为加法回溯，高分红股早期价格可为负；负价 bar 原样保留，由前端质量门判 invalid（chipLooseningDay 窗口级 / buildChipLooseningEvents 整序列级），属口径固有属性登记不裁定',
      noAmount: '腾讯源无成交额；chipLoosening 不使用 amount，不伪造该列',
    },
    cols: QFQ_COLS,
    rows,
  };
  writeCompactTable(file, payload);
  if (negative.negativeBarN) console.log(`  qfq 负价登记：${plan.code} ${plan.name} ${negative.negativeBarN} 根（${negative.negativeRange[0]}~${negative.negativeRange[1]}，前复权加法回溯固有）`);
  console.log(`  qfq 抓取落盘：${plan.code} ${plan.name}（${rows.length} 根，${plan.beg} 起）`);
  return { rows, fetchedAt, file, negative };
}

// qfq 行数组 -> 前端算法 bar 对象（列序按 QFQ_COLS 按名映射，与 TR bar 同构）。
function toBars(rows) {
  return rows.map((r) => ({ date: r[0], open: r[1], close: r[2], high: r[3], low: r[4], volume: r[5] }));
}

// 两侧对照字段差异明细：数值对照字段（position120/distHigh120 等）差异登记不翻转，仅 F1~F4 为结论级。
function diffSides(trSide, qfqSide) {
  const day = {};
  for (const f of DAY_FIELDS) {
    const a = trSide.day[f] ?? null;
    const b = qfqSide.day[f] ?? null;
    if (a !== b) day[f] = { tr: a, qfq: b };
  }
  if (!trSide.event || !qfqSide.event) return { day, event: null };
  const event = {};
  for (const f of EVENT_FIELDS) {
    const a = trSide.event[f] ?? null;
    const b = qfqSide.event[f] ?? null;
    if (a !== b) event[f] = { tr: a, qfq: b };
  }
  return { day, event };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node --import ./scripts/register-ts.mjs backtest/diag_chip_source_sens.mjs [--refetch] [--out-dir 目录]');
    return;
  }
  const skeleton = safeReadJson(path.join(args.outDir, SOURCE_SENS_FILE));
  if (skeleton.__error || skeleton.state !== 'skeleton-tr-baseline-only' || !Array.isArray(skeleton.perSample)) {
    throw new Error(`5D-3 骨架 ${SOURCE_SENS_FILE} 缺失或状态异常（当前 ${skeleton.__error ?? skeleton.state}），先运行研究入口生成`);
  }
  const core = await ensureCore();
  if (core.CHIP_LOOSENING_VERSION !== skeleton.meta.algorithmVersion) {
    throw new Error(`算法版本漂移：前端 ${core.CHIP_LOOSENING_VERSION} != 骨架 ${skeleton.meta.algorithmVersion}`);
  }
  const plans = skeleton.qfq.fetchPlan;
  if (!Array.isArray(plans) || plans.length === 0) throw new Error('骨架 qfq.fetchPlan 为空');

  // ① qfq 缓存装载/抓取（6 股，按登记协议）。
  fs.mkdirSync(QFQ_DIR, { recursive: true });
  const qfqByCode = new Map();
  for (const plan of plans) {
    const { rows, fetchedAt, file, negative } = await loadOrFetchQfq(plan, args.refetch);
    const sourceHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    qfqByCode.set(plan.code, { plan, rows, bars: toBars(rows), fetchedAt, file, sourceHash, negative });
  }

  // ② TR 侧源数据装载 + 交易日覆盖对照（差异登记不翻转）。
  const trBarsByCode = new Map();
  const coverageDiff = [];
  for (const plan of plans) {
    const loaded = loadBarsFor(plan.dataset, plan.code);
    if (!loaded) throw new Error(`TR 源文件缺失：${plan.dataset}/${plan.code}（骨架生成后数据变动）`);
    trBarsByCode.set(plan.code, loaded.bars);
    const q = qfqByCode.get(plan.code);
    const trDates = new Set(loaded.bars.map((b) => b.date));
    const qfqDates = new Set(q.bars.map((b) => b.date));
    const trOnly = [...trDates].filter((d) => !qfqDates.has(d)).sort();
    const qfqOnly = [...qfqDates].filter((d) => !trDates.has(d)).sort();
    const cap = (list) => (list.length <= 30 ? list : [...list.slice(0, 30), `…共 ${list.length} 个`]);
    coverageDiff.push({
      code: plan.code,
      name: plan.name,
      trBarN: loaded.bars.length,
      trRange: [loaded.bars[0].date, loaded.bars[loaded.bars.length - 1].date],
      qfqBarN: q.bars.length,
      qfqRange: [q.bars[0].date, q.bars[q.bars.length - 1].date],
      trOnlyN: trOnly.length,
      qfqOnlyN: qfqOnly.length,
      ...(trOnly.length ? { trOnlyDates: cap(trOnly) } : {}),
      ...(qfqOnly.length ? { qfqOnlyDates: cap(qfqOnly) } : {}),
    });
  }

  // ③ 样本日期覆盖预检：任一口径缺失即抛错（数据源分歧需人工核对，F1~F4 无该规则）。
  const missing = [];
  for (const s of skeleton.perSample) {
    if (!trBarsByCode.get(s.code).some((b) => b.date === s.date)) missing.push(`${s.sampleId} ${s.code}@${s.date} 缺 TR`);
    if (!qfqByCode.get(s.code).bars.some((b) => b.date === s.date)) missing.push(`${s.sampleId} ${s.code}@${s.date} 缺 qfq`);
  }
  if (missing.length) throw new Error(`样本日期在对应口径序列缺失：${missing.join('；')}`);

  // ④ 逐样本对照：TR 锚点重算互检 + qfq 侧 + F1~F4 翻转 + 全字段差异明细。
  const perSample = [];
  const flipCounts = { F1: 0, F2: 0, F3: 0, F4: 0, F4ApplicableN: 0 };
  for (const s of skeleton.perSample) {
    if (s.qfq !== null || s.flips !== null || s.fieldDiff !== null) {
      throw new Error(`骨架占位被占用（${s.sampleId}），疑似读到非 5D-3 骨架文件`);
    }
    const row = [s.sampleId, null, null, s.code, s.dataset, s.name, s.date, s.dateRole];
    const trSide = sensSide(core, trBarsByCode.get(s.code), row, 'TR');
    if (JSON.stringify(trSide) !== JSON.stringify(s.tr)) {
      throw new Error(`TR 锚点互检失败：${s.sampleId} 重算结果与 5D-3 骨架 perSample.tr 不一致`);
    }
    const qfqSide = sensSide(core, qfqByCode.get(s.code).bars, row, 'QFQ');
    const flips = flipsOf(trSide, qfqSide);
    const fieldDiff = diffSides(trSide, qfqSide);
    for (const k of ['F1', 'F2', 'F3']) if (flips[k]) flipCounts[k] += 1;
    if (flips.F4 !== null) {
      flipCounts.F4ApplicableN += 1;
      if (flips.F4) flipCounts.F4 += 1;
    }
    perSample.push({ sampleId: s.sampleId, code: s.code, dataset: s.dataset, name: s.name, date: s.date, dateRole: s.dateRole, tr: trSide, qfq: qfqSide, flips, fieldDiff });
  }
  if (perSample.length !== skeleton.sampleCount.participating) {
    throw new Error(`参与样本数 ${perSample.length} != 骨架 ${skeleton.sampleCount.participating}`);
  }

  // ⑤ 落盘（7C-2 运行输出独立成册，不回写 5D-3 骨架——研究入口重跑不破坏本结果）。
  const payload = {
    meta: {
      description: '筹码松动源敏感性运行（7C-2）：固定样本前复权(qfq)/TR 翻转检查落盘——qfq 侧按登记协议抓取腾讯前复权日 K（缓存 backtest/data15qfq/），与 TR 基线用同套 sensDay/sensEvent/sensSide/flipsOf 纯函数对照',
      scriptVersion: SCRIPT_VERSION,
      algorithmVersion: core.CHIP_LOOSENING_VERSION,
      generatedAt: new Date().toISOString(),
      skeletonSource: { file: SOURCE_SENS_FILE, state: skeleton.state, scriptVersion: skeleton.meta.scriptVersion },
      coreFunction: 'chipLooseningDay / buildChipLooseningEvents 直接 import 前端源码（经 chipSourceSens.sensSide/flipsOf 同套纯函数，算法口径零复制；priceMode 参数仅为口径标签不改计算）',
      thresholdsChanged: false,
      sampleSource: skeleton.meta.sampleSource,
      compareModes: COMPARE_MODES,
      compareFields: SENS_FIELDS,
      flipRules: FLIP_RULES,
      watchTriggerScore: WATCH_TRIGGER_SCORE,
      participationPolicy: skeleton.meta.participationPolicy,
      trAnchorPolicy: 'TR 侧逐样本重算（sensSide + data15tr 原文件）与 5D-3 骨架 perSample.tr 逐位互检，不一致抛错禁止落盘',
      qfqCachePolicy: 'qfq 缓存 backtest/data15qfq/{code}.json（紧凑两段式 + meta，fetchedAt/sourceHash 登记）；已存在且校验通过时复用不触网（前复权锚点随抓取日漂移，重抓破坏可复现性）；--refetch 强制重抓',
      coveragePolicy: '交易日覆盖差异（trOnly/qfqOnly 日期）登记不翻转；样本日期在任一口径缺失即抛错（数据源分歧需人工核对）',
      negativePricePolicy: '腾讯前复权为加法回溯，高分红股早期价格可为负（负价 bar 计数与区间登记于 qfqProvenance.files[].negativePrice 与缓存 meta）；负价属数据源固有属性：chipLooseningDay 窗口含非正价判 invalid（窗口级），buildChipLooseningEvents 整序列任一非正价 bar 即全序列 invalid、事件台账为空（整序列级）——两级行为均为前端冻结语义，本运行原样登记不裁定',
      verdictPolicy: skeleton.meta.verdictPolicy,
      noVerdict: true,
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    state: 'qfq-run-completed',
    runTask: '7C-2',
    sampleCount: skeleton.sampleCount,
    excludedSamples: skeleton.excludedSamples,
    qfqProvenance: {
      cacheDir: 'backtest/data15qfq',
      refetched: args.refetch,
      files: plans.map((p) => {
        const q = qfqByCode.get(p.code);
        return {
          code: p.code,
          name: p.name,
          file: path.relative(process.cwd(), q.file),
          fetchedAt: q.fetchedAt,
          sourceHash: q.sourceHash,
          requestRange: [p.beg, p.end],
          actualRange: [q.bars[0].date, q.bars[q.bars.length - 1].date],
          barN: q.bars.length,
          negativePrice: q.negative,
        };
      }),
    },
    coverageDiff,
    perSample,
    flipCounts: { ...flipCounts, anyFlip: FLIP_KEYS.some((k) => flipCounts[k] > 0) },
  };
  const outFile = path.join(args.outDir, OUT_FILE);
  const bytes = writePrettyJson(outFile, payload);

  console.log(`已写出 7C-2 源敏感性运行：${path.relative(process.cwd(), outFile)}（${bytes} bytes）`);
  console.log(`翻转计数：F1=${flipCounts.F1} F2=${flipCounts.F2} F3=${flipCounts.F3} F4=${flipCounts.F4}/${flipCounts.F4ApplicableN} 适用，anyFlip=${payload.flipCounts.anyFlip}`);
  for (const s of perSample) {
    const dayDiffN = Object.keys(s.fieldDiff.day).length;
    const evDiffN = s.fieldDiff.event ? Object.keys(s.fieldDiff.event).length : 0;
    const flipStr = FLIP_KEYS.filter((k) => s.flips[k] === true).join('/') || '无';
    console.log(`  ${s.sampleId} ${s.code}@${s.date} 翻转=${flipStr}（dayDiff=${dayDiffN} eventDiff=${evDiffN}，tr.score=${s.tr.day.score} qfq.score=${s.qfq.day.score}，tr.rawState=${s.tr.day.rawState} qfq.rawState=${s.qfq.day.rawState}）`);
  }
  for (const c of coverageDiff) {
    if (c.trOnlyN || c.qfqOnlyN) console.log(`  覆盖差异 ${c.code}：trOnly=${c.trOnlyN} qfqOnly=${c.qfqOnlyN}（登记不翻转）`);
  }
  console.log('状态：qfq-run-completed（只登记翻转事实与差异明细，不写裁定；「翻转→不稳健」最终裁定属 7E-2）');
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) main();
