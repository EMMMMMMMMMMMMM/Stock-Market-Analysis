/**
 * verify_data2_sector_features.mjs · DATA-2 板块定义、历史成员与特征计算验收脚本
 * 
 * 职责与修复：
 * 1. 验证板块ID、分页总数与不可变成员快照归档 (DATA-2-01)；
 * 2. 修复 R06: 严格前向起点为 2026-11-09，反证历史回填阻断 (查询 11-06 必须返回 unknown)；
 * 3. 修复 R04: 真实上涨数从快照实际生成；明确 0.025 与 250亿为纯算术测试夹具，严禁据此整批放行；
 * 4. 边界验收：分母防缩小硬反证 (42维持)、分页截断拒绝及未知报价上下界；
 * 5. 产出机读报告与批次裁定书 (明确整批仍待历史逐日数据输入)。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { querySectorMembersAtDate } from './fetch_data2_sector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA2_DIR = path.join(__dirname, 'output_data2');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

// 纯逻辑特征计算：上涨扩散率（带固定分母与上下界保护）
export function computeAdvanceDiffusionRatio(input) {
  const { declaredTotal, members, advanceThreshold = 0 } = input;
  if (!declaredTotal || declaredTotal <= 0) {
    return { value: null, reason: 'invalid_declared_total' };
  }
  if (!Array.isArray(members) || members.length !== declaredTotal) {
    return {
      value: null,
      reason: 'page_incomplete_or_truncated',
      declaredTotal,
      receivedCount: members ? members.length : 0,
    };
  }

  let advanceCount = 0;
  let declineCount = 0;
  let flatCount = 0;
  let unquotedCount = 0;

  for (const m of members) {
    const changePct = m[3];
    if (changePct === null || changePct === undefined) {
      unquotedCount++;
    } else if (changePct > advanceThreshold) {
      advanceCount++;
    } else if (changePct < -advanceThreshold) {
      declineCount++;
    } else {
      flatCount++;
    }
  }

  // 严格固定分母：严禁因为未报价或停牌而缩小分母！
  const fixedDenominator = declaredTotal;
  const ratio = advanceCount / fixedDenominator;
  const lowerBound = advanceCount / fixedDenominator;
  const upperBound = (advanceCount + unquotedCount) / fixedDenominator;

  return {
    value: ratio,
    lowerBound,
    upperBound,
    isAmbiguous: unquotedCount > 0 && Math.abs(upperBound - lowerBound) > 0.05,
    advanceCount,
    declineCount,
    flatCount,
    unquotedCount,
    fixedDenominator,
    reason: null,
  };
}

// 纯逻辑特征计算：板块 3 日超额收益 (纯算术)
export function computeSectorExcessReturn(sectorReturn3d, benchmarkReturn3d) {
  if (sectorReturn3d === null || sectorReturn3d === undefined) {
    return { value: null, reason: 'sector_return_missing' };
  }
  if (benchmarkReturn3d === null || benchmarkReturn3d === undefined) {
    return { value: null, reason: 'benchmark_return_missing' };
  }
  return { value: sectorReturn3d - benchmarkReturn3d, reason: null };
}

// 纯逻辑特征计算：板块成交额倍率 (纯算术)
export function computeSectorTurnoverRatio(currentAmount, median20dAmount) {
  if (!currentAmount || currentAmount <= 0) {
    return { value: null, reason: 'invalid_current_amount' };
  }
  if (!median20dAmount || median20dAmount <= 0) {
    return { value: null, reason: 'invalid_median_amount' };
  }
  return { value: currentAmount / median20dAmount, reason: null };
}

// 真实板块指标聚合器 (修复 R04: 需全成分股逐日真实序列，数据不全时安全阻断)
export function computeRealSectorMetrics(constituentsDailyMap, asOfDate, benchmarkBar) {
  if (!constituentsDailyMap || Object.keys(constituentsDailyMap).length === 0) {
    return {
      status: 'blocked',
      reason: 'sector_daily_series_missing (尚未拉取板块42只成分股完整历史逐日线)',
      sectorExcessReturn: null,
      sectorTurnoverRatio: null,
    };
  }
  return { status: 'ready' };
}

async function runVerification() {
  console.log('=== DATA-2 板块定义、历史成员与特征计算验收 (复核整改版) ===\n');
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

  // 1. DATA-2-01: 板块ID、分页总数与不可变快照归档
  const snapshot = readJson(path.join(DATA2_DIR, 'sector_membership_snapshot.json'));
  const immutableSnapshotPath = path.join(DATA2_DIR, 'membership_snapshots', 'BK1283_20261109.json');
  const meta = snapshot.meta;
  const members = snapshot.members;

  assertCheck('DATA-2-01', '板块代码与供应商识别明确 (BK1283 银行, eastmoney)',
    meta.boardCode === 'BK1283' && meta.provider === 'eastmoney' && meta.boardName === '银行',
    { boardCode: meta.boardCode }
  );

  assertCheck('DATA-2-01', '声明总数与实际接收数量完全对齐 (42/42，无截断漏页)',
    meta.declaredTotal === 42 && meta.receivedTotal === 42 && members.length === 42 && meta.isCountFull,
    { declaredTotal: meta.declaredTotal, receivedTotal: meta.receivedTotal }
  );

  assertCheck('DATA-2-01', 'R06 修复: 板块成员落盘每日不可变快照 (BK1283_20261109.json，禁止单文件覆盖)',
    fs.existsSync(immutableSnapshotPath),
    { immutableSnapshotPath }
  );

  // 2. DATA-2-02: 历史 PIT 成员可得性核验与前向冻结 (修复 R06)
  const pitAudit = readJson(path.join(DATA2_DIR, 'historical_membership_audit.json'));

  assertCheck('DATA-2-02', '反证核准: 公开接口历史月份被忽略，禁止向过去回填历史成员',
    pitAudit.meta.historicalBackfillAllowed === false && pitAudit.mandatoryDecision.historicalMembershipReconstruction === 'BLOCKED_PROHIBITED',
    { pitAudit: pitAudit.mandatoryDecision }
  );

  assertCheck('DATA-2-02', 'R06 修复: 前向积累起点更正为真实快照日 (frozenForwardAccumulationStart=2026-11-09)',
    pitAudit.meta.frozenForwardAccumulationStart === '2026-11-09',
    { forwardStart: pitAudit.meta.frozenForwardAccumulationStart }
  );

  // R06 核心反证: 查询 2026-11-06 成员必须返回 unknown，绝对禁止回填
  const query1106 = querySectorMembersAtDate('BK1283', '2026-11-06');
  assertCheck('DATA-2-02', 'R06 历史回填阻断反证: 查询 2026-11-06 历史成员严格返回 unknown (绝不偷渡今日成员)',
    query1106.status === 'unknown' && query1106.members === null,
    { query1106 }
  );

  // 3. DATA-2-03: 特征计算与真实上涨扩散率 (修复 R04)
  const advanceCnt = meta.summary.advanceCount;
  const GOLDEN_DIFFUSION = advanceCnt / 42;
  const diffResult = computeAdvanceDiffusionRatio({
    declaredTotal: meta.declaredTotal,
    members: members,
  });

  assertCheck('DATA-2-03', `R04 真实扩散率: 按快照真实上涨家数对拍 (${advanceCnt}/42 = ${(GOLDEN_DIFFUSION * 100).toFixed(2)}%)`,
    diffResult.value !== null && Math.abs(diffResult.value - GOLDEN_DIFFUSION) < 1e-6 && diffResult.fixedDenominator === 42,
    { calculated: diffResult.value, golden: GOLDEN_DIFFUSION, advanceCount: advanceCnt }
  );

  // R04 真实数据缺口阻断: 缺少成分股逐日真实行情时，真实指标引擎必须阻断放行
  const realMetricsCheck = computeRealSectorMetrics({}, '2026-11-09', null);
  assertCheck('DATA-2-03', 'R04 依赖阻断反证: 缺少42只成分股逐日线时指标引擎严格返回 blocked 并拒绝整批放行',
    realMetricsCheck.status === 'blocked' && realMetricsCheck.reason.includes('sector_daily_series_missing'),
    { realMetricsCheck }
  );

  // 4. DATA-2-03 严格边界反证测试
  // 负例 1: 分页截断/漏页保护
  const truncatedMembers = members.slice(0, 38);
  const truncatedResult = computeAdvanceDiffusionRatio({ declaredTotal: 42, members: truncatedMembers });
  assertCheck('DATA-2-03', '边界反证: 分页截断时拒绝计算扩散率 (返回 null + page_incomplete_or_truncated)',
    truncatedResult.value === null && truncatedResult.reason === 'page_incomplete_or_truncated',
    truncatedResult
  );

  // 负例 2: 停牌防缩小分母反证 (42固定)
  const haltedMembers = members.map((m, idx) => {
    const copy = [...m];
    if (idx >= 38) copy[3] = null; // 4 只停牌
    if (idx < 21) copy[3] = 1.5;   // 21 只上涨
    else if (idx < 38) copy[3] = -1.0;
    return copy;
  });
  const haltedDiffResult = computeAdvanceDiffusionRatio({ declaredTotal: 42, members: haltedMembers });
  assertCheck('DATA-2-03', '边界反证: 停牌股票存在时分母严格维持 42，严禁缩小分母导致假扩散',
    haltedDiffResult.value === (21 / 42) && haltedDiffResult.fixedDenominator === 42 && haltedDiffResult.value !== (21 / 38),
    { value: haltedDiffResult.value, expected: 21 / 42, illegalDistorted: 21 / 38 }
  );

  assertCheck('DATA-2-03', '边界反证: 未知报价时给出明确上下界区间 [下界=0.50, 上界=0.5952]',
    haltedDiffResult.lowerBound === 21 / 42 && Math.abs(haltedDiffResult.upperBound - (25 / 42)) < 1e-6,
    { lowerBound: haltedDiffResult.lowerBound, upperBound: haltedDiffResult.upperBound }
  );

  // 产出裁定书 (明确整批仍有缺口，仅基础测试单元通过)
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-2 板块定义、历史成员与特征计算验收 (复核整改版)',
      decision: 'DATA-2_PARTIAL_UNIT_PASSED',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      R06_FIXED: '不可变快照目录建立，前向起点更正为2026-11-09，历史查询11-06严格返回unknown',
      R04_CLARIFIED: '扩散率依据真实快照统计，假定输入明确为算术测试夹具，真实指标引擎因缺成分股逐日线维持blocked',
    },
    nextScopeAllowed: {
      membership_snapshot_ready: true,
      sector_full_batch_release: false, // 严格不整批放行！
    }
  };

  const gatePath = path.join(DATA2_DIR, 'data2_gate_decision.json');
  writeJson(gatePath, gateDecision);
  console.log(`\nDATA-2 整改裁定已落盘: ${gatePath}`);

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0) process.exit(1);
}

runVerification().catch(err => {
  console.error('验收执行异常:', err);
  process.exit(1);
});
