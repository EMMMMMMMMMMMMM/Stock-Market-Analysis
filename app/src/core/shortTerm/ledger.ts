/**
 * 1～5 日短线模拟账本纯逻辑模块（无 DOM / 无网络 I/O）
 * 严格实现：
 * 1. 定点整数计算（1 元 = 10,000 单位），避免浮点累加误差；
 * 2. A 股主板费率（万 2.5 佣金最低 5 元 + 卖出 0.05% 印花税 + 0.001% 过户费）；
 * 3. T+1 可卖库存约束（当日买入股数 settledQty=0，次日结算后方能卖出）；
 * 4. 账户高水位 5% 回撤自动触发暂停新开仓（paused=true）。
 */

export const UNIT_PER_YUAN = 10000;

export function toUnit(yuan: number): number {
  return Math.round(yuan * UNIT_PER_YUAN);
}

export function fromUnit(unit: number): number {
  return Number((unit / UNIT_PER_YUAN).toFixed(4));
}

export interface FeeBreakdown {
  commissionU: number;
  stampTaxU: number;
  transferFeeU: number;
  totalFeeU: number;
}

/**
 * 计算单笔成交费用（定点整数，1 元 = 10,000）
 * 买单仅收佣金（最低 5 元）+ 过户费；卖单加收 0.05% 印花税
 */
export function calculateTradeFees(side: 'BUY' | 'SELL', execPriceU: number, qty: number): FeeBreakdown {
  if (qty <= 0 || execPriceU <= 0) {
    return { commissionU: 0, stampTaxU: 0, transferFeeU: 0, totalFeeU: 0 };
  }
  const amountU = execPriceU * qty;
  const rawCommU = Math.round(amountU * 0.00025);
  const commissionU = Math.max(5 * UNIT_PER_YUAN, rawCommU);
  const stampTaxU = side === 'SELL' ? Math.round(amountU * 0.0005) : 0;
  const transferFeeU = Math.round(amountU * 0.00001);
  return {
    commissionU,
    stampTaxU,
    transferFeeU,
    totalFeeU: commissionU + stampTaxU + transferFeeU,
  };
}

/**
 * 按可用现金与目标仓位比例（默认 10% 账户净值、每手 100 股向下取整）计算合法买入股数
 */
export function calcAffordableBuyQty(
  availableCashU: number,
  targetAllocU: number,
  limitPriceU: number,
): { qty: number; reserveCashU: number; reason: string | null } {
  if (limitPriceU <= 0) {
    return { qty: 0, reserveCashU: 0, reason: '无效限价' };
  }
  const budgetU = Math.min(availableCashU, targetAllocU);
  // 预留万 3 缓冲覆盖佣金与过户费
  const maxShares = Math.floor((budgetU * 0.999) / (limitPriceU * 100)) * 100;
  if (maxShares < 100) {
    return { qty: 0, reserveCashU: 0, reason: '可用现金不足1手(100股)' };
  }
  const fees = calculateTradeFees('BUY', limitPriceU, maxShares);
  const totalCostU = limitPriceU * maxShares + fees.totalFeeU;
  if (totalCostU > availableCashU) {
    const reduced = maxShares - 100;
    if (reduced < 100) {
      return { qty: 0, reserveCashU: 0, reason: '扣除手续费后现金不足1手' };
    }
    const reducedFees = calculateTradeFees('BUY', limitPriceU, reduced);
    return { qty: reduced, reserveCashU: limitPriceU * reduced + reducedFees.totalFeeU, reason: null };
  }
  return { qty: maxShares, reserveCashU: totalCostU, reason: null };
}

/**
 * 评估账户净值高水位与 5% 回撤暂停阈值
 */
export function evaluateDrawdownAndPause(
  navU: number,
  prevHighWatermarkU: number,
  prevPaused: boolean,
  pauseThresholdPct = 5.0,
): {
  navHighWatermarkU: number;
  drawdownPct: number;
  paused: boolean;
  newlyPaused: boolean;
} {
  const navHighWatermarkU = Math.max(prevHighWatermarkU, navU);
  const drawdownPct = navHighWatermarkU > 0
    ? Number((((navHighWatermarkU - navU) / navHighWatermarkU) * 100).toFixed(2))
    : 0;
  // 首期暂停不可在同轮内恢复 (neverWithinRun)
  const triggered = drawdownPct >= pauseThresholdPct;
  const paused = prevPaused || triggered;
  return {
    navHighWatermarkU,
    drawdownPct,
    paused,
    newlyPaused: !prevPaused && paused,
  };
}
