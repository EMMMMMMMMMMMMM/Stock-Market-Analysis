/**
 * calc_data5_execution_cost.mjs · DATA-5 交易成本模型与真实影子撮合状态机
 * 
 * 职责与修复：
 * 1. 严格交易资金守恒（修复 R07）：杜绝负现金，小资金受最低5元佣金约束超预算时自动递减整手或拒单；
 * 2. 真实影子撮合状态机（修复 R02）：消费 DATA-3 真实 09:35 OHLCV 价格（工行 8.40~8.42 元），拒绝手写假数据；
 * 3. 完整状态流转：涵盖触价撮合、未触价超时撤单、T+1当日卖出阻断与跌停流动性枯竭尾部风险保留；
 * 4. 强制标注 realExecutionCalibrated=unknown 与 liveTradingAuthorized=false。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA5_DIR = path.join(__dirname, 'output_data5');
const DATA3_DIR = path.join(__dirname, 'output_data3');

if (!fs.existsSync(DATA5_DIR)) {
  fs.mkdirSync(DATA5_DIR, { recursive: true });
}

// 交易摩擦参数模型 (2026 A股主板标准)
export const TRADING_FEE_RULES = {
  commissionRate: 0.00025, // 券商佣金万2.5
  commissionMinFee: 5.0,   // 单笔佣金最低5元
  stampDutyBuy: 0.0,       // 买入免征印花税
  stampDutySell: 0.0005,   // 卖出征收千分之0.5 (减半征收0.05%)
  transferFeeRate: 0.00001,// 过户费万分之0.1 (沪深全市场)
  regulatoryFeeRate: 0.0000541, // 规费(证管费+经手费，约万0.541)
  lotSize: 100,            // 买入每手100股整手
  defaultSlippageRate: 0.001, // 09:35 基准预估滑点0.1%
  stressSlippageRate: 0.002,  // 压力测试滑点0.2%
};

/**
 * 计算买入摩擦与资金占用 (修复 R07: 严格资金守恒与无负现金)
 * @param {number} capital 可用资金 (元)
 * @param {number} price 股票当前市价 (元)
 * @param {number} slippageRate 滑点率
 */
export function calculateBuyOrder(capital, price, slippageRate = TRADING_FEE_RULES.defaultSlippageRate) {
  // 入参合法性防御检查
  if (typeof capital !== 'number' || !Number.isFinite(capital) || capital <= 0 ||
      typeof price !== 'number' || !Number.isFinite(price) || price <= 0 ||
      typeof slippageRate !== 'number' || !Number.isFinite(slippageRate) || slippageRate < 0) {
    return {
      success: false,
      reason: 'invalid_input_parameters',
      shares: 0,
      executionPrice: 0,
      principal: 0,
      fees: null,
      totalCost: 0,
      cashRemaining: typeof capital === 'number' && Number.isFinite(capital) ? capital : 0,
    };
  }

  const executionPrice = Number((price * (1 + slippageRate)).toFixed(2));
  if (executionPrice <= 0) {
    return {
      success: false,
      reason: 'invalid_execution_price',
      shares: 0,
      executionPrice: 0,
      principal: 0,
      fees: null,
      totalCost: 0,
      cashRemaining: capital,
    };
  }

  // 粗估每股带费成本启动
  const roughCostPerShare = executionPrice * 1.001;
  let shares = Math.floor(capital / roughCostPerShare / TRADING_FEE_RULES.lotSize) * TRADING_FEE_RULES.lotSize;

  // 严格循环核算实际总成本，如超出可用资金则以 100 股为步长递减，彻底消除负现金
  while (shares > 0) {
    const principal = Number((shares * executionPrice).toFixed(2));
    const rawCommission = principal * TRADING_FEE_RULES.commissionRate;
    const commission = Number(Math.max(TRADING_FEE_RULES.commissionMinFee, rawCommission).toFixed(2));
    const transferFee = Number(Math.max(0.01, principal * TRADING_FEE_RULES.transferFeeRate).toFixed(2));
    const regulatoryFee = Number((principal * TRADING_FEE_RULES.regulatoryFeeRate).toFixed(2));
    const stampDuty = 0;

    const totalFee = Number((commission + transferFee + regulatoryFee + stampDuty).toFixed(2));
    const totalCost = Number((principal + totalFee).toFixed(2));

    if (totalCost <= capital) {
      return {
        success: true,
        shares,
        executionPrice,
        principal,
        fees: {
          commission,
          transferFee,
          regulatoryFee,
          stampDuty,
          totalFee,
          effectiveFeeRate: Number((totalFee / principal).toFixed(6)),
        },
        totalCost,
        cashRemaining: Number((capital - totalCost).toFixed(2)),
      };
    }
    shares -= TRADING_FEE_RULES.lotSize;
  }

  return {
    success: false,
    reason: 'insufficient_capital_for_one_lot',
    shares: 0,
    executionPrice,
    principal: 0,
    fees: null,
    totalCost: 0,
    cashRemaining: capital,
  };
}

