/**
 * calc_data5_execution_cost.mjs · DATA-5 交易成本模型与真实影子撮合状态机
 * 
 * 核心功能：
 * 1. 规费与佣金标准计算 (重导出 data5_execution_helpers.mjs)
 * 2. 真实影子撮合状态机 (simulateShadowExecution: 严格时效、容量、限价与动态T+1日历)
 * 3. 影子订单台账生成与实盘授权阻断 (liveTradingAuthorized = false, realExecutionCalibrated = unknown)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  TRADING_FEE_RULES,
  calculateTradingFees,
  calculateBuyOrder,
  calculateSellOrder,
  getNextTradingDay,
  parseTimestampMs,
  formatTimestamp,
  parseReplayModelConfig,
} from './data5_execution_helpers.mjs';

export {
  TRADING_FEE_RULES,
  calculateTradingFees,
  calculateBuyOrder,
  calculateSellOrder,
  getNextTradingDay,
  parseTimestampMs,
  formatTimestamp,
  parseReplayModelConfig,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA3_DIR = path.resolve(__dirname, 'output_data3');
const DATA5_DIR = path.resolve(__dirname, 'output_data5');

/**
 * 真实影子撮合状态机 (修复 R02/G02/H02: 订单时间契约、可知/过期校验、无量阻断、限价价格上限与动态T+1日历)
 * @param {object} order 委托订单
 * @param {object} marketBar 真实分钟 K 线
 * @param {object} options 撮合配置
 */
