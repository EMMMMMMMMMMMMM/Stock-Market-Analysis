/**
 * 每日复盘次日量化验证引擎（设计方案 v1.1 第二十一节）
 * 依据 §21.2 冻结的四大硬量化判据，严格防未来函数，于次日 15:00 收盘后裁定：
 * 1. 主线延续 (continuation)
 * 2. 板块分化 (divergence)
 * 3. 板块退潮 (retreat)
 * 4. 弱转强修复 (repair)
 */

export type ValidationOutcome = 'continuation' | 'divergence' | 'retreat' | 'repair';

export const VALIDATION_OUTCOME_META: Record<
  ValidationOutcome,
  { label: string; tagCls: string; desc: string }
> = {
  continuation: { label: '主线延续', tagCls: 'tag-up', desc: '次日涨幅靠前且核心股正向承接，主线趋势健康扩展' },
  divergence: { label: '板块分化', tagCls: 'tag-accent', desc: '涨跌分化加剧、后排掉队或炸板增多，出现获利兑现' },
  retreat: { label: '板块退潮', tagCls: 'tag-down', desc: '板块大幅回撤或核心破位跌停，资金加速离场' },
  repair: { label: '弱转强修复', tagCls: 'tag-purple', desc: '前日分歧后次日快速反包走强，属于强修复形态' },
};

/** 前一交易日板块状态基准 */
export interface PrevSectorTarget {
  boardCode: string;
  boardName: string;
  prevRank?: number;            // 前日排名（1-based）
  prevScore?: number;           // 前日综合评分
  prevLifecycle: string;        // 前日生命周期（incubating/starting/spreading/accelerating/surging/diverging/retreating）
  isMainlineCandidate?: boolean;// 是否前日主线候选
  coreStockCodes?: string[];    // 前日核心成分股代码
}

/** 次日收盘实际表现数据 */
export interface NextDaySectorQuote {
  boardCode: string;
  boardName: string;
  changePct: number;            // 次日板块涨跌幅 %
  rankPct: number;              // 次日涨幅分位数 0~1（如 0.15 表示位列前 15%）
  upCount: number;              // 次日上涨家数
  downCount: number;            // 次日下跌家数
  limitDownCount?: number;      // 次日跌停家数
  brokenBoardRate?: number | null; // 次日炸板率（0~1）
  coreStocks?: {
    code: string;
    name?: string;
    changePct: number;
    highPct?: number;           // 次日盘中最高涨幅 %
    isLimitUp?: boolean;
    isLimitDown?: boolean;
  }[];
}

/** 次日量化裁定结果 */
export interface DailyValidationResult {
  targetCode: string;
  targetName: string;
  outcome: ValidationOutcome;
  outcomeDesc: string;
  prevLifecycle: string;
  prevScore: number;
  t1ChangePct: number;
  t1RankPct: number;
  reasons: string[];
}

/**
 * 核心量化验证裁定函数（§21.2）
 */
