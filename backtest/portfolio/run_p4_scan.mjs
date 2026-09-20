/**
 * V4.2 批次 4 · P4 组合级资金分配扫描(需求 §13~§14)
 * 基座:N=8 + cap=∞ + sortMode=A(P1~P3 收口结论,与批次 3 的 A 模式逐位一致)
 * 唯一改变变量:每笔新 B 信号的目标资金 = 基础仓位(×SIZING[tier]/K) × 组合系数——
 *   三机制分离,离散系数 1.00/0.75/0.50/0(§14 禁细粒度),第一阶段禁止放大(上限 1.00):
 *   S 系列(D3 现金缩减):现金不足时按 cashCoef 缩减成交(对照=直接拒绝记「资金」)
 *   I 系列(行业暴露阶梯):(前日行业市值+当日已批实际资金)/前日 NAV ≥soft→×0.75 / ≥mid→×0.50 / ≥hard→0(拒记「行业」)
 *   C 系列(并发软压):并发持仓 ≥from 时新信号 ×0.75(N=8 内软容量,介于 N=8 与更严上限之间)
 * 设计决策(报告披露):T 单位随本笔最终系数同缩(finalCoef=target/capital),主仓缩减而 T 满额
 *   = 变相放大 T 敞口,违反第一阶段「只研究风险压缩」;addedInd 统一累计实际成交资金(P2 复跑不受影响)。
 * 排序键与拒绝顺序:同股 → 容量 → 系数(行业阶梯 hard/并发,0=拒绝) → 行业(cap) → 资金(缩减/拒绝)。
 * 锚点校验:P4-0(全默认)必须逐位复现 P3 A 模式格(引擎 P4 改动无副作用)。
 * 输出:对比总表 + 作用面(系数触发面/分布)+ 机会成本 + 档间差异归因 + IS/OOS 段 + §27 报告 + JSON 落盘。
 * 验收优先级(§6 同款):OOS 期望 > OOS 最大回撤 > 全周期稳定性 > 资金利用率 > 交易数量。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';
import { industryOf } from './industryMap.mjs';

const BASE_CFG = { K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 1.0, industryCap: Infinity, sortMode: 'A' };
const GRID = [
  { id: 'P4-0', name: '对照(系数恒 1.00,现金不足拒绝)', cfg: {} },
  { id: 'S75', name: '现金不足→按 0.75 缩减成交', cfg: { cashCoef: 0.75 } },
  { id: 'S50', name: '现金不足→按 0.50 缩减成交', cfg: { cashCoef: 0.50 } },
  { id: 'I40', name: '行业阶梯 ≥40%→0.75 / ≥50%→0.50 / ≥60%→0', cfg: { industryLadder: { soft: 0.40, mid: 0.50, hard: 0.60 } } },
  { id: 'I30', name: '行业阶梯 ≥30%→0.75 / ≥40%→0.50 / ≥50%→0(阈值平移)', cfg: { industryLadder: { soft: 0.30, mid: 0.40, hard: 0.50 } } },
  { id: 'C6', name: '并发 ≥6 时新信号 ×0.75', cfg: { positionsCoef: { from: 6, coef: 0.75 } } },
  { id: 'C7', name: '并发 ≥7 时新信号 ×0.75', cfg: { positionsCoef: { from: 7, coef: 0.75 } } },
];
const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const fmtStat = (st) => (st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== 单格运行(每格独立 loadStocks,隔离周索引挂载) ==================== */

function runCell(cell) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, { ...BASE_CFG, ...cell.cfg });
  return { ...cell, result, metrics: computeMetrics(result) };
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

