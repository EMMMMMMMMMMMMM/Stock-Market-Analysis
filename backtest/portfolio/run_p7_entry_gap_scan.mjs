/**
 * P7 B 信号入场开盘缺口过滤扫描（docs/设计方案_B信号入场开盘缺口过滤.md）
 *
 * 核心变量：entryGapPct = 次周执行开盘价 / B 信号周收盘价 - 1
 *   （B 信号周K收盘确认，次周开盘价在实际下单时已知——高开超阈值当场放弃，无未来函数）
 * 基准层：L3 最终生产参考层（沪深300 MA40 + N=8 + T w=0.5，run_final_production_audit 口径）
 * 参数空间：∞（不加过滤 = L3 基准）/ 0.5% / 1% / 1.5% / 2% / 3% / 5%（预注册网格，§五-1 不接受单点尖峰）
 * 验收准则（§三，六项自动初筛 + 第七项归因人工裁定）：
 *   IS 账户实际胜率 ≥ 基准 +3pp；IS 实际期望不低于基准；全期实际 PF 不低于基准；
 *   全期已平仓 ≥100 笔；账户年化不低于基准；Calmar 不低于基准；
 *   改善不明显由单一年份/单一股票驱动。
 * 评审要点（§五）：阈值平原、胜率与期望/PF 同向、路径依赖双口径（账户实际 + 理论 combo）、
 *   高开桶本身画像（若高开桶不差，禁止为直觉硬过滤）—— 全部在本脚本输出。
 *
 * 用法：node backtest/portfolio/run_p7_entry_gap_scan.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { applyCooldown, computeTiers, DATA_DIR, loadStocks, OOS_END, readCsv, stat, toWeekly } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics } from './metrics.mjs';
import { simulateWeekly, RULE as tierOf, SIZING } from './simulate.mjs';

const OUT = path.resolve('backtest/output_portfolio/p7_entry_gap_scan.json');
const AUDIT = path.resolve('backtest/output_portfolio/final_production_audit.json');
const LEVELS = [Infinity, 0.005, 0.01, 0.015, 0.02, 0.03, 0.05];

const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const label = (v) => (v === Infinity ? '∞' : `${+(v * 100).toFixed(1)}%`);
const fmtStat = (st) => (st?.n ? `${st.n}笔 ${(st.winRate * 100).toFixed(0)}% ${((st.mean ?? 0) * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== 沪深300 MA40 生产过滤（与 run_final_production_audit 同一实现） ==================== */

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

function loadMa40Gate() {
  const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_总回报\.csv$/.test(f));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件，无法计算 MA40 生产过滤');
  const weekly = toWeekly(readCsv(idxFile));
  const ma40 = sma(weekly.map((b) => b.close), 40);
  const aboveAt = (date) => {
    const i = weekly.findIndex((b) => b.date > date);
    const j = (i === -1 ? weekly.length : i) - 1;
    return j >= 0 && ma40[j] != null && weekly[j].close > ma40[j];
  };
  return { idxFile, aboveAt };
}

/* ==================== 缺口计算与信号层画像（评审要点 4） ==================== */

// 缺口 = 次周执行开盘价 / 信号周收盘价 - 1；数据末端无次周 bar 返回 null（该信号引擎本就会跳过）
const gapOf = (sig, s) => (sig.i + 1 < s.bars.length ? s.bars[sig.i + 1].open / sig.close - 1 : null);

// 信号层画像：MA40 通过后的全部候选 B 信号（先于组合容量/资金约束），含单笔预演假想收益
function collectGapProfile(stocks, tiers, gate) {
  const rows = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      if (!gate.aboveAt(sig.date)) continue;
      const execBar = s.bars[sig.i + 1];
      const forecast = simulateWeekly(s.bars, sig, sig.i + 1, execBar.open, 2.5, 20);
      const tier = tierOf(sig);
      rows.push({
        code: s.code, name: s.name, tier,
        sigDate: sig.date, execDate: execBar.date,
        gap: execBar.open / sig.close - 1,
        status: forecast.status,
        // 假想收益 = 主仓净收益率 × 分级仓位（价格结构口径，不含 T 层现金流）
        hypothetical: forecast.status === '成交' ? forecast.netReturn * SIZING[tier] : null,
        reason: forecast.status === '成交' ? forecast.reason : forecast.status,
        touched1R: forecast.touched1R ?? null,
      });
    }
  }
  return rows;
}