export function evaluateDailyValidation(
  prev: PrevSectorTarget,
  next: NextDaySectorQuote
): DailyValidationResult {
  const reasons: string[] = [];
  const prevLc = prev.prevLifecycle || 'spreading';
  const prevScore = prev.prevScore ?? 70;
  const isPrevMainline = prev.isMainlineCandidate || (prev.prevRank != null && prev.prevRank <= 5);
  const isPrevWeak = prevLc === 'diverging' || prevLc === 'retreating';
  const isPrevActive =
    prevLc === 'starting' ||
    prevLc === 'spreading' ||
    prevLc === 'accelerating' ||
    prevLc === 'surging' ||
    isPrevMainline;

  const totalMembers = next.upCount + next.downCount;
  const upRatio = totalMembers > 0 ? next.upCount / totalMembers : 0.5;

  // 核心股表现检查
  const coreList = next.coreStocks ?? [];
  const anyCoreRed = coreList.some((s) => s.changePct > 0);
  const anyCoreLimitDown = coreList.some((s) => s.isLimitDown || s.changePct <= -9.5);
  const anyCoreDeepDrop = coreList.some((s) => s.changePct <= -5.0);
  const anyCoreLimitUpOrAnti = coreList.some((s) => s.isLimitUp || s.changePct >= 7.0);

  // 领涨股冲高回落检查（收盘涨幅不及高点一半；设定 highPct >= 4.0% 过滤开盘微波噪点）
  const leaderPullback = coreList.some((s) => {
    if (s.highPct && s.highPct >= 4.0 && s.changePct < s.highPct * 0.5) return true;
    return false;
  });

  // 1. 退潮判据（retreat，§21.2 冻结）：前日任一活跃状态，次日跌幅位列后 30% 且有跌停，或核心跌幅 <= -5%
  const retreatByRank = next.rankPct >= 0.70 && (next.limitDownCount ?? 0) >= 1;
  const retreatByCore = anyCoreDeepDrop && next.changePct < 0;
  if (isPrevActive && (retreatByRank || retreatByCore)) {
    if (retreatByRank) reasons.push(`次日跌幅分位数 (${(next.rankPct * 100).toFixed(0)}%) 位列后30%且出现跌停`);
    if (retreatByCore) reasons.push('板块核心股跌幅超 -5.0%，承接力显著断裂');
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'retreat',
      outcomeDesc: VALIDATION_OUTCOME_META.retreat.desc,
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  }

  // 2. 弱转强修复判据（repair）：前日处于分歧或退潮，次日涨幅前 20% 或核心反包走强
  if (isPrevWeak) {
    const repairByRank = next.rankPct <= 0.20 && next.changePct > 0;
    const repairByCore = anyCoreLimitUpOrAnti;
    if (repairByRank || repairByCore) {
      if (repairByRank) reasons.push(`前日分歧后次日涨幅分位数 (${(next.rankPct * 100).toFixed(0)}%) 进入前20%`);
      if (repairByCore) reasons.push('核心股强力反包或触及涨停，弱转强信号成立');
      return {
        targetCode: prev.boardCode,
        targetName: prev.boardName,
        outcome: 'repair',
        outcomeDesc: VALIDATION_OUTCOME_META.repair.desc,
        prevLifecycle: prevLc,
        prevScore,
        t1ChangePct: next.changePct,
        t1RankPct: next.rankPct,
        reasons,
      };
    }
  }

  // 3. 板块分化判据（divergence）：前日加速/高潮/主线，次日上涨家数 < 40%，或炸板率 >= 30%，或领涨股冲高回落
  const brokenRate = next.brokenBoardRate ?? 0;
  const divByRatio = upRatio < 0.40;
  const divByBroken = brokenRate >= 0.30;
  if (isPrevActive && (divByRatio || divByBroken || leaderPullback)) {
    if (divByRatio) reasons.push(`次日上涨家数占比仅 ${(upRatio * 100).toFixed(0)}% (<40%)，内部扩散停滞`);
    if (divByBroken) reasons.push(`次日炸板率达到 ${(brokenRate * 100).toFixed(0)}% (≥30%)，短线兑现压力沉重`);
    if (leaderPullback) reasons.push('核心领涨股出现明显冲高回落，收盘涨幅不及高点一半');
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'divergence',
      outcomeDesc: VALIDATION_OUTCOME_META.divergence.desc,
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  }

  // 4. 主线延续判据（continuation）：前日主线/前五，次日板块涨幅 > 0 且排名前 30%，至少 1 核心收红未跌停
  const contByRank = next.changePct > 0 && next.rankPct <= 0.30;
  const contByCore = (coreList.length === 0 || anyCoreRed) && !anyCoreLimitDown;
  if (isPrevMainline && contByRank && contByCore) {
    reasons.push(`次日涨幅 +${next.changePct.toFixed(2)}% (排名前 ${(next.rankPct * 100).toFixed(0)}%) 且核心股维持红盘承接`);
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'continuation',
      outcomeDesc: VALIDATION_OUTCOME_META.continuation.desc,
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  }

  // 5. 兜底判定
  if (anyCoreLimitDown || anyCoreDeepDrop) {
    reasons.push('核心成分股出现跌停或重挫 (≤-5%)，前排承接严重受损，归为承压分化');
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'divergence',
      outcomeDesc: '前排核心受挫，内部出现剧烈分化',
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  }

  if (next.changePct >= 0) {
    reasons.push(`次日小幅收红 (+${next.changePct.toFixed(2)}%)，但强度未达强延续标准，归为良性震荡`);
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'continuation',
      outcomeDesc: '次日表现相对平稳，板块进入震荡消化阶段',
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  } else {
    reasons.push(`次日走弱收绿 (${next.changePct.toFixed(2)}%)，前排开始承压分化`);
    return {
      targetCode: prev.boardCode,
      targetName: prev.boardName,
      outcome: 'divergence',
      outcomeDesc: '次日承接偏弱并伴随回踩，注意分歧演化',
      prevLifecycle: prevLc,
      prevScore,
      t1ChangePct: next.changePct,
      t1RankPct: next.rankPct,
      reasons,
    };
  }
}