export function simulateShadowExecution(order, marketBar, options = {}) {
  if (!order || !marketBar) {
    return { status: 'REJECTED_BY_RULE', reason: 'order_or_market_bar_missing' };
  }

  // 提取行情归属日期
  const barDate = marketBar.date || (typeof marketBar.time === 'string' && marketBar.time.includes('-')
    ? marketBar.time.split(/\s+/)[0]
    : null);

  // 1. T+1 当日卖出绝对法定阻断 (最高优先级法律红线，买入当日绝不可卖出)
  if (order.direction === 'SELL' && order.boughtDate && barDate && order.boughtDate === barDate) {
    return {
      status: 'REJECTED_BY_RULE',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      rejectedReason: 'T_PLUS_ONE_LOCKED (买入当日受T+1法定交易约束不可卖出)',
    };
  }

  // 2. 统一委托与行情时间契约：严禁订单在行情发生之后时光倒流成交
  const subMs = parseTimestampMs(order.submittedAt, barDate);
  const barMs = parseTimestampMs(marketBar.time, barDate);

  if (subMs === null || barMs === null) {
    return {
      status: 'REJECTED_UNVERIFIABLE',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      rejectedReason: 'execution_unverifiable (缺少有效委托时刻或行情形成时刻，无法完成时效与可知性校验)',
      submittedAt: order.submittedAt,
      marketBarTime: marketBar.time,
    };
  }

  // 严禁时光倒流：订单提交晚于行情Bar形成时间
  if (subMs > barMs) {
    return {
      status: 'REJECTED_ORDER_SUBMITTED_AFTER_BAR',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      rejectedReason: `order_submitted_after_market_bar (订单提交时间 ${order.submittedAt} 晚于行情Bar ${marketBar.time}，严禁时光倒流成交)`,
      submittedAt: order.submittedAt,
      marketBarTime: marketBar.time,
    };
  }

  // 3. 前向与显式回放契约 (修复 I02: 单一解析器严格核验回放模型，禁止未知单位、冲突别名与非法语义)
  const isExplicitReplay = options.mode === 'REPLAY' || options.isReplay === true || options.replayModel !== undefined;
  let receivedMs = null;
  if (isExplicitReplay) {
    const replayModel = options.replayModel || options.delayModel;
    const parsedModel = parseReplayModelConfig(replayModel);
    if (!parsedModel.isValid) {
      return {
        status: 'REJECTED_UNVERIFIABLE',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: `execution_unverifiable (${parsedModel.reason})`,
      };
    }

    // 完整 bar 形成时刻：end 标签即为形成时刻，不得重复加 duration；start 标签为 bar 起点 + duration
    const barCompleteMs = (parsedModel.labelSemantics === 'end') ? barMs : (barMs + parsedModel.barDurationMs);
    receivedMs = barCompleteMs + parsedModel.delayMs;
  } else if (marketBar.receivedAt !== undefined && marketBar.receivedAt !== null) {
    receivedMs = parseTimestampMs(marketBar.receivedAt, barDate);
    if (receivedMs === null) {
      return {
        status: 'REJECTED_UNVERIFIABLE',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: 'execution_unverifiable (行情指定了接收时刻 receivedAt 但无法解析为有效绝对时间)',
      };
    }
  } else {
    return {
      status: 'REJECTED_UNVERIFIABLE',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      rejectedReason: 'execution_unverifiable (缺少行情接收时点 receivedAt，且未提供显式回放时延模型契约)',
    };
  }

  // 4. 订单有效期 expiresAt 校验 (提供但无法解析直接 execution_unverifiable)
  let expMs = null;
  if (order.expiresAt !== undefined && order.expiresAt !== null) {
    expMs = parseTimestampMs(order.expiresAt, barDate);
    if (expMs === null) {
      return {
        status: 'REJECTED_UNVERIFIABLE',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: 'execution_unverifiable (订单指定了过期时刻 expiresAt 但无法解析为有效绝对时间)',
      };
    }
  }

  // 5. 行情可用时点 availableAt 校验
  let userAvailableMs = null;
  if (marketBar.availableAt !== undefined && marketBar.availableAt !== null) {
    userAvailableMs = parseTimestampMs(marketBar.availableAt, barDate);
    if (userAvailableMs === null) {
      return {
        status: 'REJECTED_UNVERIFIABLE',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: 'execution_unverifiable (行情指定了可用时刻 availableAt 但无法解析为有效绝对时间)',
      };
    }
    if (userAvailableMs < barMs || (receivedMs !== null && userAvailableMs < receivedMs)) {
      return {
        status: 'REJECTED_UNVERIFIABLE',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: 'execution_unverifiable (availableAt 早于行情 bar 形成时间或接收时间，禁止伪造早可用时点)',
      };
    }
  }

  // 6. 订单过期检查
  if (expMs !== null) {
    if (expMs < barMs || (receivedMs !== null && expMs < receivedMs) || (userAvailableMs !== null && expMs < userAvailableMs)) {
      return {
        status: 'CANCELLED_EXPIRED',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        unfilledReason: `order_expired (订单在 ${order.expiresAt} 已过期，行情形成/接收时点晚于过期时点)`,
        cancelledAt: order.expiresAt,
      };
    }
  }

  // 7. 成交量与流动性检查 (有限数值校验，NaN/Infinity/负量一律拒绝，缺量/零量判定流动性不足)
  const rawVol = marketBar.volumeLots !== undefined ? marketBar.volumeLots : marketBar.volume;
  if (rawVol !== undefined && rawVol !== null && (!Number.isFinite(rawVol) || rawVol < 0)) {
    return {
      status: 'REJECTED_INVALID_VOLUME',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      unfilledReason: 'invalid_or_infinite_volume (成交量非有限数值或为负，无法撮合)',
      tailRiskPreserved: true,
    };
  }

  if (rawVol === undefined || rawVol === null || rawVol === 0 || marketBar.tradestatus === '0' || marketBar.isLiquidityUnknown) {
    return {
      status: 'UNFILLED_NO_LIQUIDITY',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      unfilledReason: 'zero_volume_or_liquidity_unknown (当前分钟成交量缺失、为零或流动性未知，无法撮合成交)',
      tailRiskPreserved: true,
    };
  }

  // 8. 跌停板/无流动性卖出失败
  if (order.direction === 'SELL' && marketBar.isLimitDownLocked) {
    return {
      status: 'EXIT_FAILED_LOCKED_LIMIT_DOWN',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      unfilledReason: 'limit_down_locked_no_liquidity (跌停一字封死无流动性)',
      tailRiskPreserved: true,
    };
  }

  // 9. 买入限价未触价检查
  if (order.direction === 'BUY' && order.orderType === 'LIMIT' && order.targetPrice !== undefined) {
    if (order.targetPrice < marketBar.low) {
      return {
        status: 'CANCELLED_UNFILLED',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        unfilledReason: `price_never_reached (限价 ${order.targetPrice} 低于该分钟最低价 ${marketBar.low})`,
        cancelledAt: order.expiresAt || (barDate ? `${barDate} ${marketBar.time?.slice(-5) || '15:00:00'}` : marketBar.time),
      };
    }
  }

  // 10. 撮合成交价核算：买入限价单成交价绝不能突破限价上限
  let basePrice = marketBar.open;
  if (order.orderType === 'LIMIT' && order.targetPrice) {
    basePrice = Math.min(order.targetPrice, marketBar.open);
  }

  let rawExecutionPrice = basePrice;
  if (order.direction === 'BUY') {
    const slippage = order.slippageRate ?? TRADING_FEE_RULES.defaultSlippageRate;
    rawExecutionPrice = Number((rawExecutionPrice * (1 + slippage)).toFixed(2));
  }

  let finalPrice = Math.max(marketBar.low, Math.min(marketBar.high, rawExecutionPrice));
  if (order.direction === 'BUY' && order.orderType === 'LIMIT' && order.targetPrice) {
    if (finalPrice > order.targetPrice) {
      if (order.targetPrice >= marketBar.low) {
        finalPrice = order.targetPrice;
      } else {
        return {
          status: 'CANCELLED_UNFILLED',
          executedAt: null,
          executedPrice: null,
          executedShares: 0,
          unfilledReason: `limit_price_breached (成交价 ${finalPrice} 超过买入限价 ${order.targetPrice})`,
        };
      }
    }
  }

  if (order.direction === 'BUY') {
    // 资金守恒与无负现金保证
    const buyResult = calculateBuyOrder(order.capitalAllocated, finalPrice, 0);
    if (!buyResult.success) {
      return {
        status: 'REJECTED_INSUFFICIENT_FUNDS',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        reason: buyResult.reason,
      };
    }

    // 动态计算 T+1 解锁日期 (移除硬编码，使用日历覆盖校验)
    const effectiveDate = barDate || '2026-11-09';
    const tPlusOneUnlockDate = getNextTradingDay(effectiveDate, options.tradingCalendar);
    if (!tPlusOneUnlockDate) {
      return {
        status: 'REJECTED_CALENDAR_UNCOVERED',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        rejectedReason: 'trading_calendar_uncovered (缺少合法交易日历覆盖证明，无法确定T+1法定解锁日，安全阻断撮合)',
      };
    }

    // 容量上限与整手截断校验：容量按整手 floor 股数/100 计算
    let availableLots = 0;
    if (marketBar.volumeLots !== undefined) {
      availableLots = Math.floor(marketBar.volumeLots);
    } else if (marketBar.volume !== undefined) {
      availableLots = Math.floor(marketBar.volume / 100);
    }
    const availableShares = availableLots * 100;

    // 少于一手容量则未成交
    if (availableLots < 1 || availableShares < 100) {
      return {
        status: 'UNFILLED_INSUFFICIENT_VOLUME',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        unfilledReason: 'market_volume_insufficient_for_one_lot (市场可用容量不足1手)',
        requestedShares: buyResult.shares,
        availableShares: 0,
        tailRiskPreserved: true,
      };
    }

    let finalShares = buyResult.shares;
    let isPartialFill = false;
    const requestedLots = Math.floor(finalShares / 100);

    if (availableLots < requestedLots) {
      if (options.allowPartialFill) {
        finalShares = availableShares;
        if (finalShares < 100) {
          return {
            status: 'UNFILLED_INSUFFICIENT_VOLUME',
            executedAt: null,
            executedPrice: null,
            executedShares: 0,
            unfilledReason: 'market_volume_insufficient_for_one_lot',
            tailRiskPreserved: true,
          };
        }
        isPartialFill = true;
      } else {
        return {
          status: 'UNFILLED_INSUFFICIENT_VOLUME',
          executedAt: null,
          executedPrice: null,
          executedShares: 0,
          unfilledReason: `insufficient_market_volume (市场可用容量 ${availableLots} 手不足以全额成交委托 ${requestedLots} 手，且不允许部分成交)`,
          requestedShares: finalShares,
          availableShares,
          tailRiskPreserved: true,
        };
      }
    }

    let finalPrincipal = buyResult.principal;
    let finalFees = buyResult.fees;
    let finalTotalCost = buyResult.totalCost;
    let finalCashRemaining = buyResult.cashRemaining;

    if (isPartialFill) {
      finalPrincipal = Number((finalShares * finalPrice).toFixed(2));
      finalFees = calculateTradingFees('BUY', finalPrincipal);
      finalTotalCost = Number((finalPrincipal + finalFees.totalFee).toFixed(2));
      finalCashRemaining = Number((order.capitalAllocated - finalTotalCost).toFixed(2));
    }

    // 确定成交时刻
    const earliestExecutionMs = Math.max(subMs, barMs, receivedMs || 0);
    const execMs = userAvailableMs !== null && userAvailableMs >= earliestExecutionMs
      ? userAvailableMs
      : earliestExecutionMs;
    const executedAt = formatTimestamp(execMs);

    return {
      status: isPartialFill ? 'PARTIALLY_FILLED' : 'FILLED',
      executedAt,
      executedPrice: finalPrice,
      executedShares: finalShares,
      principal: finalPrincipal,
      totalFee: finalFees.totalFee,
      fees: finalFees,
      totalCost: finalTotalCost,
      cashRemaining: finalCashRemaining,
      realizedSlippage: `${(((finalPrice / marketBar.open) - 1) * 100).toFixed(3)}%`,
      tPlusOneUnlockDate,
    };
  }

  return { status: 'UNSUPPORTED_ORDER_TYPE' };
}

