/**
 * V4.2 批次 1 · P1 最大同时持仓数扫描（需求 §5~§6）
 * 参数空间：∞/10/8/6/5/4；其余全部锁定批次 0 资金语义（K=10 / tWeight=1 / 初始 100 万 / Baseline Allocation）
 * 唯一改变变量：maxPositions——新 B 信号执行时「并发持仓数 < N」才允许买入，超限记「容量拒」
 * 输出：六档对比表 + 机会成本归因（§21）+ 参数平原（§25）+ 单股/单年驱动检查 + §27 统一报告 × 6 + JSON 落盘
 * 验收优先级（§6）：OOS 期望 > OOS 最大回撤 > 全周期稳定性 > 资金利用率 > 交易数量
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics, buildReport } from './metrics.mjs';

const LEVELS = [Infinity, 10, 8, 6, 5, 4];
const label = (v) => (v === Infinity ? '∞' : String(v));
const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const fmtStat = (st) => (st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== 单档运行 ==================== */

// 每档独立 loadStocks：runModeB 会向股票对象挂载周索引字段，隔离避免跨档污染
function runLevel(n) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, { K: 10, maxPositions: n, initialCash: 1_000_000, tWeight: 1.0 });
  return { n, result, metrics: computeMetrics(result) };
}

/* ==================== 机会成本归因（§21：仅归因，不参与排序） ==================== */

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

/* ==================== 档间差异归因（单股/单年驱动检查） ==================== */

const filledKey = (t) => `${t.code}|${t.sigDate}`;

// 本档相对 ∞ 档丢失/新增的成交信号，按股票与信号年归因（假想 combo 用 ∞ 档成交明细，价格驱动与资金无关）
function driverCheck(inf, run) {
  const infKeys = new Set([...inf.closed, ...inf.floating].map(filledKey));
  const runKeys = new Set([...run.closed, ...run.floating].map(filledKey));
  const lost = [...inf.closed, ...inf.floating].filter((t) => !runKeys.has(filledKey(t)));
  const gained = [...run.closed, ...run.floating].filter((t) => !infKeys.has(filledKey(t)));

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
    gainedList: gained.map((t) => `${t.code} ${t.name} ${t.sigDate} combo${(t.comboReturn * 100).toFixed(1)}%`),
  };
}

/* ==================== 参数平原评估（§25：相邻档连续性） ==================== */

// 核心指标向量：相邻档逐项比较，记录跳变（|Δ| 大于阈值的项）
function plateauAssess(rows) {
  const fields = [
    ['年化', (m) => m.returns.annualReturn], ['OOS年化', (m) => m.returns.oosAnnualReturn],
    ['期望', (m) => m.returns.expectancy], ['OOS期望', (m) => m.segments.oos?.mean ?? null],
    ['最大回撤', (m) => m.risk.maxDrawdown], ['OOS回撤', (m) => m.risk.oosMaxDrawdown],
    ['Calmar', (m) => m.risk.calmar],
  ];
  const edges = [];
  for (let i = 0; i < rows.length - 1; i++) {
    const [a, b] = [rows[i], rows[i + 1]];
    const item = { from: label(a.n), to: label(b.n), jumps: [] };
    for (const [name, get] of fields) {
      const va = get(a.metrics), vb = get(b.metrics);
      if (va == null || vb == null) continue;
      const rel = Math.abs(vb - va) / Math.max(Math.abs(va), 1e-9);
      if (rel > 0.15) item.jumps.push(`${name}: ${num(va)} → ${num(vb)}（${pct(rel, 0)}）`);
    }
    edges.push(item);
  }
  return edges;
}

/* ==================== 主流程 ==================== */

console.log('===== V4.2 批次 1 · P1 最大同时持仓数扫描（∞/10/8/6/5/4）=====\n');
const runs = LEVELS.map((n) => {
  const r = runLevel(n);
  console.log(`  档位 ${label(n)} 完成：成交 ${r.result.signalStats.filled}（容量拒 ${r.result.signalStats.rejectedCapacity} / 资金拒 ${r.result.signalStats.rejectedCash}）`);
  return r;
});
const [inf] = runs;
console.log('');