const BUCKETS = [
  ['≤0%（低开/平开）', (g) => g <= 0],
  ['0~0.5%', (g) => g > 0 && g <= 0.005],
  ['0.5~1%', (g) => g > 0.005 && g <= 0.01],
  ['1~1.5%', (g) => g > 0.01 && g <= 0.015],
  ['1.5~2%', (g) => g > 0.015 && g <= 0.02],
  ['2~3%', (g) => g > 0.02 && g <= 0.03],
  ['3~5%', (g) => g > 0.03 && g <= 0.05],
  ['>5%', (g) => g > 0.05],
];

function bucketStats(rows) {
  return BUCKETS.map(([bucket, hit]) => {
    const list = rows.filter((r) => r.gap != null && hit(r.gap));
    const filled = list.filter((r) => r.hypothetical != null);
    const st = filled.length ? stat(filled.map((r) => r.hypothetical)) : null;
    return {
      bucket, signals: list.length, filled: filled.length,
      hypothetical: st ? { n: st.n, winRate: st.wr, mean: st.mean, pf: st.pf } : null,
      touched1R: filled.length ? filled.filter((r) => r.touched1R).length / filled.length : null,
    };
  });
}

// 某阈值下被过滤的信号画像（信号层口径，含假想机会成本与年份/个股集中度）
function filteredProfile(profile, threshold) {
  const list = profile.filter((r) => r.gap != null && r.gap > threshold);
  const filled = list.filter((r) => r.hypothetical != null);
  const st = filled.length ? stat(filled.map((r) => r.hypothetical)) : null;
  const countBy = (keyFn) => {
    const by = new Map();
    for (const r of list) by.set(keyFn(r), (by.get(keyFn(r)) ?? 0) + 1);
    return [...by.entries()].map(([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n);
  };
  return {
    threshold, n: list.length, isN: list.filter((r) => r.sigDate >= OOS_END).length,
    hypothetical: st ? { n: st.n, winRate: st.wr, mean: st.mean, pf: st.pf } : null,
    byYear: countBy((r) => r.sigDate.slice(0, 4)),
    byStock: countBy((r) => `${r.code} ${r.name}`).slice(0, 8),
    detail: list.map((r) => ({ code: r.code, name: r.name, sigDate: r.sigDate, gap: r.gap, tier: r.tier, hypothetical: r.hypothetical, reason: r.reason })),
  };
}

/* ==================== 组合层扫描（L3 基座 + 缺口过滤） ==================== */

function skipByScope(sig, s, scope) {
  if (!scope) return false;
  if (scope.code && s.code === scope.code) return true;
  if (scope.year && sig.date.slice(0, 4) === scope.year) return true;
  if (scope.keys && scope.keys.has(`${s.code}|${sig.date}`)) return true;
  return false;
}

// 每档独立 loadStocks：runModeB 会向股票对象挂载周索引字段，隔离避免跨档污染
function runLevel(threshold, gate, scope = null) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, {
    K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 0.5,
    signalFilter: (sig, s) => gate.aboveAt(sig.date)
      && !skipByScope(sig, s, scope)
      && (threshold === Infinity || (gapOf(sig, s) ?? -Infinity) <= threshold),
  });
  return { threshold, result, metrics: computeMetrics(result) };
}

/* ==================== 账户实际口径（与 run_final_production_audit 同一实现） ==================== */

const actualContribution = (t) => {
  const baseUnit = t.capital / SIZING[t.tier];
  return baseUnit > 0 ? t.pnl / baseUnit : null;
};

const cStat = (st) => (st ? { n: st.n, winRate: st.wr, mean: st.mean, pf: st.pf } : { n: 0, winRate: null, mean: null, pf: null });

