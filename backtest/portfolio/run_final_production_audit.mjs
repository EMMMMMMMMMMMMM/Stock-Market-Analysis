/**
 * 最终生产口径总账与算法审计
 *
 * 目标：
 * 1. 把研究逐笔口径、账户级口径、生产叠加层拆开列数；
 * 2. 叠加已验证生产过滤（沪深300 MA40）与正式容量上限 N=8；
 * 3. 同时输出「理论 combo 口径」和「账户实际成交金额口径」，避免把现金不足跳过 T 轮误当实盘收益；
 * 4. S 协议因资金流历史窗口只有约 120 天，单独列为短窗证据，不硬并入 15 年总胜率。
 *
 * 用法：node backtest/portfolio/run_final_production_audit.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { applyCooldown, computeTiers, DATA_DIR, loadStocks, OOS_END, readCsv, stat, toWeekly } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics } from './metrics.mjs';

const OUT = path.resolve('backtest/output_portfolio/final_production_audit.json');
const INITIAL_CASH = 1_000_000;
const K = 10;
const SIZING = { A: 1.0, B: 0.7, C: 0.4 };

const pct = (v, d = 2) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const compactStat = (st) => st ? { n: st.n, winRate: st.wr, mean: st.mean, pf: st.pf } : { n: 0, winRate: null, mean: null, pf: null };
const statWinRate = (st) => st?.winRate ?? st?.wr ?? null;
const fmtStat = (st) => st && st.n ? `${st.n}笔 ${pct(statWinRate(st), 0)} 期望${pct(st.mean)} PF${num(st.pf)}` : '0笔';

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

function countMa40Blocked(stocks, tiers, gate) {
  let candidates = 0;
  let blocked = 0;
  const byYear = new Map();
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      candidates++;
      if (!gate.aboveAt(sig.date)) {
        blocked++;
        const y = sig.date.slice(0, 4);
        byYear.set(y, (byYear.get(y) ?? 0) + 1);
      }
    }
  }
  return { candidates, blocked, pass: candidates - blocked, blockedRate: blocked / candidates, byYear: Object.fromEntries([...byYear.entries()].sort()) };
}

function actualContribution(t) {
  const baseUnit = t.capital / SIZING[t.tier];
  return baseUnit > 0 ? t.pnl / baseUnit : null;
}

function actualTradeStats(closed) {
  const clean = closed.map(actualContribution).filter((v) => v != null);
  return {
    full: compactStat(stat(clean)),
    oos: compactStat(stat(closed.filter((t) => t.sigDate < OOS_END).map(actualContribution).filter((v) => v != null))),
    is: compactStat(stat(closed.filter((t) => t.sigDate >= OOS_END).map(actualContribution).filter((v) => v != null))),
  };
}

function groupStats(closed, keyFn) {
  const by = new Map();
  for (const t of closed) {
    const key = keyFn(t);
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(t);
  }
  return [...by.entries()].map(([key, list]) => ({
    key,
    actual: compactStat(stat(list.map(actualContribution).filter((v) => v != null))),
    pnl: Math.round(list.reduce((a, t) => a + t.pnl, 0)),
  })).sort((a, b) => b.actual.n - a.actual.n || String(a.key).localeCompare(String(b.key), 'zh-Hans-CN'));
}

function brief(result, metrics) {
  return {
    account: {
      totalReturn: metrics.returns.totalReturn,
      annualReturn: metrics.returns.annualReturn,
      oosAnnualReturn: metrics.returns.oosAnnualReturn,
      maxDrawdown: metrics.risk.maxDrawdown,
      calmar: metrics.risk.calmar,
      worstYear: metrics.risk.worstYear,
    },
    signalQuality: {
      theoryCombo: {
        full: compactStat(metrics.segments.full),
        oos: compactStat(metrics.segments.oos),
        is: compactStat(metrics.segments.is),
      },
      actualMoney: actualTradeStats(result.closed),
    },
    structure: {
      closed: metrics.efficiency.closedTrades,
      floating: metrics.efficiency.floatingTrades,
      rejected: metrics.efficiency.rejectedByReason,
      avgPositions: metrics.structure.avgPositions,
      peakPositions: metrics.structure.peakPositions,
      capitalUtilization: metrics.structure.capitalUtilization,
      tPlanned: metrics.tLayer.plannedRounds,
      tExecuted: metrics.tLayer.executedRounds,
      tSkipped: metrics.tLayer.skippedRounds,
    },
  };
}

function runLayer(layer, gate) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const ma40 = layer.ma40 ? countMa40Blocked(stocks, tiers, gate) : null;
  const cfg = {
    K,
    maxPositions: layer.maxPositions,
    initialCash: INITIAL_CASH,
    tWeight: layer.tWeight,
    ...(layer.ma40 ? { signalFilter: (sig) => gate.aboveAt(sig.date) } : {}),
  };
  const result = runModeB(stocks, tiers, cfg);
  const metrics = computeMetrics(result);
  return {
    id: layer.id,
    name: layer.name,
    comment: layer.comment,
    config: { K, maxPositions: layer.maxPositions, initialCash: INITIAL_CASH, tWeight: layer.tWeight, ma40: layer.ma40 },
    ma40,
    metrics: brief(result, metrics),
    slices: layer.final ? {
      byTier: groupStats(result.closed, (t) => t.tier),
      byYear: groupStats(result.closed, (t) => t.sigDate.slice(0, 4)),
      byExitReason: groupStats(result.closed, (t) => t.exitReason),
    } : undefined,
  };
}

function loadSProtocolWindow() {
  const file = path.resolve('backtest/output_v33/research_event_defer.json');
  if (!fs.existsSync(file)) return null;
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    source: 'backtest/output_v33/research_event_defer.json',
    scope: '2026-03-12 ~ 2026-09-03，资金流约 121 天滚动窗口；只作短窗协议证据，不并入 15 年账户总账',
    signals: j.sweep.total,
    currentT2: j.sweep.proto1,
    fullSkipDefer: j.sweep.proto2,
    r1: j.sweep.r1,
    timingEffect: j.sweep.timingEffect,
    reflowQuality: j.sweep.reflowQuality,
  };
}

const gate = loadMa40Gate();
const layers = [
  { id: 'L0', name: '研究账户基线：无 MA40 / N=∞ / T w=1', maxPositions: Infinity, tWeight: 1.0, ma40: false, comment: '对应 V4.2 B0 研究账户口径，作为对照锚' },
  { id: 'L1', name: '容量正式层：无 MA40 / N=8 / T w=1', maxPositions: 8, tWeight: 1.0, ma40: false, comment: '对应 P1 唯一有效增量，检查容量对账户实现的贡献' },
  { id: 'L2', name: '入场生产层：MA40 / N=8 / T w=1', maxPositions: 8, tWeight: 1.0, ma40: true, comment: '叠加沪深300 MA40 生产过滤，仍按 T 上界记账' },
  { id: 'L3', name: '实盘参考层：MA40 / N=8 / T w=0.5', maxPositions: 8, tWeight: 0.5, ma40: true, final: true, comment: '更接近实盘纪律：正 T 半仓控尾部' },
].map((layer) => runLayer(layer, gate));

const sProtocol = loadSProtocolWindow();
const payload = {
  meta: {
    generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/（49 股 + 沪深300指数，2010-01 ~ 2026-08，总回报复权）',
    ma40IndexFile: gate.idxFile,
    notes: [
      'L0/L1 与既有 V4.2 组合层研究同源；L2/L3 只叠加已验证生产过滤 MA40，不新增算法条件。',
      'theoryCombo 是价格结构口径；actualMoney 按账户实际成交金额反推，能反映现金不足跳过 T 轮与 tWeight。',
      'S 协议历史资金流只有约 120 天可回测，单独列为短窗协议证据，不硬合成 15 年胜率。',
    ],
  },
  layers,
  sProtocol,
  conclusion: {
    mainIssue: '胜率不足的主因不是公式遗漏，而是假启动识别能力有限；最终总账需同时看 MA40/N=8/T 执行与账户实际成交金额。',
    next: ['继续分时 T 买点形态验证', '扩池复验中证500/中证1000', '保持 3I 报告层结构报警'],
  },
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));

console.log('===== 最终生产口径总账 =====');
for (const row of layers) {
  const m = row.metrics;
  console.log(`${row.id} ${row.name}`);
  console.log(`  账户：总收益 ${pct(m.account.totalReturn, 1)} / 年化 ${pct(m.account.annualReturn)} / 回撤 ${pct(m.account.maxDrawdown)} / Calmar ${num(m.account.calmar)}`);
  console.log(`  理论combo：全期 ${fmtStat(m.signalQuality.theoryCombo.full)} | IS ${fmtStat(m.signalQuality.theoryCombo.is)}`);
  console.log(`  账户实际：全期 ${fmtStat(m.signalQuality.actualMoney.full)} | IS ${fmtStat(m.signalQuality.actualMoney.is)}`);
  console.log(`  结构：平仓 ${m.structure.closed} / 浮动 ${m.structure.floating} / 平均持仓 ${num(m.structure.avgPositions, 1)} / T执行 ${m.structure.tExecuted}/${m.structure.tPlanned}`);
  if (row.ma40) console.log(`  MA40：候选 ${row.ma40.candidates} / 拦截 ${row.ma40.blocked}（${pct(row.ma40.blockedRate)}）`);
}
if (sProtocol) {
  console.log('===== S 协议短窗证据（不并入 15 年总胜率）=====');
  console.log(`  当前 T=2：${sProtocol.currentT2.all.n} 笔，均值 ${pct(sProtocol.currentT2.all.mean)}，胜率 ${pct(sProtocol.currentT2.all.win, 0)}`);
  console.log(`  R1：${sProtocol.r1.all.n} 笔，均值 ${pct(sProtocol.r1.all.mean)}，胜率 ${pct(sProtocol.r1.all.win, 0)}，相对 T=2 差 ${pct(sProtocol.r1.diff.mean)}`);
}
console.log(`已导出：${path.relative(process.cwd(), OUT)}`);
