/**
 * V4.2 批次 3 · P3 B 信号竞争排序扫描(需求 §9~§12)
 * 参数空间:四基准 sortMode ∈ A/B/C/D,N=8 + cap=∞ 固定(P1 中心值 + P2 证伪不采纳)
 * 唯一改变变量:同日多信号时的处理顺序(execDate 先到先得不变,只改同日 tie-break)——
 *   A 代码升序(Baseline Allocation,与 P1/P2 逐位一致,锚点格)
 *   B ATR 等级优先(A→B→C,低波动高定仓级别先得资金)
 *   C = B + 信号新鲜度(execDate−信号周首日天数升序;正常信号同周同 gap,仅停牌股拉大——前置侦察:同日 gap 混排仅 1 天)
 *   D = C + 组合暴露(前日行业市值/前日 NAV 升序,低暴露行业优先;f127 正式版行业)
 * 排序声明(§11 五问):变量优先级如上;同分→代码升序;无随机数;不依赖股票代码(仅末位全序 tie-break);
 *   不依赖历史收益(forecast 仅用于被拒归因,不参与排序);§12 禁止项(未来收益/未来涨幅/退出结果/单股参数)全部不涉及。
 * 锚点校验:A 模式必须逐位复现 P2 的 N8_cap∞ 格(引擎加排序无副作用)。
 * 输出:四基准对比 + 作用面统计(重排天数)+ 机会成本归因 + 单股/单年/分级/行业驱动检查 + §27 报告 + JSON 落盘。
 * 验收优先级(§6 同款):OOS 期望 > OOS 最大回撤 > 全周期稳定性 > 资金利用率 > 交易数量。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';
import { industryOf } from './industryMap.mjs';

const MODES = ['A', 'B', 'C', 'D'];
const MODE_NAME = {
  A: '代码升序（Baseline Allocation 基准）',
  B: 'ATR 等级优先（A→B→C）',
  C: 'ATR 等级 + 信号新鲜度',
  D: 'ATR 等级 + 信号新鲜度 + 组合暴露',
};
const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const fmtStat = (st) => (st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== 单格运行(每格独立 loadStocks,隔离周索引挂载) ==================== */

function runCell(mode) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, {
    K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 1.0, industryCap: Infinity, sortMode: mode,
  });
  return { mode, result, metrics: computeMetrics(result) };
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

/* ==================== 档间差异归因(B/C/D 相对 A 的成交集合变化) ==================== */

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
    lostByTier: group(lost, (t) => t.tier),
    lostByIndustry: group(lost, (t) => industryOf(t.code)),
    gainedByStock: group(gained, (t) => `${t.code} ${t.name}`),
    gainedByTier: group(gained, (t) => t.tier),
  };
}

/* ==================== 主流程 ==================== */

console.log('===== V4.2 批次 3 · P3 B 信号竞争排序扫描(A/B/C/D 四基准,N=8 + cap=∞)=====\n');

// 锚点:A 模式 vs P2 的 N8_cap∞ 格(引擎加排序后必须逐位复现)
const p2 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/p2_industry_cap.json'), 'utf8'));
const ref = p2.cells['N8_cap∞'];
const anchorA = runCell('A');
const ckItems = [
  ['totalReturn', anchorA.metrics.returns.totalReturn, ref.returns.totalReturn],
  ['annualReturn', anchorA.metrics.returns.annualReturn, ref.returns.annualReturn],
  ['oosAnnualReturn', anchorA.metrics.returns.oosAnnualReturn, ref.returns.oosAnnualReturn],
  ['maxDrawdown', anchorA.metrics.risk.maxDrawdown, ref.risk.maxDrawdown],
  ['calmar', anchorA.metrics.risk.calmar, ref.risk.calmar],
  ['filled', anchorA.result.signalStats.filled, ref.signalStats.filled],
  ['rejectedCapacity', anchorA.result.signalStats.rejectedCapacity, ref.signalStats.rejectedCapacity],
  ['rejectedCash', anchorA.result.signalStats.rejectedCash, ref.signalStats.rejectedCash],
];
const ckPass = ckItems.every(([, a, b]) => Math.abs(a - b) < 1e-9);
console.log(`【锚点】A 模式 vs P2 N8_cap∞: ${ckPass ? '✓ 逐位一致(排序无副作用)' : '✗ 不一致,禁止采信'}`);
ckItems.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`   ${k}: ${a} vs ${b}`));
if (!ckPass) { console.log('\n锚点未通过,终止扫描'); process.exit(1); }
console.log('');

