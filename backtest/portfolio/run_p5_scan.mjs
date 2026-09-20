/**
 * V4.2 批次 5 · P5 持仓健康度 → T 权限扫描(需求 §15~§17)
 * 基座:N=8 + cap=∞ + sortA + P4 三系数全默认(批次 1~4 收口结论)
 * 唯一改变变量:T 层买入权限——主仓/入场/退出全部不动,只改 T:
 *   healthGate {dd, coef}:T 买入触发日健康度 dd20(1−收盘/近20日K最高价高点,3M 口径)> dd 时,
 *   该轮 T 单位 × coef(0.5=减半 / 0=跳过该轮);阈值先验固定 7.5%/10%,忠实复用 3M 早退变体 B7/B10。
 * 核心研究假设(§17):健康度更适合控制增强层(T)风险,而非主仓生死——3M 已证「低健康度→卖主仓」
 *   全灭,本批验证「低健康度→降 T 权限」是否成立。
 * 锚点校验:P5-0(healthGate=null)必须逐位复现 P4 落盘 P4-0 格(引擎 P5 改动无副作用)。
 * 科学判别力归因:对基准成交集合重演 T 预演,轮收益率按触发日 dd20 分组——被门控轮次 vs 未门控
 *   轮次的单轮质量对比(P5 的核心证据,与组合指标正交)。
 * 输出:对比总表 + 门控触发面 + 轮次判别力 + 机会成本 + IS/OOS 段 + §27 报告 + JSON 落盘。
 * 验收优先级(§6 同款):OOS 期望 > OOS 最大回撤 > 全周期稳定性 > 资金利用率 > 交易数量。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';
import { tOverlayDetail } from './simulate.mjs';
import { industryOf } from './industryMap.mjs';

const BASE_CFG = { K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 1.0, industryCap: Infinity, sortMode: 'A' };
const GRID = [
  { id: 'P5-0', name: '对照(健康度不参与 T)', cfg: {} },
  { id: 'T50B7', name: 'dd20>7.5% 时 T 单位×0.50', cfg: { healthGate: { dd: 0.075, coef: 0.5 } } },
  { id: 'T0B7', name: 'dd20>7.5% 时跳过该轮 T', cfg: { healthGate: { dd: 0.075, coef: 0 } } },
  { id: 'T50B10', name: 'dd20>10% 时 T 单位×0.50', cfg: { healthGate: { dd: 0.10, coef: 0.5 } } },
  { id: 'T0B10', name: 'dd20>10% 时跳过该轮 T', cfg: { healthGate: { dd: 0.10, coef: 0 } } },
];
const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const fmtStat = (st) => (st ? `${st.n}轮 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0轮');

/* ==================== 单格运行(每格独立 loadStocks,隔离周索引挂载) ==================== */

function runCell(cell) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, { ...BASE_CFG, ...cell.cfg });
  return { ...cell, result, metrics: computeMetrics(result), stocks };
}

/* ==================== 门控轮次判别力归因(P5 核心科学问题) ====================
 * 对基准成交集合重演 T 预演(纯价格,与资金无关),轮收益率按触发日 dd20 分组:
 * 被门控轮次(dd20>阈值)的单轮质量 vs 未门控轮次——回答「健康度信息在 T 层是否有判别力」。
 * 注:基准引擎已挂载 stock.weekOf;浮动持仓无退出边界,仅统计已平仓笔(披露)。 */
