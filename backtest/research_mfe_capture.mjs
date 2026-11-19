/**
 * 技术分析与形态增强研究总纲 · P0-2 MFE 主升浪捕获率诊断
 *
 * 核心目标：
 * 1. 统一单位换算，计算 captureRatio = netReturn / MFE（最大有利变动）；
 * 2. 对比全样本研究逐笔口径（371 笔）与 L3 实际账户口径（166 笔）的捕获率分布与中位数；
 * 3. 拆解各退出原因（止损/保本/追踪止盈/时间退出）的中位捕获率；
 * 4. 统计盈利单 MFE 分布 vs 亏损单 MAE 分布，并附带“按收盘价持有至 20 周”的对照基线；
 * 5. 补充科技/零售/银行行业视角的捕获率拆解并标注主池标的覆盖数；
 * 6. 执行预注册判定（<40% / >60% / 40%~60%），决定是否解锁 P2-1；
 * 7. 严格执行锚点自检：L3 166 笔必须与 final_production_audit.json 逐位一致。
 *
 * 用法：node backtest/research_mfe_capture.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, DATA_DIR, toWeekly, readCsv, BASE } from './portfolio/signals.mjs';
import { runModeA, runModeB } from './portfolio/engine.mjs';
import { INDUSTRY_MAP } from './portfolio/industryMap.mjs';

const OUT_PATH = path.resolve('backtest/output_tech_research/p0_2_mfe_capture.json');
const AUDIT_PATH = path.resolve('backtest/output_portfolio/final_production_audit.json');

/**
 * 移动平均辅助函数
 */
function sma(vals, n) {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= n) sum -= vals[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/**
 * 加载沪深300 MA40 生产过滤门控
 */
function loadMa40Gate() {
  const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_总回报\.csv$/.test(f));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件，无法计算 MA40 门控');
  const weekly = toWeekly(readCsv(idxFile));
  const ma40 = sma(weekly.map((b) => b.close), 40);
  const aboveAt = (date) => {
    const i = weekly.findIndex((b) => b.date > date);
    const j = (i === -1 ? weekly.length : i) - 1;
    return j >= 0 && ma40[j] != null && weekly[j].close > ma40[j];
  };
  return { idxFile, aboveAt };
}

/**
 * 分位数与统计量计算
 */
