/**
 * 轻量量化 + AI 分析闭环 v2.2 - Quant 核心指标计算引擎
 * 依据 11_上层_Quant指标公式与判定规则.md
 * 纯量化逻辑计算，无 DOM / UI 副作用，LLM 不参与
 */

// A股标准盘中时点累积成交额经验比例 (来自 server/generateTurnoverBaseline.js)
export const TYPICAL_CUMULATIVE_PROGRESS: Record<string, number> = {
  '09:35': 0.08,
  '10:00': 0.22,
  '10:30': 0.35,
  '11:00': 0.46,
  '11:30': 0.55,
  '13:30': 0.64,
  '14:00': 0.74,
  '14:30': 0.85,
  '15:00': 1.00,
};

/**
 * 1. 计算区间收益率（百分比口径，如 3.25 表示 +3.25%）
 * returnNd = (close_T / close_T-N - 1) * 100
 */
export function computeReturn(closeCurrent: number, closePrevN: number): number | null {
  if (!closePrevN || closePrevN <= 0 || !closeCurrent || closeCurrent <= 0) return null;
  if (!Number.isFinite(closeCurrent) || !Number.isFinite(closePrevN)) return null;
  const raw = ((closeCurrent / closePrevN) - 1) * 100;
  if (!Number.isFinite(raw)) return null;
  return +(raw.toFixed(2));
}

/**
 * 2. 计算相对强弱 RS（百分点超额）
 * rsNd = objectReturnNd - benchmarkReturnNd
 */
export function computeRS(objectReturn: number | null, benchmarkReturn: number | null): number | null {
  if (objectReturn === null || benchmarkReturn === null) return null;
  if (!Number.isFinite(objectReturn) || !Number.isFinite(benchmarkReturn)) return null;
  const raw = objectReturn - benchmarkReturn;
  if (!Number.isFinite(raw)) return null;
  return +(raw.toFixed(2));
}

/**
 * 3. 排名与分位数计算
 */
export function computeRankPercentile(rank: number, totalCount: number): number | null {
  if (rank <= 0 || totalCount <= 0) return null;
  return +((rank / totalCount) * 100).toFixed(2);
}

export function computeRankChange(rankPrev: number | null, rankCurrent: number | null): number | null {
  if (rankPrev === null || rankCurrent === null) return null;
  return rankPrev - rankCurrent; // 正值表示排名提升
}

/**
 * 4.1 收盘成交量比
 * volumeRatio5dClose = currentFullDayTurnover / avgFullDayTurnoverPrevious5TradingDays
 * 前5日均值不包含当前日
 */
export function computeVolumeRatioClose(currentTurnover: number, prev5AvgTurnover: number): number | null {
  if (!prev5AvgTurnover || prev5AvgTurnover <= 0 || currentTurnover < 0) return null;
  return +(currentTurnover / prev5AvgTurnover).toFixed(2);
}

/**
 * 获取盘中分钟进度（优先查表插值，缺失则线性）
 */
export function getIntradayProgress(timeStr: string): { progress: number; isBaseline: boolean } {
  const [hStr, mStr] = timeStr.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);

  // 计算已开盘有效交易分钟数 (0~240)
  let elapsedMinutes = 0;
  if (h < 9 || (h === 9 && m < 30)) {
    elapsedMinutes = 0;
  } else if (h === 9 && m >= 30) {
    elapsedMinutes = m - 30;
  } else if (h === 10) {
    elapsedMinutes = 30 + m;
  } else if (h === 11 && m <= 30) {
    elapsedMinutes = 90 + m;
  } else if (h === 11 && m > 30) {
    elapsedMinutes = 120;
  } else if (h === 12) {
    elapsedMinutes = 120;
  } else if (h === 13) {
    elapsedMinutes = 120 + m;
  } else if (h === 14) {
    elapsedMinutes = 180 + m;
  } else if (h >= 15) {
    elapsedMinutes = 240;
  }

  // 1. 若精确命中基准时点，直接返回该点进度
  if (timeStr in TYPICAL_CUMULATIVE_PROGRESS) {
    return { progress: TYPICAL_CUMULATIVE_PROGRESS[timeStr], isBaseline: true };
  }

  // 2. 若在两个基准时点之间，按分钟精确插值
  const sortedPoints = Object.keys(TYPICAL_CUMULATIVE_PROGRESS).sort();
  for (let i = 0; i < sortedPoints.length; i++) {
    const pt = sortedPoints[i];
    if (timeStr < pt) {
      if (i === 0) {
        return { progress: TYPICAL_CUMULATIVE_PROGRESS[pt], isBaseline: true };
      }
      const prevPt = sortedPoints[i - 1];
      const prevVal = TYPICAL_CUMULATIVE_PROGRESS[prevPt];
      const nextVal = TYPICAL_CUMULATIVE_PROGRESS[pt];

      // 计算两点之间的分钟跨度与当前偏移
      const [ph, pm] = prevPt.split(':').map(Number);
      const [nh, nm] = pt.split(':').map(Number);
      const prevMin = ph * 60 + pm;
      const nextMin = nh * 60 + nm;
      const currMin = h * 60 + m;

      const span = nextMin - prevMin;
      const ratio = span > 0 ? (currMin - prevMin) / span : 0;
      const interpolated = prevVal + (nextVal - prevVal) * ratio;
      return { progress: +interpolated.toFixed(3), isBaseline: true };
    }
  }

  // 3. 线性 fallback
  const linearProgress = Math.max(0.01, Math.min(1.0, elapsedMinutes / 240));
  return { progress: +linearProgress.toFixed(3), isBaseline: false };
}

