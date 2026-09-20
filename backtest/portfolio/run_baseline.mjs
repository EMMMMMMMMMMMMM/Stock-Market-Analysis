/**
 * V4.2 批次 0 入口
 * 默认（无参数）：模式 A 对齐验收（checklist 0.3 硬门槛，复现 371 笔）
 * --baseline：模式 B ∞ 容量基线报告（0.4~0.7：资金池引擎 + 指标器 + 机会成本 + §27 报告 + JSON 落盘）
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat, seg, OOS_END, applyCooldown } from './signals.mjs';
import { simulateWeekly, tOverlay, tOverlayDetail, combo } from './simulate.mjs';
import { runModeA, runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';

const fmtStat = (st) => st && st.n ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

/* ==================== 模式 A：对齐验收 ==================== */

// 参考实现：逐股循环（与 research_dormancy_rule.mjs 完全一致）
function runPerStock(stocks, tiers) {
  const trades = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
      if (sig.i <= lastExitI) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const e = s.bars[sig.i + 1];
      const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      const t = { netReturn: tr.netReturn, touched1R: tr.touched1R, date: sig.date, code: s.code, name: s.name, sig, s, tr };
      t.atrRatio = sig.atrRatio;
      t.tReturns = tOverlay(t);
      trades.push(t);
    }
  }
  trades.sort((a, b) => (a.date < b.date ? -1 : 1));
  return trades;
}

function checkAlignment(tradesA, tradesB) {
  const issues = [];
  const n = Math.min(tradesA.length, tradesB.length);
  let netOk = 0, reasonOk = 0, tLenOk = 0, idOk = 0;
  for (let i = 0; i < n; i++) {
    const a = tradesA[i], b = tradesB[i];
    if (a.date === b.date && a.code === b.code) idOk++;
    else issues.push(`第${i}笔: A=${a.date}/${a.code} B=${b.date}/${b.code}`);
    if (Math.abs(a.netReturn - b.netReturn) <= 1e-9) netOk++;
    else issues.push(`第${i}笔 ${a.date}/${a.code}: 净值 A=${a.netReturn.toFixed(10)} B=${b.netReturn.toFixed(10)}`);
    if (a.tr.reason === b.tr.reason) reasonOk++;
    else issues.push(`第${i}笔 ${a.date}/${a.code}: 退出 A=${a.tr.reason} B=${b.tr.reason}`);
    if (a.tReturns.length === b.tReturns.length) tLenOk++;
    else issues.push(`第${i}笔 ${a.date}/${a.code}: T轮次 A=${a.tReturns.length} B=${b.tReturns.length}`);
  }
  return { pass: issues.length === 0 && tradesA.length === tradesB.length, issues, summary: { total: n, idOk, netOk, reasonOk, tLenOk } };
}

function runAlign(stocks, tiers) {
  console.log('===== V4.2 批次 0 · 模式 A 对齐验收 =====\n');
  const { trades: tradesA, stats: es } = runModeA(stocks, tiers);
  console.log(`【模式 A 引擎】事件数 ${es.events} | 同股跳过 ${es.skippedOverlap} | 持仓中跳过 ${es.skippedHolding}`);
  const tradesB = runPerStock(stocks, tiers);
  console.log(`【参考逐笔】成交 ${tradesB.length} 笔\n`);

  const align = checkAlignment(tradesA, tradesB);
  const ck = (ok, total) => `${ok === total ? '✓' : '✗'} ${ok}/${total}`;
  console.log('【逐笔对齐检查】');
  console.log(`笔数:       ${tradesA.length === tradesB.length ? '✓' : '✗'} ${tradesA.length} = ${tradesB.length}（应为 371）`);
  console.log(`日期代码:   ${ck(align.summary.idOk, align.summary.total)}`);
  console.log(`净值(1e-9): ${ck(align.summary.netOk, align.summary.total)}`);
  console.log(`退出原因:   ${ck(align.summary.reasonOk, align.summary.total)}`);
  console.log(`T轮次:      ${ck(align.summary.tLenOk, align.summary.total)}`);
  if (align.issues.length > 0) align.issues.slice(0, 10).forEach((i) => console.log(`  ${i}`));

  // T 明细自检：tOverlayDetail 轮收益率序列与 tOverlay 逐位一致（模式 B 资金调度的锚定）
  let tDetailOk = 0, tDetailBad = 0;
  for (const t of tradesA) {
    const det = tOverlayDetail(t);
    if (det.rounds.length === t.tReturns.length && det.rounds.every((v, i) => Math.abs(v - t.tReturns[i]) <= 1e-12)) tDetailOk++;
    else tDetailBad++;
  }
  console.log(`T明细自检:  ${tDetailBad === 0 ? '✓' : '✗'} ${tDetailOk}/${tradesA.length} 笔 tOverlayDetail ≡ tOverlay\n`);

  const allA = stat(tradesA.map(combo)), isA = stat(seg(tradesA, OOS_END, '9999').map(combo));
  const allB = stat(tradesB.map(combo)), isB = stat(seg(tradesB, OOS_END, '9999').map(combo));
  const pad = (s) => s.padEnd(32);
  console.log('【组合层四数对齐】');
  console.log(`          ${pad('模式A')} ${pad('参考')} 基线`);
  console.log(`全期      ${pad(fmtStat(allA))} ${pad(fmtStat(allB))} 56% / +8.01% / PF2.72`);
  console.log(`IS        ${pad(fmtStat(isA))} ${pad(fmtStat(isB))} 45% / +2.91%\n`);

  console.log('===== 验收结论 =====');
  if (align.pass && tradesA.length === 371 && tDetailBad === 0) {
    console.log('✅ 对齐验收通过（371 笔逐位一致 + T 明细自检一致）');
  } else {
    console.log('❌ 对齐验收未通过，禁止进入模式 B');
    if (tradesA.length !== 371) console.log(`   笔数: ${tradesA.length} ≠ 371`);
    if (!align.pass) console.log(`   逐笔: ${align.issues.length} 处不一致`);
    if (tDetailBad > 0) console.log(`   T 明细: ${tDetailBad} 笔不一致`);
    process.exitCode = 1;
  }
}

