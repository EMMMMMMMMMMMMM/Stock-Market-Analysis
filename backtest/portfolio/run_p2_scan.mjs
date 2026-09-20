/**
 * V4.2 批次 2 · P2 行业暴露限制扫描(需求 §7~§8)
 * 参数空间:行业暴露上限 ∞/40%/30%/25%/20%,在 P1 选定区间 N∈{10,8,6} 上扫描(3×5=15 格)
 * 唯一改变变量:industryCap——新 B 信号使「(前日行业市值+当日已批同业资金+本笔目标资金)/前日 NAV」超上限 → 拒绝记「行业」
 * 行业单位:东财 f127 规范化(industryMap.mjs 正式版,2026-09-08 复核,14 只较初版修正)
 * 锚点校验(引擎加门控后必须无副作用):∞/∞ 逐位复现 B0;N=8/∞ 逐位复现 P1 的 N=8 档
 * 输出:15 格对比 + 机会成本归因(含行业拒分组)+ 参数平原 + 单股/单年驱动检查 + §27 报告 + JSON 落盘
 * 验收优先级(§6 同款):OOS 期望 > OOS 最大回撤 > 全周期稳定性 > 资金利用率 > 交易数量
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';
import { industryOf } from './industryMap.mjs';

const N_LEVELS = [10, 8, 6];
const CAP_LEVELS = [Infinity, 0.40, 0.30, 0.25, 0.20];
const capLabel = (v) => (v === Infinity ? '∞' : `${Math.round(v * 100)}%`);
const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const fmtStat = (st) => (st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== 单格运行(每格独立 loadStocks,隔离周索引挂载) ==================== */

function runCell(n, cap) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, { K: 10, maxPositions: n, initialCash: 1_000_000, tWeight: 1.0, industryCap: cap });
  return { n, cap, result, metrics: computeMetrics(result) };
}

/* ==================== 机会成本归因(§21) ==================== */

function opportunityCost(rejected) {
  const by = new Map();
  for (const r of rejected) {
    if (!by.has(r.reason)) by.set(r.reason, []);
    by.get(r.reason).push(r);
  }
  return [...by.entries()]
    .map(([reason, list]) => {
      const ok = list.filter((r) => r.forecastCombo != null);
      return { reason, n: list.length, hypothetical: ok.length ? stat(ok.map((r) => r.forecastCombo)) : null };
    })
    .sort((a, b) => b.n - a.n);
}

// 行业拒分组:哪些行业被上限挡掉、假想表现(§8:达上限行业的新信号是「组合容量不足」,非坏信号)
function industryRejected(rejected) {
  const by = new Map();
  for (const r of rejected.filter((x) => x.reason === '行业')) {
    const ind = industryOf(r.code);
    if (!by.has(ind)) by.set(ind, []);
    by.get(ind).push(r);
  }
  return [...by.entries()]
    .map(([ind, list]) => {
      const ok = list.filter((r) => r.forecastCombo != null);
      return { industry: ind, n: list.length, hypothetical: ok.length ? stat(ok.map((r) => r.forecastCombo)) : null };
    })
    .sort((a, b) => b.n - a.n);
}

/* ==================== 档间差异归因(单股/单年驱动,同 N 内 cap 对 cap∞) ==================== */

const filledKey = (t) => `${t.code}|${t.sigDate}`;

function driverCheck(base, run) {
  const baseKeys = new Set([...base.closed, ...base.floating].map(filledKey));
  const runKeys = new Set([...run.closed, ...run.floating].map(filledKey));
  const lost = [...base.closed, ...base.floating].filter((t) => !runKeys.has(filledKey(t)));
  const gained = [...run.closed, ...run.floating].filter((t) => !baseKeys.has(filledKey(t)));
  const group = (list, keyFn) => {
    const by = new Map();
    for (const t of list) {
      const k = keyFn(t);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(t);
    }
    return [...by.entries()]
      .map(([k, l]) => ({ key: k, n: l.length, comboMean: l.reduce((a, t) => a + t.comboReturn, 0) / l.length }))
      .sort((a, b) => b.n - a.n);
  };
  return {
    lost: lost.length, gained: gained.length,
    lostByStock: group(lost, (t) => `${t.code} ${t.name}`),
    lostByYear: group(lost, (t) => t.sigDate.slice(0, 4)),
    lostByIndustry: group(lost, (t) => industryOf(t.code)),
  };
}

/* ==================== 参数平原(同 N 内相邻 cap) ==================== */

