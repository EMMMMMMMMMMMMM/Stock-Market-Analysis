/**
 * H2 三行业短线趋势与埋伏回测 · 核心计算与仿真引擎（纯逻辑模块）
 *
 * 职责：
 * 1. 日线指标计算（SMA, ATR14, 振幅, 60日位置分位, 均线斜率，严格 t-1 可知）；
 * 2. 策略信号生成（BASE_BREAKOUT 追强基准 / AMBUSH_PULLBACK 缩量回踩 / AMBUSH_LOW_BASE 低位企稳）；
 * 3. 统一账户撮合（对齐 short_term_v1.1：3万本金 / 2仓 / 1.5万单仓预算 / 佣金最低5元 / 印花税 / 滑点压测）；
 * 4. 稳健性检验（Top1 与 Top3 盈利交易剔除后从头重放完整账户资金路径）；
 * 5. 纯中文注释，单文件严格控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * 基础日线指标计算
 */
export function computeDailyIndicators(bars) {
  const n = bars.length;
  const ma5 = new Array(n).fill(null);
  const ma10 = new Array(n).fill(null);
  const ma20 = new Array(n).fill(null);
  const ma60 = new Array(n).fill(null);
  const vma5 = new Array(n).fill(null);
  const vma20 = new Array(n).fill(null);
  const atr14 = new Array(n).fill(null);
  const pos60 = new Array(n).fill(null);
  const amp20 = new Array(n).fill(null);
  const hh10Close = new Array(n).fill(null);

  let sumC5 = 0, sumC10 = 0, sumC20 = 0, sumC60 = 0;
  let sumV5 = 0, sumV20 = 0;
  const trs = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const prev = i > 0 ? bars[i - 1] : b;
    trs[i] = i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));

    sumC5 += b.close;
    sumC10 += b.close;
    sumC20 += b.close;
    sumC60 += b.close;
    sumV5 += b.volume;
    sumV20 += b.volume;

    if (i >= 5) { sumC5 -= bars[i - 5].close; sumV5 -= bars[i - 5].volume; }
    if (i >= 10) { sumC10 -= bars[i - 10].close; }
    if (i >= 20) { sumC20 -= bars[i - 20].close; sumV20 -= bars[i - 20].volume; }
    if (i >= 60) { sumC60 -= bars[i - 60].close; }

    if (i >= 4) { ma5[i] = sumC5 / 5; vma5[i] = sumV5 / 5; }
    if (i >= 9) { ma10[i] = sumC10 / 10; }
    if (i >= 19) { ma20[i] = sumC20 / 20; vma20[i] = sumV20 / 20; }
    if (i >= 59) { ma60[i] = sumC60 / 60; }

    if (i >= 13) {
      let trSum = 0;
      for (let k = 0; k < 14; k++) trSum += trs[i - k];
      atr14[i] = trSum / 14;
    }

    if (i >= 9) {
      let maxC = -Infinity;
      for (let k = 0; k < 10; k++) maxC = Math.max(maxC, bars[i - k].close);
      hh10Close[i] = maxC;
    }

    if (i >= 19) {
      let maxH = -Infinity, minL = Infinity;
      for (let k = 0; k < 20; k++) {
        maxH = Math.max(maxH, bars[i - k].high);
        minL = Math.min(minL, bars[i - k].low);
      }
      amp20[i] = minL > 0 ? (maxH - minL) / minL : 0;
    }

    if (i >= 59) {
      let maxH60 = -Infinity, minL60 = Infinity;
      for (let k = 0; k < 60; k++) {
        maxH60 = Math.max(maxH60, bars[i - k].high);
        minL60 = Math.min(minL60, bars[i - k].low);
      }
      pos60[i] = maxH60 > minL60 ? (b.close - minL60) / (maxH60 - minL60) : 0.5;
    }
  }

  return { ma5, ma10, ma20, ma60, vma5, vma20, atr14, pos60, amp20, hh10Close };
}

/**
 * 策略信号扫描函数
 */