/* ==================== 模式 B：∞ 容量基线报告 ==================== */

function runBaseline(stocks, tiers) {
  console.log('===== V4.2 批次 0 · 模式 B 基线报告（∞ 容量 + Baseline Allocation）=====\n');

  const result = runModeB(stocks, tiers, { K: 10, maxPositions: Infinity, initialCash: 1_000_000, tWeight: 1.0 });
  const m = computeMetrics(result);

  console.log('【信号层】');
  console.log(`B 信号事件 ${result.signalStats.events} | 成交 ${result.signalStats.filled}（已平仓 ${result.closed.length} + 浮动 ${result.floating.length}）`);
  console.log(`同股重叠拒 ${result.signalStats.rejectedOverlap} | 容量拒 ${result.signalStats.rejectedCapacity} | 资金拒 ${result.signalStats.rejectedCash} | 数据末端持仓中 ${result.signalStats.skippedHolding}\n`);

  console.log('【交易层】（combo 口径，与 371 可比）');
  console.log(`全期: ${fmtStat(m.segments.full)}`);
  console.log(`OOS:  ${fmtStat(m.segments.oos)}`);
  console.log(`IS:   ${fmtStat(m.segments.is)}\n`);

  console.log('【账户层】');
  console.log(`总收益 ${(m.returns.totalReturn * 100).toFixed(1)}% | 年化 ${(m.returns.annualReturn * 100).toFixed(2)}% | OOS 年化 ${m.returns.oosAnnualReturn == null ? '—' : (m.returns.oosAnnualReturn * 100).toFixed(2)}%`);
  console.log(`最大回撤 ${(m.risk.maxDrawdown * 100).toFixed(1)}%（${m.risk.maxDrawdownRange}）| OOS 最大回撤 ${(m.risk.oosMaxDrawdown * 100).toFixed(1)}% | Calmar ${m.risk.calmar?.toFixed(2)}`);
  console.log(`最大连续亏损 ${m.risk.maxConsecutiveLosses} 笔 | 年度最差 ${m.risk.worstYear.period} ${(m.risk.worstYear.ret * 100).toFixed(1)}% | 月度最差 ${m.risk.worstMonth.period} ${(m.risk.worstMonth.ret * 100).toFixed(1)}%`);
  console.log(`平均持仓 ${m.structure.avgPositions.toFixed(1)} | 峰值持仓 ${m.structure.peakPositions} | 资金利用率 ${(m.structure.capitalUtilization * 100).toFixed(1)}%`);
  console.log(`行业最大暴露 ${m.structure.maxIndustryName} ${(m.structure.maxIndustryExposure * 100).toFixed(1)}%（${m.structure.maxIndustryDate}）| HHI ${m.structure.concentrationHHI.toFixed(3)}`);
  console.log(`换手率 ${m.efficiency.turnoverRate.toFixed(1)} 倍/年 | 佣金税费 ${Math.round(m.efficiency.costAmount)} | 滑点 ${Math.round(m.efficiency.slipAmount)}`);
  console.log(`收益拆分：已平仓 ${Math.round(m.pnl.realizedPnl)} | 浮动 ${Math.round(m.pnl.floatingPnl)} | MTM ${(m.pnl.mtmReturn * 100).toFixed(1)}%`);
  console.log(`T 层执行：计划 ${m.tLayer.plannedRounds} 轮 / 执行 ${m.tLayer.executedRounds} 轮 / 现金不足跳过 ${m.tLayer.skippedRounds} 轮\n`);

  console.log('【机会成本归因】（被拒信号虚拟模拟，仅归因不入排序）');
  for (const g of opportunityCost(result.rejected)) {
    console.log(`${g.reason}: ${g.n} 笔${g.st ? ` | 假想 ${fmtStat(g.st)}` : ' | 无成交预演'}`);
  }
  console.log('');

  console.log('【年度拆分】（交易层按信号年）');
  for (const y of m.yearly) {
    console.log(`  ${y.year}: ${y.n}笔 胜率${(y.wr * 100).toFixed(0)}% 期望${(y.mean * 100).toFixed(2)}% 盈亏${Math.round(y.pnl)}`);
  }

  // §27 报告 + JSON 落盘
  const report = buildReport({
    id: 'B0',
    name: 'V4.1 基线 · 账户级全景（∞ 容量 + Baseline Allocation）',
    hypothesis: '批次 0 为基建验收，不验证研究假设：产出 V4.1 研究口径在账户级资金模拟（K=10 资金标尺）下的全景基线，作为 P1~P6 一切实验的唯一对照锚点',
    changedVar: '无（V4.1 规则零改动；仅视角从逐笔统计切换为账户级资金池模拟）',
    paramSpace: 'K=10 / maxPositions=∞ / tWeight=1（评审要点 D1~D3 定案）',
    conclusion: '见 docs/已实现的计划/设计方案_V4.2组合层研究与账户级回测引擎.md §八 实施与验收记录',
    nextStage: '批次 1（P1 最大持仓）启动的前提：本报告经用户确认',
  }, m, result);

  const outDir = path.resolve('backtest/output_portfolio');
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    meta: {
      experiment: 'B0', generatedAt: new Date().toISOString(),
      data: 'backtest/data15tr/（49 股 + 指数，2010-01 ~ 2026-08，总回报复权 CSV）',
      口径声明: [
        'V4.1 研究口径基线（371 笔，ISO 自然周聚合修正后）的账户级资金模拟；不含沪深300 MA40 过滤与 S 协议（研究口径边界，设计方案 §2.2）',
        '退出判定为周 K 收盘回看语义：退出周内持仓按市价估值，退出结算记在退出周最后交易日收盘后',
        '同股不重叠为账户语义（持仓中即拒），与逐笔口径「sig.i ≤ 上一笔退出周」在退出周边界有差异；成交 309 笔 ≠ 371 笔的差额 = 资金约束自然拒绝 79 笔（∞ 容量下 K=10 的资金上限）+ 边界语义差异',
        'K=10 为满仓标尺（D1）；T 单位 = 满额主仓资金 w=1（D2）；现金不足拒绝并记机会成本（D3）',
        '行业最大暴露基于初版行业映射（industryMap.mjs，P2 批次按东财 f127 复核）',
        '净值单位：初始资金 1,000,000',
      ],
    },
    report,
    metrics: { ...m, yearly: m.yearly },
    signalStats: result.signalStats,
    trades: result.closed,
    floating: result.floating,
    rejected: result.rejected,
    navSeries: result.navSeries.map((n) => ({ date: n.date, nav: Math.round(n.nav * 100) / 100, invested: Math.round(n.invested * 100) / 100, positions: n.positions })),
  };
  const outPath = path.join(outDir, 'baseline_v41.json');
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
  const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
  console.log(`\n【落盘】${outPath}（${sizeKB} KB）`);
  console.log('\n===== 模式 B 基线报告完成 =====');
}

function opportunityCost(rejected) {
  const groups = new Map();
  for (const r of rejected) {
    if (!groups.has(r.reason)) groups.set(r.reason, []);
    groups.get(r.reason).push(r);
  }
  return [...groups.entries()].map(([reason, list]) => ({
    reason, n: list.length,
    st: list.some((r) => r.forecastCombo != null) ? stat(list.filter((r) => r.forecastCombo != null).map((r) => r.forecastCombo)) : null,
  })).sort((a, b) => b.n - a.n);
}

/* ==================== 主入口 ==================== */
const stocks = loadStocks();
const tiers = computeTiers(stocks);
if (process.argv.includes('--baseline')) {
  runBaseline(stocks, tiers);
} else {
  runAlign(stocks, tiers);
}
