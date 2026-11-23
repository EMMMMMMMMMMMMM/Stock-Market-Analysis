/**
 * P4/P5 等投入择时对照全条件匹配审计与订单复算核对模块
 *
 * 冻结判定维度与容差（严禁为通过匹配而事后放宽）：
 * 1. 首笔基数一致（primaryPositionsCountDiff === 0）
 * 2. 实际加仓率一致（actualAddRateDiffPp <= 0.00）
 * 3. 已平仓第二批次数量一致（t2CountDiff === 0）
 * 4. 第二批次持仓日一致（t2HeldDaysDiff === 0）
 * 5. 第二批次累计资金金额一致（t2InvestedCapitalDiffYuan <= 0.01 元）
 * 6. 逐日第二批次资金占用路径一致（dailyCapitalMaxDiffYuan <= 0.01 元）
 */

export const FROZEN_EQUAL_EXPOSURE_TOLERANCES = Object.freeze({
  primaryPositionsCountDiff: 0,
  actualAddRateDiffPp: 0.0,
  t2CountDiff: 0,
  t2HeldDaysDiff: 0,
  t2InvestedCapitalDiffYuan: 0.01,
  dailyCapitalMaxDiffYuan: 0.01,
});

/**
 * 计算已平仓第二批次（trancheId === 2）在每个交易日的资金占用序列
 */
export function computeDailyTranche2CapitalSeries(closedOrders = [], calendar = []) {
  const dailyMap = new Map();
  for (const d of calendar) dailyMap.set(d, 0);

  const t2Orders = closedOrders.filter(o => Number(o.trancheId ?? o.tranche_id) === 2);
  for (const o of t2Orders) {
    const entryDate = o.entryDate || o.entry_date;
    const exitDate = o.exitDate || o.exit_date;
    const cap = Number(o.investedCapital ?? o.invested_capital ?? 0);
    for (const d of calendar) {
      if (d >= entryDate && d <= exitDate) {
        dailyMap.set(d, Number((dailyMap.get(d) + cap).toFixed(2)));
      }
    }
  }
  return dailyMap;
}

/**
 * 从已通过账目校验的订单明细按账户与批次重建等投入审计输入
 */
export function buildTimingAuditInputFromOrders(
  orderRows = [],
  tiers = ['TIER_30K', 'TIER_30K_EXEMPT5', 'TIER_300K'],
  variants = ['PYRAMID_RIGHT', 'TIMING_CONTROL']
) {
  const results = [];
  for (const variantId of variants) {
    for (const tierId of tiers) {
      const matched = orderRows.filter(o =>
        String(o.variant_id ?? o.variantId) === variantId &&
        String(o.tier_id ?? o.tierId) === tierId
      );
      const primaryOrders = matched.filter(o => Number(o.tranche_id ?? o.trancheId) === 1);
      const secondaryOrders = matched.filter(o => Number(o.tranche_id ?? o.trancheId) === 2);
      const primaryPositionsCount = primaryOrders.length;
      const t2Count = secondaryOrders.length;
      const t2HeldDays = secondaryOrders.reduce((sum, o) => sum + Number(o.held_days ?? o.heldDays ?? 0), 0);
      const t2InvestedCapital = Number(
        secondaryOrders.reduce((sum, o) => sum + Number(o.invested_capital ?? o.investedCapital ?? 0), 0).toFixed(2)
      );
      const actualAddRate = primaryPositionsCount > 0
        ? Number((t2Count / primaryPositionsCount * 100).toFixed(2))
        : 0;

      results.push({
        variantId,
        tierId,
        primaryPositionsCount,
        actualAddRate,
        t2Count,
        t2HeldDays,
        t2InvestedCapital,
        closedOrders: matched.map(o => ({
          trancheId: Number(o.tranche_id ?? o.trancheId),
          entryDate: String(o.entry_date ?? o.entryDate),
          exitDate: String(o.exit_date ?? o.exitDate),
          investedCapital: Number(o.invested_capital ?? o.investedCapital),
        })),
      });
    }
  }
  return results;
}

/**
 * 单资金档等投入全条件匹配审计
 */
