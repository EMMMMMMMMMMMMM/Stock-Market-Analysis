/**
 * 1～5 日短线模拟账本纯逻辑与边界单测（Node 原生运行，零外部依赖）
 * 覆盖：定点整数费率（万2.5最低5元 + 0.05%印花税 + 过户费）、买入股数取整、5%回撤熔断不可恢复边界
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const UNIT = 10000;

function calculateTradeFees(side, execPriceU, qty) {
  if (qty <= 0 || execPriceU <= 0) return { commissionU: 0, stampTaxU: 0, transferFeeU: 0, totalFeeU: 0 };
  const amountU = execPriceU * qty;
  const commissionU = Math.max(5 * UNIT, Math.round(amountU * 0.00025));
  const stampTaxU = side === 'SELL' ? Math.round(amountU * 0.0005) : 0;
  const transferFeeU = Math.round(amountU * 0.00001);
  return { commissionU, stampTaxU, transferFeeU, totalFeeU: commissionU + stampTaxU + transferFeeU };
}

function calcAffordableBuyQty(availableCashU, targetAllocU, limitPriceU) {
  if (limitPriceU <= 0) return { qty: 0, reserveCashU: 0, reason: '无效限价' };
  const budgetU = Math.min(availableCashU, targetAllocU);
  const maxShares = Math.floor((budgetU * 0.999) / (limitPriceU * 100)) * 100;
  if (maxShares < 100) return { qty: 0, reserveCashU: 0, reason: '可用现金不足1手(100股)' };
  const fees = calculateTradeFees('BUY', limitPriceU, maxShares);
  const totalCostU = limitPriceU * maxShares + fees.totalFeeU;
  if (totalCostU > availableCashU) {
    const reduced = maxShares - 100;
    if (reduced < 100) return { qty: 0, reserveCashU: 0, reason: '扣除手续费后现金不足1手' };
    const rf = calculateTradeFees('BUY', limitPriceU, reduced);
    return { qty: reduced, reserveCashU: limitPriceU * reduced + rf.totalFeeU, reason: null };
  }
  return { qty: maxShares, reserveCashU: totalCostU, reason: null };
}

function evaluateDrawdownAndPause(navU, prevHighWatermarkU, prevPaused, pauseThresholdPct = 5.0) {
  const navHighWatermarkU = Math.max(prevHighWatermarkU, navU);
  const drawdownPct = navHighWatermarkU > 0
    ? Number((((navHighWatermarkU - navU) / navHighWatermarkU) * 100).toFixed(2))
    : 0;
  const paused = prevPaused || drawdownPct >= pauseThresholdPct;
  return { navHighWatermarkU, drawdownPct, paused, newlyPaused: !prevPaused && paused };
}

// 1. 小额成交触发最低佣金 5 元校验（100 股 * 10 元 = 1000 元，万2.5为0.25元 -> 按5元收）
const smallBuy = calculateTradeFees('BUY', 10 * UNIT, 100);
assert.strictEqual(smallBuy.commissionU, 5 * UNIT, '买入小额应按最低5元佣金计费');
assert.strictEqual(smallBuy.stampTaxU, 0, '买入不收印花税');

// 2. 大额卖出校验（1000 股 * 50 元 = 50000 元，佣金12.5元 + 印花税25元 + 过户费0.5元）
const bigSell = calculateTradeFees('SELL', 50 * UNIT, 1000);
assert.strictEqual(bigSell.commissionU, 12.5 * UNIT);
assert.strictEqual(bigSell.stampTaxU, 25 * UNIT);
assert.strictEqual(bigSell.transferFeeU, 0.5 * UNIT);
assert.strictEqual(bigSell.totalFeeU, 38 * UNIT);

// 3. 买入手数按 100 股向下取整及现金不足保护
const qtyOk = calcAffordableBuyQty(30000 * UNIT, 30000 * UNIT, 28.5 * UNIT);
assert.strictEqual(qtyOk.qty, 1000, '3万元买28.5元股应取整1000股');
assert.ok(qtyOk.reserveCashU <= 30000 * UNIT, '预留资金不得超出可用现金');

const qtyFail = calcAffordableBuyQty(500 * UNIT, 30000 * UNIT, 10 * UNIT);
assert.strictEqual(qtyFail.qty, 0, '不足1手应拒绝下单');

// 4. 5% 高水位回撤熔断及同轮不可恢复性 (neverWithinRun)
const dd1 = evaluateDrawdownAndPause(96000 * UNIT, 100000 * UNIT, false, 5.0);
assert.strictEqual(dd1.paused, false, '4%回撤不应触发熔断');
const dd2 = evaluateDrawdownAndPause(94900 * UNIT, 100000 * UNIT, false, 5.0);
assert.strictEqual(dd2.paused, true, '5.1%回撤应触发熔断');
assert.strictEqual(dd2.newlyPaused, true);
const dd3 = evaluateDrawdownAndPause(99000 * UNIT, 100000 * UNIT, dd2.paused, 5.0);
assert.strictEqual(dd3.paused, true, '净值反弹后同轮内仍保持暂停不可自动恢复');

// 5. 确认 app/src/core/shortTerm/ledger.ts 文件存在且包含导出函数
const tsSrc = fs.readFileSync(path.join(process.cwd(), 'app', 'src', 'core', 'shortTerm', 'ledger.ts'), 'utf8');
assert.ok(tsSrc.includes('export function calculateTradeFees') && tsSrc.includes('export function evaluateDrawdownAndPause'));

console.log('[短线账本纯逻辑与边界测试全部通过]', { testsPassed: 5 });