/**
 * 4.2 盘中成交量比
 * volumeRatioIntraday = currentIntradayTurnover / (avgPrevious5FullDayTurnover * progress)
 */
export function computeVolumeRatioIntraday(
  currentIntradayTurnover: number,
  prev5AvgTurnover: number,
  currentTimeStr: string,
  customBaselineProgress?: number
): { volumeRatio: number | null; source: 'baseline' | 'linear_fallback'; warning?: string } {
  if (!prev5AvgTurnover || prev5AvgTurnover <= 0 || currentIntradayTurnover < 0) {
    return { volumeRatio: null, source: 'linear_fallback' };
  }

  let progress = customBaselineProgress;
  let isBaseline = true;

  if (typeof progress !== 'number' || progress <= 0) {
    const res = getIntradayProgress(currentTimeStr);
    progress = res.progress;
    isBaseline = res.isBaseline;
  }

  const expectedTurnover = prev5AvgTurnover * progress;
  if (expectedTurnover <= 0) {
    return { volumeRatio: null, source: 'linear_fallback' };
  }

  const volumeRatio = +(currentIntradayTurnover / expectedTurnover).toFixed(2);
  return {
    volumeRatio,
    source: isBaseline ? 'baseline' : 'linear_fallback',
    warning: isBaseline ? undefined : 'INTRADAY_BASELINE_FALLBACK',
  };
}

/**
 * 5. 板块内部宽度计算
 */
export interface BreadthInput {
  upCount: number;
  downCount: number;
  flatCount: number;
  newHigh20dCount: number;
  aboveMa20Count: number;
  totalMembers: number;
  suspendedCount?: number;
}

export function computeBreadth(input: BreadthInput): {
  upRatio: number | null;
  newHigh20dRatio: number | null;
  aboveMa20Ratio: number | null;
  validMemberCount: number;
} {
  const { upCount, newHigh20dCount, aboveMa20Count, totalMembers, suspendedCount = 0 } = input;
  const validMemberCount = Math.max(0, totalMembers - suspendedCount);
  if (validMemberCount <= 0) {
    return { upRatio: null, newHigh20dRatio: null, aboveMa20Ratio: null, validMemberCount: 0 };
  }

  return {
    upRatio: +((upCount / validMemberCount) * 100).toFixed(2),
    newHigh20dRatio: +((newHigh20dCount / validMemberCount) * 100).toFixed(2),
    aboveMa20Ratio: +((aboveMa20Count / validMemberCount) * 100).toFixed(2),
    validMemberCount,
  };
}

/**
 * 6. Role 打分模型 (领涨龙头 Leader 与 中军核心 Center)
 */
export interface RoleScoringInput {
  vsSectorRs5d: number;      // 跑赢所属板块超额 %
  continuity10d: number;     // 10日持续性得分 0~100
  turnoverContributionPct: number; // 占板块成交额比重 %
  rankStability: number;     // 排名稳定性 0~100
  isNewHigh20d: boolean;     // 是否创20日新高
  isLimitUp: boolean;        // 是否涨停
  marketCapPercentile: number; // 市值分位数 0~100 (越小市值越大)
  trendStability: number;    // 均线多头趋势稳定度 0~100
  sectorSync: number;        // 与板块同步性 0~100
}

export function computeRoleScores(input: RoleScoringInput): {
  leaderScore: number;
  centerScore: number;
  suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown';
} {
  // Leader 领涨龙头 (vsSector RS 25% + 10D持续性 20% + 成交贡献 15% + 稳定性 15% + 突破新高 15% + 涨停 10%)
  const rsScore = Math.min(100, Math.max(0, (input.vsSectorRs5d + 5) * 10));
  const amountScore = Math.min(100, input.turnoverContributionPct * 5);
  const newHighScore = input.isNewHigh20d ? 100 : 30;
  const limitUpScore = input.isLimitUp ? 100 : 20;

  const leaderScore = Math.round(
    rsScore * 0.25 +
    input.continuity10d * 0.20 +
    amountScore * 0.15 +
    input.rankStability * 0.15 +
    newHighScore * 0.15 +
    limitUpScore * 0.10
  );

  // Center 中军核心 (大市值 25% + 成交贡献 25% + 趋势稳定 20% + 板块同步 20% + 持续性 10%)
  const capScore = Math.max(0, 100 - input.marketCapPercentile);
  const centerAmountScore = Math.min(100, input.turnoverContributionPct * 4);

  const centerScore = Math.round(
    capScore * 0.25 +
    centerAmountScore * 0.25 +
    input.trendStability * 0.20 +
    input.sectorSync * 0.20 +
    input.continuity10d * 0.10
  );

  let suggestedRole: 'leader' | 'center' | 'follower' | 'independent' | 'unknown' = 'unknown';
  if (leaderScore >= 70 && leaderScore >= centerScore) {
    suggestedRole = 'leader';
  } else if (centerScore >= 70) {
    suggestedRole = 'center';
  } else if (input.vsSectorRs5d < -2) {
    suggestedRole = 'follower';
  } else if (input.vsSectorRs5d > 5 && input.sectorSync < 40) {
    suggestedRole = 'independent';
  }

  return { leaderScore, centerScore, suggestedRole };
}