export function auditEqualExposureMatching(rightRes, timingRes, calendar = [], tolerances = FROZEN_EQUAL_EXPOSURE_TOLERANCES) {
  const rPrimary = Number(rightRes.primaryPositionsCount ?? 0);
  const tPrimary = Number(timingRes.primaryPositionsCount ?? 0);
  const rAddRate = Number(rightRes.actualAddRate ?? 0);
  const tAddRate = Number(timingRes.actualAddRate ?? 0);
  const rT2Count = Number(rightRes.t2Count ?? 0);
  const tT2Count = Number(timingRes.t2Count ?? 0);
  const rT2Days = Number(rightRes.t2HeldDays ?? 0);
  const tT2Days = Number(timingRes.t2HeldDays ?? 0);
  const rT2Cap = Number(rightRes.t2InvestedCapital ?? 0);
  const tT2Cap = Number(timingRes.t2InvestedCapital ?? 0);

  const rightDaily = rightRes.dailyT2CapitalMap || computeDailyTranche2CapitalSeries(rightRes.closedOrders || [], calendar);
  const timingDaily = timingRes.dailyT2CapitalMap || computeDailyTranche2CapitalSeries(timingRes.closedOrders || [], calendar);

  const allDates = calendar.length > 0
    ? calendar
    : [...new Set([...rightDaily.keys(), ...timingDaily.keys()])].sort();

  let maxDailyCapitalDiffYuan = 0;
  let mismatchedDaysCount = 0;
  let rightDailyCapitalSum = 0;
  let timingDailyCapitalSum = 0;

  for (const d of allDates) {
    const rv = Number(rightDaily.get(d) || 0);
    const tv = Number(timingDaily.get(d) || 0);
    rightDailyCapitalSum += rv;
    timingDailyCapitalSum += tv;
    const diff = Math.abs(rv - tv);
    if (diff > maxDailyCapitalDiffYuan) maxDailyCapitalDiffYuan = diff;
    if (diff > tolerances.dailyCapitalMaxDiffYuan) mismatchedDaysCount++;
  }

  const checks = {
    primaryPositionsCountMatch: Math.abs(rPrimary - tPrimary) <= tolerances.primaryPositionsCountDiff,
    actualAddRateMatch: Math.abs(rAddRate - tAddRate) <= tolerances.actualAddRateDiffPp,
    t2CountMatch: Math.abs(rT2Count - tT2Count) <= tolerances.t2CountDiff,
    t2HeldDaysMatch: Math.abs(rT2Days - tT2Days) <= tolerances.t2HeldDaysDiff,
    t2InvestedCapitalMatch: Math.abs(rT2Cap - tT2Cap) <= tolerances.t2InvestedCapitalDiffYuan,
    dailyCapitalSeriesMatch: maxDailyCapitalDiffYuan <= tolerances.dailyCapitalMaxDiffYuan && mismatchedDaysCount === 0,
  };

  const failedCriteria = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
  const matched = failedCriteria.length === 0;

  return {
    matched,
    verdict: matched ? '通过' : '待验',
    frozenTolerances: { ...tolerances },
    checks,
    failedCriteria,
    pyramidRight: {
      primaryPositionsCount: rPrimary,
      addRatePct: rAddRate,
      t2Count: rT2Count,
      t2HeldDays: rT2Days,
      t2InvestedCapital: Number(rT2Cap.toFixed(2)),
      dailyCapitalDayYuanSum: Number(rightDailyCapitalSum.toFixed(2)),
    },
    timingControl: {
      primaryPositionsCount: tPrimary,
      addRatePct: tAddRate,
      t2Count: tT2Count,
      t2HeldDays: tT2Days,
      t2InvestedCapital: Number(tT2Cap.toFixed(2)),
      dailyCapitalDayYuanSum: Number(timingDailyCapitalSum.toFixed(2)),
    },
    difference: {
      primaryPositionsCountDiff: rPrimary - tPrimary,
      addRateDiffPp: Number((rAddRate - tAddRate).toFixed(2)),
      t2CountDiff: rT2Count - tT2Count,
      t2HeldDaysDiff: rT2Days - tT2Days,
      t2CapitalDiffYuan: Number((rT2Cap - tT2Cap).toFixed(2)),
      maxDailyCapitalDiffYuan: Number(maxDailyCapitalDiffYuan.toFixed(2)),
      mismatchedDaysCount,
    },
  };
}

/**
 * 全资金档等投入汇总审计（全档位均通过方可视为整体匹配通过）
 */
export function auditAllTiersEqualExposure(allResults, tiers, calendar = [], tolerances = FROZEN_EQUAL_EXPOSURE_TOLERANCES) {
  const byTier = {};
  for (const t of tiers) {
    const rRow = allResults.find(r => r.variantId === 'PYRAMID_RIGHT' && r.tierId === t);
    const tcRow = allResults.find(r => r.variantId === 'TIMING_CONTROL' && r.tierId === t);
    byTier[t] = auditEqualExposureMatching(rRow, tcRow, calendar, tolerances);
  }
  const allMatched = tiers.every(t => byTier[t].matched);
  const ref300 = byTier.TIER_300K || byTier[tiers[tiers.length - 1]];

  return {
    matched: allMatched,
    verdict: allMatched ? '通过' : '待验',
    frozenTolerances: { ...tolerances },
    failedCriteria: ref300.failedCriteria,
    pyramidRight: ref300.pyramidRight,
    timingControl: ref300.timingControl,
    difference: ref300.difference,
    byTier,
    note: allMatched
      ? '全部资金档实际加仓率、二批次数量、批次持仓日、资金金额及逐日资金占用均严格匹配'
      : `等投入核对未通过（失败维度: ${ref300.failedCriteria.join(', ')}），差异已如实登记，择时增量收益保持待验`,
  };
}

