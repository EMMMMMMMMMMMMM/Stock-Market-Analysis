/**
 * 量化行情数据底座 P0-03 来源能力、真实小样本与使用范围核验报告比对器
 * 纯逻辑模块：规范化比对四类行情与成员/公告/公司行为/日历分离、各源配额许可费用、G0准入状态与历史证据哈希
 */

/**
 * 严格比对两个 P0-03 来源能力核验报告的核心稳定字段
 * @param {object} reportA 待核验报告
 * @param {object} reportB 实测重算基准报告
 * @param {object} [baselineAudit] 受保护基线核验结果
 * @returns {{ matched: boolean, diffs: string[] }}
 */
export function compareSourceCapabilitiesReports(reportA, reportB, baselineAudit) {
  const diffs = [];
  if (!reportA || typeof reportA !== 'object' || !reportB || typeof reportB !== 'object') {
    return { matched: false, diffs: ['比对报告为空或无效'] };
  }

  const requiredTopKeys = [
    'meta',
    'categorySeparation',
    'providerPermissions',
    'sourceMatrix',
    'historicalEvidenceDigests',
    'protectedDataAudit',
    'gate',
  ];
  for (const key of requiredTopKeys) {
    if (!(key in reportA)) {
      diffs.push(`报告缺少必要顶层字段: ${key}`);
    }
  }
  if (diffs.length > 0) {
    return { matched: false, diffs };
  }

  // 1. 比对元数据核心契约（排除 checkedAt / generatedAt 等易变时间）
  const metaFields = [
    'purpose',
    'readOnlyInput',
    'monthlyBudgetCny',
    'purchaseAllowed',
    'bulkRetentionReleased',
    'http200EquatedToBulkPermission',
    'syntheticFixtureTreatedAsRealCapability',
  ];
  for (const f of metaFields) {
    if (reportA.meta?.[f] !== reportB.meta?.[f]) {
      diffs.push(`元数据契约 ${f} 不匹配: ${reportA.meta?.[f]} vs ${reportB.meta?.[f]}`);
    }
  }

  // 2. 比对行情与事件类别分离表 (categorySeparation)
  const catsA = Array.isArray(reportA.categorySeparation) ? reportA.categorySeparation : [];
  const catsB = Array.isArray(reportB.categorySeparation) ? reportB.categorySeparation : [];
  if (catsA.length !== catsB.length) {
    diffs.push(`类别分离数量不匹配: ${catsA.length} vs ${catsB.length}`);
  } else {
    const catMapB = new Map(catsB.map((c) => [c.categoryId, c]));
    for (const cA of catsA) {
      const cB = catMapB.get(cA?.categoryId);
      if (!cB) {
        diffs.push(`缺少类别分离项: ${cA?.categoryId}`);
        continue;
      }
      const catCheckKeys = [
        'shape',
        'granularity',
        'timezone',
        'labelSemantics',
        'volumeUnitMapping',
        'amountUnitMapping',
        'paginationSemantics',
        'pointFirstSeenAtStatus',
        'g0CategoryStatus',
      ];
      for (const k of catCheckKeys) {
        if (cA[k] !== cB[k]) {
          diffs.push(`类别 (${cA.categoryId}) 字段 ${k} 不匹配: ${cA[k]} vs ${cB[k]}`);
        }
      }
      if (JSON.stringify(cA.verifiedFields ?? []) !== JSON.stringify(cB.verifiedFields ?? [])) {
        diffs.push(`类别 (${cA.categoryId}) verifiedFields 不匹配`);
      }
    }
  }

  // 3. 比对各供应商配额、许可、费用与 G0 准入状态 (providerPermissions)
  const provsA = Array.isArray(reportA.providerPermissions) ? reportA.providerPermissions : [];
  const provsB = Array.isArray(reportB.providerPermissions) ? reportB.providerPermissions : [];
  if (provsA.length !== provsB.length) {
    diffs.push(`供应商数量不匹配: ${provsA.length} vs ${provsB.length}`);
  } else {
    const provMapB = new Map(provsB.map((p) => [p.provider, p]));
    for (const pA of provsA) {
      const pB = provMapB.get(pA?.provider);
      if (!pB) {
        diffs.push(`缺少供应商许可项: ${pA?.provider}`);
        continue;
      }
      const provKeys = [
        'monthlyCostCny',
        'accountStatus',
        'publishedQuota',
        'automatedBulkCollectionPermission',
        'localMarketDbRetentionPermission',
        'http200Observed',
        'http200MeansBulkPermission',
        'g0AdmissionStatus',
      ];
      for (const k of provKeys) {
        if (JSON.stringify(pA[k]) !== JSON.stringify(pB[k])) {
          diffs.push(`供应商 (${pA.provider}) 字段 ${k} 不匹配: ${JSON.stringify(pA[k])} vs ${JSON.stringify(pB[k])}`);
        }
      }
    }
  }

  // 4. 比对逐源逐类别能力矩阵 (sourceMatrix)
  const matA = Array.isArray(reportA.sourceMatrix) ? reportA.sourceMatrix : [];
  const matB = Array.isArray(reportB.sourceMatrix) ? reportB.sourceMatrix : [];
  if (matA.length !== matB.length) {
    diffs.push(`源能力矩阵条目数不匹配: ${matA.length} vs ${matB.length}`);
  } else {
    const toKey = (m) => `${m?.source}|${m?.kind}`;
    const matMapB = new Map(matB.map((m) => [toKey(m), m]));
    for (const mA of matA) {
      const key = toKey(mA);
      const mB = matMapB.get(key);
      if (!mB) {
        diffs.push(`源能力矩阵缺失条目: ${key}`);
        continue;
      }
      for (const k of ['status', 'g0Admission', 'retentionPermission', 'quota', 'sampleSha256']) {
        if (mA[k] !== mB[k]) {
          diffs.push(`源矩阵 (${key}) 字段 ${k} 不匹配: ${mA[k]} vs ${mB[k]}`);
        }
      }
    }
  }

  // 5. 比对历史只读证据文件哈希摘要 (historicalEvidenceDigests)
  if (JSON.stringify(reportA.historicalEvidenceDigests ?? {}) !== JSON.stringify(reportB.historicalEvidenceDigests ?? {})) {
    diffs.push('历史只读证据文件哈希 historicalEvidenceDigests 不匹配');
  }

  // 6. 比对闸门裁定字段 (gate)
  const gateKeys = [
    'p0_03',
    'g0SourceAdmissionReleased',
    'approvedSourcesForBulkRetention',
    'eligibleBoundedPilotSources',
    'intraday1mExecutionReleased',
    'fullPoolCoverageVerified',
    'intradayRealTimeArrivalVerified',
    'liveTradingAuthorized',
    'noOriginalDataMutation',
  ];
  for (const k of gateKeys) {
    if (JSON.stringify(reportA.gate?.[k]) !== JSON.stringify(reportB.gate?.[k])) {
      diffs.push(`闸门字段 gate.${k} 不匹配: ${JSON.stringify(reportA.gate?.[k])} vs ${JSON.stringify(reportB.gate?.[k])}`);
    }
  }

  if (baselineAudit && baselineAudit.noOriginalDataMutation !== true) {
    diffs.push(`受保护数据发生篡改: discrepancies=${baselineAudit.discrepancies?.length || 0}`);
  }

  return {
    matched: diffs.length === 0,
    diffs,
  };
}
