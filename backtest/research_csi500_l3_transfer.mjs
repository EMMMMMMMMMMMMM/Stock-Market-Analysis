/**
 * 中证500 PIT 池冻结 L3 转移性复验。
 * 用法：node backtest/research_csi500_l3_transfer.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyCooldown, computeTiers, loadStocks } from './portfolio/signals.mjs';
import { runModeB } from './portfolio/engine.mjs';
import { computeMetrics } from './portfolio/metrics.mjs';
import { simulateWeekly, RULE, SIZING, tOverlay } from './portfolio/simulate.mjs';
import {
  CSI_DIR, L3_CONFIG, SPLIT_NAMES, compactStat, directionOf, groupReport, loadCsiStocks,
  loadMa40Gate, loadMembership, loadWarmEvents, membershipAt, quantiles, readJson,
  sha256File, sha256Files, splitOf, summarizeTrades, warmEventAt,
} from './csi500Research.mjs';

const OUT = path.resolve('backtest/output_csi500/l3_transfer.json');
const AUDIT = path.resolve('backtest/output_portfolio/final_production_audit.json');

function anchorCheck() {
  const gate = loadMa40Gate();
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, {
    K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 0.5,
    signalFilter: (sig) => gate.aboveAt(sig.date),
  });
  const m = computeMetrics(result);
  const expected = readJson(AUDIT).layers.find((x) => x.id === 'L3').metrics;
  const actualReturn = (t) => t.pnl / (t.capital / SIZING[t.tier]);
  const full = compactStat(result.closed.map(actualReturn));
  const is = compactStat(result.closed.filter((t) => t.sigDate >= '2021-08-01').map(actualReturn));
  const pairs = [
    ['总收益', m.returns.totalReturn, expected.account.totalReturn],
    ['年化', m.returns.annualReturn, expected.account.annualReturn],
    ['最大回撤', m.risk.maxDrawdown, expected.account.maxDrawdown],
    ['Calmar', m.risk.calmar, expected.account.calmar],
    ['已平仓', result.closed.length, expected.structure.closed],
    ['浮动', result.floating.length, expected.structure.floating],
    ['实际全期胜率', full.winRate, expected.calibers.mainPlusTActual.full.wr],
    ['实际全期期望', full.mean, expected.calibers.mainPlusTActual.full.mean],
    ['实际全期PF', full.pf, expected.calibers.mainPlusTActual.full.pf],
    ['实际IS胜率', is.winRate, expected.calibers.mainPlusTActual.is.wr],
    ['实际IS期望', is.mean, expected.calibers.mainPlusTActual.is.mean],
  ].map(([item, actual, anchor]) => ({ item, actual, anchor, pass: Math.abs(actual - anchor) < 1e-9 }));
  return { pass: pairs.every((x) => x.pass), items: pairs };
}

function collectSignalPopulation(stocks, tiers, gate, split) {
  const rows = [];
  for (const s of stocks) {
    let lastExit = -Infinity;
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove || sig.i + 1 >= s.bars.length) continue;
      if (!gate.aboveAt(sig.date)) continue;
      const member = membershipAt(s.intervals, sig.asOf);
      if (!member || sig.i <= lastExit) continue;
      const exec = s.bars[sig.i + 1];
      const tr = simulateWeekly(s.bars, sig, sig.i + 1, exec.open, 2.5, 20);
      const tier = RULE(sig);
      if (tr.status === '成交') lastExit = tr.exitIdx;
      const tReturns = tr.status === '成交' ? tOverlay({ s, sig, tr }) : [];
      rows.push({
        code: s.code, name: s.name, industry: s.industry, memberBatch: member.effectiveFrom,
        tier, asOf: sig.asOf, sigDate: sig.date, execDate: exec.date,
        split: splitOf(sig.asOf, split), status: tr.status === '成交' ? 'closed' : 'open',
        entryRaw: exec.open, atr14: sig.atr, riskR: 2.5 * sig.atr,
        touched1R: tr.touched1R ?? null, falseStart: tr.status === '成交' ? !tr.touched1R : null,
        mfeR: tr.mfeR ?? null, maeR: tr.maeR ?? null, weeksTo1R: tr.weeksTo1R ?? null,
        exitDate: tr.status === '成交' ? s.weekEndDates[tr.exitIdx] : null,
        labelKnownAt: tr.status === '成交' ? s.weekEndDates[tr.exitIdx] : null,
        holdingWeeks: tr.status === '成交' ? tr.exitIdx - sig.i : null,
        exitReason: tr.status === '成交' ? tr.reason : '数据末端持仓中',
        netReturn: tr.status === '成交' ? tr.netReturn : null,
        theoryCombo: tr.status === '成交' ? tr.netReturn * SIZING[tier] + (tier === 'C' ? 0 : tReturns.reduce((a, b) => a + b, 0)) : null,
      });
    }
  }
  return rows.sort((a, b) => a.asOf.localeCompare(b.asOf) || a.code.localeCompare(b.code));
}

function drawdown(series) {
  let peak = -Infinity, max = 0;
  for (const p of series) { peak = Math.max(peak, p.nav); max = Math.max(max, 1 - p.nav / peak); }
  return max;
}

function navSummary(nav, from, to) {
  const series = nav.filter((x) => x.date >= from && x.date <= to);
  if (series.length < 2) return { totalReturn: null, annualReturn: null, maxDrawdown: null, calmar: null, capitalUtilization: null };
  const before = nav.filter((x) => x.date < from).at(-1)?.nav ?? L3_CONFIG.initialCash;
  const totalReturn = series.at(-1).nav / before - 1;
  const days = (new Date(`${series.at(-1).date}T00:00:00Z`) - new Date(`${series[0].date}T00:00:00Z`)) / 86400000;
  const annualReturn = days > 0 ? (1 + totalReturn) ** (365.25 / days) - 1 : null;
  const maxDrawdown = drawdown([{ date: from, nav: before }, ...series]);
  return { totalReturn, annualReturn, maxDrawdown, calmar: maxDrawdown > 0 ? annualReturn / maxDrawdown : null, capitalUtilization: series.reduce((a, x) => a + x.invested / x.nav, 0) / series.length };
}

function accountRows(result, signalRows, split, stocks) {
  const lookup = new Map(signalRows.map((r) => [`${r.code}|${r.sigDate}`, r]));
  const stockByCode = new Map(stocks.map((s) => [s.code, s]));
  const sourceOf = (t) => {
    let src = lookup.get(`${t.code}|${t.sigDate}`);
    if (!src) {
      const stock = stockByCode.get(t.code);
      const sig = stock.cands.find((x) => x.date === t.sigDate);
      const member = membershipAt(stock.intervals, sig.asOf);
      src = {
        code: t.code, name: t.name, industry: stock.industry, memberBatch: member.effectiveFrom,
        tier: t.tier, asOf: sig.asOf, sigDate: sig.date, execDate: t.execDate,
        entryRaw: stock.bars[sig.i + 1].open, atr14: sig.atr, riskR: 2.5 * sig.atr,
        holdingWeeks: null,
      };
    }
    return src;
  };
  const closed = result.closed.map((t) => {
    const src = sourceOf(t);
    return {
      ...src, status: 'closed', netReturn: t.netReturn, actualReturn: t.pnl / (t.capital / SIZING[t.tier]),
      theoryCombo: t.comboReturn, accountPnl: t.pnl, capital: t.capital, tPnl: t.tPnl,
      exitDate: t.exitDate, labelKnownAt: t.exitDate, exitReason: t.exitReason,
      touched1R: t.touched1R, falseStart: !t.touched1R, mfeR: t.mfeR, maeR: t.maeR, weeksTo1R: t.weeksTo1R,
      holdingWeeks: t.holdingWeeks,
      split: splitOf(src.asOf, split),
    };
  });
  const open = result.floating.map((t) => {
    const src = sourceOf(t);
    return {
      ...src, status: 'open', netReturn: null, actualReturn: null, theoryCombo: null,
      accountPnl: null, capital: t.capital, tPnl: t.tPnl, exitDate: null,
      labelKnownAt: null, exitReason: '数据末端持仓中', touched1R: null, falseStart: null,
      mfeR: null, maeR: null, weeksTo1R: null, holdingWeeks: null,
      split: splitOf(src.asOf, split),
    };
  });
  return [...closed, ...open].sort((a, b) => a.asOf.localeCompare(b.asOf) || a.code.localeCompare(b.code));
}

function summaries(rows, returnField) {
  return Object.fromEntries([
    ['full', summarizeTrades(rows, returnField)],
    ...SPLIT_NAMES.map((name) => [name, summarizeTrades(rows.filter((r) => r.split === name), returnField)]),
  ]);
}

function pathProfile(rows) {
  const closed = rows.filter((r) => r.status === 'closed');
  const falseRows = closed.filter((r) => r.falseStart);
  return {
    all: { mfeR: quantiles(closed.map((r) => r.mfeR)), maeR: quantiles(closed.map((r) => r.maeR)), weeksTo1R: quantiles(closed.map((r) => r.weeksTo1R)) },
    falseStart: { mfeR: quantiles(falseRows.map((r) => r.mfeR)), maeR: quantiles(falseRows.map((r) => r.maeR)), holdingWeeks: quantiles(falseRows.map((r) => r.holdingWeeks)) },
  };
}

function main() {
  const anchor = anchorCheck();
  if (!anchor.pass) throw new Error('原 49 股 L3 的 11 项锚点不一致，停止解释中证500结果');
  const membership = loadMembership();
  const split = membership.meta.split;
  const gate = loadMa40Gate();
  const stocks = loadCsiStocks(membership);
  const tiers = computeTiers(stocks);
  const signalRows = collectSignalPopulation(stocks, tiers, gate, split);
  const result = runModeB(stocks, tiers, {
    K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 0.5,
    signalFilter: (sig, s) => gate.aboveAt(sig.date) && Boolean(membershipAt(s.intervals, sig.asOf)),
  });
  const accounts = accountRows(result, signalRows, split, stocks);
  const warmEvents = loadWarmEvents();
  const direction = (name) => signalRows.filter((r) => directionOf(r.industry) === name);
  const enso = signalRows.filter((r) => warmEventAt(r.asOf, warmEvents));
  const fullDates = [split.development[0], split.sealedHoldout[1]];
  const signalSummary = summaries(signalRows, 'netReturn');
  const accountSummary = summaries(accounts, 'actualReturn');
  const segmentNav = Object.fromEntries([
    ['full', navSummary(result.navSeries, ...fullDates)],
    ...SPLIT_NAMES.map((name) => [name, navSummary(result.navSeries, ...split[name])]),
  ]);
  const transferChecks = {
    fullActualExpectancyPositive: accountSummary.full.returns.mean > 0,
    fullActualPfAboveOne: accountSummary.full.returns.pf > 1,
    allSegmentsActualExpectancyPositive: SPLIT_NAMES.every((x) => accountSummary[x].returns.mean > 0),
    allSegmentsActualPfAboveOne: SPLIT_NAMES.every((x) => accountSummary[x].returns.pf > 1),
    fullAnnualPositive: segmentNav.full.annualReturn > 0,
    fullCalmarPositive: segmentNav.full.calmar > 0,
  };
  const payload = {
    meta: {
      generatedAt: new Date().toISOString(), trialFamily: 'csi500-l3-transfer', trialCount: 1,
      gitCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      config: L3_CONFIG, split, ma40IndexFile: gate.idxFile,
      inputHashes: {
        membership: sha256File(membership.file), industryMap: sha256File(path.join(CSI_DIR, 'industry_map.json')),
        roni: sha256File(path.resolve('backtest/data15enso/roni.json')),
        marketDataAggregate: sha256Files(fs.readdirSync(CSI_DIR).filter((f) => /^\d{6}\.json$/.test(f)).map((f) => path.join(CSI_DIR, f))),
        marketDataFileCount: stocks.length,
      },
      implementationHashes: Object.fromEntries([
        'backtest/csi500Research.mjs', 'backtest/research_csi500_l3_transfer.mjs',
        'backtest/portfolio/signals.mjs', 'backtest/portfolio/simulate.mjs', 'backtest/portfolio/engine.mjs',
      ].map((file) => [file, sha256File(path.resolve(file))])),
      membershipBoundary: '确认日 effectiveFrom < asOf 且 effectiveTo >= asOf；调整日收市后生效，当日取旧名单',
      industryWarning: 'industry 为 f127 当前快照，非 PIT；行业与三行业横向报告仅是偏差画像。',
    },
    anchor,
    populations: { signal: signalSummary, account: accountSummary },
    account: {
      nav: segmentNav,
      structure: { events: result.signalStats.events, closed: result.closed.length, open: result.floating.length, rejected: result.signalStats, peakPositions: Math.max(...result.navSeries.map((x) => x.positions)) },
    },
    clusters: {
      signalFalseStart: signalSummary.full.falseStartClusterCI95,
      accountFalseStart: accountSummary.full.falseStartClusterCI95,
      note: signalSummary.full.clusterMethod,
    },
    groups: {
      byYear: groupReport(signalRows, (r) => r.asOf.slice(0, 4)),
      byStock: groupReport(signalRows, (r) => `${r.code} ${r.name}`),
      byIndustry: groupReport(signalRows, (r) => r.industry),
      byMemberBatch: groupReport(signalRows, (r) => r.memberBatch),
      byTier: groupReport(signalRows, (r) => r.tier),
      byExitReason: groupReport(signalRows, (r) => r.exitReason),
    },
    directions: {
      科技: summaries(direction('科技'), 'netReturn'),
      银行: summaries(direction('银行'), 'netReturn'),
      零售: summaries(direction('零售'), 'netReturn'),
      厄尔尼诺: { ...summaries(enso, 'netReturn'), eventN: new Set(enso.map((r) => warmEventAt(r.asOf, warmEvents)?.eventId)).size, note: '按 RONI 暖事件簇计数；未建立股票受益机制映射，仅作事件画像。' },
    },
    placebo: { currentConstituentsBackfill: summarizeTrades(signalRows.filter((r) => membership.byCode.get(r.code)?.some((x) => x.effectiveTo == null))), warning: '当前名单回填历史，存在幸存者偏差，只作 placebo。' },
    pathProfile: pathProfile(signalRows),
    verdict: {
      calculationReproduced: anchor.pass,
      dataTrustedForResearch: anchor.pass && membership.meta.uniqueCodes === 1000,
      transferInitialScreen: Object.values(transferChecks).every(Boolean), checks: transferChecks,
      samplePowerAllowsClassifier: signalSummary.full.effectiveN >= 780,
      powerThreshold: 780,
    },
    detail: { signalTrades: signalRows, accountTrades: accounts },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(payload, null, 1)}\n`);
  console.log(`锚点 11/11；信号 ${signalRows.length}（闭合 ${signalSummary.full.hitN}）；账户 ${accounts.length}（闭合 ${accountSummary.full.hitN}）`);
  console.log(`信号 effectiveN=${signalSummary.full.effectiveN.toFixed(1)}；转移初筛=${payload.verdict.transferInitialScreen}；允许分类规则=${payload.verdict.samplePowerAllowsClassifier}`);
  console.log(`已导出：${path.relative(process.cwd(), OUT)}`);
}

main();
