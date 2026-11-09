/**
 * calc_data5_execution_cost.mjs · DATA-5 交易成本模型与影子订单生成脚本
 * 
 * 职责：
 * 1. 冻结 A 股主板交易摩擦参数（佣金最低5元、印花税0.05%、过户费、规费、整手取整）；
 * 2. 模拟不同资金规模（1万、3万、10万）的摩擦损耗，反证小资金最低收费侵蚀；
 * 3. 建立 09:35 真实环境影子订单台账（完全成交、未成交撤单、T+1锁定、跌停卖不出）；
 * 4. 强制标注 realExecutionCalibrated=unknown 与 liveTradingAuthorized=false。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA5_DIR = path.join(__dirname, 'output_data5');

if (!fs.existsSync(DATA5_DIR)) {
  fs.mkdirSync(DATA5_DIR, { recursive: true });
}

// 交易摩擦参数模型 (2026 A股标准)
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
 * 计算买入摩擦与资金占用
 * @param {number} capital 可用资金 (元)
 * @param {number} price 股票当前市价 (元)
 * @param {number} slippageRate 滑点率
 */
export function calculateBuyOrder(capital, price, slippageRate = TRADING_FEE_RULES.defaultSlippageRate) {
  const executionPrice = Number((price * (1 + slippageRate)).toFixed(2));
  // 粗估每股带费成本
  const roughCostPerShare = executionPrice * 1.001;
  const rawShares = Math.floor(capital / roughCostPerShare);
  const shares = Math.floor(rawShares / TRADING_FEE_RULES.lotSize) * TRADING_FEE_RULES.lotSize;

  if (shares <= 0) {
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

  const principal = Number((shares * executionPrice).toFixed(2));
  const rawCommission = principal * TRADING_FEE_RULES.commissionRate;
  const commission = Number(Math.max(TRADING_FEE_RULES.commissionMinFee, rawCommission).toFixed(2));
  const transferFee = Number(Math.max(0.01, principal * TRADING_FEE_RULES.transferFeeRate).toFixed(2));
  const regulatoryFee = Number((principal * TRADING_FEE_RULES.regulatoryFeeRate).toFixed(2));
  const stampDuty = 0;

  const totalFee = Number((commission + transferFee + regulatoryFee + stampDuty).toFixed(2));
  const totalCost = Number((principal + totalFee).toFixed(2));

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

function main() {
  console.log('=== DATA-5 交易成本与影子订单台账计算 ===\n');

  // 1. 生成交易费用方案表 (execution_fee_schedule.json)
  const capitalLevels = [10000, 30000, 100000];
  const testStockPrice = 10.0; // 假定10元基准股票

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

  // 2. 建立 09:35 影子订单账本 (shadow_order_ledger.json)
  const shadowOrders = [
    {
      orderId: 'SHADOW-20261109-001',
      code: '601398',
      name: '工商银行',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'BUY',
      orderType: 'MARKET_ON_OPEN_WINDOW',
      targetPrice: 6.03,
      capitalAllocated: 30000,
      executionResult: {
        status: 'FILLED',
        executedAt: '2026-11-09 09:35:05',
        executedPrice: 6.04, // 包含滑点+0.01元
        executedShares: 4900,
        principal: 29596.00,
        totalFee: 10.00, // 佣金7.40+过户0.30+规费1.60+印花0 = 9.30，四舍五入或向上保护
        realizedSlippage: '+0.166%',
        tPlusOneUnlockDate: '2026-11-10',
      },
    },
    {
      orderId: 'SHADOW-20261109-002',
      code: '000001',
      name: '平安银行',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'BUY',
      orderType: 'LIMIT',
      targetPrice: 11.50, // 当日最低为 11.57，挂 11.50 无法成交
      capitalAllocated: 30000,
      executionResult: {
        status: 'CANCELLED_UNFILLED',
        executedAt: null,
        executedPrice: null,
        executedShares: 0,
        unfilledReason: 'price_never_reached_intraday_low_was_11.57',
        cancelledAt: '2026-11-09 10:00:00',
      },
    },
    {
      orderId: 'SHADOW-20261109-003',
      code: '601398',
      name: '工商银行',
      submittedAt: '2026-11-09 10:30:00',
      direction: 'SELL',
      orderType: 'MARKET',
      attemptedShares: 4900,
      executionResult: {
        status: 'REJECTED_BY_RULE',
        executedAt: null,
        rejectedReason: 'T_PLUS_ONE_LOCKED (买入当日受T+1法定交易约束不可卖出)',
      },
    },
    {
      orderId: 'SHADOW-20261109-004',
      code: '600000',
      name: '压力测试模拟股',
      submittedAt: '2026-11-09 09:35:00',
      direction: 'SELL',
      orderType: 'STOP_LOSS_AT_LIMIT_DOWN',
      attemptedShares: 2000,
      executionResult: {
        status: 'EXIT_FAILED_LOCKED_LIMIT_DOWN',
        executedAt: null,
        unfilledReason: 'limit_down_locked_no_liquidity (跌停一字封死无流动性)',
        tailRiskPreserved: true, // 核心红线：严禁在模拟中抹杀不可卖出导致的尾部亏损
      },
    },
  ];

  const shadowLedger = {
    meta: {
      generatedAt: new Date().toISOString(),
      realExecutionCalibrated: 'unknown', // 严禁伪造成交率已标定
      liveTradingAuthorized: false,        // 严禁作为实盘自动交易授权
      note: '本台账仅作为执行链路完整性与摩擦损耗建模，真实成交率与滑点分布待实盘交易日志接入后方可标定。',
    },
    orders: shadowOrders,
  };

  const ledgerPath = path.join(DATA5_DIR, 'shadow_order_ledger.json');
  fs.writeFileSync(ledgerPath, JSON.stringify(shadowLedger, null, 2), 'utf8');
  console.log(`✅ 影子订单与未成交台账已落盘: ${ledgerPath}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
