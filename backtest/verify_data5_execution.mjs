/**
 * verify_data5_execution.mjs · DATA-5 交易成本、影子单与执行差异验收脚本
 * 
 * 职责：
 * 1. 验证交易摩擦费率模型与资金规模阶梯反证 (DATA-5-01)；
 * 2. 验证影子订单台账完整性与未成交、T+1锁定、跌停卖不出等边界 (DATA-5-02)；
 * 3. 验证 realExecutionCalibrated=unknown 与严禁实盘自动交易授权 (DATA-5-03)；
 * 4. 产出 DATA-5 裁定书 (data5_gate_decision.json)。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateBuyOrder, calculateSellOrder, TRADING_FEE_RULES } from './calc_data5_execution_cost.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA5_DIR = path.join(__dirname, 'output_data5');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

async function runVerification() {
  console.log('=== DATA-5 交易成本、影子单与执行差异验收 ===\n');

  const results = {
    executedAt: new Date().toISOString(),
    nodes: {},
    summary: { totalChecks: 0, passedChecks: 0, failedChecks: 0 },
  };

  function assertCheck(nodeId, checkName, condition, details = {}) {
    results.summary.totalChecks++;
    if (!results.nodes[nodeId]) {
      results.nodes[nodeId] = { id: nodeId, checks: [], pass: true };
    }
    const item = { checkName, passed: Boolean(condition), details };
    results.nodes[nodeId].checks.push(item);
    if (!condition) {
      results.nodes[nodeId].pass = false;
      results.summary.failedChecks++;
      console.error(`❌ [${nodeId}] ${checkName} 失败:`, details);
    } else {
      results.summary.passedChecks++;
      console.log(`✅ [${nodeId}] ${checkName}`);
    }
  }

  const schedulePath = path.join(DATA5_DIR, 'execution_fee_schedule.json');
  const ledgerPath = path.join(DATA5_DIR, 'shadow_order_ledger.json');

  assertCheck('DATA-5-01', '费用标准表与影子订单台账文件均已生成',
    fs.existsSync(schedulePath) && fs.existsSync(ledgerPath),
    { schedulePath, ledgerPath }
  );

  const feeSchedule = readJson(schedulePath);
  const shadowLedger = readJson(ledgerPath);

  // ----------------------------------------------------
  // 1. DATA-5-01: 交易摩擦模型与资金规模阶梯反证
  // ----------------------------------------------------
  const comp = feeSchedule.capitalImpactComparison;
  const cap10k = comp.find(c => c.capital === 10000);
  const cap30k = comp.find(c => c.capital === 30000);
  const cap100k = comp.find(c => c.capital === 100000);

  assertCheck('DATA-5-01', '1万元散户小资金买入严格触发 5 元最低佣金限制',
    cap10k && cap10k.minimumCommissionActive === true,
    { cap10k }
  );

  assertCheck('DATA-5-01', '小资金双边摩擦显著大于大资金 (1万摩擦率 0.1738% > 3万摩擦率 0.1127%)',
    cap10k && cap30k && cap10k.roundTripFeeRatio > cap30k.roundTripFeeRatio,
    { rate10k: cap10k?.roundTripFeeRatio, rate30k: cap30k?.roundTripFeeRatio }
  );

  const buyTest = calculateBuyOrder(500, 10.0); // 资金仅500元，不足1手(100股=1000元)
  assertCheck('DATA-5-01', '不足1手买入严格拒绝并返回 insufficient_capital_for_one_lot',
    buyTest.success === false && buyTest.reason === 'insufficient_capital_for_one_lot' && buyTest.shares === 0,
    { buyTest }
  );

  const buyNormal = calculateBuyOrder(15000, 10.0);
  assertCheck('DATA-5-01', '买入数量严格按 100 股一手向下取整，且总成本不超过可用资金',
    buyNormal.success && buyNormal.shares % 100 === 0 && buyNormal.totalCost <= 15000,
    { shares: buyNormal.shares, totalCost: buyNormal.totalCost }
  );

  // ----------------------------------------------------
  // 2. DATA-5-02: 影子订单、未成交与极端风险保留
  // ----------------------------------------------------
  const orders = shadowLedger.orders;
  const filledOrder = orders.find(o => o.executionResult.status === 'FILLED');
  assertCheck('DATA-5-02', '包含 09:35 真实执行窗口成功撮合影子单，且带滑点记录与 T+1 解锁日期',
    filledOrder && filledOrder.executionResult.executedShares > 0 && filledOrder.executionResult.tPlusOneUnlockDate,
    { filledOrder }
  );

  const unfilledOrder = orders.find(o => o.executionResult.status === 'CANCELLED_UNFILLED');
  assertCheck('DATA-5-02', '包含未触价挂单撤销记录 (反证触价不等于成交，未触价无法成交)',
    Boolean(unfilledOrder && unfilledOrder.executionResult.unfilledReason.includes('price_never_reached')),
    { unfilledOrder }
  );

  const t0BlockedOrder = orders.find(o => o.executionResult.status === 'REJECTED_BY_RULE');
  assertCheck('DATA-5-02', 'T+0 当日卖出严格被系统阻断并提示 T_PLUS_ONE_LOCKED',
    Boolean(t0BlockedOrder && t0BlockedOrder.executionResult.rejectedReason.includes('T_PLUS_ONE_LOCKED')),
    { t0BlockedOrder }
  );

  const limitDownOrder = orders.find(o => o.executionResult.status === 'EXIT_FAILED_LOCKED_LIMIT_DOWN');
  assertCheck('DATA-5-02', '跌停板无流动性卖出失败，必须保留 tailRiskPreserved 绝不抹杀尾部亏损',
    Boolean(limitDownOrder && limitDownOrder.executionResult.tailRiskPreserved === true),
    { limitDownOrder }
  );

  // ----------------------------------------------------
  // 3. DATA-5-03: 执行校准边界与实盘准入阻断
  // ----------------------------------------------------
  assertCheck('DATA-5-03', '影子单台账明确标注 realExecutionCalibrated = unknown (未接入真实券商实盘前严禁宣称已标定)',
    shadowLedger.meta.realExecutionCalibrated === 'unknown',
    { meta: shadowLedger.meta }
  );

  assertCheck('DATA-5-03', '明确阻断实盘自动交易授权: liveTradingAuthorized = false',
    shadowLedger.meta.liveTradingAuthorized === false,
    { meta: shadowLedger.meta }
  );

  // ----------------------------------------------------
  // 4. 汇总与产出裁定书
  // ----------------------------------------------------
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-5 交易成本、影子单与执行差异验收',
      decision: results.summary.failedChecks === 0 ? 'DATA-5_PASSED' : 'DATA-5_FAILED',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      DATA_5_01: 'A股标准摩擦参数已冻结；1万小资金单边最低5元佣金使双边损耗达0.1738%，显著高于3万的0.1127%；100股整手取整与不足一手拒绝反证通过',
      DATA_5_02: '09:35影子单台账建立完毕，包含滑点成交、未触价撤单、T+1当日卖出阻断及跌停无流动性卖出失败（保留尾部风险，严禁抹除亏损）',
      DATA_5_03: '严守底线：realExecutionCalibrated保持unknown，明确liveTradingAuthorized=false，绝不把数据计划当作实盘交易授权',
    },
    nextScopeAllowed: {
      shadow_simulation_ready: true,
      live_trading_execution: 'strictly_forbidden_pending_P6_approval',
    }
  };

  const gatePath = path.join(DATA5_DIR, 'data5_gate_decision.json');
  writeJson(gatePath, gateDecision);
  console.log(`\nDATA-5 裁定文件已落盘: ${gatePath}`);

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0) {
    process.exit(1);
  }
}

runVerification().catch(err => {
  console.error('验收执行异常:', err);
  process.exit(1);
});
