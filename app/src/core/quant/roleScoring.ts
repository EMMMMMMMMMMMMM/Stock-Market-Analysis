/**
 * 轻量量化 + AI 分析闭环 v2.2 - 身位打分评估与缺项标明引擎
 * 依据 docs/已实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 纯量化逻辑计算，无 DOM / UI 副作用，严禁填入固定数字伪造评分
 */

import { type RoleScoringInput } from './metrics';

export interface EvaluatedRoleScoreResult {
  leaderScore: number | null;
  centerScore: number | null;
  suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown';
  missingFields: string[];
  isComputable: boolean;
}

export type NullableRoleScoringInput = {
  [K in keyof RoleScoringInput]?: RoleScoringInput[K] | null;
};

/**
 * 判断标的代码是否属于场内 ETF 指数基金
 */
export function isEtfCode(code: string): boolean {
  const clean = code.replace(/^(sh|sz|bj)/i, '');
  return /^(159|51|56|58|16|18)/.test(clean);
}

/**
 * 严谨身位评分评估函数：
 * 解耦领涨龙头分与中军核心分：
 * 1. 领涨分（Leader）：缺少跨日横截面历史排名时序（rankStability）等字段时置为 null，并详细列明缺项；
 * 2. 中军分（Center）：所需 5 项关键量化指标（市值分位、成交额贡献、均线多头稳定度、板块同步率、10日走势持续性）齐全时独立计算展示；
 * 3. 双方均缺时才判为不可计算。
 */
export function evaluateStockRoleScores(
  input: NullableRoleScoringInput
): EvaluatedRoleScoreResult {
  const missingFields: string[] = [];

  // --- 领涨龙头 (Leader) 依赖项校验 ---
  const leaderMissing: string[] = [];
  if (typeof input.vsSectorRs5d !== 'number') leaderMissing.push('所属板块5日超额收益');
  if (typeof input.turnoverContributionPct !== 'number') leaderMissing.push('全板块成交额占比');
  if (typeof input.rankStability !== 'number') leaderMissing.push('跨日横截面历史排名时序序列');
  if (typeof input.continuity10d !== 'number') leaderMissing.push('10日持续性得分');
  if (typeof input.isNewHigh20d !== 'boolean') leaderMissing.push('创20日新高标记');
  if (typeof input.isLimitUp !== 'boolean') leaderMissing.push('涨停连板标记');

  let leaderScore: number | null = null;
  if (leaderMissing.length === 0) {
    const rsScore = Math.min(100, Math.max(0, (input.vsSectorRs5d! + 5) * 10));
    const amountScore = Math.min(100, input.turnoverContributionPct! * 5);
    const newHighScore = input.isNewHigh20d! ? 100 : 30;
    const limitUpScore = input.isLimitUp! ? 100 : 20;
    leaderScore = Math.round(
      rsScore * 0.25 +
      input.continuity10d! * 0.20 +
      amountScore * 0.15 +
      input.rankStability! * 0.15 +
      newHighScore * 0.15 +
      limitUpScore * 0.10
    );
  } else {
    for (const m of leaderMissing) {
      if (!missingFields.includes(m)) missingFields.push(m);
    }
  }

  // --- 中军核心 (Center) 依赖项校验 ---
  const centerMissing: string[] = [];
  if (typeof input.marketCapPercentile !== 'number') centerMissing.push('板块内市值分位数');
  if (typeof input.turnoverContributionPct !== 'number') centerMissing.push('全板块成交额占比');
  if (typeof input.trendStability !== 'number') centerMissing.push('均线多头趋势稳定度');
  if (typeof input.sectorSync !== 'number') centerMissing.push('板块日收益同步率');
  if (typeof input.continuity10d !== 'number') centerMissing.push('10日持续性得分');

  let centerScore: number | null = null;
  if (centerMissing.length === 0) {
    const capScore = Math.max(0, 100 - input.marketCapPercentile!);
    const centerAmountScore = Math.min(100, input.turnoverContributionPct! * 4);
    centerScore = Math.round(
      capScore * 0.25 +
      centerAmountScore * 0.25 +
      input.trendStability! * 0.20 +
      input.sectorSync! * 0.20 +
      input.continuity10d! * 0.10
    );
  } else {
    for (const m of centerMissing) {
      if (!missingFields.includes(m)) missingFields.push(m);
    }
  }

  let suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown' = 'unknown';
  if (leaderScore !== null && leaderScore >= 70 && leaderScore >= (centerScore ?? 0)) {
    suggestedRole = 'leader';
  } else if (centerScore !== null && centerScore >= 70) {
    suggestedRole = 'center';
  } else if (typeof input.vsSectorRs5d === 'number' && input.vsSectorRs5d < -2) {
    suggestedRole = 'follower';
  } else if (
    typeof input.vsSectorRs5d === 'number' &&
    input.vsSectorRs5d > 5 &&
    typeof input.sectorSync === 'number' &&
    input.sectorSync < 40
  ) {
    suggestedRole = 'independent';
  }

  const isComputable = leaderScore !== null || centerScore !== null;

  return {
    leaderScore,
    centerScore,
    suggestedRole,
    missingFields,
    isComputable,
  };
}