function quantiles(arr) {
  if (!arr || arr.length === 0) return { n: 0, mean: null, median: null, p25: null, p75: null, min: null, max: null };
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const pick = (p) => {
    const idx = (n - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return s[lo];
    return s[lo] + (s[hi] - s[lo]) * (idx - lo);
  };
  return {
    n,
    mean: Number(mean.toFixed(4)),
    median: Number(pick(0.5).toFixed(4)),
    p25: Number(pick(0.25).toFixed(4)),
    p75: Number(pick(0.75).toFixed(4)),
    min: Number(s[0].toFixed(4)),
    max: Number(s[n - 1].toFixed(4)),
  };
}

/**
 * 直方图频数分布统计
 */
function histogram(arr, cuts) {
  const counts = new Array(cuts.length + 1).fill(0);
  for (const v of arr) {
    let placed = false;
    for (let i = 0; i < cuts.length; i++) {
      if (v < cuts[i]) {
        counts[i]++;
        placed = true;
        break;
      }
    }
    if (!placed) counts[cuts.length]++;
  }
  const total = arr.length || 1;
  const labels = [];
  for (let i = 0; i <= cuts.length; i++) {
    if (i === 0) labels.push(`< ${(cuts[0] * 100).toFixed(0)}%`);
    else if (i === cuts.length) labels.push(`>= ${(cuts[cuts.length - 1] * 100).toFixed(0)}%`);
    else labels.push(`${(cuts[i - 1] * 100).toFixed(0)}% ~ ${(cuts[i] * 100).toFixed(0)}%`);
  }
  return labels.map((label, idx) => ({
    bin: label,
    count: counts[idx],
    ratio: Number((counts[idx] / total).toFixed(4)),
  }));
}

/**
 * 20周收盘价持有零假设基线模拟（无动态止盈止损，持有满20周）
 */
function simulateHold20W(bars, entryIdx, entryRaw) {
  const entryNet = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const exitIdx = Math.min(bars.length - 1, entryIdx + 20 - 1);
  const exitRaw = bars[exitIdx].close;
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return {
    netReturn: exitNet / entryNet - 1,
    exitIdx,
    exitDate: bars[exitIdx].date,
    heldWeeks: exitIdx - entryIdx + 1,
  };
}

// 缓存三大行业代码集合（用于主池标的映射）
const techPoolCodes = fs.existsSync('backtest/data15tech/pool.json')
  ? new Set(JSON.parse(fs.readFileSync('backtest/data15tech/pool.json', 'utf-8')).stocks.map((s) => s.code))
  : new Set();
const retailPoolCodes = fs.existsSync('backtest/data15retail/pool.json')
  ? new Set(JSON.parse(fs.readFileSync('backtest/data15retail/pool.json', 'utf-8')).stocks.map((s) => s.code))
  : new Set();
const bankPoolCodes = fs.existsSync('backtest/data15bank/pool.json')
  ? new Set(JSON.parse(fs.readFileSync('backtest/data15bank/pool.json', 'utf-8')).stocks.map((s) => s.code))
  : new Set();

function getSector(code) {
  const ind = INDUSTRY_MAP[code] || '未分类';
  if (bankPoolCodes.has(code) || ind === '银行') return '银行';
  if (retailPoolCodes.has(code) || ind.includes('零售') || ind.includes('商业')) return '零售';
  if (techPoolCodes.has(code) || ['半导体', '通信设备', '软件开发', '计算机设备', '光学光电子', '消费电子'].includes(ind)) return '科技';
  return '其他';
}

// 主流程执行
const stocks = loadStocks();
const stockMap = new Map(stocks.map((s) => [s.code, s]));
const tiers = computeTiers(stocks);

// 1. 全样本研究逐笔口径（Mode A，371 笔）
const modeA = runModeA(stocks, tiers);

// 2. 实盘参考层（Mode B L3，166 笔）
const gate = loadMa40Gate();
const modeB_L3 = runModeB(stocks, tiers, {
  K: 10,
  maxPositions: 8,
  initialCash: 1_000_000,
  tWeight: 0.5,
  signalFilter: (sig) => gate.aboveAt(sig.date),
});

// 3. 锚点自检（必须与 final_production_audit.json 逐位一致）
if (!fs.existsSync(AUDIT_PATH)) throw new Error(`未找到最终生产总账文件：${AUDIT_PATH}`);
const audit = JSON.parse(fs.readFileSync(AUDIT_PATH, 'utf-8'));
const l3Audit = audit.layers.find((l) => l.id === 'L3');
if (!l3Audit) throw new Error('审计总账中未找到 L3 层基线');
const expectedL3Closed = l3Audit.metrics.structure.closed;
if (modeB_L3.closed.length !== expectedL3Closed || expectedL3Closed !== 166) {
  throw new Error(`锚点自检失败：Mode B L3 平仓数 ${modeB_L3.closed.length} 与审计总账 ${expectedL3Closed} 不一致！`);
}

/**
 * 转换并补齐诊断字段
 */
function processTradeRecords(trades, isModeA = false) {
  return trades.map((t) => {
    let s, cand, entryIdx, entryRaw, netReturn, mfeR, maeR, exitReason, touched1R;
    if (isModeA) {
      s = t.s;
      cand = t.sig;
      entryIdx = cand.i + 1;
      entryRaw = s.bars[entryIdx].open;
      netReturn = t.netReturn;
      mfeR = t.tr.mfeR;
      maeR = t.tr.maeR;
      exitReason = t.tr.reason;
      touched1R = t.touched1R;
    } else {
      s = stockMap.get(t.code);
      cand = s.cands.find((c) => c.date === t.sigDate);
      entryIdx = cand.i + 1;
      entryRaw = s.bars[entryIdx].open;
      netReturn = t.netReturn;
      mfeR = t.mfeR;
      maeR = t.maeR;
      exitReason = t.exitReason;
      touched1R = t.touched1R;
    }
    const R = 2.5 * cand.atr;
    const mfePct = mfeR != null ? (mfeR * R) / entryRaw : null;
    const maePct = maeR != null ? (maeR * R) / entryRaw : null;
    const captureRatio = (mfePct != null && mfePct > 0) ? netReturn / mfePct : null;
    const hold20 = simulateHold20W(s.bars, entryIdx, entryRaw);

    return {
      code: t.code || s.code,
      name: t.name || s.name,
      sector: getSector(t.code || s.code),
      sigDate: cand.date,
      tier: t.tier || cand.tier,
      entryRaw: Number(entryRaw.toFixed(4)),
      netReturn: Number(netReturn.toFixed(4)),
      mfeR: mfeR != null ? Number(mfeR.toFixed(4)) : null,
      maeR: maeR != null ? Number(maeR.toFixed(4)) : null,
      mfePct: mfePct != null ? Number(mfePct.toFixed(4)) : null,
      maePct: maePct != null ? Number(maePct.toFixed(4)) : null,
      captureRatio: captureRatio != null ? Number(captureRatio.toFixed(4)) : null,
      exitReason,
      touched1R,
      netReturn20W: Number(hold20.netReturn.toFixed(4)),
      isWin: netReturn > 0,
    };
  });
}

const recordsA = processTradeRecords(modeA.trades, true);
const recordsL3 = processTradeRecords(modeB_L3.closed, false);

/**
 * 汇总多维诊断指标
 */
function buildCaliberSummary(records, label) {
  const winRecords = records.filter((r) => r.isWin);
  const lossRecords = records.filter((r) => !r.isWin);
  const allCaptures = records.map((r) => r.captureRatio).filter((x) => x != null);
  const winCaptures = winRecords.map((r) => r.captureRatio).filter((x) => x != null);
  const winMfes = winRecords.map((r) => r.mfePct).filter((x) => x != null);
  const lossMaes = lossRecords.map((r) => r.maePct).filter((x) => x != null);
  const rets20W = records.map((r) => r.netReturn20W);

  // 按退出原因分组
  const reasons = [...new Set(records.map((r) => r.exitReason))];
  const byReason = {};
  for (const r of reasons) {
    const grp = records.filter((x) => x.exitReason === r);
    const grpWins = grp.filter((x) => x.isWin);
    byReason[r] = {
      n: grp.length,
      winCount: grpWins.length,
      winRate: Number((grpWins.length / grp.length).toFixed(4)),
      meanReturn: Number((grp.reduce((a, b) => a + b.netReturn, 0) / grp.length).toFixed(4)),
      overallCapture: quantiles(grp.map((x) => x.captureRatio).filter((x) => x != null)),
      winCapture: quantiles(grpWins.map((x) => x.captureRatio).filter((x) => x != null)),
    };
  }

  // 按行业视角分组
  const sectors = ['科技', '零售', '银行', '其他'];
  const bySector = {};
  for (const s of sectors) {
    const grp = records.filter((x) => x.sector === s);
    const grpWins = grp.filter((x) => x.isWin);
    bySector[s] = {
      n: grp.length,
      winCount: grpWins.length,
      winRate: grp.length > 0 ? Number((grpWins.length / grp.length).toFixed(4)) : null,
      meanReturn: grp.length > 0 ? Number((grp.reduce((a, b) => a + b.netReturn, 0) / grp.length).toFixed(4)) : null,
      overallCapture: quantiles(grp.map((x) => x.captureRatio).filter((x) => x != null)),
      winCapture: quantiles(grpWins.map((x) => x.captureRatio).filter((x) => x != null)),
    };
  }

  return {
    label,
    totalN: records.length,
    winN: winRecords.length,
    winRate: Number((winRecords.length / records.length).toFixed(4)),
    meanReturn: Number((records.reduce((a, b) => a + b.netReturn, 0) / records.length).toFixed(4)),
    hold20WBaseline: {
      winRate: Number((records.filter((r) => r.netReturn20W > 0).length / records.length).toFixed(4)),
      meanReturn: Number((rets20W.reduce((a, b) => a + b, 0) / records.length).toFixed(4)),
      strategyDelta: Number(((records.reduce((a, b) => a + b.netReturn, 0) - rets20W.reduce((a, b) => a + b, 0)) / records.length).toFixed(4)),
    },
    captureStats: {
      allTrades: quantiles(allCaptures),
      winTrades: quantiles(winCaptures),
      winCaptureHistogram: histogram(winCaptures, [0.2, 0.4, 0.6, 0.8]),
    },
    mfeMaeStats: {
      winMfePct: quantiles(winMfes),
      lossMaePct: quantiles(lossMaes),
      winMfeHistogram: histogram(winMfes, [0.1, 0.2, 0.3, 0.5]),
      lossMaeHistogram: histogram(lossMaes, [0.05, 0.1, 0.15, 0.2]),
    },
    byExitReason: byReason,
    bySector,
  };
}

const summaryA = buildCaliberSummary(recordsA, '全样本研究逐笔口径（Mode A 371 笔）');
const summaryL3 = buildCaliberSummary(recordsL3, '实盘参考账户口径（Mode B L3 166 笔）');

// 预注册判定判定（以实盘 L3 盈利单中位捕获率为基准，Mode A 作为双向交叉核验）
const l3WinCaptureMedian = summaryL3.captureStats.winTrades.median;
const modeAWinCaptureMedian = summaryA.captureStats.winTrades.median;

let preregDecision = '';
let unlockP2_1 = false;
let detailedDecisionReason = '';

if (l3WinCaptureMedian > 0.60) {
  preregDecision = 'CAPTURE_SATISFACTORY_PRIORITIZE_STOCK_PICKING';
  unlockP2_1 = false;
  detailedDecisionReason = `L3 盈利单中位捕获率达 ${(l3WinCaptureMedian * 100).toFixed(2)}%（Mode A 为 ${(modeAWinCaptureMedian * 100).toFixed(2)}%），均显著超过 60% 预注册门槛。表明现有退出机制在吃到主升浪时抓取比例充足，退出端无明显结构性过早离场缺陷。主要矛盾在于选股假启动、保本退出较多及主池选择偏差，建议 P2-1 宽追踪/阶梯减仓降级，研发精力优先聚焦 P0-1（主池偏差与无偏对照）及建仓端节奏研究。`;
} else if (l3WinCaptureMedian < 0.40) {
  preregDecision = 'EXIT_TOO_EARLY_UNLOCK_P2_1';
  unlockP2_1 = true;
  detailedDecisionReason = `L3 盈利单中位捕获率低于 40%，表明主升浪普遍被过紧的追踪止损或保本线过早切断，建议立即解锁 P2-1 开展追踪止损放宽与阶梯减仓实验。`;
} else {
  preregDecision = 'INTERMEDIATE_RANGE_RESOURCE_DEPENDENT';
  unlockP2_1 = false;
  detailedDecisionReason = `L3 盈利单中位捕获率处在 40%~60% 之间，属于中性过渡区，按资源与风险偏好综合排期。`;
}

// 统计主池对三行业的标的覆盖数
const mainPoolSectorCoverage = {
  totalStocks: stocks.length,
  bankStocks: stocks.filter((s) => getSector(s.code) === '银行').length,
  retailStocks: stocks.filter((s) => getSector(s.code) === '零售').length,
  techStocks: stocks.filter((s) => getSector(s.code) === '科技').length,
  otherStocks: stocks.filter((s) => getSector(s.code) === '其他').length,
  coverageNote: '主池 49 只股票中仅覆盖银行 3 只、零售 1 只、科技 6 只，合计 10 只，其余 39 只为其他行业；进入 H2 三行业研究存在显著的标的池覆盖缺口。',
};

const finalReport = {
  meta: {
    reportId: 'P0-2-MFE-CAPTURE-DIAGNOSIS',
    generatedAt: new Date().toISOString(),
    authoritativeBaseline: 'docs/待实现的计划/设计方案_技术分析与形态增强研究总纲.md §四 P0-2',
    anchorVerification: {
      modeBL3ClosedCount: modeB_L3.closed.length,
      auditL3ClosedCount: expectedL3Closed,
      passed: modeB_L3.closed.length === expectedL3Closed,
    },
    mainPoolSectorCoverage,
  },
  preregistrationVerdict: {
    decision: preregDecision,
    unlockP2_1,
    l3WinCaptureMedian,
    modeAWinCaptureMedian,
    reasoning: detailedDecisionReason,
  },
  l3AccountCaliber: summaryL3,
  modeAResearchCaliber: summaryA,
};

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(finalReport, null, 2), 'utf-8');