/**
 * 计算卖出所得与费用
 * @param {number} shares 持仓股数
 * @param {number} price 卖出市价 (元)
 * @param {boolean} isTradableToday 今日是否可卖 (T+1校验)
 * @param {number} slippageRate 滑点率
 */
export function calculateSellOrder(shares, price, isTradableToday = true, slippageRate = TRADING_FEE_RULES.defaultSlippageRate) {
  if (!isTradableToday) {
    return {
      success: false,
      reason: 'T_PLUS_ONE_LOCKED',
      shares: 0,
      netProceeds: 0,
      fees: null,
    };
  }

  if (typeof shares !== 'number' || !Number.isFinite(shares) || shares <= 0 ||
      typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    return {
      success: false,
      reason: 'invalid_sell_parameters',
      shares: 0,
      netProceeds: 0,
      fees: null,
    };
  }

  const executionPrice = Number((price * (1 - slippageRate)).toFixed(2));
  const principal = Number((shares * executionPrice).toFixed(2));
  const rawCommission = principal * TRADING_FEE_RULES.commissionRate;
  const commission = Number(Math.max(TRADING_FEE_RULES.commissionMinFee, rawCommission).toFixed(2));
  const transferFee = Number(Math.max(0.01, principal * TRADING_FEE_RULES.transferFeeRate).toFixed(2));
  const regulatoryFee = Number((principal * TRADING_FEE_RULES.regulatoryFeeRate).toFixed(2));
  const stampDuty = Number((principal * TRADING_FEE_RULES.stampDutySell).toFixed(2));

  const totalFee = Number((commission + transferFee + regulatoryFee + stampDuty).toFixed(2));
  const netProceeds = Number((principal - totalFee).toFixed(2));

  return {
    success: true,
    shares,
    executionPrice,
    principal,
    fees: {
      commission,
      transferFee,
      regulatoryFee,
      stampDuty,
      totalFee,
      effectiveFeeRate: Number((totalFee / principal).toFixed(6)),
    },
    netProceeds,
  };
}

/**
 * 真实影子撮合状态机 (修复 R02: 杜绝手写价格，消费真实 09:35 OHLCV 行情)
 * @param {object} order 委托订单
 * @param {object} marketBar 真实分钟 K 线
 */
export function simulateShadowExecution(order, marketBar) {
  if (!order || !marketBar) {
    return { status: 'REJECTED_BY_RULE', reason: 'order_or_market_bar_missing' };
  }

  // 1. T+1 当日卖出阻断
  if (order.direction === 'SELL' && order.boughtDate === marketBar.date) {
    return {
      status: 'REJECTED_BY_RULE',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      rejectedReason: 'T_PLUS_ONE_LOCKED (买入当日受T+1法定交易约束不可卖出)',
    };
  }

  // 2. 跌停板/无流动性卖出失败
  if (order.direction === 'SELL' && marketBar.isLimitDownLocked) {
    return {
      status: 'EXIT_FAILED_LOCKED_LIMIT_DOWN',
      executedAt: null,
      executedPrice: null,
      executedShares: 0,
      unfilledReason: 'limit_down_locked_no_liquidity (跌停一字封死无流动性)',
      tailRiskPreserved: true, // 核心底线：保留尾部亏损
    };
  }

  // 3. 买入限价未触价检查
  if (order.direction === 'BUY' && order.orderType === 'LIMIT') {
    if (order.targetPrice < marketBar.low) {
      return {
        status: 'CANCELLED_UNFILLED',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        unfilledReason: `price_never_reached (限价 ${order.targetPrice} 低于该分钟最低价 ${marketBar.low})`,
        cancelledAt: `${marketBar.date} 10:00:00`,
      };
    }
  }

  // 4. 正常撮合成交计算：成交价必须受限于真实 [low, high] 价格区间
  let rawExecutionPrice = order.targetPrice || marketBar.open;
  if (order.direction === 'BUY') {
    const slippage = order.slippageRate ?? TRADING_FEE_RULES.defaultSlippageRate;
    rawExecutionPrice = Number((rawExecutionPrice * (1 + slippage)).toFixed(2));
  }
  // 确保价格在真实 K 线范围内 (微幅滑点上限不超过 high，下限不低于 low)
  const finalPrice = Math.max(marketBar.low, Math.min(marketBar.high, rawExecutionPrice));

  if (order.direction === 'BUY') {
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
    return {
      status: 'FILLED',
      executedAt: `${marketBar.time}:05`,
      executedPrice: finalPrice,
      executedShares: buyResult.shares,
      principal: buyResult.principal,
      totalFee: buyResult.fees.totalFee,
      fees: buyResult.fees,
      totalCost: buyResult.totalCost,
      cashRemaining: buyResult.cashRemaining,
      realizedSlippage: `${(((finalPrice / marketBar.open) - 1) * 100).toFixed(3)}%`,
      tPlusOneUnlockDate: '2026-11-10',
    };
  }

  return { status: 'UNSUPPORTED_ORDER_TYPE' };
}