function actualMoney(closed) {
  const clean = closed.map(actualContribution).filter((v) => v != null);
  return {
    full: cStat(stat(clean)),
    oos: cStat(stat(closed.filter((t) => t.sigDate < OOS_END).map(actualContribution).filter((v) => v != null))),
    is: cStat(stat(closed.filter((t) => t.sigDate >= OOS_END).map(actualContribution).filter((v) => v != null))),
  };
}

/* ==================== 锚点自检：∞ 档与 final_production_audit L3 逐位对齐 ==================== */

function anchorCheck(inf) {
  if (!fs.existsSync(AUDIT)) return { available: false };
  const l3 = JSON.parse(fs.readFileSync(AUDIT, 'utf8')).layers.find((l) => l.id === 'L3');
  const m = inf.metrics, am = l3.metrics;
  const cmp = [
    ['总收益', m.returns.totalReturn, am.account.totalReturn],
    ['年化', m.returns.annualReturn, am.account.annualReturn],
    ['最大回撤', m.risk.maxDrawdown, am.account.maxDrawdown],
    ['Calmar', m.risk.calmar, am.account.calmar],
    ['已平仓', m.efficiency.closedTrades, am.structure.closed],
    ['浮动', m.efficiency.floatingTrades, am.structure.floating],
    ['实际全期胜率', inf.money.full.winRate, am.signalQuality.actualMoney.full.winRate],
    ['实际全期期望', inf.money.full.mean, am.signalQuality.actualMoney.full.mean],
    ['实际全期PF', inf.money.full.pf, am.signalQuality.actualMoney.full.pf],
    ['实际IS胜率', inf.money.is.winRate, am.signalQuality.actualMoney.is.winRate],
    ['实际IS期望', inf.money.is.mean, am.signalQuality.actualMoney.is.mean],
  ];
  const items = cmp.map(([item, p7, l3v]) => ({ item, p7, l3: l3v }));
  return { available: true, pass: items.every((i) => Math.abs(i.p7 - i.l3) < 1e-9), items };
}

/* ==================== 档间差异归因（验收第七项：单年/单股驱动检查） ==================== */

const filledKey = (t) => `${t.code}|${t.sigDate}`;

function driverCheck(base, run) {
  const baseKeys = new Set([...base.closed, ...base.floating].map(filledKey));
  const runKeys = new Set([...run.closed, ...run.floating].map(filledKey));
  const lost = [...base.closed, ...base.floating].filter((t) => !runKeys.has(filledKey(t)));
  const gained = [...run.closed, ...run.floating].filter((t) => !baseKeys.has(filledKey(t)));
  const group = (list, keyFn) => {
    const by = new Map();
    for (const t of list) {
      if (!by.has(keyFn(t))) by.set(keyFn(t), []);
      by.get(keyFn(t)).push(t);
    }
    return [...by.entries()]
      .map(([key, l]) => ({ key, n: l.length, comboMean: l.reduce((a, t) => a + t.comboReturn, 0) / l.length }))
      .sort((a, b) => b.n - a.n);
  };
  return {
    lost: lost.length, gained: gained.length,
    lostPnl: Math.round(lost.reduce((a, t) => a + (t.pnl ?? 0), 0)),
    gainedPnl: Math.round(gained.reduce((a, t) => a + (t.pnl ?? 0), 0)),
    lostByStock: group(lost, (t) => `${t.code} ${t.name}`),
    lostByYear: group(lost, (t) => t.sigDate.slice(0, 4)),
    gainedByYear: group(gained, (t) => t.sigDate.slice(0, 4)),
    lostList: lost.map((t) => `${t.code} ${t.name} ${t.sigDate} pnl${Math.round(t.pnl)}`),
    gainedList: gained.map((t) => `${t.code} ${t.name} ${t.sigDate} pnl${Math.round(t.pnl)}`),
    lostDetail: lost.map(tradeDetail),
    gainedDetail: gained.map(tradeDetail),
  };
}

