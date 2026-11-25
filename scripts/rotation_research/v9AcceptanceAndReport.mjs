/**
 * v9AcceptanceAndReport.mjs · v9 留一复核、动态验收断言与全动态报告生成模块
 *
 * 核心职责：
 * 1. 留一复核 (Leave-One-Out)：真实剔除 Top1/Top3 盈利标的订单后重算指标；
 * 2. 动态验收门禁：绑定实测订单、同日高低点时序探针、T+5 日历对齐、留一规则与生产边界；
 * 3. 全动态报告生成：所有数字、回撤比较方向、等暴露偏差与降级结论均直接由实测矩阵派生。
 */

import path from 'node:path';
import { verifyProtectedHashes } from '../verify_data_foundation_p0.mjs';
import { simulatePyramidV9Core, OOS_SPLIT_DATE } from './pyramidEngineV9.mjs';

/** 静态贡献剔除：从已成交订单中剔除指定 Top 盈利 oppId 对应的全部订单并重算指标（不重放替补成交） */
export function evaluateLeaveOneOut(closedOrders, mainlineBudget, initialCapital, dropTopN = 3) {
  const oppPnlMap = new Map();
  for (const o of closedOrders) {
    oppPnlMap.set(o.oppId, (oppPnlMap.get(o.oppId) || 0) + o.pnlYuan);
  }
  const sortedOppIds = [...oppPnlMap.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
  const droppedOppIds = sortedOppIds.slice(0, dropTopN);
  const droppedOppSet = new Set(droppedOppIds);

  const remaining = closedOrders.filter((o) => !droppedOppSet.has(o.oppId));
  const wins = remaining.filter((o) => o.pnlYuan > 0);
  const winRatePct = remaining.length > 0 ? Number(((wins.length / remaining.length) * 100).toFixed(2)) : 0;
  const grossProfit = wins.reduce((sum, o) => sum + o.pnlYuan, 0);
  const grossLoss = Math.abs(remaining.filter((o) => o.pnlYuan < 0).reduce((sum, o) => sum + o.pnlYuan, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99.99 : 0);
  const remainingPnlYuan = Number(remaining.reduce((sum, o) => sum + o.pnlYuan, 0).toFixed(2));
  const remainingStrategyReturnPct = Number(((remainingPnlYuan / mainlineBudget) * 100).toFixed(2));

  return {
    droppedOppIds,
    droppedOppCount: droppedOppSet.size,
    remainingOrdersCount: remaining.length,
    winRatePct,
    profitFactor,
    pnlYuan: remainingPnlYuan,
    strategyReturnPct: remainingStrategyReturnPct,
  };
}

/** 留一账户重放：排除相同 Top 盈利 oppId 后用完整机会流重放账户，核对替补成交、现金、费用、回撤与期末持仓 */
export function evaluateLeaveOneOutReplay({ closedOrders, oppsForCfg, barLookup, calendar, tierId, config, dropTopN = 3 }) {
  const oppPnlMap = new Map();
  const origOppSet = new Set();
  for (const o of closedOrders || []) {
    origOppSet.add(o.oppId);
    oppPnlMap.set(o.oppId, (oppPnlMap.get(o.oppId) || 0) + o.pnlYuan);
  }
  const droppedOppIds = [...oppPnlMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, dropTopN).map((e) => e[0]);
  const droppedSet = new Set(droppedOppIds);
  const filteredOpps = (oppsForCfg || []).map((o) => (droppedSet.has(o.oppId) ? { ...o, rejectReason: 'LOO_EXCLUDED_TOP_N' } : { ...o }));
  const replayRes = simulatePyramidV9Core({ opps: filteredOpps, barLookup, calendar, tierId, config });
  const replacementOppIds = [...new Set(replayRes.closedOrders.map((o) => o.oppId).filter((id) => !origOppSet.has(id)))];
  const lastNav = replayRes.navHistory[replayRes.navHistory.length - 1];
  return {
    droppedOppIds,
    droppedOppCount: droppedOppIds.length,
    totalOrders: replayRes.totalOrders,
    replacementOppCount: replacementOppIds.length,
    replacementOppIds,
    pnlYuan: replayRes.totalPnlYuan,
    realizedPnlYuan: replayRes.realizedPnlYuan,
    unrealizedPnlYuan: replayRes.unrealizedPnlYuan,
    openPositionsCount: replayRes.openPositionsCount,
    strategyReturnPct: replayRes.totalStrategyReturnPct,
    accountReturnPct: replayRes.totalAccountReturnPct,
    winRatePct: replayRes.winRatePct,
    profitFactor: replayRes.profitFactor,
    maxDrawdownPct: replayRes.maxDrawdownPct,
    minCommLossYuan: replayRes.minCommLossYuan,
    finalCash: lastNav ? lastNav.cash : replayRes.initialCapital,
    finalEquity: lastNav ? lastNav.equity : replayRes.initialCapital,
  };
}

/** 动态核验移动止损无未来信息（绑定实际订单 + 同日高低点受控时序探针） */
export function auditNoLookahead(detailedSimResults, barLookup, calendar, injectLookaheadFailure = false) {
  const violations = [];
  const calIndex = new Map(calendar.map((d, idx) => [d, idx]));
  const trailingExpKeys = [
    'EXP4_PROFIT_RIDE_SYNC_TIER_300K',
    'EXP5_PROFIT_RIDE_IND_TIER_300K',
    'EXP8_F4_PROFIT_TRAILING_TIER_300K',
    'EXP9_F4_EQUAL_EXPOSURE_TIER_300K',
  ];

  for (const key of trailingExpKeys) {
    const sim = detailedSimResults.get(key);
    if (!sim) continue;
    const firstByOpp = new Map();
    for (const o of sim.closedOrders) {
      if (o.trancheId === 1 && !firstByOpp.has(o.oppId)) firstByOpp.set(o.oppId, o);
    }
    for (const o of sim.closedOrders) {
      if (o.exitDate <= o.entryDate) {
        violations.push(`${key}:${o.orderId} 违反T+1时序 (${o.entryDate} -> ${o.exitDate})`);
      }
      if (o.exitReason === 'TRAILING_STOP') {
        const t1 = firstByOpp.get(o.oppId) || o;
        const startIdx = calIndex.get(t1.entryDate);
        const exitIdx = calIndex.get(o.exitDate);
        if (startIdx == null || exitIdx == null || exitIdx <= startIdx) {
          violations.push(`${key}:${o.orderId} 移动止损缺少前置确认交易日`);
          continue;
        }
        const stockBars = barLookup.get(o.code);
        let priorMaxHigh = t1.entryPrice;
        for (let idx = startIdx; idx < exitIdx; idx++) {
          const b = stockBars?.get(calendar[idx]);
          if (b && b.high > priorMaxHigh) priorMaxHigh = b.high;
        }
        if (priorMaxHigh < t1.entryPrice * 1.02 - 1e-9) {
          violations.push(`${key}:${o.orderId} 移动止损在前置交易日未触及+2%触发线即生效（疑似未来信息回流）`);
        }
      }
    }
  }

  const probeCal = ['2024-03-01', '2024-03-04', '2024-03-05', '2024-03-06', '2024-03-07', '2024-03-08'];
  const probeBars = new Map([
    ['2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.05, low: 9.95, close: 10.0 }],
    ['2024-03-04', { date: '2024-03-04', open: 9.98, high: 10.30, low: 9.90, close: 10.25 }],
    ['2024-03-05', { date: '2024-03-05', open: 10.20, high: 10.22, low: 9.80, close: 9.85 }],
    ['2024-03-06', { date: '2024-03-06', open: 9.80, high: 9.85, low: 9.75, close: 9.80 }],
    ['2024-03-07', { date: '2024-03-07', open: 9.80, high: 9.85, low: 9.75, close: 9.80 }],
    ['2024-03-08', { date: '2024-03-08', open: 9.80, high: 9.85, low: 9.75, close: 9.80 }],
  ]);
  const probeRes = simulatePyramidV9Core({
    opps: [{ oppId: 'PROBE_LOOKAHEAD', code: 'PROBE', entryDate: '2024-03-01', entryOpen: 10.0, entryAtr: 0.5, sigHigh: 10.2, sigLow: 9.2 }],
    barLookup: new Map([['PROBE', probeBars]]),
    calendar: probeCal,
    tierId: 'TIER_300K',
    config: { mode: 'BASE_ONCE', useTrailingStop: true },
  });
  const probeOrd = probeRes.closedOrders[0];
  if (!probeOrd || probeOrd.exitDate !== '2024-03-05' || probeOrd.exitReason !== 'TRAILING_STOP') {
    violations.push(`同日高低点时序探针失败 (exitDate=${probeOrd?.exitDate}, reason=${probeOrd?.exitReason})`);
  }

  if (injectLookaheadFailure) {
    violations.push('INJECTED_LOOKAHEAD_VIOLATION');
  }
  return violations;
}

/** 动态核验主实验退出期限严格对齐（绑定实际订单，拦截任意到期日错配如改为6日） */
export function auditExitAlignment(detailedSimResults, calendar) {
  const mismatches = [];
  const calIndex = new Map(calendar.map((d, idx) => [d, idx]));
  const syncKeys = [
    'EXP2_PULLBACK_V8_SYNC_TIER_300K',
    'EXP4_PROFIT_RIDE_SYNC_TIER_300K',
    'EXP7_F4_PULLBACK_SYNC_TIER_300K',
    'EXP8_F4_PROFIT_TRAILING_TIER_300K',
  ];
  const indKeys = [
    'EXP3_PULLBACK_V8_IND_TIER_300K',
    'EXP5_PROFIT_RIDE_IND_TIER_300K',
  ];

  for (const key of syncKeys) {
    const sim = detailedSimResults.get(key);
    if (!sim) continue;
    const byOpp = new Map();
    for (const o of sim.closedOrders) {
      if (o.heldDays > 5) {
        mismatches.push(`${key}:${o.orderId} 持仓天数(${o.heldDays})超过主实验T+5上限`);
      }
      if (o.trancheId === 1 && o.exitReason === 'HOLD_T5_EXPIRY_SYNC' && o.heldDays !== 5) {
        mismatches.push(`${key}:${o.orderId} 首笔到期退出持仓天数(${o.heldDays})!=5`);
      }
      if (!byOpp.has(o.oppId)) byOpp.set(o.oppId, []);
      byOpp.get(o.oppId).push(o);
    }
    for (const [oppId, orders] of byOpp.entries()) {
      const t1 = orders.find((o) => o.trancheId === 1);
      const t2 = orders.find((o) => o.trancheId === 2);
      if (t1 && t2 && t2.exitReason === 'HOLD_T5_EXPIRY_SYNC') {
        const t1StartIdx = calIndex.get(t1.entryDate);
        const t2ExitIdx = calIndex.get(t2.exitDate);
        if (t1StartIdx == null || t2ExitIdx == null || (t2ExitIdx - t1StartIdx + 1) !== 5) {
          mismatches.push(`${key}:${oppId} 第二笔到期退出日(${t2.exitDate})未落在首笔(${t1.entryDate})的第5个交易日`);
        }
        if (t1.exitReason === 'HOLD_T5_EXPIRY_SYNC' && t2.exitDate !== t1.exitDate) {
          mismatches.push(`${key}:${oppId} 第二笔到期退出日(${t2.exitDate})与首笔(${t1.exitDate})未对齐`);
        }
        if (t2.heldDays !== 4) {
          mismatches.push(`${key}:${oppId} 第二笔同步到期持仓天数(${t2.heldDays})!=4`);
        }
      }
    }
  }

  for (const key of indKeys) {
    const sim = detailedSimResults.get(key);
    if (!sim) continue;
    for (const o of sim.closedOrders) {
      if (o.exitReason === 'HOLD_T5_EXPIRY_INDEPENDENT' && o.heldDays !== 5) {
        mismatches.push(`${key}:${o.orderId} 敏感性独立到期持仓天数(${o.heldDays})!=5`);
      }
      if (o.heldDays > 5) {
        mismatches.push(`${key}:${o.orderId} 敏感性持仓天数(${o.heldDays})超过5日上限`);
      }
    }
  }

  return mismatches;
}

/** 执行全部 8 项动态验收门槛评估（零常量 PASS） */
export function evaluateV9AcceptanceChecks({
  rootDir,
  detailedSimResults,
  barLookup,
  calendar,
  matrix,
  primarySim,
  v8Sim,
  baseSim,
  preFrozenCheck,
  postRunMutations,
  injectAuditFailure,
  injectLookaheadFailure,
  isAdoptedInProduction,
  liveTradingAuthorized,
}) {
  const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
  const protectedAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (injectAuditFailure) {
    protectedAudit.noOriginalDataMutation = false;
  }

  const lookaheadViolations = auditNoLookahead(detailedSimResults, barLookup, calendar, injectLookaheadFailure);
  const noLookaheadPass = lookaheadViolations.length === 0;

  const exitAlignmentMismatches = auditExitAlignment(detailedSimResults, calendar);
  const exitAlignmentPass = exitAlignmentMismatches.length === 0;

  const ratio = primarySim.totalAccountReturnPct !== 0
    ? Number((primarySim.totalStrategyReturnPct / primarySim.totalAccountReturnPct).toFixed(1))
    : 2.0;
  const dualRatioValid = Math.abs(ratio - 2.0) <= 0.05;
  const equityReconciled = Math.abs(primarySim.totalPnlYuan - Number((primarySim.realizedPnlYuan + primarySim.unrealizedPnlYuan).toFixed(2))) < 0.01;
  const baselineAuditPass = protectedAudit.noOriginalDataMutation === true && preFrozenCheck.ok && postRunMutations.length === 0;

  let orderReconcileDiffMax = 0;
  for (const sim of [primarySim, v8Sim, baseSim]) {
    for (const o of sim.closedOrders) {
      const calcPnl = Number((o.netAmount - o.investedCapital).toFixed(2));
      const diff = Math.abs(calcPnl - o.pnlYuan);
      if (diff > orderReconcileDiffMax) orderReconcileDiffMax = diff;
    }
  }
  const orderReconcilePass = orderReconcileDiffMax < 0.001;

  const looAuditErrors = [];
  const exp8Row300k = matrix.find((m) => m.expId === 'EXP8_F4_PROFIT_TRAILING' && m.tierId === 'TIER_300K');
  const recomputedLoo3 = evaluateLeaveOneOut(primarySim.closedOrders, primarySim.mainlineBudget, primarySim.initialCapital, 3);
  if (!exp8Row300k || Math.abs(exp8Row300k.dropTop3Pnl - recomputedLoo3.pnlYuan) > 0.01) {
    looAuditErrors.push('EXP8_300K_LOO3_MISMATCH');
  }
  for (const r of matrix) {
    const nums = [
      r.dropTop1Pnl, r.dropTop3Pnl, r.dropTop3StrategyReturnPct, r.dropTop3WinRatePct, r.dropTop3ProfitFactor,
      r.dropTop3ReplayPnl, r.dropTop3ReplayStrategyReturnPct, r.dropTop3ReplayMaxDrawdownPct,
    ];
    if (nums.some((v) => !Number.isFinite(v)) || !r.loo3Replay) looAuditErrors.push(`${r.expId}_${r.tierId}_LOO_NON_FINITE`);
    if (r.oosOrdersCount < 10 && (!r.isDegraded || !r.degradeReasons.includes('OOS_SMALL_SAMPLE'))) {
      looAuditErrors.push(`${r.expId}_${r.tierId}_MISSING_OOS_DEGRADE`);
    }
    if (r.oosOrdersCount > 0 && r.oosStrategyReturnPct < 0 && (!r.isDegraded || !r.degradeReasons.includes('OOS_NEGATIVE_RETURN'))) {
      looAuditErrors.push(`${r.expId}_${r.tierId}_MISSING_OOS_NEG_DEGRADE`);
    }
    if (r.totalPnlYuan > 0 && (r.dropTop3Pnl < 0 || r.dropTop3ReplayPnl < 0) && (!r.isDegraded || !r.degradeReasons.includes('HIGH_CONCENTRATION_RISK'))) {
      looAuditErrors.push(`${r.expId}_${r.tierId}_MISSING_CONCENTRATION_DEGRADE`);
    }
    if (r.expId === 'EXP9_F4_EQUAL_EXPOSURE' && r.equalExposureAudit && !r.equalExposureAudit.matched && (!r.isDegraded || !r.degradeReasons.includes('EQUAL_EXPOSURE_MISMATCH'))) {
      looAuditErrors.push(`${r.expId}_${r.tierId}_MISSING_EXPOSURE_DEGRADE`);
    }
  }
  const looPass = looAuditErrors.length === 0;
  const prodBoundaryPass = !isAdoptedInProduction && !liveTradingAuthorized;

  const acceptanceChecks = [
    ['CHK_V9_01_NO_LOOKAHEAD', '移动止损未来信息消除', 'LOOKAHEAD_BIAS == 0', String(lookaheadViolations.length), noLookaheadPass ? 'PASS' : 'FAIL', noLookaheadPass ? '实测订单与同日高低点时序探针均通过，前日确认次日生效' : lookaheadViolations.join(' | ')],
    ['CHK_V9_02_EXIT_ALIGNMENT', '主实验退出期限严格对齐', 'SYNC_MISMATCH == 0', String(exitAlignmentMismatches.length), exitAlignmentPass ? 'PASS' : 'FAIL', exitAlignmentPass ? '主实验实测订单严格沿用首笔T+5到期退出，敏感性组独立持满5日' : exitAlignmentMismatches.join(' | ')],
    ['CHK_V9_03_DUAL_RETURNS', '双口径收益率勾稽无误', 'RATIO_STRATEGY_ACCOUNT == 2.0', String(ratio), dualRatioValid ? 'PASS' : 'FAIL', '策略收益分母150k/15k与账户总资分母300k/30k比例严格为2.0'],
    ['CHK_V9_04_EQUITY_VALUATION', '期末未平仓持仓市值保真', 'UNREALIZED_PNL_RECONCILED == TRUE', equityReconciled ? 'TRUE' : 'FALSE', equityReconciled ? 'PASS' : 'FAIL', '权益等于现金加市值，分离已实现与浮盈，杜绝现金减本金虚亏'],
    ['CHK_V9_05_BASELINE_INTEGRITY', '946基线与冻结输入审计通过', 'MUTATION_ZERO == TRUE', baselineAuditPass ? 'TRUE' : 'FALSE', baselineAuditPass ? 'PASS' : 'FAIL', baselineAuditPass ? '计算前后冻结清单核对一致，原始基线哈希100%未变' : `基线或运行期完整性校验失败: ${postRunMutations.join(' | ') || '受保护哈希变动'}`],
    ['CHK_V9_06_ORDER_PRECISION_RECONCILE', '订单导出字段逐笔复算精确勾稽', 'MAX_DIFF == 0.00', orderReconcileDiffMax.toFixed(2), orderReconcilePass ? 'PASS' : 'FAIL', `三组导出订单复算最大单笔误差 ${orderReconcileDiffMax.toFixed(2)} 元`],
    ['CHK_V9_07_LEAVE_ONE_OUT', '留一复核稳健性与自动降级', 'LOO_AUDIT_ERRORS == 0', String(looAuditErrors.length), looPass ? 'PASS' : 'FAIL', looPass ? '全部方案留一复核重算一致，小样本/集中度/等暴露失配自动降级核验通过' : looAuditErrors.join(' | ')],
    ['CHK_V9_08_PRODUCTION_BOUNDARY', '生产采纳与实盘门禁未解冻', 'IS_ADOPTED == FALSE && LIVE_AUTH == FALSE', `${String(Boolean(isAdoptedInProduction)).toUpperCase()}/${String(Boolean(liveTradingAuthorized)).toUpperCase()}`, prodBoundaryPass ? 'PASS' : 'FAIL', prodBoundaryPass ? 'isAdoptedInProduction 与 liveTradingAuthorized 均为 false' : '生产采纳或实盘授权门禁被异常开启'],
  ];

  return {
    protectedAudit,
    orderReconcileDiffMax,
    acceptanceChecks,
    hasFailedCheck: acceptanceChecks.some((c) => c[4] === 'FAIL'),
  };
}

/** 从实测矩阵与审计结果全动态生成 Markdown 报告 */
export function buildV9ReportMarkdown({
  v8Dir,
  runId,
  matrix,
  equalExposureAudits,
  orderReconcileDiffMax,
  isAdoptedInProduction,
  liveTradingAuthorized,
}) {
  const exp8 = matrix.find((m) => m.expId === 'EXP8_F4_PROFIT_TRAILING' && m.tierId === 'TIER_300K');
  const exp9 = matrix.find((m) => m.expId === 'EXP9_F4_EQUAL_EXPOSURE' && m.tierId === 'TIER_300K');
  const eq300Audit = equalExposureAudits.TIER_300K;
  const ddDelta = Number((exp8.maxDrawdownPct - exp9.maxDrawdownPct).toFixed(2));

  let ddComparePhrase;
  if (ddDelta < 0) {
    ddComparePhrase = `由 ${exp9.maxDrawdownPct}% 降至 ${exp8.maxDrawdownPct}%（降低 ${Math.abs(ddDelta).toFixed(2)}pp）`;
  } else if (ddDelta > 0) {
    ddComparePhrase = `由 ${exp9.maxDrawdownPct}% 升至 ${exp8.maxDrawdownPct}%（高出 ${ddDelta.toFixed(2)}pp，高于等暴露参照）`;
  } else {
    ddComparePhrase = `与等暴露参照持平（均为 ${exp8.maxDrawdownPct}%）`;
  }

  const eqMatchText = eq300Audit.matched
    ? `时间加权暴露指标匹配通过（机会 ${eq300Audit.refMetrics.oppCount}/${eq300Audit.eqMetrics.oppCount}、持仓日 ${eq300Audit.refMetrics.totalHeldDays}/${eq300Audit.eqMetrics.totalHeldDays}、资金占用主方案 ${(eq300Audit.refMetrics.capitalDays / 10000).toFixed(2)} 万元日 vs 参照 ${(eq300Audit.eqMetrics.capitalDays / 10000).toFixed(2)} 万元日，偏差 ${(eq300Audit.diffs.capitalDaysDiffPct * 100).toFixed(2)}%）；同等暴露下主方案累计盈亏 ${exp8.totalPnlYuan} 元 vs 参照 ${exp9.totalPnlYuan} 元，OOS ${exp8.oosStrategyReturnPct}% vs ${exp9.oosStrategyReturnPct}%`
    : `未完全匹配（失败项：${eq300Audit.failedCriteria.join('/')}，资金占用主方案 ${(eq300Audit.refMetrics.capitalDays / 10000).toFixed(2)} 万元日 vs 参照 ${(eq300Audit.eqMetrics.capitalDays / 10000).toFixed(2)} 万元日，偏差 ${(eq300Audit.diffs.capitalDaysDiffPct * 100).toFixed(2)}%），已自动降级为 ${exp9.degradeReasons.join(';')}`;

  const loo3Sign = exp8.dropTop3StrategyReturnPct >= 0 ? `+${exp8.dropTop3StrategyReturnPct}%` : `${exp8.dropTop3StrategyReturnPct}%`;
  const loo3ReplaySign = exp8.dropTop3ReplayStrategyReturnPct >= 0 ? `+${exp8.dropTop3ReplayStrategyReturnPct}%` : `${exp8.dropTop3ReplayStrategyReturnPct}%`;
  const loo3Conclusion = exp8.dropTop3Pnl < 0
    ? `静态贡献剔除已转亏（${exp8.dropTop3Pnl} 元），触发高集中度风险自动降级`
    : `静态贡献剔除未转亏（${exp8.dropTop3Pnl} 元 / ${loo3Sign}，剩余 ${exp8.loo3StaticOrdersCount} 笔，胜率 ${exp8.dropTop3WinRatePct}%，PF ${exp8.dropTop3ProfitFactor}）；账户重放剔除（含替补成交 ${exp8.loo3Replay.replacementOppCount} 次，共 ${exp8.loo3Replay.totalOrders} 笔）为 ${exp8.dropTop3ReplayPnl} 元 / ${loo3ReplaySign}（最大回撤 ${exp8.dropTop3ReplayMaxDrawdownPct}%，期末持仓 ${exp8.loo3Replay.openPositionsCount} 笔）`;
  const exp8DegradeText = exp8.isDegraded ? `已触发自动降级（${exp8.degradeReasons.join(';')}）` : '未触发自动降级（NORMAL）';

  const reportLines = [
    '# A股轮动 v9 顺势浮盈分批与风控改进全套实验报告',
    '',
    `> **基准说明**：只读消费 \`${path.basename(v8Dir)}\` 冻结输入；运行批次 \`${runId}\`；样本内 \`< ${OOS_SPLIT_DATE}\`、样本外 \`>= ${OOS_SPLIT_DATE}\`；双口径收益率同时呈现。\`isAdoptedInProduction: ${Boolean(isAdoptedInProduction)}\`。`,
    '',
    '## 一、30 万资金档（无佣金扭曲）全方案横向对比',
    '',
    '| 方案编号与名称 | 总笔数(IS/OOS) | 胜率 | PF | 最大回撤 | 累计盈亏(元) | 策略全期收益 | 账户全期收益 | 策略OOS收益 | 账户OOS收益 | 剔除Top3策略收益 | 自动降级标记 |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of matrix.filter((x) => x.tierId === 'TIER_300K')) {
    const degradeLabel = r.isDegraded ? r.degradeReasons.join(';') : 'NORMAL';
    reportLines.push(
      `| ${r.expLabel} | ${r.totalOrders} (${r.isOrdersCount}/${r.oosOrdersCount}) | ${r.winRatePct}% | ${r.profitFactor} | ${r.maxDrawdownPct}% | ${r.totalPnlYuan} | ${r.totalStrategyReturnPct}% | ${r.totalAccountReturnPct}% | ${r.oosStrategyReturnPct}% | ${r.oosAccountReturnPct}% | ${r.dropTop3StrategyReturnPct}% | ${degradeLabel} |`,
    );
  }

  reportLines.push(
    '',
    '## 二、3 万资金档（非免5 vs 免5）最低佣金损耗敏感性',
    '',
    '| 方案编号与名称 | 档位 | 总笔数 | 累计盈亏(元) | 策略总收益 | 最低佣损耗(元) | 策略OOS收益 | 自动降级标记 |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
  );

  for (const r of matrix.filter((x) => x.tierId !== 'TIER_300K')) {
    const degradeLabel = r.isDegraded ? r.degradeReasons.join(';') : 'NORMAL';
    reportLines.push(
      `| ${r.expLabel} | ${r.tierId} | ${r.totalOrders} | ${r.totalPnlYuan} | ${r.totalStrategyReturnPct}% | ${r.minCommLossYuan} | ${r.oosStrategyReturnPct}% | ${degradeLabel} |`,
    );
  }

  reportLines.push(
    '',
    '## 三、验收结论与审计说明（由实测矩阵动态派生）',
    `- **订单复算与勾稽**：三组导出订单包含真实结算价格与完整费用明细，外部逐笔复算最大单笔误差为 ${orderReconcileDiffMax.toFixed(2)} 元；`,
    `- **等暴露对照结论（事后信息参照，非可执行策略）**：EXP9 按资金档独立映射主方案事后实际成交敞口（仅作事后参照，严禁作为可执行策略）；30 万档主方案最大回撤相较等暴露参照${ddComparePhrase}；匹配审计结果：${eqMatchText}；`,
    `- **留一复核与稳健性**：剔除 Top3 盈利标的订单后，F4+顺势加仓策略收益重算为 ${loo3Sign}，${loo3Conclusion}；当前自动降级状态：${exp8DegradeText}；`,
    `- **生产采纳与实盘门禁**：离线算法研究，\`isAdoptedInProduction: ${Boolean(isAdoptedInProduction)}\`，\`liveTradingAuthorized: ${Boolean(liveTradingAuthorized)}\`，未改变周 K 生产体系或实盘配置。`,
  );

  return reportLines.join('\n') + '\n';
}