function roundGroupStats(stocks, baseClosed, thr) {
  const gated = [], normal = [];
  for (const t of baseClosed) {
    if (t.tier === 'C') continue; // 引擎 T_ON_B:C 级不做 T,判别力仅统计引擎真实调度宇宙(A/B 级)
    const s = stocks.find((x) => x.code === t.code);
    const sig = s.cands.find((c) => c.date === t.sigDate);
    if (!sig) continue;
    const dj = s.dateIdx.get(t.exitDate);
    if (dj == null) continue;
    const exitIdx = s.weekOf[dj];
    const td = tOverlayDetail({ s, sig, tr: { exitIdx } });
    const tBuys = td.events.filter((e) => e.type === 'tBuy');
    for (let i = 0; i < td.rounds.length; i++) {
      const rec = { ret: td.rounds[i], dd20: tBuys[i]?.dd20 ?? 0, date: tBuys[i]?.date ?? t.sigDate, code: t.code, year: (tBuys[i]?.date ?? t.sigDate).slice(0, 4) };
      (rec.dd20 > thr ? gated : normal).push(rec);
    }
  }
  const grp = (list) => {
    const st = stat(list.map((x) => x.ret));
    const ddMean = list.reduce((a, x) => a + x.dd20, 0) / list.length;
    const byYear = {};
    for (const x of list) byYear[x.year] = (byYear[x.year] || 0) + 1;
    return { st, n: list.length, ddMean, byYear, list };
  };
  return { gated: grp(gated), normal: grp(normal) };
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

/* ==================== 档间差异归因(相对 P5-0 的成交集合变化) ==================== */

const filledKey = (t) => `${t.code}|${t.sigDate}`;

function driverCheck(base, run) {
  const baseKeys = new Set([...base.closed, ...base.floating].map(filledKey));
  const runKeys = new Set([...run.closed, ...run.floating].map(filledKey));
  const lost = [...base.closed, ...base.floating].filter((t) => !runKeys.has(filledKey(t)));
  const gained = [...run.closed, ...run.floating].filter((t) => !baseKeys.has(filledKey(t)));
  return { lost: lost.length, gained: gained.length };
}

/* ==================== 主流程 ==================== */

console.log('===== V4.2 批次 5 · P5 持仓健康度→T 权限扫描(5 格,N=8 + cap=∞ + sortA + P4 全默认)=====\n');

// 锚点:P5-0 vs P4 落盘 P4-0 格(引擎加 P5 参数后必须逐位复现)
const p4 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/p4_allocation_coef.json'), 'utf8'));
const ref = p4.cells['P4-0'];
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
console.log(`【锚点】P5-0 vs P4-0: ${ckPass ? '✓ 逐位一致(P5 参数无副作用)' : '✗ 不一致,禁止采信'}`);
ckItems.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`   ${k}: ${a} vs ${b}`));
if (!ckPass) { console.log('\n锚点未通过,终止扫描'); process.exit(1); }
console.log('');

/* —— 门控轮次判别力归因(核心科学问题,先于组合指标) —— */
console.log('【轮次判别力】(基准成交集合重演 T 预演,轮收益率按触发日 dd20 分组;仅已平仓笔)');
for (const thr of [0.075, 0.10]) {
  const rg = roundGroupStats(cell0.stocks, cell0.result.closed, thr);
  const yearsG = Object.entries(rg.gated.byYear).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([y, n]) => `${y}×${n}`).join('、');
  console.log(`  阈值 dd20>${(thr * 100).toFixed(1)}%: 被门控 ${fmtStat(rg.gated.st)}(触发日 dd20 均值 ${(rg.gated.ddMean * 100).toFixed(1)}%,集中年 ${yearsG})`);
  console.log(`              未门控 ${fmtStat(rg.normal.st)}(触发日 dd20 均值 ${(rg.normal.ddMean * 100).toFixed(1)}%)`);
  const gm = rg.gated.st.mean, nm = rg.normal.st.mean;
  console.log(`              判别方向:被门控轮次单轮期望 ${gm >= nm ? '高于' : '低于'}未门控 ${Math.abs(gm - nm) * 100 > 0.5 ? '显著' : '不显著'}(${((gm - nm) * 100).toFixed(2)}pp)——门控${gm >= nm ? '付出机会成本(跳过/压低更好轮次)' : '规避劣质轮次(方向有利)'}`);
  const worst = rg.gated.list.slice().sort((a, b) => a.ret - b.ret)[0];
  const best = rg.gated.list.slice().sort((a, b) => b.ret - a.ret)[0];
  if (worst && best) console.log(`              被门控轮次极值:最差 ${worst.code} ${worst.date} ${(worst.ret * 100).toFixed(1)}% / 最好 ${best.code} ${best.date} +${(best.ret * 100).toFixed(1)}%`);
}
console.log('');

// 5 格主网格
const grid = [cell0];
for (const cell of GRID.slice(1)) {
  const c = runCell(cell);
  grid.push(c);
  const ss = c.result.signalStats;
  console.log(`  ${cell.id} 成交 ${ss.filled}(容量拒 ${ss.rejectedCapacity} / 资金拒 ${ss.rejectedCash}) T 门控跳过 ${ss.tHealthSkipped} 轮 / 降权 ${ss.tHealthReduced} 轮`);
}
console.log('');