export function scanStrategySignals(stock, strategyType) {
  const { bars } = stock;
  if (!bars || bars.length < 65) return [];
  const ind = computeDailyIndicators(bars);
  const signals = [];

  for (let i = 60; i < bars.length - 1; i++) {
    const b = bars[i];
    const prev = bars[i - 1];
    const next = bars[i + 1];
    const ma20 = ind.ma20[i];
    const ma60 = ind.ma60[i];
    const vma5 = ind.vma5[i];
    const atr = ind.atr14[i];
    if (ma20 == null || ma60 == null || vma5 == null || atr == null) continue;

    let triggered = false;
    const changePct = prev.close > 0 ? (b.close - prev.close) / prev.close : 0;

    if (strategyType === 'BASE_BREAKOUT') {
      // 基准追强：收盘站在 MA20 之上且 MA20 向上，放量突破前 10 日最高收盘
      const ma20Up = ind.ma20[i - 3] != null && ma20 > ind.ma20[i - 3];
      const isBreak = b.close >= ind.hh10Close[i] && b.close > b.open;
      const volExpansion = b.volume >= 1.5 * vma5;
      if (b.close > ma20 && ma20Up && b.close > ma60 && isBreak && volExpansion && changePct >= 0.02 && changePct <= 0.09) {
        triggered = true;
      }
    } else if (strategyType === 'AMBUSH_PULLBACK') {
      // 埋伏策略 A（科技/零售）：趋势确立，非高位超买，连续缩量回踩 MA20 支撑企稳
      const ma20Up = ind.ma20[i - 5] != null && ma20 > ind.ma20[i - 5];
      const notOverbought = ind.pos60[i] <= 0.80 && (b.close - ma20) <= 2.0 * atr;
      const nearMa20 = Math.abs(b.close - ma20) <= 0.8 * atr || (b.low <= ma20 * 1.01 && b.close >= ma20 * 0.985);
      const volShrink = b.volume <= 0.85 * vma5 || (b.volume < prev.volume && prev.volume < bars[i - 2]?.volume);
      const stableBody = Math.abs(b.close - b.open) / (b.open || 1) <= 0.035 && b.close >= b.low;
      if (ma20Up && b.close > ma60 && notOverbought && nearMa20 && volShrink && stableBody) {
        triggered = true;
      }
    } else if (strategyType === 'AMBUSH_LOW_BASE') {
      // 埋伏策略 B（零售/银行）：低位或长期缩量横盘后首根温和放量企稳红阳线
      const isLowOrBase = ind.pos60[i] <= 0.35 || (ind.amp20[i] != null && ind.amp20[i] <= 0.10);
      const prevShrink = prev.volume <= (ind.vma20[i - 1] || vma5);
      const firstBull = b.close > b.open && b.close > (ind.ma5[i] || b.close) && changePct >= 0.01 && changePct <= 0.06;
      const mildVolume = b.volume >= 1.2 * vma5 && b.volume <= 2.5 * vma5;
      if (isLowOrBase && prevShrink && firstBull && mildVolume) {
        triggered = true;
      }
    }

    if (triggered) {
      signals.push({
        sigId: `${stock.code}|${b.date}`,
        code: stock.code,
        name: stock.name,
        sigDate: b.date,
        entryDate: next.date,
        entryIdx: i + 1,
        entryAtr: atr,
        entryOpen: next.open,
        isUntradable: next.open === next.high && next.high === next.low && (next.open - b.close) / b.close >= 0.095,
      });
    }
  }

  return signals;
}

/**
 * 账户仿真撮合引擎（统一可复算口径）
 */