function tradeDetail(t) {
  return {
    key: filledKey(t), code: t.code, name: t.name, sigDate: t.sigDate,
    pnl: Math.round(t.pnl ?? 0), comboReturn: t.comboReturn,
  };
}

/* ==================== 验收判定（§三 六项自动初筛，第七项归因人工裁定） ==================== */

function verdict(base, run) {
  const checks = {
    isWinRate3pp: run.money.is.winRate - base.money.is.winRate >= 0.03,
    isMeanNotLower: run.money.is.mean >= base.money.is.mean,
    fullPfNotLower: run.money.full.pf >= base.money.full.pf,
    closedAtLeast100: run.metrics.efficiency.closedTrades >= 100,
    annualReturnNotLower: run.metrics.returns.annualReturn >= base.metrics.returns.annualReturn,
    calmarNotLower: run.metrics.risk.calmar >= base.metrics.risk.calmar,
  };
  return { ...checks, autoPass: Object.values(checks).every(Boolean) };
}

/* ==================== 二次稳健性复核（修正最终裁定：不能只用置换表下结论） ==================== */

function decorate(run) {
  run.money = actualMoney(run.result.closed);
  return run;
}

function summaryOf(run) {
  return {
    closed: run.metrics.efficiency.closedTrades,
    floating: run.metrics.efficiency.floatingTrades,
    totalReturn: run.metrics.returns.totalReturn,
    annualReturn: run.metrics.returns.annualReturn,
    maxDrawdown: run.metrics.risk.maxDrawdown,
    calmar: run.metrics.risk.calmar,
    fullWinRate: run.money.full.winRate,
    fullMean: run.money.full.mean,
    fullPf: run.money.full.pf,
    isN: run.money.is.n,
    isWinRate: run.money.is.winRate,
    isMean: run.money.is.mean,
    isPf: run.money.is.pf,
  };
}

function deltaOf(base, run) {
  const v = verdict(base, run);
  return {
    closedDelta: run.metrics.efficiency.closedTrades - base.metrics.efficiency.closedTrades,
    totalReturnDelta: run.metrics.returns.totalReturn - base.metrics.returns.totalReturn,
    annualReturnDelta: run.metrics.returns.annualReturn - base.metrics.returns.annualReturn,
    maxDrawdownDelta: run.metrics.risk.maxDrawdown - base.metrics.risk.maxDrawdown,
    calmarDelta: run.metrics.risk.calmar - base.metrics.risk.calmar,
    fullWinRateDelta: run.money.full.winRate - base.money.full.winRate,
    fullMeanDelta: run.money.full.mean - base.money.full.mean,
    fullPfDelta: run.money.full.pf - base.money.full.pf,
    isWinRateDelta: run.money.is.winRate - base.money.is.winRate,
    isMeanDelta: run.money.is.mean - base.money.is.mean,
    isPfDelta: run.money.is.pf - base.money.is.pf,
    autoPass: v.autoPass,
    checks: v,
  };
}

function runPair(threshold, gate, scope) {
  const base = decorate(runLevel(Infinity, gate, scope));
  const test = decorate(runLevel(threshold, gate, scope));
  return {
    scope,
    base: summaryOf(base),
    test: summaryOf(test),
    delta: deltaOf(base, test),
  };
}

function scopeView(scope) {
  if (!scope) return null;
  const out = { type: scope.type };
  if (scope.code) out.code = scope.code;
  if (scope.name) out.name = scope.name;
  if (scope.year) out.year = scope.year;
  if (scope.items) out.items = scope.items;
  return out;
}

function compactPair(pair) {
  return {
    scope: scopeView(pair.scope),
    closed: pair.test.closed,
    isN: pair.test.isN,
    isWinRate: pair.test.isWinRate,
    isMean: pair.test.isMean,
    fullPf: pair.test.fullPf,
    annualReturn: pair.test.annualReturn,
    maxDrawdown: pair.test.maxDrawdown,
    delta: pair.delta,
  };
}