/* —— 对比总表 —— */
console.log('【五格对比】(基准:P5-0 = P4-0 = P1 N=8 档;入场/退出与基准完全一致,仅 T 层资金调度不同)');
const head = '格      成交  T计划 T执行 T跳过 门控跳 门控降 | 总收益   年化    OOS年化  期望    OOS期望  PF    OOS-PF  回撤   OOS回撤  Calmar 连亏';
console.log(head);
for (const cell of grid) {
  const { result, metrics } = cell;
  const ss = result.signalStats;
  const tPlan = result.closed.reduce((a, t) => a + t.tPlannedRounds, 0);
  const tExec = result.closed.reduce((a, t) => a + t.tRounds, 0);
  const tSkip = result.closed.reduce((a, t) => a + t.tSkipped, 0);
  console.log(
    cell.id.padEnd(7),
    String(ss.filled).padEnd(5),
    String(tPlan).padEnd(5),
    String(tExec).padEnd(5),
    String(tSkip).padEnd(5),
    String(ss.tHealthSkipped).padEnd(5),
    String(ss.tHealthReduced).padEnd(5),
    '|',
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

/* —— T 层专项:T pnl 贡献与执行率 —— */
console.log('【T 层专项】(T pnl 合计 / T 执行率 / 现金不足跳过)');
for (const cell of grid) {
  const closed = cell.result.closed;
  const tPnl = closed.reduce((a, t) => a + t.tPnl, 0);
  const tPlan = closed.reduce((a, t) => a + t.tPlannedRounds, 0);
  const tExec = closed.reduce((a, t) => a + t.tRounds, 0);
  const tSkipCash = closed.reduce((a, t) => a + t.tSkipped, 0) - cell.result.signalStats.tHealthSkipped;
  console.log(`  ${cell.id}: T pnl 合计 ${Math.round(tPnl).toLocaleString()} | 执行 ${tExec}/${tPlan} 轮(${tPlan ? (tExec / tPlan * 100).toFixed(1) : '—'}%) | 现金不足跳过 ${tSkipCash} 轮 | 健康度跳过 ${cell.result.signalStats.tHealthSkipped} 轮`);
}
console.log('');

/* —— 机会成本归因 —— */
console.log('【机会成本归因】(被拒信号假想 combo,仅归因)');
for (const cell of grid) {
  const parts = opportunityCost(cell.result.rejected)
    .filter((g) => g.reason !== '同股重叠')
    .map((g) => `${g.reason} ${g.n}笔${g.hypothetical ? `(${g.n}笔 ${(g.hypothetical.wr * 100).toFixed(0)}% ${(g.hypothetical.mean * 100).toFixed(2)}%)` : ''}`);
  console.log(`  ${cell.id} ${parts.join(' | ')}`);
}
console.log('');

/* —— 档间差异(入场集合应与基准一致,仅资金量传导) —— */
console.log('【档间差异】(相对 P5-0 成交集合变化;P5 不改入场决策,差异仅来自 T pnl→NAV→资金拒边界传导)');
for (const cell of grid.slice(1)) {
  const dc = driverCheck(cell0.result, cell.result);
  console.log(`  ${cell.id}: 丢 ${dc.lost} 笔 / 增 ${dc.gained} 笔${!dc.lost && !dc.gained ? '(成交集合与基准逐笔一致)' : ''}`);
}
console.log('');

/* —— IS / OOS 段统计 —— */
console.log('【IS / OOS 段统计】(combo 口径;OOS 段=早期 <2021-08,IS 段=近段 ≥2021-08)');
for (const cell of grid) {
  const s = cell.metrics.segments;
  const f = (st) => (st && st.n ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');
  console.log(`${cell.id.padEnd(7)} IS: ${f(s.is).padEnd(32)} OOS: ${f(s.oos)}`);
}
console.log('');

/* —— 组合结构 —— */
console.log('【组合结构】(资金利用率 / 平均持仓 / HHI)');
for (const cell of grid) {
  const st = cell.metrics.structure;
  console.log(`  ${cell.id}: 利用率${(st.capitalUtilization * 100).toFixed(1)}% 平均持仓${st.avgPositions.toFixed(2)} HHI${st.concentrationHHI.toFixed(3)}`);
}
console.log('');

/* —— 落盘 —— */
const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn, coef: t.coef,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds, tPlannedRounds: t.tPlannedRounds,
  tSkipped: t.tSkipped, tPnl: Math.round(t.tPnl),
});
const slimFloating = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate,
  coef: t.coef, marketValue: Math.round(t.marketValue), capital: Math.round(t.capital), exitReason: t.exitReason,
});
const slimRejected = (r) => ({ code: r.code, tier: r.tier, execDate: r.execDate, reason: r.reason, forecastCombo: r.forecastCombo });