/* —— ∞ 档自检：与 B0 基线（baseline_v41.json）核心四数逐位一致 —— */
const b0Path = path.resolve('backtest/output_portfolio/baseline_v41.json');
let baselineCheck = { available: false };
if (fs.existsSync(b0Path)) {
  const b0 = JSON.parse(fs.readFileSync(b0Path, 'utf8'));
  const cmp = [
    ['总收益', inf.metrics.returns.totalReturn, b0.metrics.returns.totalReturn],
    ['年化', inf.metrics.returns.annualReturn, b0.metrics.returns.annualReturn],
    ['最大回撤', inf.metrics.risk.maxDrawdown, b0.metrics.risk.maxDrawdown],
    ['Calmar', inf.metrics.risk.calmar, b0.metrics.risk.calmar],
    ['成交笔数', inf.result.signalStats.filled, b0.signalStats.filled],
  ];
  const pass = cmp.every(([, a, b]) => Math.abs(a - b) < 1e-9);
  baselineCheck = { available: true, pass, items: cmp.map(([k, a, b]) => ({ item: k, p1: a, b0: b })) };
  console.log(`【∞ 档自检】与 B0 基线逐位一致: ${pass ? '✓ 通过（确定性复现）' : '✗ 不一致，禁止采信本扫描'}`);
  if (!pass) baselineCheck.items.filter((i) => Math.abs(i.p1 - i.b0) >= 1e-9).forEach((i) => console.log(`   ${i.item}: P1=${i.p1} B0=${i.b0}`));
  console.log('');
}

/* —— 六档对比主表（§5.4 输出指标） —— */
const head = '档位  成交  容量拒 资金拒 放弃率  总收益   年化    OOS年化  期望    OOS期望  PF    OOS-PF  回撤   OOS回撤  Calmar 连亏';
console.log(`【六档对比 · 收益与风险】（成交=平仓+浮动；放弃率=(容量+资金拒)/信号事件；期望为 combo 口径）`);
console.log(head);
for (const { n, result, metrics } of runs) {
  const ss = result.signalStats;
  const drop = ((ss.rejectedCapacity + ss.rejectedCash) / ss.events * 100).toFixed(1);
  console.log(
    String(label(n)).padEnd(5),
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
    metrics.risk.maxConsecutiveLosses,
  );
}
console.log('');
console.log('【六档对比 · 组合结构与效率】');
console.log('档位  资金利用率  平均持仓 峰值持仓 换手/年  HHI    T执行率  行业最大暴露');
for (const { n, result, metrics } of runs) {
  const t = metrics.tLayer;
  const tRate = t.plannedRounds > 0 ? `${(t.executedRounds / t.plannedRounds * 100).toFixed(0)}%` : '—';
  console.log(
    String(label(n)).padEnd(5),
    pct(metrics.structure.capitalUtilization, 1).padEnd(10),
    num(metrics.structure.avgPositions, 1).padEnd(7),
    String(metrics.structure.peakPositions).padEnd(7),
    num(metrics.efficiency.turnoverRate, 1).padEnd(7),
    num(metrics.structure.concentrationHHI, 3).padEnd(6),
    tRate.padEnd(7),
    `${metrics.structure.maxIndustryName} ${pct(metrics.structure.maxIndustryExposure, 1)}`,
  );
}
console.log('');

/* —— 机会成本归因（§21） —— */
console.log('【机会成本归因】（被拒信号假想 combo，仅归因不入排序）');
for (const { n, result } of runs) {
  const parts = opportunityCost(result.rejected)
    .filter((g) => g.reason !== '同股重叠')
    .map((g) => `${g.reason} ${g.n}笔${g.hypothetical ? `（假想 ${fmtStat(g.hypothetical)}）` : ''}`);
  console.log(`  N=${label(n).padEnd(2)} ${parts.join(' | ')}`);
}
console.log('');

/* —— 单股/单年驱动检查 —— */
console.log('【档间差异归因】（本档相对 ∞ 档丢失的成交信号）');
for (const run of runs.slice(1)) {
  const dc = driverCheck(inf.result, run.result);
  const top = dc.lostByStock.slice(0, 3).map((g) => `${g.key}×${g.n}（${(g.comboMean * 100).toFixed(1)}%）`).join('、');
  const yr = dc.lostByYear.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、');
  console.log(`  N=${label(run.n).padEnd(2)} 丢 ${dc.lost} 笔 / 新增 ${dc.gained} 笔 | 集中股:${top || '—'} | 集中年:${yr || '—'}`);
}
console.log('');