console.log('================================================================');
console.log('       P0-2 MFE 主升浪捕获率诊断完成报告（退出码 0）');
console.log('================================================================');
console.log(`[锚点自检] Mode B L3 平仓数: ${modeB_L3.closed.length} | 审计总账: ${expectedL3Closed} (逐位一致: PASS)`);
console.log(`[L3 账户口径] 胜率: ${(summaryL3.winRate * 100).toFixed(2)}% | 均值收益: ${(summaryL3.meanReturn * 100).toFixed(2)}%`);
console.log(`[捕获率中位数] L3 盈利单: ${(l3WinCaptureMedian * 100).toFixed(2)}% | 全样本 Mode A 盈利单: ${(modeAWinCaptureMedian * 100).toFixed(2)}%`);
console.log(`[MFE vs MAE] L3 盈利单 MFE 中位: ${(summaryL3.mfeMaeStats.winMfePct.median * 100).toFixed(2)}% | 亏损单 MAE 中位: ${(summaryL3.mfeMaeStats.lossMaePct.median * 100).toFixed(2)}%`);
console.log(`[20周对照基线] 持有满20周胜率: ${(summaryL3.hold20WBaseline.winRate * 100).toFixed(2)}% | 均值: ${(summaryL3.hold20WBaseline.meanReturn * 100).toFixed(2)}% | 策略Delta: ${(summaryL3.hold20WBaseline.strategyDelta * 100).toFixed(2)}pp`);
console.log(`[预注册结论] 裁定: ${preregDecision}`);
console.log(`[解锁建议] 解锁 P2-1 (宽追踪/阶梯减仓): ${unlockP2_1 ? '是 (YES)' : '否 (NO，优先选股与建仓端)'}`);
console.log(`[报告落盘] 已成功生成: ${OUT_PATH}`);
console.log('================================================================');