/**
 * 计算个股成交额占全板块成交额比重 (%)
 */
export function computeTurnoverContribution(
  stockAmount: number,
  totalSectorAmount: number
): number | null {
  if (stockAmount <= 0 || totalSectorAmount <= 0) return null;
  return +((stockAmount / totalSectorAmount) * 100).toFixed(2);
}

/**
 * 计算个股总市值在全板块中的分位数 (0~100，越小市值越大)
 */
export function computeMarketCapPercentileFromMembers(
  stockCap: number,
  allMemberCaps: number[]
): number | null {
  if (stockCap <= 0 || allMemberCaps.length === 0) return null;
  // 从大到小排序
  const sorted = [...allMemberCaps].sort((a, b) => b - a);
  let rank = sorted.findIndex((c) => c <= stockCap) + 1;
  if (rank === 0) rank = sorted.length;
  return +((rank / sorted.length) * 100).toFixed(2);
}

/**
 * 计算近 10 日走势持续性得分 (0~100)
 * 基于收盘价站上 MA5 天数与收阳线天数加权
 */
export function computeContinuity10dFromBars(
  bars: { close: number; open?: number }[]
): number | null {
  const n = bars.length;
  if (n < 14) return null; // 至少需要 5日MA 暖机 + 10日观察
  let ma5AboveCount = 0;
  let upCount = 0;

  for (let i = 0; i < 10; i++) {
    const idx = n - 10 + i;
    const window5 = bars.slice(idx - 4, idx + 1);
    const ma5 = window5.reduce((sum, b) => sum + b.close, 0) / 5;
    const current = bars[idx];
    if (current.close >= ma5) ma5AboveCount++;
    if (current.open && current.close >= current.open) upCount++;
  }

  return Math.round((ma5AboveCount / 10) * 60 + (upCount / 10) * 40);
}

/**
 * 计算均线多头趋势稳定度 (0~100)
 * 检查 MA5, MA10, MA20 的发散与顺向排列
 */
export function computeTrendStabilityFromBars(
  bars: { close: number }[]
): number | null {
  const n = bars.length;
  if (n < 20) return null;

  const ma5 = bars.slice(-5).reduce((s, b) => s + b.close, 0) / 5;
  const ma10 = bars.slice(-10).reduce((s, b) => s + b.close, 0) / 10;
  const ma20 = bars.slice(-20).reduce((s, b) => s + b.close, 0) / 20;

  let score = 50;
  if (ma5 > ma10) score += 25;
  if (ma10 > ma20) score += 25;
  if (bars[n - 1].close > ma5) score += 10;
  if (bars[n - 1].close < ma20) score -= 30;

  return Math.max(0, Math.min(100, score));
}

export interface SectorSyncDetails {
  syncPct: number | null;
  alignedDays: number;
  totalDays: number;
}

/**
 * 计算个股与所属板块日收益同步率的完整详情（含真实对齐天数）
 */
export function computeSectorSyncDetailsFromBars(
  stockBars: { close: number; date?: string; tradeDate?: string }[],
  sectorBars: { close: number; date?: string; tradeDate?: string }[],
  days = 5
): SectorSyncDetails {
  const ns = stockBars.length;
  if (ns < days + 1 || sectorBars.length < 2) {
    return { syncPct: null, alignedDays: 0, totalDays: days };
  }

  const isValidPrice = (p: unknown): p is number =>
    typeof p === 'number' && Number.isFinite(p) && p > 0;

  // 建立板块交易日收盘价字典（仅收录有限正价）
  const sectorMap = new Map<string, number>();
  for (const b of sectorBars) {
    const d = (b.date || b.tradeDate || '').slice(0, 10);
    if (d && isValidPrice(b.close)) sectorMap.set(d, b.close);
  }

  let alignedCount = 0;
  let sameDirectionCount = 0;

  for (let i = 0; i < days; i++) {
    const sCurrentBar = stockBars[ns - days + i];
    const sPrevBar = stockBars[ns - days + i - 1];
    const curDate = (sCurrentBar?.date || sCurrentBar?.tradeDate || '').slice(0, 10);
    const prevDate = (sPrevBar?.date || sPrevBar?.tradeDate || '').slice(0, 10);

    const bCurrent = curDate ? sectorMap.get(curDate) : undefined;
    const bPrev = prevDate ? sectorMap.get(prevDate) : undefined;

    // 个股与板块当前日、前日四价格均须为有限正值才计入有效对
    if (
      isValidPrice(sCurrentBar?.close) &&
      isValidPrice(sPrevBar?.close) &&
      isValidPrice(bCurrent) &&
      isValidPrice(bPrev)
    ) {
      const sRet = sCurrentBar.close - sPrevBar.close;
      const bRet = bCurrent - bPrev;
      // 差值产生非有限数也跳过
      if (Number.isFinite(sRet) && Number.isFinite(bRet)) {
        alignedCount++;
        if ((sRet >= 0 && bRet >= 0) || (sRet < 0 && bRet < 0)) {
          sameDirectionCount++;
        }
      }
    }
  }

  if (alignedCount < 3) {
    return { syncPct: null, alignedDays: alignedCount, totalDays: days };
  }

  return {
    syncPct: Math.round((sameDirectionCount / alignedCount) * 100),
    alignedDays: alignedCount,
    totalDays: days,
  };
}

