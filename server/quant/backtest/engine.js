/**
 * 轻量量化 + AI 分析闭环 v2.2 - 独立研究策略回测沙盒 (Research Sandbox)
 * 依据 30_下层、31_下层、32_下层、35_下层
 * 严格与生产周K B/S 体系物理隔离，声明 productionCompatible = false
 * 采用保守成交模型（同日双触保守止损优先，无不可行分钟依赖）
 */

const COST_MODEL_VERSION = 'v2.2';

/**
 * @typedef {Object} BacktestConfig
 * @property {number} [initialCapital]
 * @property {number} [maxConcurrentPositions]
 * @property {number} [commissionRate]
 * @property {number} [minCommission]
 * @property {number} [sellTaxRate]
 * @property {number} [slippageBps]
 * @property {number} [stopLossPct]
 * @property {number} [takeProfitPct]
 * @property {number} [maxHoldDays]
 */

/**
 * 运行轻量事件驱动沙盒回测
 */
function runSandboxBacktest({
  signals = [],
  barsMap = {},
  config = {},
} = {}) {
  const {
    initialCapital = 1000000,
    maxConcurrentPositions = 5,
    commissionRate = 0.00025,
    minCommission = 5,
    sellTaxRate = 0.0005,
    slippageBps = 10,
    stopLossPct = 5.0,
    takeProfitPct = 10.0,
    maxHoldDays = 10,
  } = config;

  const slippageMultiplier = slippageBps / 10000;
  const closedTrades = [];

  // 针对每条信号进行单笔交易模拟
  for (const sig of signals) {
    const bars = barsMap[sig.stockCode] || [];
    if (!bars || bars.length === 0) continue;

    const entryBarIdx = bars.findIndex((b) => b.tradeDate === sig.tradeDate);
    if (entryBarIdx < 0 || entryBarIdx >= bars.length - 1) continue;

    // 次日开盘价买入 (加上滑点成本)
    const nextBar = bars[entryBarIdx + 1];
    // 检查一字涨停无法买入
    if (nextBar.open === nextBar.high && nextBar.high === nextBar.low && nextBar.open > bars[entryBarIdx].close) {
      continue; // LIMIT_UP_NO_LIQUIDITY
    }

    const entryPrice = +(nextBar.open * (1 + slippageMultiplier)).toFixed(2);
    const positionCapital = initialCapital / maxConcurrentPositions;
    const shares = Math.floor(positionCapital / (entryPrice * 100)) * 100;
    if (shares <= 0) continue;

    const buyCost = Math.max(minCommission, shares * entryPrice * commissionRate);

    // 止盈止损目标位
    const stopLossPrice = +(entryPrice * (1 - stopLossPct / 100)).toFixed(2);
    const takeProfitPrice = +(entryPrice * (1 + takeProfitPct / 100)).toFixed(2);

    let exitDate = '';
    let exitPrice = 0;
    let exitReason = 'end_of_data';
    let holdingDays = 0;
    let executionAmbiguity = false;

    // 从 T+2 开始盯盘退出
    for (let i = entryBarIdx + 2; i < bars.length; i++) {
      const currentBar = bars[i];
      holdingDays++;

      const hitTP = currentBar.high >= takeProfitPrice;
      const hitSL = currentBar.low <= stopLossPrice;

      // 同日双触：按 31 号方案固化为保守止损优先 (CONSERVATIVE_POLICY)
      if (hitTP && hitSL) {
        executionAmbiguity = true;
        exitDate = currentBar.tradeDate;
        exitPrice = +(stopLossPrice * (1 - slippageMultiplier)).toFixed(2);
        exitReason = 'stop_loss';
        break;
      }

      if (hitSL) {
        exitDate = currentBar.tradeDate;
        // 如果开盘直接低开越过止损价 (Gap Through Stop)，按开盘价成交
        const baseStop = currentBar.open < stopLossPrice ? currentBar.open : stopLossPrice;
        exitPrice = +(baseStop * (1 - slippageMultiplier)).toFixed(2);
        exitReason = 'stop_loss';
        break;
      }

      if (hitTP) {
        exitDate = currentBar.tradeDate;
        const baseTP = currentBar.open > takeProfitPrice ? currentBar.open : takeProfitPrice;
        exitPrice = +(baseTP * (1 - slippageMultiplier)).toFixed(2);
        exitReason = 'take_profit';
        break;
      }

      if (holdingDays >= maxHoldDays) {
        exitDate = currentBar.tradeDate;
        exitPrice = +(currentBar.close * (1 - slippageMultiplier)).toFixed(2);
        exitReason = 'max_hold';
        break;
      }
    }

    if (!exitDate && bars.length > entryBarIdx + 1) {
      const lastBar = bars[bars.length - 1];
      exitDate = lastBar.tradeDate;
      exitPrice = +(lastBar.close * (1 - slippageMultiplier)).toFixed(2);
      exitReason = 'end_of_data';
      holdingDays = bars.length - 1 - entryBarIdx;
    }

    if (exitPrice > 0) {
      const sellAmount = shares * exitPrice;
      const sellCommission = Math.max(minCommission, sellAmount * commissionRate);
      const sellTax = sellAmount * sellTaxRate;
      const totalFees = buyCost + sellCommission + sellTax;

      const grossPnL = +((exitPrice - entryPrice) * shares).toFixed(2);
      const netPnL = +(grossPnL - totalFees).toFixed(2);
      const returnPct = +((netPnL / (shares * entryPrice)) * 100).toFixed(2);

      closedTrades.push({
        stockCode: sig.stockCode,
        entryDate: nextBar.tradeDate,
        entryPrice,
        exitDate,
        exitPrice,
        exitReason,
        shares,
        grossPnL,
        netPnL,
        returnPct,
        holdingDays,
        executionAmbiguity,
      });
    }
  }

  // 计算组合汇总统计
  const totalTrades = closedTrades.length;
  const winTrades = closedTrades.filter((t) => t.netPnL > 0);
  const lossTrades = closedTrades.filter((t) => t.netPnL <= 0);
  const winRate = totalTrades > 0 ? +((winTrades.length / totalTrades) * 100).toFixed(1) : 0;

  const totalNetPnL = +closedTrades.reduce((acc, t) => acc + t.netPnL, 0).toFixed(2);
  const totalReturnPct = +((totalNetPnL / initialCapital) * 100).toFixed(2);

  const totalGrossWin = winTrades.reduce((acc, t) => acc + t.netPnL, 0);
  const totalGrossLoss = Math.abs(lossTrades.reduce((acc, t) => acc + t.netPnL, 0));
  const profitFactor = totalGrossLoss > 0 ? +(totalGrossWin / totalGrossLoss).toFixed(2) : 99.0;

  const avgHoldingDays = totalTrades > 0 ? +(closedTrades.reduce((acc, t) => acc + t.holdingDays, 0) / totalTrades).toFixed(1) : 0;

  return {
    engineType: 'research_quant_sandbox',
    productionCompatible: false,
    costModelVersion: COST_MODEL_VERSION,
    totalTrades,
    winTrades: winTrades.length,
    lossTrades: lossTrades.length,
    winRate,
    totalNetPnL,
    totalReturnPct,
    profitFactor,
    avgHoldingDays,
    ambiguityCount: closedTrades.filter((t) => t.executionAmbiguity).length,
    trades: closedTrades.slice(0, 100),
    warnings: [
      'RESEARCH_SANDBOX_ISOLATED: 此回测属于独立量化研究沙盒，严禁作为生产周K B/S实盘信号依据',
      'STATIC_SURVIVORSHIP_WARNING: 历史成分采用静态近似模式，注意幸存者偏差',
    ],
  };
}

module.exports = {
  runSandboxBacktest,
};