function plateauAssess(cells) {
  const fields = [
    ['年化', (m) => m.returns.annualReturn], ['OOS年化', (m) => m.returns.oosAnnualReturn],
    ['期望', (m) => m.returns.expectancy], ['OOS期望', (m) => m.segments.oos?.mean ?? null],
    ['最大回撤', (m) => m.risk.maxDrawdown], ['OOS回撤', (m) => m.risk.oosMaxDrawdown],
    ['Calmar', (m) => m.risk.calmar],
  ];
  return cells.slice(0, -1).map((a, i) => {
    const b = cells[i + 1];
    const jumps = [];
    for (const [name, get] of fields) {
      const va = get(a.metrics), vb = get(b.metrics);
      if (va == null || vb == null) continue;
      const rel = Math.abs(vb - va) / Math.max(Math.abs(va), 1e-9);
      if (rel > 0.15) jumps.push(`${name}: ${num(va)} → ${num(vb)}(${pct(rel, 0)})`);
    }
    return { from: capLabel(a.cap), to: capLabel(b.cap), jumps };
  });
}

/* ==================== 主流程 ==================== */

console.log('===== V4.2 批次 2 · P2 行业暴露限制扫描(N∈{10,8,6} × cap∈{∞/40%/30%/25%/20%})=====\n');

// 锚点 1:∞/∞ vs B0(引擎改动后 B0 必须逐位复现)
const b0 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/baseline_v41.json'), 'utf8'));
const anchorB0 = runCell(Infinity, Infinity);
const ck1Items = [
  ['totalReturn', anchorB0.metrics.returns.totalReturn, b0.metrics.returns.totalReturn],
  ['annualReturn', anchorB0.metrics.returns.annualReturn, b0.metrics.returns.annualReturn],
  ['maxDrawdown', anchorB0.metrics.risk.maxDrawdown, b0.metrics.risk.maxDrawdown],
  ['calmar', anchorB0.metrics.risk.calmar, b0.metrics.risk.calmar],
  ['filled', anchorB0.result.signalStats.filled, b0.signalStats.filled],
];
const ck1Pass = ck1Items.every(([, a, b]) => Math.abs(a - b) < 1e-9);
console.log(`【锚点 1】∞/∞ vs B0 基线: ${ck1Pass ? '✓ 逐位一致(门控无副作用)' : '✗ 不一致,禁止采信'}`);
ck1Items.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`   ${k}: ${a} vs ${b}`));

// 锚点 2:N=8/∞ vs P1 的 N=8 档(P1 JSON 数字字段在 risk/segments/signalStats)
const p1 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/p1_max_positions.json'), 'utf8'));
const p1n8 = p1.levels['8'];
const anchor2 = runCell(8, Infinity);
const ck2Items = [
  ['maxDrawdown', anchor2.metrics.risk.maxDrawdown, p1n8.risk.maxDrawdown],
  ['oosMaxDrawdown', anchor2.metrics.risk.oosMaxDrawdown, p1n8.risk.oosMaxDrawdown],
  ['calmar', anchor2.metrics.risk.calmar, p1n8.risk.calmar],
  ['OOS期望', anchor2.metrics.segments.oos.mean, p1n8.segments.oos.mean],
  ['IS期望', anchor2.metrics.segments.is.mean, p1n8.segments.is.mean],
  ['filled', anchor2.result.signalStats.filled, p1n8.signalStats.filled],
  ['rejectedCapacity', anchor2.result.signalStats.rejectedCapacity, p1n8.signalStats.rejectedCapacity],
  ['rejectedCash', anchor2.result.signalStats.rejectedCash, p1n8.signalStats.rejectedCash],
];
const ck2Pass = ck2Items.every(([, a, b]) => Math.abs(a - b) < 1e-9);
console.log(`【锚点 2】N=8/∞ vs P1 N=8 档: ${ck2Pass ? '✓ 逐位一致' : '✗ 不一致,禁止采信'}`);
ck2Items.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`   ${k}: ${a} vs ${b}`));
if (!ck1Pass || !ck2Pass) { console.log('\n锚点未通过,终止扫描'); process.exit(1); }
console.log('');

// 主网格:15 格
const grid = new Map(); // key `${n}|${capLabel}`
for (const n of N_LEVELS) {
  for (const cap of CAP_LEVELS) {
    const cell = runCell(n, cap);
    grid.set(`${n}|${capLabel(cap)}`, cell);
    console.log(`  N=${n} cap=${capLabel(cap).padEnd(3)} 成交 ${cell.result.signalStats.filled}(行业拒 ${cell.result.signalStats.rejectedIndustry} / 容量拒 ${cell.result.signalStats.rejectedCapacity} / 资金拒 ${cell.result.signalStats.rejectedCash})`);
  }
}
console.log('');