function main() {
  console.log('=== DATA-5 交易成本与真实影子订单撮合状态机 ===\n');

  // 1. 读取 DATA-3 真实 09:35 行情证据 (修复 R02: 取代手写 6.04元假数据)
  const evidencePath = path.join(DATA3_DIR, 'execution_0935_evidence.json');
  if (!fs.existsSync(evidencePath)) {
    throw new Error(`缺少 DATA-3 真实 09:35 行情证据文件: ${evidencePath}`);
  }
  const evidenceData = JSON.parse(fs.readFileSync(evidencePath, 'utf8')).evidence;
  const icbcBar = evidenceData['601398'].eastmoney; // 真实: open 8.40, high 8.42, low 8.40
  const pinganBar = evidenceData['000001'].eastmoney; // 真实: open 11.82, high 11.84, low 11.81

  icbcBar.date = '2026-11-09';
  pinganBar.date = '2026-11-09';

  // 2. 生成费用方案表 (execution_fee_schedule.json)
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

  const schedulePath = path.join(DATA5_DIR, 'execution_fee_schedule.json');
  fs.writeFileSync(schedulePath, JSON.stringify(feeSchedule, null, 2), 'utf8');
  console.log(`✅ 费用标准与资金规模对比已落盘: ${schedulePath}`);

  // 3. 通过真实撮合状态机驱动订单执行
  const rawOrders = [
    {
      orderId: 'SHADOW-20261109-001',
      code: '601398',
      name: '工商银行',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'BUY',
      orderType: 'MARKET_ON_OPEN_WINDOW',
      targetPrice: icbcBar.open, // 真实 8.40
      capitalAllocated: 30000,
      bar: icbcBar,
    },
    {
      orderId: 'SHADOW-20261109-002',
      code: '000001',
      name: '平安银行',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'BUY',
      orderType: 'LIMIT',
      targetPrice: 11.50, // 低于平银真实最低价 11.81
      capitalAllocated: 30000,
      bar: pinganBar,
    },
    {
      orderId: 'SHADOW-20261109-003',
      code: '601398',
      name: '工商银行',
      submittedAt: '2026-11-09 10:30:00',
      direction: 'SELL',
      boughtDate: '2026-11-09',
      attemptedShares: 3500,
      bar: icbcBar,
    },
    {
      orderId: 'SHADOW-20261109-004',
      code: '600000',
      name: '压力测试跌停股',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'SELL',
      boughtDate: '2026-11-06',
      attemptedShares: 2000,
      bar: { ...icbcBar, isLimitDownLocked: true },
    },
  ];

  const executedOrders = rawOrders.map(o => {
    const res = simulateShadowExecution(o, o.bar);
    const { bar, ...orderSpec } = o;
    return {
      ...orderSpec,
      marketInputEvidence: {
        time: bar.time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      },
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

  const ledgerPath = path.join(DATA5_DIR, 'shadow_order_ledger.json');
  fs.writeFileSync(ledgerPath, JSON.stringify(shadowLedger, null, 2), 'utf8');
  console.log(`✅ 状态机生成的影子订单台账已落盘: ${ledgerPath}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