function robustnessCheck(gate, baseRun, candidateRuns) {
  const years = [...new Set([
    ...baseRun.result.closed.map((t) => t.sigDate.slice(0, 4)),
    ...baseRun.result.floating.map((t) => t.sigDate.slice(0, 4)),
  ])].sort();
  const out = {};
  for (const run of candidateRuns) {
    const dc = driverCheck(baseRun.result, run.result);
    const gained = [...dc.gainedDetail].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl));
    const top1Keys = new Set(gained.slice(0, 1).map((t) => t.key));
    const top3Keys = new Set(gained.slice(0, 3).map((t) => t.key));
    const leaveYears = years.map((year) => compactPair(runPair(run.threshold, gate, { type: 'leave-year', year })));
    const sortByAnnual = [...leaveYears].sort((a, b) => a.delta.annualReturnDelta - b.delta.annualReturnDelta);
    const sortByIsWin = [...leaveYears].sort((a, b) => a.delta.isWinRateDelta - b.delta.isWinRateDelta);
    out[label(run.threshold)] = {
      originalDelta: deltaOf(baseRun, run),
      withoutJiangxi: compactPair(runPair(run.threshold, gate, { type: 'leave-code', code: '600362', name: '江西铜业' })),
      withoutTop1Gained: compactPair(runPair(run.threshold, gate, { type: 'leave-top-gained', keys: top1Keys, items: gained.slice(0, 1) })),
      withoutTop3Gained: compactPair(runPair(run.threshold, gate, { type: 'leave-top3-gained', keys: top3Keys, items: gained.slice(0, 3) })),
      leaveOneYear: {
        passCount: leaveYears.filter((r) => r.delta.autoPass).length,
        total: leaveYears.length,
        worstAnnual: sortByAnnual[0],
        worstIsWinRate: sortByIsWin[0],
        rows: leaveYears,
      },
    };
  }
  return out;
}

/* ==================== 主流程 ==================== */

console.log('===== P7 B 信号入场开盘缺口过滤扫描（基座 L3：MA40 + N=8 + T w=0.5）=====\n');

const gate = loadMa40Gate();

/* —— 信号层缺口画像（评审要点 4：高开桶本身差不差） —— */
const profileStocks = loadStocks();
const profile = collectGapProfile(profileStocks, computeTiers(profileStocks), gate);
const isProfile = profile.filter((r) => r.sigDate >= OOS_END);
const gaps = profile.filter((r) => r.gap != null).map((r) => r.gap).sort((a, b) => a - b);
const quant = (p) => gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))];
const printBuckets = (title, rows) => {
  console.log(`【缺口分桶 · ${title}】（假想 = 主仓净收益率 × 分级仓位，不含 T 层）`);
  console.log('  桶                信号  成交  假想胜率  假想期望  假想PF  触1R率');
  for (const b of rows) {
    console.log(
      `  ${b.bucket.padEnd(16)}`, String(b.signals).padEnd(5), String(b.filled).padEnd(5),
      b.hypothetical ? `${(b.hypothetical.winRate * 100).toFixed(0)}%`.padEnd(8) : '—'.padEnd(8),
      b.hypothetical ? pct(b.hypothetical.mean, 2).padEnd(8) : '—'.padEnd(8),
      b.hypothetical && b.hypothetical.pf != null ? b.hypothetical.pf.toFixed(2).padEnd(6) : '—'.padEnd(6),
      b.touched1R != null ? pct(b.touched1R, 0) : '—',
    );
  }
};
console.log(`【信号层画像】MA40 通过候选 ${profile.length} 条（IS 段 ${isProfile.length} 条）`);
console.log(`  缺口分布：min ${pct(quant(0), 2)} / P25 ${pct(quant(0.25), 2)} / 中位 ${pct(quant(0.5), 2)} / P75 ${pct(quant(0.75), 2)} / P90 ${pct(quant(0.9), 2)} / max ${pct(quant(1), 2)}`);
printBuckets('全期', bucketStats(profile));
printBuckets('IS 段（2021-08 后）', bucketStats(isProfile));
console.log('');