/* —— 参数平原评估（§25） —— */
const plateau = plateauAssess(runs);
console.log('【参数平原评估】（相邻档 |Δ|>15% 的指标跳变）');
for (const e of plateau) {
  console.log(`  ${e.from} → ${e.to}: ${e.jumps.length ? e.jumps.join('；') : '平缓'}`);
}
console.log('');

/* —— 落盘：§27 统一报告 × 6 + 对比数据 —— */
const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds,
});
const slimFloating = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate,
  marketValue: Math.round(t.marketValue), capital: Math.round(t.capital), exitReason: t.exitReason,
});
const slimRejected = (r) => ({ code: r.code, tier: r.tier, execDate: r.execDate, reason: r.reason, forecastCombo: r.forecastCombo });

const levels = {};
for (const run of runs) {
  const { n, result, metrics } = run;
  const dc = n === Infinity ? null : driverCheck(inf.result, result);
  levels[label(n)] = {
    report: buildReport({
      id: `P1-${label(n)}`,
      name: `P1 最大同时持仓扫描 · N=${label(n)}`,
      hypothesis: '账户同时持有的最大仓位数存在收益/风险平衡区域：并发上限过松不改变资金竞争结果（∞≈10），过紧则放弃有效信号抬高机会成本（§6 验收优先级：OOS 期望 > OOS 回撤 > 全周期稳定性 > 资金利用率 > 交易数量）',
      changedVar: `最大同时持仓数 maxPositions = ${label(n)}（V4.1 十八项锁定全部不变；K/tWeight/初始资金/排序方式同批次 0）`,
      paramSpace: '∞ / 10 / 8 / 6 / 5 / 4（第一轮固定档位，§5.2；禁止插入 1/2/3/7/9/11/12）',
      conclusion: '见 docs/已实现的计划/设计方案_V4.2组合层研究与账户级回测引擎.md §九 批次 1 记录',
      nextStage: '按 §6 优先级由用户确认有效区域后进入 P2（行业暴露）',
      optimalParam: '见六档对比表',
      plateau: '见【参数平原评估】',
      yearlyDriver: dc ? `相对 ∞ 档丢失信号集中年：${dc.lostByYear.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—（本档即基准）',
      stockDriver: dc ? `相对 ∞ 档丢失信号集中股：${dc.lostByStock.slice(0, 2).map((g) => `${g.key}×${g.n}`).join('、') || '—'}` : '—（本档即基准）',
    }, metrics, result),
    signalStats: result.signalStats,
    segments: metrics.segments,
    yearly: metrics.yearly,
    risk: metrics.risk,
    opportunityCost: opportunityCost(result.rejected),
    driverCheck: dc ? { lost: dc.lost, gained: dc.gained, lostByStock: dc.lostByStock, lostByYear: dc.lostByYear, gainedList: dc.gainedList } : null,
    trades: result.closed.map(slimClosed),
    floating: result.floating.map(slimFloating),
    rejected: result.rejected.map(slimRejected),
  };
}

const payload = {
  meta: {
    experiment: 'P1', batch: 'V4.2 批次 1', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/（49 股 + 指数，2010-01 ~ 2026-08，总回报复权 CSV）',
    口径声明: [
      'P1 扫描：唯一改变变量为最大同时持仓数 maxPositions；K=10 / tWeight=1 / 初始资金 100 万 / Baseline Allocation（execDate 先到先得 + 同日代码升序）全部同批次 0',
      'V4.1 研究口径基线（371 笔）的账户级资金模拟；不含沪深300 MA40 过滤与 S 协议（研究口径边界，设计方案 §2.2）',
      '信号放弃率 =（容量拒 + 资金拒）/ B 信号事件数；同股重叠为信号层语义不计入放弃',
      '被拒信号假想 combo 仅用于机会成本归因（§21），不参与当时排序——入场时不知道未来表现',
      '各档交易明细为裁剪版（字段精简）；NAV 曲线不落盘（体积控制），需要时重跑 `node backtest/portfolio/run_p1_scan.mjs` 复现',
    ],
  },
  baselineCheck,
  levels,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p1_max_positions.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(outPath).size / 1024);
console.log(`【落盘】${outPath}（${sizeKB} KB）`);
console.log('\n===== P1 扫描完成 =====');