/* ==================== 档间差异归因(相对 P4-0 的成交集合变化) ==================== */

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
      .map(([k, l]) => ({ key: k, n: l.length, comboMean: l.reduce((a, t) => a + (t.comboReturn ?? t.netReturn ?? 0), 0) / l.length }))
      .sort((a, b) => b.n - a.n);
  };
  return {
    lost: lost.length, gained: gained.length,
    lostByStock: group(lost, (t) => `${t.code} ${t.name}`),
    lostByYear: group(lost, (t) => t.sigDate.slice(0, 4)),
    lostByTier: group(lost, (t) => t.tier),
    lostByIndustry: group(lost, (t) => industryOf(t.code)),
    gainedByStock: group(gained, (t) => `${t.code} ${t.name}`),
    gainedByTier: group(gained, (t) => t.tier),
  };
}

/* ==================== 主流程 ==================== */

console.log('===== V4.2 批次 4 · P4 组合级资金分配扫描(S/I/C 三系列 7 格,N=8 + cap=∞ + sortA)=====\n');

// 锚点:P4-0 vs P3 的 A 模式格(引擎加 P4 参数后必须逐位复现)
const p3 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/p3_sort_mode.json'), 'utf8'));
const ref = p3.cells.A;
const cell0 = runCell(GRID[0]);
const ckItems = [
  ['totalReturn', cell0.metrics.returns.totalReturn, ref.returns.totalReturn],
  ['annualReturn', cell0.metrics.returns.annualReturn, ref.returns.annualReturn],
  ['oosAnnualReturn', cell0.metrics.returns.oosAnnualReturn, ref.returns.oosAnnualReturn],
  ['maxDrawdown', cell0.metrics.risk.maxDrawdown, ref.risk.maxDrawdown],
  ['calmar', cell0.metrics.risk.calmar, ref.risk.calmar],
  ['filled', cell0.result.signalStats.filled, ref.signalStats.filled],
  ['rejectedCash', cell0.result.signalStats.rejectedCash, ref.signalStats.rejectedCash],
];
const ckPass = ckItems.every(([, a, b]) => Math.abs(a - b) < 1e-9);
console.log(`【锚点】P4-0 vs P3 A 模式: ${ckPass ? '✓ 逐位一致(P4 参数无副作用)' : '✗ 不一致,禁止采信'}`);
ckItems.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`   ${k}: ${a} vs ${b}`));
if (!ckPass) { console.log('\n锚点未通过,终止扫描'); process.exit(1); }
console.log('');

// 7 格主网格
const grid = [cell0];
for (const cell of GRID.slice(1)) {
  const c = runCell(cell);
  grid.push(c);
  const ss = c.result.signalStats;
  console.log(`  ${cell.id} 成交 ${ss.filled}(容量拒 ${ss.rejectedCapacity} / 行业拒 ${ss.rejectedIndustry} / 资金拒 ${ss.rejectedCash}) 系数<1 成交 ${ss.coefFills} / 现金缩减成交 ${ss.cashReducedFills}`);
}
console.log('');

/* —— 对比总表 —— */
const head = '格    成交  系数<1 现金缩 容量拒 行业拒 资金拒 放弃率  总收益   年化    OOS年化  期望    OOS期望  PF    OOS-PF  回撤   OOS回撤  Calmar 连亏';
console.log('【七格对比】(基准:P4-0 = P1 N=8 档 = P2 N8_cap∞ = P3 A 模式)');
console.log(head);
for (const cell of grid) {
  const { result, metrics } = cell;
  const ss = result.signalStats;
  const drop = ((ss.rejectedCapacity + ss.rejectedCash + ss.rejectedIndustry) / ss.events * 100).toFixed(1);
  console.log(
    cell.id.padEnd(5),
    String(ss.filled).padEnd(5),
    String(ss.coefFills).padEnd(5),
    String(ss.cashReducedFills).padEnd(5),
    String(ss.rejectedCapacity).padEnd(5),
    String(ss.rejectedIndustry).padEnd(5),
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
    String(metrics.risk.maxConsecutiveLosses),
  );
}
console.log('');