function assertExactNumber(label, actual, expected, eps = 0.005) {
  const aNum = Number(actual);
  const eNum = Number(expected);
  if (!Number.isFinite(aNum) || Math.abs(aNum - eNum) > eps) {
    throw new Error(`[P5 校验阻断] timing_control_audit.json ${label} 与订单复算不一致 (文件 ${actual} vs 复算 ${expected})`);
  }
}

function assertStringArrayEqual(label, actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
    throw new Error(`[P5 校验阻断] timing_control_audit.json ${label} 与订单复算不一致 (文件 ${JSON.stringify(actual)} vs 复算 ${JSON.stringify(expected)})`);
  }
}

function assertObjectNumbersEqual(prefix, actualObj, expectedObj) {
  if (!actualObj || typeof actualObj !== 'object') {
    throw new Error(`[P5 校验阻断] timing_control_audit.json 缺少 ${prefix}`);
  }
  for (const [k, expVal] of Object.entries(expectedObj)) {
    assertExactNumber(`${prefix}.${k}`, actualObj[k], expVal);
  }
}

/**
 * 逐项核对持久化 timing_control_audit.json 与订单复算审计结果，任何不一致均在发布前阻断
 */
export function verifyPersistedTimingAudit(persisted, recomputed, tiers = ['TIER_30K', 'TIER_30K_EXEMPT5', 'TIER_300K']) {
  if (!persisted || typeof persisted !== 'object') {
    throw new Error('[P5 校验阻断] checks/timing_control_audit.json 损坏或非 JSON 对象');
  }
  if (persisted.matched !== recomputed.matched) {
    throw new Error(`[P5 校验阻断] timing_control_audit.json 整体 matched 与订单复算不一致 (文件 ${persisted.matched} vs 复算 ${recomputed.matched})`);
  }
  if (persisted.verdict !== recomputed.verdict) {
    throw new Error(`[P5 校验阻断] timing_control_audit.json 整体 verdict 与订单复算不一致 (文件 ${persisted.verdict} vs 复算 ${recomputed.verdict})`);
  }
  assertObjectNumbersEqual('frozenTolerances', persisted.frozenTolerances, recomputed.frozenTolerances);
  assertStringArrayEqual('failedCriteria', persisted.failedCriteria, recomputed.failedCriteria);
  assertObjectNumbersEqual('pyramidRight', persisted.pyramidRight, recomputed.pyramidRight);
  assertObjectNumbersEqual('timingControl', persisted.timingControl, recomputed.timingControl);
  assertObjectNumbersEqual('difference', persisted.difference, recomputed.difference);

  if (!persisted.byTier || typeof persisted.byTier !== 'object') {
    throw new Error('[P5 校验阻断] timing_control_audit.json 缺少 byTier 分档审计明细');
  }
  const persistedTierKeys = Object.keys(persisted.byTier).sort();
  const expectedTierKeys = [...tiers].sort();
  assertStringArrayEqual('byTier.keys', persistedTierKeys, expectedTierKeys);

  for (const t of tiers) {
    const pTier = persisted.byTier[t];
    const rTier = recomputed.byTier[t];
    if (!pTier || typeof pTier !== 'object') {
      throw new Error(`[P5 校验阻断] timing_control_audit.json 缺少分档 ${t}`);
    }
    if (pTier.matched !== rTier.matched) {
      throw new Error(`[P5 校验阻断] timing_control_audit.json byTier.${t}.matched 与订单复算不一致 (文件 ${pTier.matched} vs 复算 ${rTier.matched})`);
    }
    if (pTier.verdict !== rTier.verdict) {
      throw new Error(`[P5 校验阻断] timing_control_audit.json byTier.${t}.verdict 与订单复算不一致 (文件 ${pTier.verdict} vs 复算 ${rTier.verdict})`);
    }
    assertObjectNumbersEqual(`byTier.${t}.frozenTolerances`, pTier.frozenTolerances, rTier.frozenTolerances);
    if (!pTier.checks || typeof pTier.checks !== 'object') {
      throw new Error(`[P5 校验阻断] timing_control_audit.json 缺少 byTier.${t}.checks`);
    }
    for (const [ck, expBool] of Object.entries(rTier.checks)) {
      if (pTier.checks[ck] !== expBool) {
        throw new Error(`[P5 校验阻断] timing_control_audit.json byTier.${t}.checks.${ck} 与订单复算不一致 (文件 ${pTier.checks[ck]} vs 复算 ${expBool})`);
      }
    }
    assertStringArrayEqual(`byTier.${t}.failedCriteria`, pTier.failedCriteria, rTier.failedCriteria);
    assertObjectNumbersEqual(`byTier.${t}.pyramidRight`, pTier.pyramidRight, rTier.pyramidRight);
    assertObjectNumbersEqual(`byTier.${t}.timingControl`, pTier.timingControl, rTier.timingControl);
    assertObjectNumbersEqual(`byTier.${t}.difference`, pTier.difference, rTier.difference);
  }

  return true;
}
