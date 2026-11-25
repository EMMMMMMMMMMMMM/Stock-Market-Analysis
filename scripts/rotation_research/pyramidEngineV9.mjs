/**
 * pyramidEngineV9.mjs · A股轮动 v9 分批买入撮合与风控核心引擎
 *
 * 核心修复与边界保障：
 * 1. 移动止损消除未来信息：前日收盘确认，次日开盘生效；当日高点绝不回流改变当日止损线；
 * 2. 退出期限严格对齐：主实验严格沿用首笔 T+5 到期退出，敏感性组独立持满 5 日；
 * 3. 收益双口径输出：明确区分策略占用收益 (以150k/15k单主线预算为分母) 与 账户总收益 (以300k/30k总本金为分母)；
 * 4. 期末权益保真：权益 = 现金 + 未平仓持仓市值；分开输出已实现盈亏与未实现浮盈；
 * 5. 等暴露严格门禁：EQUAL_EXPOSURE 必须提供分档映射，禁止缺失静默回退，并提供匹配误差审计；
 * 6. 代码严格控制在 400 行以内。
 */

export const OOS_SPLIT_DATE = '2025-11-20';

/**
 * 审计主实验与等暴露参照组的暴露匹配误差（覆盖机会集合、时间加权日均资本、机会级持仓时间与金额×天数）
 * 注意：等暴露参照组依赖主实验事后成交结果构建，属于事后信息参照，不得作为可执行策略。
 */
export function auditV9EqualExposure(refRes, eqRes, { capitalTolPct = 0.01, capitalDaysTolPct = 0.02, heldDaysTol = 0 } = {}) {
  const summarize = (orders) => {
    const oppSet = new Set();
    const oppMaxHeld = new Map();
    let investedCapital = 0;
    let trancheHeldDays = 0;
    let capitalDays = 0;
    for (const o of orders) {
      oppSet.add(o.oppId);
      oppMaxHeld.set(o.oppId, Math.max(oppMaxHeld.get(o.oppId) || 0, o.heldDays));
      investedCapital += o.investedCapital;
      trancheHeldDays += o.heldDays;
      capitalDays += o.investedCapital * o.heldDays;
    }
    let oppHeldDays = 0;
    for (const d of oppMaxHeld.values()) oppHeldDays += d;
    const timeWeightedAvgCapital = oppHeldDays > 0 ? Number((capitalDays / oppHeldDays).toFixed(2)) : 0;
    return {
      oppSet,
      oppCount: oppSet.size,
      orderCount: orders.length,
      investedCapital: Number(investedCapital.toFixed(2)),
      timeWeightedAvgCapital,
      oppHeldDays,
      trancheHeldDays,
      capitalDays: Number(capitalDays.toFixed(2)),
    };
  };

  const ref = summarize(refRes.closedOrders || []);
  const eq = summarize(eqRes.closedOrders || []);

  const missingOppIds = [...ref.oppSet].filter((id) => !eq.oppSet.has(id));
  const extraOppIds = [...eq.oppSet].filter((id) => !ref.oppSet.has(id));
  const capitalDiffYuan = Number((eq.timeWeightedAvgCapital - ref.timeWeightedAvgCapital).toFixed(2));
  const capitalDiffPct = ref.timeWeightedAvgCapital > 0
    ? Number((Math.abs(capitalDiffYuan) / ref.timeWeightedAvgCapital).toFixed(4))
    : (eq.timeWeightedAvgCapital === 0 ? 0 : 1);
  const nominalCapitalDiffYuan = Number((eq.investedCapital - ref.investedCapital).toFixed(2));
  const heldDaysDiff = eq.oppHeldDays - ref.oppHeldDays;
  const capitalDaysDiffYuanDays = Number((eq.capitalDays - ref.capitalDays).toFixed(2));
  const capitalDaysDiffPct = ref.capitalDays > 0
    ? Number((Math.abs(capitalDaysDiffYuanDays) / ref.capitalDays).toFixed(4))
    : (eq.capitalDays === 0 ? 0 : 1);
  const insufficientCashSkipCount = eqRes.equalExposureDiagnostics?.insufficientCashOpps?.length || 0;

  const failedCriteria = [];
  if (missingOppIds.length > 0 || extraOppIds.length > 0) failedCriteria.push('OPP_SET_MISMATCH');
  if (capitalDiffPct > capitalTolPct) failedCriteria.push('CAPITAL_MISMATCH');
  if (Math.abs(heldDaysDiff) > heldDaysTol) failedCriteria.push('HELD_DAYS_MISMATCH');
  if (capitalDaysDiffPct > capitalDaysTolPct) failedCriteria.push('CAPITAL_DAYS_MISMATCH');
  if (insufficientCashSkipCount > 0) failedCriteria.push('INSUFFICIENT_CASH_SKIP');

  return {
    tierId: eqRes.tierId,
    isExPostReferenceOnly: true,
    executableStrategy: false,
    matched: failedCriteria.length === 0,
    failedCriteria,
    refMetrics: {
      oppCount: ref.oppCount,
      orderCount: ref.orderCount,
      investedCapital: ref.investedCapital,
      timeWeightedAvgCapital: ref.timeWeightedAvgCapital,
      totalHeldDays: ref.oppHeldDays,
      trancheHeldDays: ref.trancheHeldDays,
      capitalDays: ref.capitalDays,
    },
    eqMetrics: {
      oppCount: eq.oppCount,
      orderCount: eq.orderCount,
      investedCapital: eq.investedCapital,
      timeWeightedAvgCapital: eq.timeWeightedAvgCapital,
      totalHeldDays: eq.oppHeldDays,
      trancheHeldDays: eq.trancheHeldDays,
      capitalDays: eq.capitalDays,
    },
    diffs: {
      missingOppCount: missingOppIds.length,
      extraOppCount: extraOppIds.length,
      missingOppIds,
      extraOppIds,
      capitalDiffYuan,
      capitalDiffPct,
      nominalCapitalDiffYuan,
      heldDaysDiff,
      capitalDaysDiffYuanDays,
      capitalDaysDiffPct,
      insufficientCashSkipCount,
    },
  };
}