function main() {
  console.log('=== DATA-5 交易成本与真实影子订单撮合状态机 ===\n');

  const evidencePath = path.join(DATA3_DIR, 'execution_0935_evidence.json');
  if (!fs.existsSync(evidencePath)) {
    throw new Error(`缺少 DATA-3 真实 09:35 行情证据文件: ${evidencePath}`);
  }
  const evidenceData = JSON.parse(fs.readFileSync(evidencePath, 'utf8')).evidence;
  const icbcBar = evidenceData['601398'].eastmoney;
  const pinganBar = evidenceData['000001'].eastmoney;

  icbcBar.date = '2026-11-09';
  pinganBar.date = '2026-11-09';

  const capitalLevels = [10000, 30000, 100000];
  const testStockPrice = 10.0;

  const feeSchedule = {
    meta: {
      generatedAt: new Date().toISOString(),
      exchangeStandard: 'SSE_SZSE_MAIN_A_2026',
      rules: TRADING_FEE_RULES,
    },
    capitalImpactComparison: capitalLevels.map(cap => {
      const buyRes = calculateBuyOrder(cap, testStockPrice);
      const sellRes = calculateSellOrder(buyRes.shares, testStockPrice, true);
      const roundTripFee = Number((buyRes.fees.totalFee + sellRes.fees.totalFee).toFixed(2));
      const roundTripRate = Number((roundTripFee / buyRes.principal).toFixed(6));
      return {
        capital: cap,
        buyShares: buyRes.shares,
        buyPrincipal: buyRes.principal,
        buyFee: buyRes.fees.totalFee,
        buyEffectiveRate: buyRes.fees.effectiveFeeRate,
        sellFee: sellRes.fees.totalFee,
        sellEffectiveRate: sellRes.fees.effectiveFeeRate,
        roundTripFee,
        roundTripFeeRatio: roundTripRate,
        minimumCommissionActive: buyRes.fees.commission === 5.0,
      };
    }),
  };

  const targetDir = process.env.BACKTEST_OUTPUT_DIR || DATA5_DIR;
  const shouldWrite = process.argv.includes('--write') || process.env.WRITE_OUTPUT === 'true';

  const schedulePath = path.join(targetDir, 'execution_fee_schedule.json');
  if (shouldWrite || targetDir !== DATA5_DIR) {
    fs.writeFileSync(schedulePath, JSON.stringify(feeSchedule, null, 2), 'utf8');
    console.log(`✅ 费用标准与资金规模对比已落盘: ${schedulePath}`);
  }

  const rawOrders = [
    { orderId: 'SHADOW-20261109-001', code: '601398', name: '工商银行', submittedAt: '2026-11-09 09:35:00', direction: 'BUY', orderType: 'MARKET_ON_OPEN_WINDOW', targetPrice: icbcBar.open, capitalAllocated: 30000, bar: icbcBar },
    { orderId: 'SHADOW-20261109-002', code: '000001', name: '平安银行', submittedAt: '2026-11-09 09:35:00', direction: 'BUY', orderType: 'LIMIT', targetPrice: 11.50, capitalAllocated: 30000, bar: pinganBar },
    { orderId: 'SHADOW-20261109-003', code: '601398', name: '工商银行', submittedAt: '2026-11-09 10:30:00', direction: 'SELL', boughtDate: '2026-11-09', attemptedShares: 3500, bar: icbcBar },
    { orderId: 'SHADOW-20261109-004', code: '600000', name: '压力测试跌停股', submittedAt: '2026-11-09 09:35:00', direction: 'SELL', boughtDate: '2026-11-06', attemptedShares: 2000, bar: { ...icbcBar, isLimitDownLocked: true } },
  ];

  const executedOrders = rawOrders.map(o => {
    const res = simulateShadowExecution(o, o.bar);
    const { bar, ...orderSpec } = o;
    return {
      ...orderSpec,
      marketInputEvidence: { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close },
      executionResult: res,
    };
  });

  const shadowLedger = {
    meta: {
      generatedAt: new Date().toISOString(),
      engineVersion: 'shadow_execution_v2_real_market_feed',
      inputEvidenceHash: crypto.createHash('sha256').update(fs.readFileSync(evidencePath)).digest('hex'),
      realExecutionCalibrated: 'unknown',
      liveTradingAuthorized: false,
      note: '本台账由状态机消费真实 DATA-3 09:35 行情生成，严格遵循价格区间约束与资金守恒。',
    },
    orders: executedOrders,
  };

  const ledgerPath = path.join(targetDir, 'shadow_order_ledger.json');
  if (shouldWrite || targetDir !== DATA5_DIR) {
    fs.writeFileSync(ledgerPath, JSON.stringify(shadowLedger, null, 2), 'utf8');
    console.log(`✅ 状态机生成的影子订单台账已落盘: ${ledgerPath}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
