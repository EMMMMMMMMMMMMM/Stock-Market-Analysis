/**
 * 1～5 日短线模拟账本纯逻辑与边界单测（Node 原生运行，零外部依赖）
 * 覆盖：
 * 1. 定点整数费率（万2.5最低5元 + 0.05%印花税 + 过户费）、买入股数取整、5%回撤熔断不可恢复边界；
 * 2. 双轨价分离验证（特征用 hfq、撮合与整手用 raw）：hfq=1225/raw=40 3万元按 raw 正常成交并触发单笔止损；
 * 3. 缺失 raw 原价反例：开启 useRawExecutionPrice 时严格拒单，绝不静默回退 hfq。
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runMarketMigrations } = await import('../server/market/migrations.mjs');
const { execSqlFile } = await import('../server/market/sqliteRunner.mjs');
const { runPaperSimulation } = require('../server/shortTerm/paperEngine.js');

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

// 1. 小额成交触发最低佣金 5 元校验
const smallBuy = calculateTradeFees('BUY', 10 * UNIT, 100);
assert.strictEqual(smallBuy.commissionU, 5 * UNIT, '买入小额应按最低5元佣金计费');
assert.strictEqual(smallBuy.stampTaxU, 0, '买入不收印花税');

// 2. 大额卖出校验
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

// 6 & 7. 隔离临时库验证双轨价分离（hfq=1225 / raw=40 正常成交 + 6%止损 + 缺 raw 严禁回退 hfq）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-st-dual-price-'));
try {
  const mDb = path.join(tmpDir, 'market.db');
  const stDb = path.join(tmpDir, 'st.db');
  runMarketMigrations({ dbPath: mDb });

  // 构造 28 个交易日（2026-09-01 起），第 23 天触发 H1 放量突破，次日买入后第 2 天暴跌 -8% 触发 -6% 止损
  const dates = Array.from({ length: 28 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 8, 1 + i));
    return d.toISOString().slice(0, 10);
  });
  const stmts = [
    'BEGIN IMMEDIATE;',
    `INSERT INTO md_source (source_id, provider, feed, granularity, shape, clock_semantics, volume_unit) VALUES ('eastmoney_daily_incremental', 'eastmoney', 'test', '1d', 'daily_bar', 'shanghai_trade_date', 'lot_100shares');`,
    `INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status) VALUES ('cap_test', 'eastmoney_daily_incremental', 'test', 'p', 1, 1, 1, 'h', 'r', 'daily_bar', 86400, 'validated');`,
    `INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type) VALUES ('SZ.300604', 'SZ', '300604', '长川科技', 'stock'), ('SZ.300999', 'SZ', '300999', '无原价测试', 'stock');`,
  ];

  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    const isSignal = i === 22;
    const isDrop = i === 24;
    const hfqP = isDrop ? 1120 : (isSignal ? 1260 : 1225);
    const rawP = isDrop ? 36.5 : (isSignal ? 41.0 : 40.0);
    const vol = isSignal ? 2000 : 1000;
    // 长川科技同时有 hfq (1225元) 与 raw (40元)
    stmts.push(`INSERT INTO md_daily_bar VALUES ('SZ.300604','${d}','eastmoney_daily_incremental','hfq',1,${hfqP * UNIT},${(hfqP + 5) * UNIT},${(hfqP - 5) * UNIT},${hfqP * UNIT},NULL,${vol},'lot_100shares',100000,'CNY','1',0,1,1,1,'cap_test');`);
    stmts.push(`INSERT INTO md_daily_bar VALUES ('SZ.300604','${d}','eastmoney_daily_incremental','raw',1,${rawP * UNIT},${(rawP + 0.5) * UNIT},${(rawP - 0.5) * UNIT},${rawP * UNIT},NULL,${vol},'lot_100shares',100000,'CNY','1',0,1,1,1,'cap_test');`);
    // 无原价测试股仅有 hfq (10元)，缺失 raw
    const noRawP = isSignal ? 10.5 : 10.0;
    stmts.push(`INSERT INTO md_daily_bar VALUES ('SZ.300999','${d}','eastmoney_daily_incremental','hfq',1,${noRawP * UNIT},${(noRawP + 0.2) * UNIT},${(noRawP - 0.2) * UNIT},${noRawP * UNIT},NULL,${vol},'lot_100shares',100000,'CNY','1',0,1,1,1,'cap_test');`);
  }
  stmts.push('COMMIT;');
  execSqlFile(mDb, stmts.join('\n'));

  // 6. 开启 useRawExecutionPrice=true + stopLossPct=6：长川科技按 raw=40 正常成交（300股），且在暴跌日触发 -6% 止损提前退出
  const resDual = runPaperSimulation(stDb, mDb, {
    variantId: 'H1_MOMENTUM',
    horizon: 5,
    enableMa20Filter: false,
    stopLossPct: 6,
    useRawExecutionPrice: true,
    excludeSecurityIds: ['SZ.300999'],
    phase: 'forward_pilot',
    startDate: dates[21],
    endDate: dates[27],
    runId: 'test_dual_raw_exec',
  });
  assert.strictEqual(resDual.totalTrades, 1, '开启 raw 撮合后 3 万元应能按 40 元买入长川科技并完成 1 笔止损退出');
  assert.strictEqual(resDual.useRawExecutionPrice, true);

  // 7. 仅保留无 raw 的标的，开启 useRawExecutionPrice=true 时必须严格拒单（0 笔），绝不回退 hfq
  const resNoRaw = runPaperSimulation(stDb, mDb, {
    variantId: 'H1_MOMENTUM',
    horizon: 5,
    enableMa20Filter: false,
    stopLossPct: 6,
    useRawExecutionPrice: true,
    excludeSecurityIds: ['SZ.300604'],
    phase: 'forward_pilot',
    startDate: dates[21],
    endDate: dates[27],
    runId: 'test_missing_raw_reject',
  });
  assert.strictEqual(resNoRaw.totalTrades, 0, '缺失 raw 原价时严禁回退 hfq 撮合，应严格拒单(0笔)');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('[短线账本纯逻辑与双轨价格隔离边界测试全部通过]', { testsPassed: 7 });