/* —— 作用面:系数触发面与分布 —— */
console.log('【作用面】(系数触发面:状态系数<1 / 现金缩减;成交系数值分布)');
for (const cell of grid) {
  const ss = cell.result.signalStats;
  const all = [...cell.result.closed, ...cell.result.floating];
  const dist = { '1.00': 0, '0.75': 0, '0.50': 0, 其他: 0 };
  for (const t of all) {
    if (Math.abs(t.coef - 1) < 1e-9) dist['1.00']++;
    else if (Math.abs(t.coef - 0.75) < 1e-9) dist['0.75']++;
    else if (Math.abs(t.coef - 0.5) < 1e-9) dist['0.50']++;
    else dist.其他++;
  }
  console.log(`  ${cell.id}: 状态系数<1 ${ss.coefFills} 笔 / 现金缩减 ${ss.cashReducedFills} 笔 / 成交系数分布 1.00×${dist['1.00']} 0.75×${dist['0.75']} 0.50×${dist['0.50']}${dist.其他 ? ` 其他×${dist.其他}` : ''}`);
}
console.log('');

/* —— 机会成本归因 —— */
console.log('【机会成本归因】(被拒信号假想 combo,仅归因)');
for (const cell of grid) {
  const parts = opportunityCost(cell.result.rejected)
    .filter((g) => g.reason !== '同股重叠')
    .map((g) => `${g.reason} ${g.n}笔${g.hypothetical ? `(${fmtStat(g.hypothetical)})` : ''}`);
  console.log(`  ${cell.id} ${parts.join(' | ')}`);
}
console.log('');

/* —— 档间差异归因(相对 P4-0) —— */
console.log('【档间差异归因】(相对 P4-0 丢失/新增的成交信号)');
for (const cell of grid.slice(1)) {
  const dc = driverCheck(cell0.result, cell.result);
  if (!dc.lost && !dc.gained) { console.log(`  ${cell.id}: 成交集合与 P4-0 完全一致(纯资金量效应)`); continue; }
  const lostS = dc.lostByStock.slice(0, 4).map((g) => `${g.key}×${g.n}(均${(g.comboMean * 100).toFixed(1)}%)`).join('、') || '—';
  const gainedS = dc.gainedByStock.slice(0, 4).map((g) => `${g.key}×${g.n}(均${(g.comboMean * 100).toFixed(1)}%)`).join('、') || '—';
  const yr = dc.lostByYear.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、') || '—';
  const ind = dc.lostByIndustry.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、') || '—';
  console.log(`  ${cell.id} 丢 ${dc.lost} 笔:${lostS}`);
  console.log(`        增 ${dc.gained} 笔:${gainedS}`);
  if (dc.lost) console.log(`        丢集中年:${yr} | 丢集中行业:${ind}`);
}
console.log('');

/* —— IS / OOS 段统计 —— */
console.log('【IS / OOS 段统计】(combo 口径;OOS 段=早期 <2021-08,IS 段=近段 ≥2021-08)');
for (const cell of grid) {
  const s = cell.metrics.segments;
  const f = (st) => (st && st.n ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');
  console.log(`${cell.id.padEnd(5)} IS: ${f(s.is).padEnd(32)} OOS: ${f(s.oos)}`);
}
console.log('');

/* —— 组合结构(关键格) —— */
console.log('【组合结构】(资金利用率 / 平均持仓 / HHI / T 执行率)');
for (const cell of grid) {
  const st = cell.metrics.structure;
  const tl = cell.metrics.tLayer;
  console.log(`  ${cell.id}: 利用率${(st.capitalUtilization * 100).toFixed(1)}% 平均持仓${st.avgPositions.toFixed(2)} HHI${st.concentrationHHI.toFixed(3)} T执行率${tl.plannedRounds ? (tl.executedRounds / tl.plannedRounds * 100).toFixed(0) : '—'}%`);
}
console.log('');

/* —— 落盘 —— */
const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn, coef: t.coef,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds,
});
const slimFloating = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate,
  coef: t.coef, marketValue: Math.round(t.marketValue), capital: Math.round(t.capital), exitReason: t.exitReason,
});
const slimRejected = (r) => ({ code: r.code, tier: r.tier, execDate: r.execDate, reason: r.reason, forecastCombo: r.forecastCombo });