// 轮次判别力明细(两阈值,报告引用)
const roundDetail = {};
for (const thr of [0.075, 0.10]) {
  const rg = roundGroupStats(cell0.stocks, cell0.result.closed, thr);
  roundDetail[String(thr)] = {
    gated: { n: rg.gated.n, wr: rg.gated.st.wr, mean: rg.gated.st.mean, pf: rg.gated.st.pf, dd20Mean: rg.gated.ddMean, byYear: rg.gated.byYear },
    normal: { n: rg.normal.n, wr: rg.normal.st.wr, mean: rg.normal.st.mean, pf: rg.normal.st.pf, dd20Mean: rg.normal.ddMean },
    gatedRounds: rg.gated.list.map((x) => ({ code: x.code, date: x.date, dd20: x.dd20, ret: x.ret })),
  };
}

const cells = {};
for (const cell of grid) {
  const dc = cell.id === 'P5-0' ? null : driverCheck(cell0.result, cell.result);
  cells[cell.id] = {
    report: buildReport({
      id: `P5-${cell.id}`,
      name: `P5 持仓健康度→T 权限 · ${cell.id}（${cell.name}）`,
      hypothesis: '健康度(3M 组合3 家族,dd20 触发日口径)对 T 层风险有判别力:低健康度时的 T 买入(深回撤接飞刀)后续回撤更大,降低 T 权限可改善组合收益质量;主仓与入场端全部不变',
      changedVar: `T 买入权限 ${cell.name};N=8/cap=∞/sortA/P4 三系数全默认/K/tWeight/初始资金全部同批次 4`,
      paramSpace: 'T50B7/T0B7(dd20>7.5% → T 单位×0.5/×0) | T50B10/T0B10(dd20>10% → ×0.5/×0)——阈值先验固定,忠实复用 3M 早退变体 B7/B10,不做穷举拟合',
      conclusion: '见 docs/已实现的计划/研究报告_V4.2批次5_P5健康度调T.md',
      nextStage: '按 §6 优先级由用户确认后进入批次 6(P6 相关性集中度)',
      optimalParam: '见对比表',
      plateau: '—(离散阈值两档,判别力归因替代)',
      yearlyDriver: dc ? (dc.lost ? '入场集合有差异(资金传导)' : '—(入场集合与基准逐笔一致)') : '—(本格即基准)',
      stockDriver: dc ? (dc.lost ? '入场集合有差异(资金传导)' : '—(入场集合与基准逐笔一致)') : '—(本格即基准)',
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
    experiment: 'P5', batch: 'V4.2 批次 5', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/(49 股 + 指数,2010-01 ~ 2026-08,总回报复权 CSV)',
    口径声明: [
      'P5 唯一改变变量:T 买入触发日健康度 dd20(1−触发日收盘/近20根日K最高价高点,3M 持仓健康度口径)>阈值时 T 单位×coef(0.5/0)',
      '主仓/入场/退出/容量/行业/排序/P4 三系数全部与批次 4 基准逐位一致;T 卖出按实际买入单位结算(tHeld.unit)',
      '阈值先验固定 7.5%/10%(3M 早退变体 B7/B10 同款),不做穷举拟合;触发日收盘已知次日开盘执行,无未来函数',
      'combo 口径为计划轮次全额(T 轮收益率序列不变);账户级 pnl/NAV 含门控效果——被跳过轮次在 combo 期望中仍计入,两口径不可直接互比',
      '锚点校验:P5-0 逐位复现 P4-0(引擎 P5 参数无副作用)',
      '轮次判别力归因仅统计已平仓 A/B 级笔(引擎 T_ON_B 同口径,C 级不做 T;浮动持仓无退出边界);被拒信号假想 combo 仅归因',
    ],
  },
  anchors: { p4: { pass: ckPass } },
  roundDiscrimination: roundDetail,
  cells,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p5_health_t_gate.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
console.log(`【落盘】${outPath}(${sizeKB} KB)`);
console.log('\n===== P5 扫描完成 =====');
