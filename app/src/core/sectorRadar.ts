/**
 * 强势板块雷达与主线识别模型（设计方案 v1.1 第五节、第六节）
 * 包含：
 * 1. 板块多维综合强度评分（价格强度 20% + 成交活跃度 20% + 板块宽度 20% + 情绪梯队 15% + 核心溢价 15% + 持续性 10%）
 * 2. 持续性评分计算（1日 / 3日 / 5日 排名与表现）
 * 3. 虚胖板块识别（单股拉抬/极端成交集中度惩罚）
 * 4. 主线候选识别状态（主线候选 / 次主线 / 新启动 / 轮动 / 短脉冲）
 */

/** 主线候选分类类型 */
export type MainlineType = 'mainline' | 'sub_mainline' | 'new_starter' | 'rotation' | 'pulse';

export const MAINLINE_DESC: Record<MainlineType, { label: string; tagCls: string; desc: string }> = {
  mainline: { label: '主线候选', tagCls: 'tag-up', desc: '持续性高，核心与后排共振扩散，资金承接强' },
  sub_mainline: { label: '次主线', tagCls: 'tag-accent', desc: '具备较好持续性与宽度，资金深度良好' },
  new_starter: { label: '新启动', tagCls: 'tag-accent', desc: '今日放量暴发走强，但历史持续性尚待检验' },
  rotation: { label: '轮动方向', tagCls: 'tag', desc: '间歇性活跃或轮动表现，持续性一般' },
  pulse: { label: '短脉冲', tagCls: 'tag-warn', desc: '单日异动拉升，内部扩散弱或存量脉冲' },
};

/** 单个板块输入指标 */
export interface SectorRadarInput {
  boardCode: string;          // 板块代码（BKxxxx）
  boardName: string;          // 板块名称
  changePct: number;          // 今日涨幅 %
  rankToday?: number;         // 今日排名
  totalBoards?: number;       // 板块总数
  amount?: number;            // 今日成交额（亿元）
  amountGrowthPct?: number | null; // 成交额增速 %（缺失为 null，不捏造）
  turnoverRatio?: number | null;   // 换手率 %
  upCount: number;            // 上涨家数
  downCount: number;          // 下跌家数
  limitUpCount?: number;      // 涨停家数
  brokenBoardCount?: number;  // 炸板家数
  maxLadder?: number;         // 最高连板数
  leaderPct?: number;         // 领涨核心个股涨幅 %
  leaderAmountRatio?: number; // 领涨前两只股票占板块总成交比（0~1，用于检验虚胖）
  rankHistory?: number[];     // 近期排名历史 [T-1, T-2, T-3, T-4]
  persistenceDays?: number | null; // 连续处于排名前20%的天数
}

/** 板块维度评分拆解（0-100 标准化分） */
export interface SectorDimensionScores {
  priceScore: number;         // 价格强度 (20%)
  activityScore: number;      // 成交活跃度 (20%)
  widthScore: number;         // 板块宽度 (20%)
  sentimentScore: number;     // 情绪梯队 (15%)
  leaderPremiumScore: number; // 核心溢价 (15%)
  persistenceScore: number;   // 持续性 (10%)
}

/** 板块雷达结果项 */
export interface SectorRadarItem {
  boardCode: string;
  boardName: string;
  changePct: number;
  totalScore: number;         // 综合得分 [0, 100]
  scores: SectorDimensionScores;
  mainlineType: MainlineType; // 主线识别类型
  isFakeBoom: boolean;        // 是否虚胖（单股拉抬）
  reasons: string[];          // 关键证据描述
}

/**
 * 计算板块持续性评分（10% 权重）
 * 根据近期排名及连续强势天数评分
 */
export function computePersistenceScore(rankHistory: number[] = [], persistenceDays: number | null = 0, totalBoards = 100): number {
  let score = 40; // 基础基线分
  const days = persistenceDays ?? 0;
  if (days >= 5) score += 35;
  else if (days >= 3) score += 25;
  else if (days >= 2) score += 15;
  else if (days === 1) score += 5;

  if (rankHistory.length > 0) {
    // 过去排名越靠前（数值越小），分数越高
    const avgRank = rankHistory.reduce((s, r) => s + r, 0) / rankHistory.length;
    const rankRatio = avgRank / totalBoards;
    if (rankRatio <= 0.1) score += 25;
    else if (rankRatio <= 0.2) score += 15;
    else if (rankRatio <= 0.35) score += 5;
    else if (rankRatio > 0.6) score -= 15;
  }
  return Math.min(100, Math.max(0, Math.round(score)));
}

/**
 * 计算单个板块的综合评分与主线识别
 */
