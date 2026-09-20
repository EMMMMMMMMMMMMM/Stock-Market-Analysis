/**
 * 轻量量化 + AI 分析闭环 v2.2 - Stage 生命周期判定状态机
 * 依据 11_上层_Quant指标公式与判定规则.md §6
 * 严格基于量化条件判定，输出状态理由链，盘中兼容基线降级
 */

import type { MarketSession, QuantStage, QuantStageResult } from './types';

export interface StageDecisionInput {
  session: MarketSession;
  volumeRatio: number | null;
  volumeRatioSource: 'baseline' | 'linear_fallback' | 'close';
  elapsedMinutes?: number; // 盘中已开盘分钟数

  rs5d: number | null;
  rs5dPrev?: number | null;
  rs5dTwoDaysAgo?: number | null;

  rankPercentile: number | null;
  rankChange?: number | null;

  upRatio: number | null;
  upRatioChange?: number | null;

  newHigh20dRatio?: number | null;
  return5d?: number | null;

  hasLeader?: boolean;
  hasCenter?: boolean;
  diffusionStatus?: 'expanding' | 'broad' | 'narrow' | 'decaying';
  leaderBroken?: boolean;
}

export const STAGE_LABELS: Record<QuantStage, string> = {
  starting: '启动期',
  strengthening: '强化期',
  accelerating: '加速期',
  climax: '高潮期',
  weakening: '分化弱化期',
  retreating: '退潮期',
  range: '震荡整理',
  unknown: '未定型',
};

/**
 * 判定当前量化阶段及依据
 */