// 四基准主网格
const grid = new Map();
grid.set('A', anchorA);
for (const mode of ['B', 'C', 'D']) {
  const cell = runCell(mode);
  grid.set(mode, cell);
  const ss = cell.result.signalStats;
  console.log(`  模式 ${mode} 成交 ${ss.filled}(容量拒 ${ss.rejectedCapacity} / 资金拒 ${ss.rejectedCash}) 重排天 ${cell.result.sortStats.reorderedDays}`);
}
console.log('');

/* —— 四基准对比总表 —— */
const head = '模式  成交  容量拒 资金拒 放弃率  总收益   年化    OOS年化  期望    OOS期望  PF    OOS-PF  回撤   OOS回撤  Calmar 连亏  重排天';
console.log('【四基准对比】(基准:A 模式 = P1 N=8 档 = P2 N8_cap∞)');
console.log(head);
for (const mode of MODES) {
  const { result, metrics } = grid.get(mode);
  const ss = result.signalStats;
  const drop = ((ss.rejectedCapacity + ss.rejectedCash) / ss.events * 100).toFixed(1);
  console.log(
    mode.padEnd(4),
    String(ss.filled).padEnd(5),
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
    String(result.sortStats.reorderedDays),
  );
}
console.log('');

/* —— 作用面统计:重排是否转化为成交集合变化 —— */
console.log('【作用面】(重排天数 → 实际成交集合变化)');
console.log(`  多信号日共 97 天(tier 混排 66 天),同日竞争事件 274/432`);
for (const mode of ['B', 'C', 'D']) {
  const dc = driverCheck(grid.get('A').result, grid.get(mode).result);
  const lostTier = dc.lostByTier.map((g) => `${g.key}×${g.n}`).join('、') || '—';
  const gainedTier = dc.gainedByTier.map((g) => `${g.key}×${g.n}`).join('、') || '—';
  console.log(`  模式 ${mode}: 重排 ${grid.get(mode).result.sortStats.reorderedDays} 天 → 丢 ${dc.lost} 笔/增 ${dc.gained} 笔(丢分级 ${lostTier} | 增分级 ${gainedTier})`);
}
console.log('');

/* —— 机会成本归因 —— */
console.log('【机会成本归因】(被拒信号假想 combo,仅归因不入排序)');
for (const mode of MODES) {
  const parts = opportunityCost(grid.get(mode).result.rejected)
    .filter((g) => g.reason !== '同股重叠')
    .map((g) => `${g.reason} ${g.n}笔${g.hypothetical ? `(${fmtStat(g.hypothetical)})` : ''}`);
  console.log(`  模式 ${mode} ${parts.join(' | ')}`);
}
console.log('');

/* —— 档间差异归因明细 —— */
console.log('【档间差异归因】(B/C/D 相对 A 丢失/新增的成交信号)');
for (const mode of ['B', 'C', 'D']) {
  const dc = driverCheck(grid.get('A').result, grid.get(mode).result);
  if (!dc.lost && !dc.gained) { console.log(`  模式 ${mode}: 成交集合与 A 完全一致`); continue; }
  const lostS = dc.lostByStock.slice(0, 4).map((g) => `${g.key}×${g.n}(均${(g.comboMean * 100).toFixed(1)}%)`).join('、');
  const gainedS = dc.gainedByStock.slice(0, 4).map((g) => `${g.key}×${g.n}(均${(g.comboMean * 100).toFixed(1)}%)`).join('、');
  const yr = dc.lostByYear.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  const ind = dc.lostByIndustry.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  console.log(`  模式 ${mode} 丢 ${dc.lost} 笔:${lostS} | 增 ${dc.gained} 笔:${gainedS}`);
  console.log(`        丢集中年:${yr} | 丢集中行业:${ind}`);
}
console.log('');