/* —— 每个 N 一张主表 —— */
const head = '上限   成交  行业拒 容量拒 资金拒 放弃率  总收益   年化    OOS年化  期望    OOS期望  PF    OOS-PF  回撤   OOS回撤  Calmar 连亏  行业最大暴露';
for (const n of N_LEVELS) {
  console.log(`【N=${n} · 行业暴露上限对比】(基准:同 N 的 cap=∞ 格)`);
  console.log(head);
  for (const cap of CAP_LEVELS) {
    const { result, metrics } = grid.get(`${n}|${capLabel(cap)}`);
    const ss = result.signalStats;
    const drop = ((ss.rejectedIndustry + ss.rejectedCapacity + ss.rejectedCash) / ss.events * 100).toFixed(1);
    console.log(
      capLabel(cap).padEnd(6),
      String(ss.filled).padEnd(5),
      String(ss.rejectedIndustry).padEnd(5),
      String(ss.rejectedCapacity).padEnd(5),
      String(ss.rejectedCash).padEnd(5),
      (drop + '%').padEnd(6),
      pct(metrics.returns.totalReturn, 1).padEnd(7),
      pct(metrics.returns.annualReturn, 2).padEnd(7),
      pct(metrics.returns.oosAnnualReturn, 2).padEnd(7),
      pct(metrics.returns.expectancy, 2).padEnd(7),
      pct(metrics.segments.oos?.mean, 2).padEnd(7),
      num(metrics.returns.pf).padEnd(5),
      num(metrics.segments.oos?.pf).padEnd(6),
      pct(metrics.risk.maxDrawdown, 1).padEnd(6),
      pct(metrics.risk.oosMaxDrawdown, 1).padEnd(7),
      num(metrics.risk.calmar).padEnd(6),
      String(metrics.risk.maxConsecutiveLosses).padEnd(4),
      `${metrics.structure.maxIndustryName} ${pct(metrics.structure.maxIndustryExposure, 1)}`,
    );
  }
  console.log('');
}

/* —— 机会成本归因 —— */
console.log('【机会成本归因】(被拒信号假想 combo,仅归因不入排序)');
for (const n of N_LEVELS) {
  for (const cap of CAP_LEVELS) {
    if (cap === Infinity) continue;
    const { result } = grid.get(`${n}|${capLabel(cap)}`);
    const parts = opportunityCost(result.rejected)
      .filter((g) => g.reason !== '同股重叠')
      .map((g) => `${g.reason} ${g.n}笔${g.hypothetical ? `(${fmtStat(g.hypothetical)})` : ''}`);
    console.log(`  N=${n} cap=${capLabel(cap).padEnd(3)} ${parts.join(' | ')}`);
  }
}
console.log('');

/* —— 行业拒分组(哪些行业被上限挡掉) —— */
console.log('【行业拒分组】(达上限行业的新信号 = 组合容量不足,非坏信号,§8)');
for (const n of N_LEVELS) {
  for (const cap of CAP_LEVELS) {
    if (cap === Infinity) continue;
    const groups = industryRejected(grid.get(`${n}|${capLabel(cap)}`).result.rejected);
    if (!groups.length) { console.log(`  N=${n} cap=${capLabel(cap)}: 无行业拒`); continue; }
    const parts = groups.map((g) => `${g.industry}×${g.n}${g.hypothetical ? `(假想${(g.hypothetical.mean * 100).toFixed(1)}%)` : ''}`);
    console.log(`  N=${n} cap=${capLabel(cap).padEnd(3)} ${parts.join('、')}`);
  }
}
console.log('');

/* —— 档间差异归因(每个 N 的最紧档 vs 同 N cap∞) —— */
console.log('【档间差异归因】(cap=20% 相对同 N cap=∞ 丢失的成交信号)');
for (const n of N_LEVELS) {
  const base = grid.get(`${n}|∞`).result;
  const run = grid.get(`${n}|20%`).result;
  const dc = driverCheck(base, run);
  const topStock = dc.lostByStock.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  const topInd = dc.lostByIndustry.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  const yr = dc.lostByYear.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  console.log(`  N=${n} 丢 ${dc.lost} 笔/新增 ${dc.gained} 笔 | 集中股:${topStock} | 集中行业:${topInd} | 集中年:${yr}`);
}
console.log('');

/* —— 参数平原(每个 N 内相邻 cap 跳变) —— */
console.log('【参数平原评估】(相邻 cap |Δ|>15% 跳变)');
for (const n of N_LEVELS) {
  const cells = CAP_LEVELS.map((cap) => grid.get(`${n}|${capLabel(cap)}`));
  for (const e of plateauAssess(cells)) {
    console.log(`  N=${n} ${e.from} → ${e.to}: ${e.jumps.length ? e.jumps.join('；') : '平缓'}`);
  }
}
console.log('');