export function simulatePortfolio(allSignals, calendar, stockBarMap, options = {}) {
  const initialCash = options.initialCash ?? 30000;
  const maxPositions = options.maxPositions ?? 2;
  const targetBudget = options.targetBudget ?? 15000;
  const horizonDays = options.horizonDays ?? 5;
  const slippageBps = options.slippageBps ?? 10;
  const slippage = slippageBps / 10000;
  const commissionRate = 0.00025;
  const minCommission = 5.0;
  const stampTaxRate = 0.0005;
  const stopLossAtrMultiplier = options.stopLossAtrMultiplier ?? 2.0;

  const excludedSigIds = options.excludedSigIds || new Set();
  const signalsByDate = new Map();
  let untradableCount = 0;

  for (const sig of allSignals) {
    if (excludedSigIds.has(sig.sigId)) continue;
    if (sig.isUntradable) {
      untradableCount++;
      continue;
    }
    if (!signalsByDate.has(sig.entryDate)) signalsByDate.set(sig.entryDate, []);
    signalsByDate.get(sig.entryDate).push(sig);
  }

  let cash = initialCash;
  const positions = [];
  const closedTrades = [];
  const navSeries = [];

  for (const date of calendar) {
    // 1. 盘中：检查现有持仓止损
    for (let pIdx = positions.length - 1; pIdx >= 0; pIdx--) {
      const pos = positions[pIdx];
      const bars = stockBarMap.get(pos.code);
      const bar = bars ? bars[pos.currentIdx] : null;
      if (!bar || bar.date !== date) continue;

      if (pos.heldDays >= 1) {
        if (bar.low <= pos.stopPrice) {
          const rawExitPrice = bar.open < pos.stopPrice ? bar.open : pos.stopPrice;
          const exitPrice = rawExitPrice * (1 - slippage);
          const grossVal = pos.shares * exitPrice;
          const comm = Math.max(minCommission, grossVal * commissionRate);
          const tax = grossVal * stampTaxRate;
          const netProceeds = grossVal - comm - tax;
          cash += netProceeds;
          closedTrades.push({
            sigId: pos.sigId, code: pos.code, name: pos.name,
            entryDate: pos.entryDate, exitDate: date,
            entryPrice: Number(pos.entryPrice.toFixed(3)),
            exitPrice: Number(exitPrice.toFixed(3)),
            shares: pos.shares, pnlYuan: Number((netProceeds - pos.totalCost).toFixed(2)),
            netReturn: Number((netProceeds / pos.totalCost - 1).toFixed(4)),
            heldDays: pos.heldDays, reason: '止损退出',
          });
          positions.splice(pIdx, 1);
          continue;
        }
      }
      pos.lastClose = bar.close;
    }

    // 2. 开盘：新信号买入
    const daySigs = signalsByDate.get(date);
    if (daySigs && daySigs.length > 0) {
      daySigs.sort((a, b) => a.code.localeCompare(b.code));
      for (const sig of daySigs) {
        if (positions.length >= maxPositions) break;
        if (positions.some((p) => p.code === sig.code)) continue;

        const maxBudget = Math.min(cash, targetBudget);
        const entryPrice = sig.entryOpen * (1 + slippage);
        const shares = Math.floor(maxBudget / entryPrice / 100) * 100;
        if (shares < 100) continue;

        const grossCost = shares * entryPrice;
        const comm = Math.max(minCommission, grossCost * commissionRate);
        const totalCost = grossCost + comm;
        if (cash < totalCost) continue;

        cash -= totalCost;
        const bars = stockBarMap.get(sig.code);
        positions.push({
          sigId: sig.sigId, code: sig.code, name: sig.name,
          entryDate: date, entryPrice, shares, totalCost,
          stopPrice: entryPrice - stopLossAtrMultiplier * sig.entryAtr,
          heldDays: 0, currentIdx: sig.entryIdx, lastClose: sig.entryOpen,
        });
      }
    }

    // 3. 收盘：到期退出与持仓天数推进
    for (let pIdx = positions.length - 1; pIdx >= 0; pIdx--) {
      const pos = positions[pIdx];
      const bars = stockBarMap.get(pos.code);
      const bar = bars ? bars[pos.currentIdx] : null;
      if (bar && bar.date === date) {
        pos.lastClose = bar.close;
        pos.heldDays++;
        if (pos.heldDays >= horizonDays) {
          const exitPrice = bar.close * (1 - slippage);
          const grossVal = pos.shares * exitPrice;
          const comm = Math.max(minCommission, grossVal * commissionRate);
          const tax = grossVal * stampTaxRate;
          const netProceeds = grossVal - comm - tax;
          cash += netProceeds;
          closedTrades.push({
            sigId: pos.sigId, code: pos.code, name: pos.name,
            entryDate: pos.entryDate, exitDate: date,
            entryPrice: Number(pos.entryPrice.toFixed(3)),
            exitPrice: Number(exitPrice.toFixed(3)),
            shares: pos.shares, pnlYuan: Number((netProceeds - pos.totalCost).toFixed(2)),
            netReturn: Number((netProceeds / pos.totalCost - 1).toFixed(4)),
            heldDays: pos.heldDays, reason: '到期退出',
          });
          positions.splice(pIdx, 1);
          continue;
        }
        pos.currentIdx++;
      }
    }

    // 4. NAV 记录
    let marketVal = 0;
    for (const pos of positions) marketVal += pos.shares * pos.lastClose;
    navSeries.push({ date, nav: Number((cash + marketVal).toFixed(2)) });
  }

  return { trades: closedTrades, navSeries, untradableCount, finalCash: cash };
}