/* —— IS/OOS 段统计 —— */
console.log('【IS / OOS 段统计】(combo 口径)');
for (const mode of MODES) {
  const s = grid.get(mode).metrics.segments;
  const f = (st) => (st && st.n ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');
  console.log(`模式 ${mode} IS: ${f(s.is).padEnd(32)} OOS: ${f(s.oos)}`);
}
console.log('');

/* —— 落盘 —— */
const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds,
});
const slimRejected = (r) => ({ code: r.code, tier: r.tier, execDate: r.execDate, reason: r.reason, forecastCombo: r.forecastCombo });

const cells = {};
for (const mode of MODES) {
  const cell = grid.get(mode);
  const dc = mode === 'A' ? null : driverCheck(grid.get('A').result, cell.result);
  cells[mode] = {
    report: buildReport({
      id: `P3-${mode}`,
      name: `P3 竞争排序 · 模式 ${mode}（${MODE_NAME[mode]}）`,
      hypothesis: '同日多 B 信号竞争有限容量/资金时,用执行时已知信息排序(ATR 等级/信号新鲜度/组合暴露)可优于代码升序的先到先得;有效则表现为 OOS 期望/回撤改善且不牺牲全周期稳定性',
      changedVar: `同日事件处理顺序 sortMode = ${mode}(${MODE_NAME[mode]});N=8/cap=∞/K/tWeight/初始资金全部同批次 0`,
      paramSpace: 'A(代码升序基准)/B(ATR 等级)/C(B+新鲜度)/D(C+组合暴露)——§11 四基准',
      conclusion: '见 docs/已实现的计划/研究报告_V4.2批次3_P3竞争排序.md',
      nextStage: '按 §6 优先级由用户确认后进入批次 4(P4 组合级资金分配)',
      optimalParam: '见对比表',
      plateau: '—(排序为离散基准,无相邻档跳变;作用面统计替代)',
      yearlyDriver: dc ? `相对 A 丢失信号集中年:${dc.lostByYear.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即基准)',
      stockDriver: dc ? `相对 A 丢失信号集中股:${dc.lostByStock.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—(本格即基准)',
    }, cell.metrics, cell.result),
    signalStats: cell.result.signalStats,
    returns: cell.metrics.returns,
    structure: cell.metrics.structure,
    segments: cell.metrics.segments,
    yearly: cell.metrics.yearly,
    risk: cell.metrics.risk,
    sortStats: cell.result.sortStats,
    opportunityCost: opportunityCost(cell.result.rejected),
    driverCheck: dc,
    trades: cell.result.closed.map(slimClosed),
    rejected: cell.result.rejected.map(slimRejected),
  };
}

const payload = {
  meta: {
    experiment: 'P3', batch: 'V4.2 批次 3', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/(49 股 + 指数,2010-01 ~ 2026-08,总回报复权 CSV)',
    口径声明: [
      'P3 唯一改变变量:同日事件处理顺序 sortMode;N=8/cap=∞/K/tWeight/初始资金/Baseline Allocation(execDate 先到先得)全部同批次 0',
      '排序规则声明(§11):B=tier(A→B→C);C=+新鲜度(execDate−信号周首日天数升序);D=+组合暴露(前日行业市值/前日 NAV 升序);同分→代码升序;无随机数;不依赖历史收益(forecast 仅用于被拒归因);§12 禁止项全部不涉及',
      '前置侦察(2026-09-08):432 事件/255 交易日,多信号日 97 天(涉及 274 事件),tier 混排 66 天,gap 混排仅 1 天(600309 停牌 189 天)——新鲜度判别力结构性缺失',
      '锚点校验:模式 A 逐位复现 P2 N8_cap∞(引擎排序无副作用)',
      '作用面口径:重排天 = 同日事件序相对代码升序发生变化的交易日数(≥2 事件才参与);成交集合变化见 driverCheck',
      '被拒信号假想 combo 仅归因不入排序;各格交易明细为裁剪版,NAV 曲线不落盘(重跑复现)',
    ],
  },
  anchors: { p2n8: { pass: ckPass } },
  cells,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p3_sort_mode.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
console.log(`【落盘】${outPath}(${sizeKB} KB)`);
console.log('\n===== P3 扫描完成 =====');
