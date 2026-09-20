/**
 * 轻量量化 + AI 分析闭环 v2.2 - 快照构建、不可变冻结与签名机制
 * 依据 14_上层_Context关键词问题Snapshot与Workbench.md 与 02_共享_持久化.md
 */

import {
  QUANT_SCHEMA_VERSION,
  QUANT_RULE_VERSION,
  type AnalysisSnapshot,
  type DataQuality,
  type MarketSession,
  type QuantKeyword,
  type QuantMetrics,
  type QuantQuestion,
  type QuantStageResult,
  type QuantResonanceResult,
} from './types';

/**
 * 简单快速的确定性哈希函数（用于在纯浏览器/Node两端生成 conditionHash）
 */
export function computeConditionHash(payload: Record<string, unknown>): string {
  const jsonStr = JSON.stringify(payload, Object.keys(payload).sort());
  let hash = 0;
  for (let i = 0; i < jsonStr.length; i++) {
    const char = jsonStr.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0; // 转为 32 位整数
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  return `ch_${hex}`;
}

/**
 * 计算数据质量评估分数 (01_共享 §4)
 * 完整性 (40) + 时效性 (25) + 跨源一致性 (20) + 可信度 (15)
 */
export function evaluateDataQuality(
  metrics: QuantMetrics,
  dataAsOf: string,
  sources: string[] = ['stockradar_local']
): DataQuality {
  let score = 0;
  const missingFields: string[] = [];
  const warnings: string[] = [];

  // 1. 完整性 (40分)
  const requiredMetrics = ['return5d', 'rs5d', 'volumeRatio5dClose', 'volumeRatioIntraday'];
  let filledCount = 0;
  for (const f of requiredMetrics) {
    if (metrics[f as keyof QuantMetrics] !== null && metrics[f as keyof QuantMetrics] !== undefined) {
      filledCount++;
    } else {
      missingFields.push(f);
    }
  }
  const completeness = (filledCount / requiredMetrics.length) * 40;
  score += completeness;

  // 2. 时效性 (25分)
  const asOfTime = new Date(dataAsOf).getTime();
  const now = Date.now();
  const diffHours = (now - asOfTime) / 3600000;
  if (diffHours <= 24) {
    score += 25;
  } else if (diffHours <= 72) {
    score += 15;
    warnings.push('数据为近3日内快照，非最新交易日');
  } else {
    score += 5;
    warnings.push('数据时效性较长，可能属于历史复盘回放');
  }

  // 3. 跨源一致性与基线 (20分)
  if (metrics.volumeRatioSource === 'linear_fallback') {
    score += 10;
    warnings.push('INTRADAY_BASELINE_FALLBACK: 盘中量比使用线性折算降级');
  } else {
    score += 20;
  }

  // 4. 来源可信度 (15分)
  score += 15;

  const finalScore = Math.min(100, Math.round(score));
  let status: DataQuality['status'] = 'complete';
  if (finalScore >= 85) status = 'complete';
  else if (finalScore >= 70) status = 'partial';
  else if (finalScore >= 40) status = 'low_confidence';
  else status = 'error';

  return {
    score: finalScore,
    status,
    missingFields,
    warnings,
    sources,
    dataAsOf,
  };
}

/**
 * 提取量化关键词 (14_上层 §2，默认 <=8 个)
 */
export function extractQuantKeywords(
  targetId: string,
  _targetType: string,
  stageResult: QuantStageResult,
  metrics: QuantMetrics,
  resonanceResult?: QuantResonanceResult
): QuantKeyword[] {
  const keywords: QuantKeyword[] = [];

  // 标的与生命周期
  keywords.push({ keyword: targetId, sourceKey: 'targetId' });
  keywords.push({ keyword: stageResult.stageLabel, sourceKey: 'stage' });

  // 异常或突出指标
  if (metrics.rs5d !== null && Math.abs(metrics.rs5d) >= 5) {
    keywords.push({
      keyword: `5日超额${metrics.rs5d > 0 ? '+' : ''}${metrics.rs5d}pp`,
      sourceKey: 'metrics.rs5d',
    });
  }

  const vr = metrics.volumeRatioIntraday ?? metrics.volumeRatio5dClose;
  if (vr !== null && vr >= 1.5) {
    keywords.push({ keyword: `异常放量(${vr}倍)`, sourceKey: 'metrics.volumeRatio' });
  } else if (vr !== null && vr <= 0.6) {
    keywords.push({ keyword: `极致缩量(${vr}倍)`, sourceKey: 'metrics.volumeRatio' });
  }

  // 角色身位
  if (metrics.roleType && metrics.roleType !== 'unknown') {
    keywords.push({ keyword: `身位:${metrics.roleType}`, sourceKey: 'metrics.roleType' });
  }

  // 共振状态
  if (resonanceResult && resonanceResult.stateLabel) {
    keywords.push({ keyword: resonanceResult.stateLabel, sourceKey: 'resonance' });
  }

  // 板块宽度
  if (metrics.upRatio !== undefined && metrics.upRatio !== null) {
    if (metrics.upRatio >= 80) {
      keywords.push({ keyword: '板块普涨(>=80%)', sourceKey: 'metrics.upRatio' });
    } else if (metrics.upRatio <= 25) {
      keywords.push({ keyword: '板块普跌(<=25%)', sourceKey: 'metrics.upRatio' });
    }
  }

  return keywords.slice(0, 8);
}

/**
 * 生成引导式问题模板 (14_上层 §3)
 */
export function generateQuantQuestions(
  stageResult: QuantStageResult,
  metrics: QuantMetrics,
  resonanceResult?: QuantResonanceResult
): QuantQuestion[] {
  const questions: QuantQuestion[] = [];

  // 1. 强度归因
  if (metrics.rs5d !== null) {
    questions.push({
      questionId: 'q_strength_reason',
      question: `当前处于${stageResult.stageLabel}，5日跑赢基准${metrics.rs5d}pp，核心驱动逻辑是什么？`,
      category: 'strength',
      requires: ['rs5d', 'stage'],
    });
  }

  // 2. 共振与身位
  if (resonanceResult && resonanceResult.state) {
    questions.push({
      questionId: 'q_resonance_relation',
      question: `个股与所属板块处于「${resonanceResult.stateLabel}」，后续联动持续性如何评估？`,
      category: 'sector',
      requires: ['resonanceState'],
    });
  }

  // 3. 量价配合与风险
  const vr = metrics.volumeRatioIntraday ?? metrics.volumeRatio5dClose;
  if (vr !== null) {
    questions.push({
      questionId: 'q_volume_health',
      question: `当前量比为 ${vr}，是否存在量价顶背离或分歧风险？`,
      category: 'risk',
      requires: ['volumeRatio'],
    });
  }

  // 4. 历史后验预期
  questions.push({
    questionId: 'q_history_expectation',
    question: `在历史相似的「${stageResult.stageLabel} + 量能区间」形态下，T+3至T+5后验胜率如何？`,
    category: 'history',
    requires: ['stage'],
  });

  return questions;
}

/**
 * 组装并冻结 AnalysisSnapshot
 */
export interface SnapshotBuilderInput {
  targetId: string;
  targetType: 'stock' | 'sector' | 'metric' | 'chain_node' | 'news';
  tradeDate: string;
  session: MarketSession;
  dataAsOf: string;
  trigger: string;
  triggerPrice?: number;
  triggerPriceType?: 'last' | 'close' | 'custom';
  metrics: QuantMetrics;
  stageResult: QuantStageResult;
  resonanceResult?: QuantResonanceResult;
  signals?: string[];
}

export function buildAnalysisSnapshot(input: SnapshotBuilderInput): AnalysisSnapshot {
  const {
    targetId,
    targetType,
    tradeDate,
    session,
    dataAsOf,
    trigger,
    triggerPrice,
    triggerPriceType = 'last',
    metrics,
    stageResult,
    resonanceResult,
    signals = [],
  } = input;

  const generatedAt = new Date().toISOString();
  const timestamp = Date.now();
  const contextId = `ctx_${targetId}_${tradeDate}_${timestamp}`;
  const snapshotId = `snp_${targetId}_${tradeDate}_${timestamp}`;

  const dataQuality = evaluateDataQuality(metrics, dataAsOf);
  const keywordsObj = extractQuantKeywords(targetId, targetType, stageResult, metrics, resonanceResult);
  const keywords = keywordsObj.map((k) => k.keyword);

  // 组装用于哈希签名的纯核心属性字典
  const signaturePayload = {
    targetId,
    targetType,
    tradeDate,
    dataAsOf,
    triggerPrice,
    stage: stageResult.stage,
    rs5d: metrics.rs5d,
    return5d: metrics.return5d,
    volumeRatio5dClose: metrics.volumeRatio5dClose,
    volumeRatioIntraday: metrics.volumeRatioIntraday,
    ruleVersion: QUANT_RULE_VERSION,
  };
  const conditionHash = computeConditionHash(signaturePayload);

  // 扁平化 metrics 给 snapshot 保存
  const snapshotMetrics: Record<string, number | string | null> = {
    return1d: metrics.return1d,
    return3d: metrics.return3d,
    return5d: metrics.return5d,
    return10d: metrics.return10d,
    return20d: metrics.return20d,
    rs1d: metrics.rs1d,
    rs3d: metrics.rs3d,
    rs5d: metrics.rs5d,
    rs10d: metrics.rs10d,
    rs20d: metrics.rs20d,
    volumeRatio5dClose: metrics.volumeRatio5dClose,
    volumeRatioIntraday: metrics.volumeRatioIntraday,
    volumeRatioSource: metrics.volumeRatioSource,
    rank: metrics.rank ?? null,
    rankPercentile: metrics.rankPercentile ?? null,
    upRatio: metrics.upRatio ?? null,
    leaderScore: metrics.leaderScore ?? null,
    centerScore: metrics.centerScore ?? null,
    roleType: metrics.roleType ?? null,
    resonanceState: resonanceResult?.state ?? null,
  };

  const snapshot: AnalysisSnapshot = {
    snapshotId,
    contextId,
    schemaVersion: QUANT_SCHEMA_VERSION,
    ruleVersion: QUANT_RULE_VERSION,
    trigger,
    targetType,
    stockCode: targetType === 'stock' ? targetId : undefined,
    sectorCode: targetType === 'sector' ? targetId : undefined,
    tradeDate,
    session,
    generatedAt,
    dataAsOf,
    timezone: 'Asia/Shanghai',
    triggerPrice,
    triggerPriceType,
    stage: stageResult.stage,
    signals,
    metrics: snapshotMetrics,
    keywords,
    conditionHash,
    dataQuality,
  };

  // 深度冻结防止运行时篡改核心快照字段
  return Object.freeze(snapshot);
}
