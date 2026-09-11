/**
 * B 侧账户交易统计与算法审计
 *
 * 目标：
 * 1. 五口径分列：mainOnly（主仓）/ mainPlusTActual（主仓+实际T）/ theoryCombo（主仓分级+全部计划T）
 *    / normalizedActual（实际盈亏/实际资金）/ dollarPnl（人民币盈亏），禁止拼接不同来源；
 * 2. 叠加已验证生产过滤（沪深300 MA40）与正式容量上限 N=8；
 * 3. S 协议因资金流历史窗口只有约 120 天，单独列为短窗证据，不硬并入 15 年总账；
 * 4. 不混称「B信号胜率」「账户交易胜率」和「B/S胜率」。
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

function groupStats(closed, keyFn) {
  const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
  const by = new Map();
  for (const t of closed) {
    const key = keyFn(t);
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(t);
  }
  return [...by.entries()].map(([key, list]) => {
    const mainReturns = list.map((t) => t.netReturn).filter((v) => v != null && Number.isFinite(v));
    const comboReturns = list.map((t) => t.comboReturn).filter((v) => v != null && Number.isFinite(v));
    const actualReturns = list.map((t) => {
      const baseUnit = t.capital / SIZING[t.tier];
      return baseUnit > 0 ? t.pnl / baseUnit : null;
    }).filter((v) => v != null && Number.isFinite(v));
    return {
      key,
      mainOnly: compactStat(stat(mainReturns)),
      theoryCombo: compactStat(stat(comboReturns)),
      mainPlusTActual: compactStat(stat(actualReturns)),
      pnl: Math.round(list.reduce((a, t) => a + t.pnl, 0)),
    };
  }).sort((a, b) => b.mainOnly.n - a.mainOnly.n || String(a.key).localeCompare(String(b.key), 'zh-Hans-CN'));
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
    /* 五口径胜率总账（审计 P1：禁止拼接不同来源） */
    calibers: metrics.calibers,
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
      '五口径：mainOnly（主仓收益）/ mainPlusTActual（主仓+实际T归一化）/ theoryCombo（主仓分级+全部计划T）/ normalizedActual（实际盈亏/实际资金）/ dollarPnl（人民币盈亏）。每套统计的胜率/期望/PF 来自同一收益数组，禁止拼接。',
      'S 协议历史资金流只有约 120 天可回测，单独列为短窗协议证据，不并入 15 年 B 侧账户交易统计。',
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

console.log('===== B 侧账户交易统计 =====');
for (const row of layers) {
  const m = row.metrics;
  const c = m.calibers;
  console.log(`${row.id} ${row.name}`);
  console.log(`  账户：总收益 ${pct(m.account.totalReturn, 1)} / 年化 ${pct(m.account.annualReturn)} / 回撤 ${pct(m.account.maxDrawdown)} / Calmar ${num(m.account.calmar)}`);
  console.log(`  主仓(mainOnly)：全期 ${fmtStat(c.mainOnly.full)} | IS ${fmtStat(c.mainOnly.is)}`);
  console.log(`  主仓+实际T(mainPlusTActual)：全期 ${fmtStat(c.mainPlusTActual.full)} | IS ${fmtStat(c.mainPlusTActual.is)}`);
  console.log(`  理论combo(theoryCombo)：全期 ${fmtStat(c.theoryCombo.full)} | IS ${fmtStat(c.theoryCombo.is)}`);
  console.log(`  结构：平仓 ${m.structure.closed} / 浮动 ${m.structure.floating} / 平均持仓 ${num(m.structure.avgPositions, 1)} / T执行 ${m.structure.tExecuted}/${m.structure.tPlanned}`);
  if (row.ma40) console.log(`  MA40：候选 ${row.ma40.candidates} / 拦截 ${row.ma40.blocked}（${pct(row.ma40.blockedRate)}）`);
}
if (sProtocol) {
  console.log('===== S 协议短窗证据（不并入 15 年 B 侧账户交易统计）=====');
  console.log(`  当前 T=2：${sProtocol.currentT2.all.n} 笔，均值 ${pct(sProtocol.currentT2.all.mean)}，胜率 ${pct(sProtocol.currentT2.all.win, 0)}`);
  console.log(`  R1：${sProtocol.r1.all.n} 笔，均值 ${pct(sProtocol.r1.all.mean)}，胜率 ${pct(sProtocol.r1.all.win, 0)}，相对 T=2 差 ${pct(sProtocol.r1.diff.mean)}`);
}
console.log(`已导出：${path.relative(process.cwd(), OUT)}`);