/* —— 七格扫描 —— */
const runs = LEVELS.map((t) => {
  const r = runLevel(t, gate);
  r.money = actualMoney(r.result.closed);
  console.log(`  档位 ${label(t).padEnd(4)} 完成：平仓 ${r.result.closed.length} / 浮动 ${r.result.floating.length}（容量拒 ${r.result.signalStats.rejectedCapacity}）`);
  return r;
});
const [inf] = runs;
console.log('');

/* —— 锚点自检：∞ 档必须与 L3 基准逐位一致 —— */
const anchor = anchorCheck(inf);
console.log(`【∞ 档锚点自检】与 final_production_audit L3 逐位一致: ${anchor.available ? (anchor.pass ? '✓ 通过（确定性复现）' : '✗ 不一致，禁止采信本扫描') : '基准文件缺失'}`);
if (anchor.available && !anchor.pass) {
  anchor.items.filter((i) => Math.abs(i.p7 - i.l3) >= 1e-9).forEach((i) => console.log(`   ${i.item}: P7=${i.p7} L3=${i.l3}`));
}
console.log('');

/* —— 七格对比主表（账户实际口径，验收读数） —— */
console.log('【七格对比 · 账户实际口径】（实际 = 按账户成交金额反推，含 T 层现金流与 w=0.5）');
console.log('阈值    平仓  ISn  IS胜率  IS期望   IS-PF  全期胜率 全期期望  全期PF  总收益    年化    回撤   Calmar');
for (const { threshold, result, metrics, money } of runs) {
  console.log(
    label(threshold).padEnd(6),
    String(metrics.efficiency.closedTrades).padEnd(5),
    String(money.is.n).padEnd(4),
    pct(money.is.winRate, 0).padEnd(7),
    pct(money.is.mean, 2).padEnd(8),
    num(money.is.pf).padEnd(6),
    pct(money.full.winRate, 0).padEnd(8),
    pct(money.full.mean, 2).padEnd(8),
    num(money.full.pf).padEnd(6),
    pct(metrics.returns.totalReturn, 1).padEnd(9),
    pct(metrics.returns.annualReturn, 2).padEnd(7),
    pct(metrics.risk.maxDrawdown, 1).padEnd(6),
    num(metrics.risk.calmar),
  );
}
console.log('');

/* —— 理论 combo 口径对照（评审要点 3：路径依赖双口径） —— */
console.log('【七格对比 · 理论 combo 口径】（价格结构口径，对照防误读）');
console.log('阈值    combo全期                     combo IS');
for (const { threshold, metrics } of runs) {
  console.log(
    label(threshold).padEnd(6),
    fmtStat({ n: metrics.segments.full.n, winRate: metrics.segments.full.wr, mean: metrics.segments.full.mean, pf: metrics.segments.full.pf }).padEnd(30),
    metrics.segments.is ? fmtStat({ n: metrics.segments.is.n, winRate: metrics.segments.is.wr, mean: metrics.segments.is.mean, pf: metrics.segments.is.pf }) : '0笔',
  );
}
console.log('');

/* —— 信号层被过滤画像（假想机会成本，评审要点 4） —— */
console.log('【信号层被过滤画像】（gap > 阈值的 MA40 通过候选，假想为主仓口径）');
console.log('阈值    被滤n  其中IS  假想胜率  假想期望  假想PF  集中年份（前3）');
for (const t of LEVELS.slice(1)) {
  const fp = filteredProfile(profile, t);
  console.log(
    label(t).padEnd(6),
    String(fp.n).padEnd(6),
    String(fp.isN).padEnd(6),
    fp.hypothetical ? `${(fp.hypothetical.winRate * 100).toFixed(0)}%`.padEnd(9) : '—'.padEnd(9),
    fp.hypothetical ? pct(fp.hypothetical.mean, 2).padEnd(9) : '—'.padEnd(9),
    fp.hypothetical && fp.hypothetical.pf != null ? fp.hypothetical.pf.toFixed(2).padEnd(7) : '—'.padEnd(7),
    fp.byYear.slice(0, 3).map((y) => `${y.key}×${y.n}`).join('、') || '—',
  );
}
console.log('');