/* —— IS/OOS 段统计 —— */
console.log('【IS / OOS 段统计】(combo 口径)');
for (const n of N_LEVELS) {
  for (const cap of CAP_LEVELS) {
    const s = grid.get(`${n}|${capLabel(cap)}`).metrics.segments;
    const f = (st) => (st && st.n ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');
    console.log(`N=${n} cap=${capLabel(cap).padEnd(3)} IS: ${f(s.is).padEnd(32)} OOS: ${f(s.oos)}`);
  }
  console.log('');
}

/* —— 落盘 —— */
const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds,
});
const slimRejected = (r) => ({ code: r.code, tier: r.tier, execDate: r.execDate, reason: r.reason, forecastCombo: r.forecastCombo });

const cells = {};
for (const n of N_LEVELS) {
  for (const cap of CAP_LEVELS) {
    const cell = grid.get(`${n}|${capLabel(cap)}`);
    const base = grid.get(`${n}|∞`).result;
    const dc = cap === Infinity ? null : driverCheck(base, cell.result);
    cells[`N${n}_cap${capLabel(cap)}`] = {
      report: buildReport({
        id: `P2-N${n}-${capLabel(cap)}`,
        name: `P2 行业暴露扫描 · N=${n} × 行业上限=${capLabel(cap)}`,
        hypothesis: '多个 B 信号集中同一行业时,限制组合行业暴露(纯资金配置约束,不做 B 信号过滤器)可降低账户风险;有效则表现为 OOS 回撤/期望改善且不牺牲全周期稳定性',
        changedVar: `行业暴露上限 industryCap = ${capLabel(cap)}(N=${n} 固定;其余全部锁定批次 0 资金语义与 f127 正式行业映射)`,
        paramSpace: 'cap ∈ ∞/40%/30%/25%/20%(§7.2 第一轮)× N ∈ 10/8/6(P1 有效区间)',
        conclusion: '见 docs/已实现的计划/研究报告_V4.2批次2_P2行业暴露.md',
        nextStage: '按 §6 优先级由用户确认后进入批次 3(P3 竞争排序)',
        optimalParam: '见对比表',
        plateau: '见【参数平原评估】',
        yearlyDriver: dc ? `相对同 N cap∞ 丢失信号集中年:${dc.lostByYear.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即同 N 基准)',
        stockDriver: dc ? `相对同 N cap∞ 丢失信号集中股:${dc.lostByStock.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即同 N 基准)',
      }, cell.metrics, cell.result),
      signalStats: cell.result.signalStats,
      returns: cell.metrics.returns,
      structure: cell.metrics.structure,
      segments: cell.metrics.segments,
      yearly: cell.metrics.yearly,
      risk: cell.metrics.risk,
      opportunityCost: opportunityCost(cell.result.rejected),
      industryRejected: industryRejected(cell.result.rejected),
      driverCheck: dc ? { lost: dc.lost, gained: dc.gained, lostByStock: dc.lostByStock, lostByYear: dc.lostByYear, lostByIndustry: dc.lostByIndustry } : null,
      trades: cell.result.closed.map(slimClosed),
      rejected: cell.result.rejected.map(slimRejected),
    };
  }
}

const payload = {
  meta: {
    experiment: 'P2', batch: 'V4.2 批次 2', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/(49 股 + 指数,2010-01 ~ 2026-08,总回报复权 CSV)',
    口径声明: [
      'P2 唯一改变变量:行业暴露上限 industryCap;N/K/tWeight/初始资金/Baseline Allocation 全部同批次 0',
      '行业单位 = 东财 f127 规范化(industryMap.mjs 正式版,2026-09-08 复核 49/49 成功;14 只较批次 0 初版修正——行业最大暴露数字与 B0/P1 报告不可直接比较,本文件内自洽)',
      '行业暴露定义(§7.2):前日收盘该行业持仓市值(主仓+T 持仓)/前日 NAV;新信号按(前日行业市值+当日已批同业资金+本笔目标资金)/前日 NAV 判定',
      '纯入场门控:持仓中行业市值漂移超限不做强制减仓(§8:只有「资金是否进入该行业」变化,无持中卖出)',
      '拒绝顺序:同股重叠 → 容量(P1) → 行业(P2) → 资金;行业拒 = 组合容量不足,非坏信号',
      '锚点校验:∞/∞ 逐位复现 B0、N=8/∞ 逐位复现 P1 N=8 档(引擎门控无副作用)',
      '被拒信号假想 combo 仅归因不入排序;各格交易明细为裁剪版,NAV 曲线不落盘(重跑复现)',
    ],
  },
  anchors: { b0: { pass: ck1Pass }, p1n8: { pass: ck2Pass } },
  cells,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p2_industry_cap.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
console.log(`【落盘】${outPath}(${sizeKB} KB)`);
console.log('\n===== P2 扫描完成 =====');