const cells = {};
for (const cell of grid) {
  const dc = cell.id === 'P4-0' ? null : driverCheck(cell0.result, cell.result);
  cells[cell.id] = {
    report: buildReport({
      id: `P4-${cell.id}`,
      name: `P4 组合级资金分配 · ${cell.id}（${cell.name}）`,
      hypothesis: '基础仓位 × 组合离散系数(只缩减不放大)可改善组合收益质量:现金不足缩减捕获高质量被拒信号(D3)/行业阶梯控制增量暴露/并发软压抑制拥挤入场;有效则表现为 OOS 期望/回撤改善且不牺牲全周期稳定性',
      changedVar: `组合系数机制 ${cell.name};N=8/cap=∞/sortA/K/tWeight/初始资金全部同批次 3`,
      paramSpace: 'S75/S50(现金缩减 0.75/0.50) | I40/I30(行业阶梯 40/50/60% 与 30/40/50%) | C6/C7(并发软压 from=6/7,×0.75)——§14 离散系数 1.00/0.75/0.50/0',
      conclusion: '见 docs/已实现的计划/研究报告_V4.2批次4_P4资金分配.md',
      nextStage: '按 §6 优先级由用户确认后进入批次 5(P5 健康度调 T)',
      optimalParam: '见对比表',
      plateau: '—(离散机制分离,无连续相邻档;作用面统计替代)',
      yearlyDriver: dc ? `相对 P4-0 丢失信号集中年:${dc.lostByYear.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即基准)',
      stockDriver: dc ? `相对 P4-0 丢失信号集中股:${dc.lostByStock.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即基准)',
    }, cell.metrics, cell.result),
    signalStats: cell.result.signalStats,
    returns: cell.metrics.returns,
    structure: cell.metrics.structure,
    segments: cell.metrics.segments,
    yearly: cell.metrics.yearly,
    risk: cell.metrics.risk,
    opportunityCost: opportunityCost(cell.result.rejected),
    driverCheck: dc,
    trades: cell.result.closed.map(slimClosed),
    floating: cell.result.floating.map(slimFloating),
    rejected: cell.result.rejected.map(slimRejected),
  };
}

const payload = {
  meta: {
    experiment: 'P4', batch: 'V4.2 批次 4', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/(49 股 + 指数,2010-01 ~ 2026-08,总回报复权 CSV)',
    口径声明: [
      'P4 唯一改变变量:每笔新 B 信号目标资金 = SIZING[tier]/K × 组合系数;N=8/cap=∞/sortA/K/tWeight/初始资金全部同批次 3',
      '离散系数 1.00/0.75/0.50/0(§14 禁细粒度);第一阶段禁止放大(系数上限 1.00);只缩减不禁止的组合层语义',
      '三机制分离:S 系列现金不足缩减成交(D3)/I 系列行业暴露阶梯(前日+当日已批实际资金口径)/C 系列并发软压',
      'T 单位随本笔最终系数同缩(finalCoef=target/capital),主仓缩减而 T 满额=变相放大 T 敞口,违反第一阶段原则',
      '锚点校验:P4-0 逐位复现 P3 A 模式(引擎 P4 参数无副作用)',
      'combo 口径为单笔信号质量(名义,不含系数);账户级 pnl/NAV 已含系数效果——两口径在 P4 格不可直接互比',
      '被拒信号假想 combo 仅归因;各格交易明细为裁剪版,NAV 曲线不落盘(重跑复现)',
    ],
  },
  anchors: { p3a: { pass: ckPass } },
  cells,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p4_allocation_coef.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
console.log(`【落盘】${outPath}(${sizeKB} KB)`);
console.log('\n===== P4 扫描完成 =====');