/**
 * v9 多方案分批模拟核心函数
 */
export function simulatePyramidV9Core({ opps, barLookup, calendar, tierId, config }) {
  if (config.mode === 'EQUAL_EXPOSURE' && !(config.equalExposureMap instanceof Map)) {
    throw new Error('[v9 等暴露阻断] EQUAL_EXPOSURE 模式必须提供分档生成的 equalExposureMap，禁止静默回退默认预算');
  }

  const is30k = tierId === 'TIER_30K' || tierId === 'TIER_30K_EXEMPT5';
  const initialCapital = is30k ? 30000 : 300000;
  const singleBudget = is30k ? 7500 : 75000;
  const mainlineBudget = singleBudget * 2; // 单主线预算：30万档为150,000元，3万档为15,000元
  const baseBudget = config.mode === 'BASE_ONCE' ? mainlineBudget : singleBudget;
  const minCommission = tierId === 'TIER_30K' ? 5.0 : 0.0;
  const commissionRate = 0.00025;
  const slippage = 0.0015;
  const independentT5 = !!config.independentT5;
  const holdExpiryDays = Number.isInteger(config.holdExpiryDays) && config.holdExpiryDays > 0 ? config.holdExpiryDays : 5;

  let cash = initialCapital;
  let pos = null;
  const closedOrders = [];
  const navHistory = [];
  let totalMinCommLoss = 0;
  const missingMapOpps = [];
  const insufficientCashOpps = [];

  const oppsByDate = new Map();
  for (const o of opps) {
    if (!oppsByDate.has(o.entryDate)) oppsByDate.set(o.entryDate, []);
    oppsByDate.get(o.entryDate).push(o);
  }

  for (let cIdx = 0; cIdx < calendar.length; cIdx++) {
    const curDate = calendar[cIdx];
    const prevDate = cIdx > 0 ? calendar[cIdx - 1] : null;

    // 阶段 1：09:30 开盘撮合（Open）
    if (pos && !pos.addedSecond && config.mode !== 'BASE_ONCE' && config.mode !== 'EQUAL_EXPOSURE') {
      const t1 = pos.tranches[0];
      if (t1.heldDays === 1) {
        const stockBars = barLookup.get(pos.code);
        const prevBar = stockBars?.get(prevDate);
        const todayBar = stockBars?.get(curDate);
        if (prevBar && todayBar && todayBar.open > pos.effectiveStopPrice && Math.abs(todayBar.open / prevBar.close - 1) <= 0.03) {
          let triggerAdd = false;
          if (config.mode === 'PULLBACK') {
            if (prevBar.close >= pos.effectiveStopPrice && prevBar.close <= pos.entryPrice * 1.005) triggerAdd = true;
          } else if (config.mode === 'PROFIT_RIDE') {
            const threshold = config.profitThreshold || 0.015;
            if (prevBar.close >= pos.entryPrice * (1 + threshold) && prevBar.close > pos.sigHigh) triggerAdd = true;
          }

          if (triggerAdd) {
            const addPrice = todayBar.open * (1 + slippage);
            const addShares = Math.floor(singleBudget / addPrice / 100) * 100;
            const gross = addShares * addPrice;
            const comm = Number(Math.max(minCommission, gross * commissionRate).toFixed(2));
            const cost = Number((gross + comm).toFixed(2));
            if (addShares >= 100 && cash >= cost) {
              cash -= cost;
              pos.addedSecond = true;
              if (comm === 5.0 && gross * commissionRate < 5.0) totalMinCommLoss += (5.0 - gross * commissionRate);
              pos.tranches.push({
                trancheId: 2, entryDate: curDate, entryPrice: addPrice, shares: addShares, totalCost: cost, heldDays: 0,
              });
            }
          }
        }
      }
    }

    if (!pos) {
      const dayOpps = oppsByDate.get(curDate) || [];
      for (const opp of dayOpps) {
        if (opp.rejectReason) continue;
        const entryPrice = opp.entryOpen * (1 + slippage);
        let oppBudget = baseBudget;
        if (config.mode === 'EQUAL_EXPOSURE') {
          if (!config.equalExposureMap.has(opp.oppId)) {
            missingMapOpps.push(opp.oppId);
            continue;
          }
          oppBudget = Number(config.equalExposureMap.get(opp.oppId));
          if (!Number.isFinite(oppBudget) || oppBudget <= 0) {
            missingMapOpps.push(opp.oppId);
            continue;
          }
        }
        const shares = Math.floor(oppBudget / entryPrice / 100) * 100;
        if (shares < 100) {
          if (config.mode === 'EQUAL_EXPOSURE') insufficientCashOpps.push(opp.oppId);
          continue;
        }
        const gross = shares * entryPrice;
        const comm = Number(Math.max(minCommission, gross * commissionRate).toFixed(2));
        const totalCost = Number((gross + comm).toFixed(2));
        if (cash < totalCost) {
          if (config.mode === 'EQUAL_EXPOSURE') insufficientCashOpps.push(opp.oppId);
          continue;
        }
        cash -= totalCost;
        if (comm === 5.0 && gross * commissionRate < 5.0) totalMinCommLoss += (5.0 - gross * commissionRate);

        const stopPrice = Math.max(entryPrice - (config.hardStopAtr || 1.5) * opp.entryAtr, opp.sigLow);
        pos = {
          oppId: opp.oppId, code: opp.code, entryDate: curDate, entryPrice,
          origStopPrice: stopPrice, effectiveStopPrice: stopPrice, nextDayStopPrice: stopPrice,
          sigHigh: opp.sigHigh, sigLow: opp.sigLow, primaryHeldDays: 0, addedSecond: false,
          maxHigh: entryPrice, minLow: entryPrice, lastValidClose: entryPrice,
          tranches: [{ trancheId: 1, entryDate: curDate, entryPrice, shares, totalCost, heldDays: 0 }],
        };
        break;
      }
    }

    // 阶段 2：盘中撮合与止损（严格使用开盘前已确定的 effectiveStopPrice）
    if (pos) {
      const todayBar = barLookup.get(pos.code)?.get(curDate);
      if (todayBar) {
        pos.maxHigh = Math.max(pos.maxHigh, todayBar.high);
        pos.minLow = Math.min(pos.minLow, todayBar.low);

        if (todayBar.low <= pos.effectiveStopPrice) {
          const sellable = pos.tranches.filter((t) => t.heldDays >= 1);
          const locked = pos.tranches.filter((t) => t.heldDays === 0);
          if (sellable.length > 0) {
            const rawExit = todayBar.open < pos.effectiveStopPrice ? todayBar.open : pos.effectiveStopPrice;
            const exitPrice = rawExit * (1 - slippage);
            for (const t of sellable) {
              const grossAmount = Number((t.shares * exitPrice).toFixed(2));
              const commission = Number(Math.max(minCommission, grossAmount * commissionRate).toFixed(2));
              const netAmount = Number((grossAmount - commission).toFixed(2));
              const actualExitPrice = grossAmount / t.shares;
              cash += netAmount;
              if (commission === 5.0 && grossAmount * commissionRate < 5.0) totalMinCommLoss += (5.0 - grossAmount * commissionRate);
              closedOrders.push({
                orderId: `ORD_${closedOrders.length + 1}`, oppId: pos.oppId, code: pos.code,
                trancheId: t.trancheId, entryDate: t.entryDate, exitDate: curDate,
                entryPrice: t.entryPrice, exitPrice: actualExitPrice, shares: t.shares,
                grossAmount, commission, netAmount, investedCapital: t.totalCost,
                pnlYuan: Number((netAmount - t.totalCost).toFixed(2)),
                netReturn: Number((netAmount / t.totalCost - 1).toFixed(4)),
                heldDays: t.heldDays,
                exitReason: pos.effectiveStopPrice > pos.origStopPrice ? 'TRAILING_STOP' : 'HARD_STOP',
                mfePct: Number(((pos.maxHigh / t.entryPrice - 1) * 100).toFixed(2)),
                maePct: Number(((pos.minLow / t.entryPrice - 1) * 100).toFixed(2)),
              });
            }
            pos.tranches = locked;
            if (locked.length === 0) pos = null;
          }
        }
      }
    }

    // 阶段 3：15:00 收盘撮合（递增天数、时间止损与到期退出、收盘后核定次日生效移动止损）
    if (pos) {
      pos.primaryHeldDays++;
      for (const t of pos.tranches) t.heldDays++;
      const todayBar = barLookup.get(pos.code)?.get(curDate);
      if (todayBar) {
        pos.lastValidClose = todayBar.close;
        const remaining = [];
        for (const t of pos.tranches) {
          let exited = false;
          let exitReason = null;
          if (t.heldDays === 3 && todayBar.close < t.entryPrice) {
            exited = true;
            exitReason = 'TIME_STOP_T3';
          } else if (!independentT5 && pos.primaryHeldDays >= holdExpiryDays) {
            exited = true;
            exitReason = 'HOLD_T5_EXPIRY_SYNC';
          } else if (independentT5 && t.heldDays >= holdExpiryDays) {
            exited = true;
            exitReason = 'HOLD_T5_EXPIRY_INDEPENDENT';
          }

          if (exited) {
            const exitPrice = todayBar.close * (1 - slippage);
            const grossAmount = Number((t.shares * exitPrice).toFixed(2));
            const commission = Number(Math.max(minCommission, grossAmount * commissionRate).toFixed(2));
            const netAmount = Number((grossAmount - commission).toFixed(2));
            const actualExitPrice = grossAmount / t.shares;
            cash += netAmount;
            if (commission === 5.0 && grossAmount * commissionRate < 5.0) totalMinCommLoss += (5.0 - grossAmount * commissionRate);
            closedOrders.push({
              orderId: `ORD_${closedOrders.length + 1}`, oppId: pos.oppId, code: pos.code,
              trancheId: t.trancheId, entryDate: t.entryDate, exitDate: curDate,
              entryPrice: t.entryPrice, exitPrice: actualExitPrice, shares: t.shares,
              grossAmount, commission, netAmount, investedCapital: t.totalCost,
              pnlYuan: Number((netAmount - t.totalCost).toFixed(2)),
              netReturn: Number((netAmount / t.totalCost - 1).toFixed(4)),
              heldDays: t.heldDays, exitReason,
              mfePct: Number(((pos.maxHigh / t.entryPrice - 1) * 100).toFixed(2)),
              maePct: Number(((pos.minLow / t.entryPrice - 1) * 100).toFixed(2)),
            });
          } else {
            remaining.push(t);
          }
        }
        pos.tranches = remaining;
        if (remaining.length === 0) {
          pos = null;
        } else {
          if (config.useTrailingStop && pos.maxHigh >= pos.entryPrice * 1.02) {
            pos.nextDayStopPrice = Math.max(pos.nextDayStopPrice, pos.entryPrice);
          }
          pos.effectiveStopPrice = pos.nextDayStopPrice;
        }
      }
    }

    let openPositionsMarketValue = 0;
    if (pos) {
      const todayBar = barLookup.get(pos.code)?.get(curDate);
      const closePx = todayBar ? todayBar.close : (pos.lastValidClose || pos.entryPrice);
      for (const t of pos.tranches) openPositionsMarketValue += t.shares * closePx;
    }
    navHistory.push({
      date: curDate,
      cash: Number(cash.toFixed(2)),
      marketValue: Number(openPositionsMarketValue.toFixed(2)),
      equity: Number((cash + openPositionsMarketValue).toFixed(2)),
    });
  }

  // 阶段 4：统计汇总与双口径收益计算
  const totalOrders = closedOrders.length;
  const wins = closedOrders.filter((o) => o.pnlYuan > 0);
  const winRatePct = totalOrders > 0 ? Number(((wins.length / totalOrders) * 100).toFixed(2)) : 0;
  const grossProfit = wins.reduce((sum, o) => sum + o.pnlYuan, 0);
  const grossLoss = Math.abs(closedOrders.filter((o) => o.pnlYuan < 0).reduce((sum, o) => sum + o.pnlYuan, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 99.99 : 0);

  const finalEquity = navHistory.length > 0 ? navHistory[navHistory.length - 1].equity : initialCapital;
  const totalPnlYuan = Number((finalEquity - initialCapital).toFixed(2));
  const realizedPnlYuan = Number(closedOrders.reduce((sum, o) => sum + o.pnlYuan, 0).toFixed(2));
  const unrealizedPnlYuan = Number((totalPnlYuan - realizedPnlYuan).toFixed(2));

  let peak = initialCapital;
  let maxDd = 0;
  for (const n of navHistory) {
    if (n.equity > peak) peak = n.equity;
    const dd = (peak - n.equity) / peak;
    if (dd > maxDd) maxDd = dd;
  }
  const maxDrawdownPct = Number((maxDd * 100).toFixed(2));

  const isOrders = closedOrders.filter((o) => o.entryDate < OOS_SPLIT_DATE);
  const oosOrders = closedOrders.filter((o) => o.entryDate >= OOS_SPLIT_DATE);
  const isPnl = isOrders.reduce((sum, o) => sum + o.pnlYuan, 0);
  const oosPnl = oosOrders.reduce((sum, o) => sum + o.pnlYuan, 0);

  const sortedPnls = [...closedOrders.map((o) => o.pnlYuan)].sort((a, b) => b - a);
  const dropTop1Pnl = Number((totalPnlYuan - (sortedPnls[0] || 0)).toFixed(2));
  const dropTop3Pnl = Number((totalPnlYuan - (sortedPnls.slice(0, 3).reduce((s, v) => s + v, 0) || 0)).toFixed(2));
  const capitalDays = Number(closedOrders.reduce((s, o) => s + o.investedCapital * o.heldDays, 0).toFixed(2));

  return {
    tierId, initialCapital, mainlineBudget, totalOrders,
    isOrdersCount: isOrders.length, oosOrdersCount: oosOrders.length,
    winRatePct, profitFactor, maxDrawdownPct,
    totalPnlYuan, realizedPnlYuan, unrealizedPnlYuan,
    totalStrategyReturnPct: Number(((totalPnlYuan / mainlineBudget) * 100).toFixed(2)),
    totalAccountReturnPct: Number(((totalPnlYuan / initialCapital) * 100).toFixed(2)),
    isStrategyReturnPct: Number(((isPnl / mainlineBudget) * 100).toFixed(2)),
    oosStrategyReturnPct: Number(((oosPnl / mainlineBudget) * 100).toFixed(2)),
    isAccountReturnPct: Number(((isPnl / initialCapital) * 100).toFixed(2)),
    oosAccountReturnPct: Number(((oosPnl / initialCapital) * 100).toFixed(2)),
    dropTop1Pnl, dropTop3Pnl, capitalDays,
    minCommLossYuan: Number(totalMinCommLoss.toFixed(2)),
    openPositionsCount: pos ? pos.tranches.length : 0,
    equalExposureDiagnostics: { missingMapOpps, insufficientCashOpps },
    closedOrders, navHistory,
  };
}