/* —— 档间差异归因（组合路径依赖：相对 ∞ 档丢失/新增的成交笔） —— */
console.log('【档间差异归因】（相对 ∞ 档：丢/增成交笔及其年份/个股集中度）');
for (const run of runs.slice(1)) {
  const dc = driverCheck(inf.result, run.result);
  const stock = dc.lostByStock.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、') || '—';
  const year = dc.lostByYear.slice(0, 3).map((g) => `${g.key}×${g.n}`).join('、') || '—';
  console.log(
    `  ≤${label(run.threshold).padEnd(4)} 丢 ${dc.lost} 笔(pnl ${dc.lostPnl}) / 增 ${dc.gained} 笔(pnl ${dc.gainedPnl})`,
    `| 集中股: ${stock} | 集中年: ${year}`,
  );
}
console.log('');

/* —— 验收判定（§三：六项自动初筛） —— */
console.log('【验收初筛】（六项自动判定；单年/单股驱动看二次稳健性复核，人工裁定）');
console.log('阈值    IS胜率Δ    ≥3pp  IS期望≥基准  全期PF≥基准  平仓≥100  年化≥基准  Calmar≥基准  初筛');
const verdicts = {};
for (const run of runs) {
  const v = run.threshold === Infinity
    ? {
        isWinRate3pp: null, isMeanNotLower: null, fullPfNotLower: null, closedAtLeast100: null,
        annualReturnNotLower: null, calmarNotLower: null, autoPass: null, note: '基准档',
      }
    : verdict(inf, run);
  verdicts[label(run.threshold)] = v;
  if (run.threshold === Infinity) { console.log('∞      （基准档，不适用）'); continue; }
  const mark = (b) => (b == null ? '—' : b ? '✓' : '✗');
  console.log(
    label(run.threshold).padEnd(6),
    pct(run.money.is.winRate - inf.money.is.winRate, 1).padEnd(9),
    mark(v.isWinRate3pp).padEnd(7),
    mark(v.isMeanNotLower).padEnd(11),
    mark(v.fullPfNotLower).padEnd(11),
    mark(v.closedAtLeast100).padEnd(8),
    mark(v.annualReturnNotLower).padEnd(9),
    mark(v.calmarNotLower).padEnd(12),
    v.autoPass ? '通过' : '不通过',
  );
}
console.log('');

/* —— 二次稳健性复核：仅复核初筛后仍有争议的 1% / 2% 档 —— */
const robustness = robustnessCheck(gate, inf, runs.filter((r) => r.threshold === 0.01 || r.threshold === 0.02));
console.log('【二次稳健性复核】（候选档重跑：去单股/去最大置换/逐年留一）');
for (const [k, r] of Object.entries(robustness)) {
  const showDelta = (d) => `年化Δ ${pct(d.annualReturnDelta, 2)} / IS胜率Δ ${pct(d.isWinRateDelta, 1)} / PFΔ ${num(d.fullPfDelta)}`;
  console.log(`  ≤${k}: 原始 ${showDelta(r.originalDelta)} / 初筛 ${r.originalDelta.autoPass ? '通过' : '不通过'}`);
  console.log(`    去江西铜业: ${showDelta(r.withoutJiangxi.delta)} / 初筛 ${r.withoutJiangxi.delta.autoPass ? '通过' : '不通过'}`);
  console.log(`    去最大新增置换单: ${showDelta(r.withoutTop1Gained.delta)} / 初筛 ${r.withoutTop1Gained.delta.autoPass ? '通过' : '不通过'}`);
  console.log(`    去Top3新增置换单: ${showDelta(r.withoutTop3Gained.delta)} / 初筛 ${r.withoutTop3Gained.delta.autoPass ? '通过' : '不通过'}`);
  console.log(
    `    逐年留一: ${r.leaveOneYear.passCount}/${r.leaveOneYear.total} 年通过；`
    + `最差年化 ${r.leaveOneYear.worstAnnual.scope.year} ${showDelta(r.leaveOneYear.worstAnnual.delta)}；`
    + `最差IS胜率 ${r.leaveOneYear.worstIsWinRate.scope.year} ${showDelta(r.leaveOneYear.worstIsWinRate.delta)}`,
  );
}
console.log('');