/**
 * 计算个股与所属板块日收益的同步率 (0~100)
 * 严格按照个股相同的交易日期与板块日K对齐比对，防停牌日期错位
 */
export function computeSectorSyncFromBars(
  stockBars: { close: number; date?: string; tradeDate?: string }[],
  sectorBars: { close: number; date?: string; tradeDate?: string }[],
  days = 5
): number | null {
  return computeSectorSyncDetailsFromBars(stockBars, sectorBars, days).syncPct;
}

export interface SectorConstituentMember {
  code: string;
  name?: string;
  amount: number;
  marketCap: number;
  changePct: number;
}

export interface ResolveSectorRoleParams {
  targetId: string;
  members: SectorConstituentMember[];
  totalSectorAmount: number;
  barsForMetrics: { close: number; date?: string; tradeDate?: string }[];
  sectorBars: { close: number; date?: string; tradeDate?: string }[];
  ret5d: number | null;
  realSectorReturn5d: number | null;
}

export interface ResolvedSectorRoleMetrics {
  turnoverContributionPct: number | null;
  marketCapPercentile: number | null;
  sectorSyncVal: number | null;
  sectorSyncAlignedDays: number | null;
  realHasLeader: boolean;
  leaderScore: number | null;
  centerScore: number | null;
  suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown';
  roleScoreMissingFields: string[];
}

/**
 * 严谨身位及板块特征解析引擎：
 * 从真实成分列表解析目标标的成分定位，计算市值分位、成交额贡献率、同步率与领涨/中军评分。
 * 核心红线：若标的不在成分中，严禁计算市值分位与成交额占比，评分挂起并明确标明不在成分列表中，身位判定保持 unknown。
 */
export function resolveSectorRoleMetrics(
  params: ResolveSectorRoleParams
): ResolvedSectorRoleMetrics {
  const {
    targetId,
    members,
    totalSectorAmount,
    barsForMetrics,
    sectorBars,
    ret5d,
    realSectorReturn5d,
  } = params;

  const stockClean = targetId.replace(/^(sh|sz|bj)/i, '');
  const member = members.find((m) => m.code === stockClean);
  const realHasLeader = members.some((m) => m.changePct >= 9.5);

  const syncDetails = computeSectorSyncDetailsFromBars(barsForMetrics, sectorBars, 5);
  const sectorSyncVal = syncDetails.syncPct;
  const sectorSyncAlignedDays = syncDetails.alignedDays;

  // 标的不在成分中：严格不制造市值分位与成交额贡献数值，身位保持 unknown，明确记录缺项
  if (!member) {
    return {
      turnoverContributionPct: null,
      marketCapPercentile: null,
      sectorSyncVal,
      sectorSyncAlignedDays,
      realHasLeader,
      leaderScore: null,
      centerScore: null,
      suggestedRole: 'unknown',
      roleScoreMissingFields: ['当前标的不在所属板块成分股列表中'],
    };
  }

  const stockAmt = member.amount ?? 0;
  const turnoverContributionPct = computeTurnoverContribution(stockAmt, totalSectorAmount);
  const caps = members.map((m) => m.marketCap);
  const marketCapPercentile = computeMarketCapPercentileFromMembers(member.marketCap, caps);
  const continuity10d = computeContinuity10dFromBars(barsForMetrics);
  const trendStability = computeTrendStabilityFromBars(barsForMetrics);

  const metricCount = barsForMetrics.length;
  const metricLatestBar = metricCount > 0 ? barsForMetrics[metricCount - 1] : null;
  const isNewHigh20d = metricCount >= 20 ? barsForMetrics.slice(-20).every((b) => (metricLatestBar?.close ?? 0) >= b.close) : null;
  const isLimitUp = member.changePct >= (stockClean.startsWith('30') || stockClean.startsWith('68') ? 19.5 : 9.5);

  const vsSectorRs5d = (ret5d !== null && realSectorReturn5d !== null) ? +(ret5d - realSectorReturn5d).toFixed(2) : null;
  const evaluated = evaluateStockRoleScores({
    vsSectorRs5d,
    continuity10d,
    turnoverContributionPct,
    rankStability: null, // 东财直连未提供跨日横截面历史排名时序序列，严格标明缺项
    isNewHigh20d,
    isLimitUp,
    marketCapPercentile,
    trendStability,
    sectorSync: sectorSyncVal,
  });

  return {
    turnoverContributionPct,
    marketCapPercentile,
    sectorSyncVal,
    sectorSyncAlignedDays,
    realHasLeader,
    leaderScore: evaluated.leaderScore,
    centerScore: evaluated.centerScore,
    suggestedRole: evaluated.suggestedRole,
    roleScoreMissingFields: evaluated.missingFields,
  };
}