/**
 * 核心指标计算
 */
export function calculatePerformance(trades, navSeries, initialCash = 30000) {
  const tradeCount = trades.length;
  if (tradeCount === 0) {
    return {
      tradeCount: 0, winCount: 0, winRate: 0, meanReturn: 0, profitFactor: 0,
      netPnlYuan: 0, maxDrawdownPct: 0, totalReturnPct: 0,
    };
  }

  const winTrades = trades.filter((t) => t.pnlYuan > 0);
  const lossTrades = trades.filter((t) => t.pnlYuan <= 0);
  const winCount = winTrades.length;
  const winRate = Number((winCount / tradeCount).toFixed(4));
  const meanReturn = Number((trades.reduce((a, b) => a + b.netReturn, 0) / tradeCount).toFixed(4));

  const grossProfit = winTrades.reduce((a, b) => a + b.pnlYuan, 0);
  const grossLoss = Math.abs(lossTrades.reduce((a, b) => a + b.pnlYuan, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : 999;
  const netPnlYuan = Number(trades.reduce((a, b) => a + b.pnlYuan, 0).toFixed(2));

  let peak = -Infinity, maxDd = 0;
  for (const pt of navSeries) {
    if (pt.nav > peak) peak = pt.nav;
    const dd = peak > 0 ? (peak - pt.nav) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }
  const maxDrawdownPct = Number((maxDd * 100).toFixed(2));
  const finalNav = navSeries.length > 0 ? navSeries[navSeries.length - 1].nav : initialCash;
  const totalReturnPct = Number(((finalNav / initialCash - 1) * 100).toFixed(2));

  return {
    tradeCount, winCount, winRate, meanReturn, profitFactor,
    netPnlYuan, maxDrawdownPct, totalReturnPct,
  };
}

/**
 * 稳健性检验：Top1 与 Top3 剔除从头重放
 */
export function evaluateRobustness(allSignals, calendar, stockBarMap, baseTrades, baseOptions) {
  if (!baseTrades || baseTrades.length === 0) {
    return { top1ExcludedPnl: 0, top3ExcludedPnl: 0, robustnessPassed: false };
  }
  const sorted = [...baseTrades].sort((a, b) => b.pnlYuan - a.pnlYuan);
  const top1Ids = new Set([sorted[0].sigId]);
  const top3Ids = new Set(sorted.slice(0, 3).map((t) => t.sigId));

  const res1 = simulatePortfolio(allSignals, calendar, stockBarMap, { ...baseOptions, excludedSigIds: top1Ids });
  const pnl1 = Number(res1.trades.reduce((a, b) => a + b.pnlYuan, 0).toFixed(2));

  const res3 = simulatePortfolio(allSignals, calendar, stockBarMap, { ...baseOptions, excludedSigIds: top3Ids });
  const pnl3 = Number(res3.trades.reduce((a, b) => a + b.pnlYuan, 0).toFixed(2));

  return {
    top1ExcludedPnl: pnl1,
    top3ExcludedPnl: pnl3,
    robustnessPassed: pnl1 > 0,
  };
}

/**
 * 降采样净值曲线（保留约 100~150 点供前端绘制 SVG）
 */
export function downsampleCurve(navSeries, maxPoints = 120) {
  if (!navSeries || navSeries.length <= maxPoints) return navSeries;
  const step = Math.ceil(navSeries.length / maxPoints);
  const result = [];
  for (let i = 0; i < navSeries.length; i += step) result.push(navSeries[i]);
  if (result[result.length - 1] !== navSeries[navSeries.length - 1]) {
    result.push(navSeries[navSeries.length - 1]);
  }
  return result;
}
