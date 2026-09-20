/**
 * 题材雷达与核心成分重叠度分析引擎（设计方案 v1.1 第七节、第七.四节、第二十二.五节）
 * 遵循 §7.4 技术规格：
 * 1. 题材池收敛：仅处理活跃题材核心池，杜绝全市场数百概念笛卡尔积；
 * 2. 算力分层：按需轻量计算成分交集；
 * 3. 题材与资金链配合分析，揭示概念背后的真正资金群。
 */

/** 题材重叠关系结果 */
export interface ThemeOverlapItem {
  targetThemeCode: string;
  targetThemeName: string;
  overlapCount: number;         // 共同成分股数量
  overlapRatio: number;         // 重叠率 (0~1) = overlapCount / min(lenA, lenB)
  sharedStocks: string[];       // 共同代码列表（前5只）
  relationDesc: string;         // 关系提示（如「高度重叠，同一资金群」）
}

/** 题材截面分析结构 */
export interface ThemeAnalysisResult {
  themeCode: string;
  themeName: string;
  changePct: number;
  amount: number;               // 亿元
  turnoverRank: number;         // 成交额排名
  upRatio: number;              // 上涨家数比
  lifecycleStage: string;       // 生命周期（starting/spreading/accelerating/surging/diverging/retreating）
  isMainlineCandidate: boolean; // 是否主线候选
  capitalCoordination: 'positive_absorption' | 'shrink_diverge' | 'heavy_selling' | 'weak_shrink';
  capitalCoordDesc: string;     // 资金承接配合描述
  overlapThemes: ThemeOverlapItem[]; // 关联高重叠题材
  reasons: string[];
}

/**
 * 轻量按需计算目标题材与候选题材的核心成分重叠度（§7.2、§7.4）
 * @param currentCodes 目标题材成分股代码列表
 * @param candidateThemes 候选对比题材列表
 * @param topLimit 返回前 N 个最高重叠项
 */
export function computeThemeOverlap(
  currentCodes: string[],
  candidateThemes: { themeCode: string; themeName: string; codes: string[] }[],
  topLimit = 5
): ThemeOverlapItem[] {
  if (!currentCodes || currentCodes.length === 0) return [];
  const currentSet = new Set(currentCodes);

  const overlaps: ThemeOverlapItem[] = [];

  for (const item of candidateThemes) {
    if (!item.codes || item.codes.length === 0) continue;
    const shared: string[] = [];
    for (const c of item.codes) {
      if (currentSet.has(c)) shared.push(c);
    }
    const overlapCount = shared.length;
    if (overlapCount === 0) continue;

    const minLen = Math.min(currentCodes.length, item.codes.length);
    const overlapRatio = +(overlapCount / minLen).toFixed(2);

    let relationDesc = '弱相关衍生概念';
    if (overlapRatio >= 0.70) {
      relationDesc = '极高重叠（≥70%）：属于同一核心资金群，不可视作独立主线';
    } else if (overlapRatio >= 0.40) {
      relationDesc = '产业链强协同（40~70%）：上下游共振扩散，合力明显';
    } else if (overlapRatio >= 0.20) {
      relationDesc = '局部交叉（20~40%）：存在交叉题材标的';
    }

    overlaps.push({
      targetThemeCode: item.themeCode,
      targetThemeName: item.themeName,
      overlapCount,
      overlapRatio,
      sharedStocks: shared.slice(0, 5),
      relationDesc,
    });
  }

  // 按重叠率降序排列并截取前 N 项
  return overlaps.sort((a, b) => b.overlapRatio - a.overlapRatio).slice(0, topLimit);
}

/**
 * 题材资金承接配合度判定（第九节）
 */
export function evaluateCapitalCoordination(
  changePct: number,
  amountGrowthPct: number | null
): { coord: 'positive_absorption' | 'shrink_diverge' | 'heavy_selling' | 'weak_shrink'; desc: string } {
  const isGrowth = (amountGrowthPct ?? 0) >= 10;
  const isShrink = (amountGrowthPct ?? 0) <= -10;

  if (changePct >= 1.5) {
    if (isGrowth) {
      return { coord: 'positive_absorption', desc: '放量大涨：资金持续正向承接，买盘推进健康' };
    }
    if (isShrink) {
      return { coord: 'shrink_diverge', desc: '缩量上涨：动能减弱，关注分歧是否演化' };
    }
    return { coord: 'positive_absorption', desc: '平稳推升：交投活跃，买盘支撑稳定' };
  }

  if (changePct > 0) {
    return { coord: 'positive_absorption', desc: '小幅收红：资金处于良性整理蓄势阶段' };
  }

  // 绿盘
  if (changePct <= -1.5) {
    if (isGrowth) {
      return { coord: 'heavy_selling', desc: '放量杀跌：高位兑现盘涌出，抛压明显增大' };
    }
    return { coord: 'weak_shrink', desc: '缩量阴跌：活跃度下滑，观望情绪浓厚' };
  }

  return { coord: 'weak_shrink', desc: '窄幅弱势整理：资金关注度暂时不高' };
}

/**
 * 题材主线综合评估
 */
export function evaluateThemeMainline(input: {
  themeCode: string;
  themeName: string;
  changePct: number;
  amount: number;
  turnoverRank: number;
  upRatio: number;
  amountGrowthPct?: number | null;
  lifecycleStage?: string;
  candidateOverlaps?: { themeCode: string; themeName: string; codes: string[] }[];
  currentCodes?: string[];
}): ThemeAnalysisResult {
  const {
    themeCode,
    themeName,
    changePct,
    amount,
    turnoverRank,
    upRatio,
    amountGrowthPct = null,
    lifecycleStage = 'spreading',
    candidateOverlaps = [],
    currentCodes = [],
  } = input;

  const reasons: string[] = [];

  // 1. 资金配合度
  const { coord, desc } = evaluateCapitalCoordination(changePct, amountGrowthPct);
  reasons.push(desc);

  // 2. 主线候选判定：成交额排名前30且涨幅>1.5%且内部上涨过半
  const isTurnoverActive = turnoverRank <= 30 || amount >= 80;
  const isPriceStrong = changePct >= 1.5 && upRatio >= 0.55;
  const isMainlineCandidate = isTurnoverActive && isPriceStrong;

  if (isMainlineCandidate) {
    reasons.push(`成交额排名第 ${turnoverRank} 位 (${amount}亿) 且上涨家数占 ${(upRatio * 100).toFixed(0)}%，具备主线聚焦效应`);
  }

  // 3. 计算重叠题材
  const overlapThemes = computeThemeOverlap(currentCodes, candidateOverlaps, 3);
  if (overlapThemes.length > 0 && overlapThemes[0].overlapRatio >= 0.60) {
    reasons.push(`与【${overlapThemes[0].targetThemeName}】核心成分重叠 ${(overlapThemes[0].overlapRatio * 100).toFixed(0)}%，注意同源资金共振`);
  }

  return {
    themeCode,
    themeName,
    changePct,
    amount,
    turnoverRank,
    upRatio,
    lifecycleStage,
    isMainlineCandidate,
    capitalCoordination: coord,
    capitalCoordDesc: desc,
    overlapThemes,
    reasons,
  };
}