export function computeSectorScore(input: SectorRadarInput): SectorRadarItem {
  const {
    boardCode,
    boardName,
    changePct,
    rankToday = 1,
    totalBoards = 100,
    amountGrowthPct = 0,
    turnoverRatio = 2.0,
    upCount,
    downCount,
    limitUpCount = 0,
    brokenBoardCount = 0,
    maxLadder = 1,
    leaderPct = changePct,
    leaderAmountRatio = 0.2,
    rankHistory = [],
    persistenceDays = 0,
  } = input;

  const totalMembers = upCount + downCount;
  const upRatio = totalMembers > 0 ? upCount / totalMembers : 0.5;

  // 1. 价格强度评分 (20%)：考虑今日涨幅与全市场排名
  let priceScore = 50;
  if (changePct >= 4) priceScore = 95;
  else if (changePct >= 2.5) priceScore = 85;
  else if (changePct >= 1.5) priceScore = 75;
  else if (changePct >= 0.5) priceScore = 65;
  else if (changePct > 0) priceScore = 55;
  else if (changePct >= -1) priceScore = 40;
  else priceScore = 20;

  // 排名修正（若今日排在前 10%，再加 5 分）
  if (rankToday <= totalBoards * 0.1) priceScore = Math.min(100, priceScore + 5);

  // 2. 成交活跃度评分 (20%)：增速与真实换手
  let activityScore = 50;
  if (typeof amountGrowthPct === 'number') {
    if (amountGrowthPct >= 80) activityScore = 95;
    else if (amountGrowthPct >= 40) activityScore = 85;
    else if (amountGrowthPct >= 15) activityScore = 75;
    else if (amountGrowthPct >= 0) activityScore = 60;
    else if (amountGrowthPct >= -20) activityScore = 45;
    else activityScore = 30;
    if (turnoverRatio && turnoverRatio >= 4) activityScore = Math.min(100, activityScore + 5);
  } else if (typeof turnoverRatio === 'number') {
    // 缺少历史成交增速时，完全基于板块真实换手率客观评估
    if (turnoverRatio >= 5.0) activityScore = 88;
    else if (turnoverRatio >= 3.5) activityScore = 80;
    else if (turnoverRatio >= 2.0) activityScore = 68;
    else if (turnoverRatio >= 1.0) activityScore = 55;
    else activityScore = 40;
  }

  // 3. 板块宽度评分 (20%)：上涨家数占比
  let widthScore = 50;
  if (upRatio >= 0.85) widthScore = 95;
  else if (upRatio >= 0.70) widthScore = 85;
  else if (upRatio >= 0.55) widthScore = 70;
  else if (upRatio >= 0.40) widthScore = 50;
  else widthScore = 25;

  // 4. 情绪梯队评分 (15%)：涨停与连板
  let sentimentScore = 40;
  if (limitUpCount >= 5) sentimentScore = 95;
  else if (limitUpCount >= 3) sentimentScore = 85;
  else if (limitUpCount >= 2) sentimentScore = 75;
  else if (limitUpCount === 1) sentimentScore = 60;
  else sentimentScore = 40;

  if (maxLadder >= 3) sentimentScore = Math.min(100, sentimentScore + 5);
  if (brokenBoardCount >= 3) sentimentScore = Math.max(20, sentimentScore - 10);

  // 5. 核心溢价评分 (15%)：领涨股表现相对板块
  let leaderPremiumScore = 50;
  const premium = leaderPct - changePct;
  if (leaderPct >= 9.5) leaderPremiumScore = 90;
  else if (leaderPct >= 6) leaderPremiumScore = 78;
  else if (leaderPct >= 3) leaderPremiumScore = 65;

  if (premium >= 4) leaderPremiumScore = Math.min(100, leaderPremiumScore + 5);

  // 6. 持续性评分 (10%)
  const persistenceScore = computePersistenceScore(rankHistory, persistenceDays, totalBoards);

  // 7. 虚胖板块检验（防单股拉升假繁荣）：若前两大龙头占板块成交超过 75% 且上涨家数占比 < 40%
  const isFakeBoom = leaderAmountRatio >= 0.75 && upRatio < 0.4;
  if (isFakeBoom) {
    widthScore = Math.min(widthScore, 30);
    leaderPremiumScore = Math.min(leaderPremiumScore, 40);
  }

  // 8. 综合得分（加权求和）
  const totalScore = Math.round(
    priceScore * 0.2 +
    activityScore * 0.2 +
    widthScore * 0.2 +
    sentimentScore * 0.15 +
    leaderPremiumScore * 0.15 +
    persistenceScore * 0.1
  );

  const scores: SectorDimensionScores = {
    priceScore,
    activityScore,
    widthScore,
    sentimentScore,
    leaderPremiumScore,
    persistenceScore,
  };

  // 9. 主线候选判定（多维门控而非单一最高分）
  let mainlineType: MainlineType = 'rotation';
  const reasons: string[] = [];

  if (isFakeBoom) {
    mainlineType = 'pulse';
    reasons.push('成交高度集中于个别龙头，板块内部跟风扩散不足（虚胖脉冲）');
  } else if (
    totalScore >= 78 &&
    persistenceScore >= 65 &&
    widthScore >= 65 &&
    leaderPremiumScore >= 65 &&
    activityScore >= 60
  ) {
    mainlineType = 'mainline';
    reasons.push('综合强度高，且具备持续性、板块内部扩散充分与核心龙头引领');
  } else if (totalScore >= 70 && persistenceScore >= 55 && widthScore >= 55) {
    mainlineType = 'sub_mainline';
    reasons.push('连续保持活跃，宽度与梯队结构健康，具次主线特征');
  } else if (totalScore >= 72 && persistenceScore <= 50) {
    mainlineType = 'new_starter';
    reasons.push('今日突然放量增强【新启动】，但前期持续性有限，关注明日承接');
  } else if (totalScore >= 55 && upRatio >= 0.5) {
    mainlineType = 'rotation';
    reasons.push('板块温和活跃，属于正常轮动范畴');
  } else {
    mainlineType = 'pulse';
    reasons.push('短线脉冲或分化明显，持续扩散力度较弱');
  }

  return {
    boardCode,
    boardName,
    changePct,
    totalScore,
    scores,
    mainlineType,
    isFakeBoom,
    reasons,
  };
}