/* ==================== 落盘 ==================== */

const slimClosed = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate, exitDate: t.exitDate,
  exitReason: t.exitReason, netReturn: t.netReturn, comboReturn: t.comboReturn,
  pnl: Math.round(t.pnl), capital: Math.round(t.capital), tRounds: t.tRounds,
});
const slimFloating = (t) => ({
  code: t.code, name: t.name, tier: t.tier, sigDate: t.sigDate, execDate: t.execDate,
  marketValue: Math.round(t.marketValue), capital: Math.round(t.capital), exitReason: t.exitReason,
});

const levels = {};
for (const run of runs) {
  levels[label(run.threshold)] = {
    threshold: run.threshold === Infinity ? '∞' : run.threshold,
    signalStats: run.result.signalStats,
    money: run.money,
    segments: run.metrics.segments,
    account: {
      totalReturn: run.metrics.returns.totalReturn, annualReturn: run.metrics.returns.annualReturn,
      oosAnnualReturn: run.metrics.returns.oosAnnualReturn, maxDrawdown: run.metrics.risk.maxDrawdown,
      calmar: run.metrics.risk.calmar, worstYear: run.metrics.risk.worstYear,
    },
    tLayer: run.metrics.tLayer,
    verdict: verdicts[label(run.threshold)],
    driverCheck: run.threshold === Infinity ? null : driverCheck(inf.result, run.result),
    filteredProfile: run.threshold === Infinity ? null : filteredProfile(profile, run.threshold),
    trades: run.result.closed.map(slimClosed),
    floating: run.result.floating.map(slimFloating),
  };
}

const payload = {
  meta: {
    experiment: 'P7', batch: 'B 信号入场开盘缺口过滤（独立研究台账，非 V4.2 组合层批次）',
    generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/（49 股 + 沪深300指数，2010-01 ~ 2026-08，总回报复权）',
    ma40IndexFile: gate.idxFile,
    口径声明: [
      'entryGapPct = 次周执行开盘价 / B 信号周收盘价 - 1；B 信号周K收盘确认、次周开盘下单时可知，无未来函数。',
      '基座 = L3 最终生产参考层：MA40 + N=8 + T w=0.5 + K=10 + 初始资金 100 万（run_final_production_audit 同一实现）。',
      '∞ 档 = L3 基准；其余档在高开超过阈值时于 signalFilter 层放弃入场（被滤信号不进入引擎事件化）。',
      '账户实际口径 = 单笔 pnl /（成交金额 / 分级仓位），含 T 层现金流与 w=0.5；理论 combo 口径为价格结构对照。',
      '信号层画像先于组合约束（容量/资金/同股重叠），假想收益 = 主仓净收益率 × SIZING，不含 T 层。',
      '验收读数用账户实际口径：IS 胜率 +3pp / IS 期望不低于基准 / 全期 PF 不低于基准 / 平仓 ≥100 笔 / 年化不低于基准 / Calmar 不低于基准 / 非单年单股驱动。',
    ],
  },
  anchorCheck: anchor,
  gapProfile: {
    total: profile.length, isTotal: isProfile.length,
    distribution: { min: quant(0), p25: quant(0.25), median: quant(0.5), p75: quant(0.75), p90: quant(0.9), max: quant(1) },
    bucketsFull: bucketStats(profile),
    bucketsIs: bucketStats(isProfile),
  },
  robustness,
  levels,
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(payload, null, 1), 'utf8');
const sizeKB = Math.round(fs.statSync(OUT).size / 1024);
console.log(`【落盘】${path.relative(process.cwd(), OUT)}（${sizeKB} KB）`);
console.log('\n===== P7 扫描完成，初筛结论与最终裁定见 docs/设计方案_B信号入场开盘缺口过滤.md §六 =====');