export function determineQuantStage(input: StageDecisionInput): QuantStageResult {
  const {
    session,
    volumeRatio = 1.0,
    volumeRatioSource,
    elapsedMinutes = 240,
    rs5d,
    rs5dPrev,
    rs5dTwoDaysAgo,
    rankPercentile,
    rankChange = 0,
    upRatio,
    upRatioChange = 0,
    newHigh20dRatio = 0,
    return5d = 0,
    hasLeader = false,
    hasCenter = false,
    diffusionStatus = 'narrow',
    leaderBroken = false,
  } = input;

  // 前30分钟且使用线性fallback时，禁止单凭量比升级
  const isEarlyLinearFallback =
    session === 'intraday' &&
    volumeRatioSource === 'linear_fallback' &&
    elapsedMinutes <= 30;

  const effectiveVr = (isEarlyLinearFallback && (volumeRatio ?? 0) > 1.05) ? 1.0 : (volumeRatio ?? 1.0);

  // 1. 退潮期判定 (retreating：至少 3 项)
  let retreatingHits = 0;
  const retreatingReasons: string[] = [];
  if (rs5d !== null && rs5d < 0) {
    retreatingHits++;
    retreatingReasons.push(`5日超额收益转负 (${rs5d}pp)`);
  }
  if (leaderBroken) {
    retreatingHits++;
    retreatingReasons.push('板块领涨核心破位下跌');
  }
  if (upRatio !== null && upRatio < 40) {
    retreatingHits++;
    retreatingReasons.push(`上涨家数占比过低 (${upRatio.toFixed(1)}% < 40%)`);
  }
  if (rankPercentile !== null && rankPercentile > 50) {
    retreatingHits++;
    retreatingReasons.push(`板块排名后移至中后分位 (${rankPercentile.toFixed(1)}%)`);
  }
  if (!hasLeader && !hasCenter && rs5dPrev != null && rs5d !== null && rs5d < rs5dPrev) {
    retreatingHits++;
    retreatingReasons.push('核心与跟风个股同步走弱');
  }
  if (retreatingHits >= 3) {
    return {
      stage: 'retreating',
      stageLabel: STAGE_LABELS.retreating,
      reasons: retreatingReasons,
      session,
      volumeRatioSource,
    };
  }

  // 2. 高潮期判定 (climax：至少 3 项)
  let climaxHits = 0;
  const climaxReasons: string[] = [];
  if (upRatio !== null && upRatio >= 85) {
    climaxHits++;
    climaxReasons.push(`上涨家数占比极高 (${upRatio.toFixed(1)}% >= 85%)`);
  }
  if (effectiveVr >= 1.60) {
    climaxHits++;
    climaxReasons.push(`量比异常放大 (${effectiveVr.toFixed(2)} >= 1.60)`);
  }
  if ((return5d ?? 0) >= 10.0) {
    climaxHits++;
    climaxReasons.push(`5日累计涨幅进入高位兑现区 (+${return5d?.toFixed(1)}%)`);
  }
  if ((newHigh20dRatio ?? 0) >= 35) {
    climaxHits++;
    climaxReasons.push(`大面积成分股创20日新高 (${newHigh20dRatio?.toFixed(1)}%)`);
  }
  if (climaxHits >= 3) {
    return {
      stage: 'climax',
      stageLabel: STAGE_LABELS.climax,
      reasons: climaxReasons,
      session,
      volumeRatioSource,
    };
  }

  // 3. 加速期判定 (accelerating：至少 4 项)
  let acceleratingHits = 0;
  const acceleratingReasons: string[] = [];
  if (
    rs5d !== null &&
    rs5dPrev !== null &&
    rs5dTwoDaysAgo !== null &&
    rs5d !== undefined &&
    rs5dPrev !== undefined &&
    rs5dTwoDaysAgo !== undefined &&
    rs5d > rs5dPrev &&
    rs5dPrev > rs5dTwoDaysAgo
  ) {
    acceleratingHits++;
    acceleratingReasons.push('5日超额收益连续2日上升');
  }
  if (rankPercentile !== null && rankPercentile <= 10) {
    acceleratingHits++;
    acceleratingReasons.push(`板块排名前 10% (${rankPercentile.toFixed(1)}%)`);
  }
  if (effectiveVr >= 1.30) {
    acceleratingHits++;
    acceleratingReasons.push(`量能放大超 1.3 倍 (${effectiveVr.toFixed(2)})`);
  }
  if ((newHigh20dRatio ?? 0) >= 20) {
    acceleratingHits++;
    acceleratingReasons.push(`创20日新高比例提升 (${newHigh20dRatio?.toFixed(1)}%)`);
  }
  if (diffusionStatus === 'expanding' || diffusionStatus === 'broad') {
    acceleratingHits++;
    acceleratingReasons.push('板块内涨势全面扩散');
  }
  if (acceleratingHits >= 4) {
    return {
      stage: 'accelerating',
      stageLabel: STAGE_LABELS.accelerating,
      reasons: acceleratingReasons,
      session,
      volumeRatioSource,
    };
  }

  // 4. 强化期判定 (strengthening：至少 4 项)
  let strengtheningHits = 0;
  const strengtheningReasons: string[] = [];
  if (rs5d !== null && rs5d > 0) {
    strengtheningHits++;
    strengtheningReasons.push(`5日超额收益维持正值 (+${rs5d}pp)`);
  }
  if (rankPercentile !== null && rankPercentile <= 20) {
    strengtheningHits++;
    strengtheningReasons.push(`板块位列前 20% (${rankPercentile.toFixed(1)}%)`);
  }
  if (effectiveVr >= 1.05) {
    strengtheningHits++;
    strengtheningReasons.push(`成交量能温和放大 (${effectiveVr.toFixed(2)} >= 1.05)`);
  }
  if (upRatio !== null && upRatio >= 55) {
    strengtheningHits++;
    strengtheningReasons.push(`上涨家数超过半数 (${upRatio.toFixed(1)}% >= 55%)`);
  }
  if (hasLeader && hasCenter) {
    strengtheningHits++;
    strengtheningReasons.push('龙头与中军身位结构齐备');
  }
  if (strengtheningHits >= 4) {
    return {
      stage: 'strengthening',
      stageLabel: STAGE_LABELS.strengthening,
      reasons: strengtheningReasons,
      session,
      volumeRatioSource,
    };
  }

  // 5. 启动期判定 (starting：至少 3 项)
  let startingHits = 0;
  const startingReasons: string[] = [];
  if (rs5d !== null && rs5d > 0 && (rs5dPrev == null || rs5dPrev <= 0)) {
    startingHits++;
    startingReasons.push('5日超额收益从 <=0 转为 >0');
  }
  if ((rankChange ?? 0) >= 5 || (rankPercentile !== null && rankPercentile <= 30)) {
    startingHits++;
    startingReasons.push('板块排名显著提升或跃升前位');
  }
  if (effectiveVr >= 1.05) {
    startingHits++;
    startingReasons.push(`量比开始放量突破 (${effectiveVr.toFixed(2)} >= 1.05)`);
  }
  if ((upRatioChange ?? 0) >= 10 || (upRatio !== null && upRatio >= 60)) {
    startingHits++;
    startingReasons.push('上涨家数比例单日显著跳升');
  }
  if (hasLeader) {
    startingHits++;
    startingReasons.push('出现领涨核心标杆个股');
  }
  if (startingHits >= 3) {
    return {
      stage: 'starting',
      stageLabel: STAGE_LABELS.starting,
      reasons: startingReasons,
      session,
      volumeRatioSource,
    };
  }

  // 6. 弱化/分化期判定 (weakening：至少 3 项)
  let weakeningHits = 0;
  const weakeningReasons: string[] = [];
  if (rs5d !== null && rs5dPrev != null && rs5d < rs5dPrev) {
    weakeningHits++;
    weakeningReasons.push('5日超额收益开始调头回落');
  }
  if (rankChange != null && rankChange < 0) {
    weakeningHits++;
    weakeningReasons.push('板块排名连续下滑');
  }
  if (upRatioChange != null && upRatioChange <= -10) {
    weakeningHits++;
    weakeningReasons.push('上涨家数比例单日回落超过10pp');
  }
  if (effectiveVr < 0.95) {
    weakeningHits++;
    weakeningReasons.push('量能萎缩无法持续支持上攻');
  }
  if (weakeningHits >= 3) {
    return {
      stage: 'weakening',
      stageLabel: STAGE_LABELS.weakening,
      reasons: weakeningReasons,
      session,
      volumeRatioSource,
    };
  }

  // 7. 默认震荡或未定型
  if (upRatio !== null && upRatio >= 45 && upRatio <= 55) {
    return {
      stage: 'range',
      stageLabel: STAGE_LABELS.range,
      reasons: ['涨跌家数均衡，处于区间震荡整理阶段'],
      session,
      volumeRatioSource,
    };
  }

  return {
    stage: 'unknown',
    stageLabel: STAGE_LABELS.unknown,
    reasons: ['指标未达到典型生命周期阈值，当前处于过渡或观察形态'],
    session,
    volumeRatioSource,
  };
}
