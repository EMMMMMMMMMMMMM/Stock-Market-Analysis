/**
 * 资金动向与四层证据链模型（设计方案 v1.1 第九节）
 * 包含：
 * 1. 成交活跃度
 * 2. 价格与成交配合（放量上涨/缩量上涨/放量下跌/缩量下跌）
 * 3. 板块内部扩散证据
 * 4. 跨日资金方向迁移判定（延续 / 扩散 / 高低切换 / 轮动 / 降温）
 */

/** 资金配合特征 */
export type PriceVolumeMatch =
  | 'up_volume'     // 放量上涨（正向承接）
  | 'up_shrink'     // 缩量上涨（筹码锁定/增量不足）
  | 'down_volume'   // 放量下跌（抛压分歧）
  | 'down_shrink';  // 缩量下跌（交投转弱/惜售）

/** 资金迁移方向 */
export type CapitalMigrationType =
  | 'continuation'  // 延续（持续强势且资金聚焦）
  | 'diffusion'     // 扩散（由单一龙头向产业链中后排扩散）
  | 'high_low_switch'// 高低切换（高位主线流出，低位滞涨板块承接）
  | 'rotation'      // 轮动（一日游或板块间快速轮换）
  | 'cooling';      // 降温（成交快速萎缩，资金离场）

export const CAPITAL_MIGRATION_DESC: Record<CapitalMigrationType, { label: string; tagCls: string; desc: string }> = {
  continuation: { label: '资金延续', tagCls: 'tag-up', desc: '资金持续在原主线深度抱团沉淀' },
  diffusion: { label: '产业链扩散', tagCls: 'tag-accent', desc: '由单点领涨向产业链上下游和细分扩散' },
  high_low_switch: { label: '高低切换', tagCls: 'tag-warn', desc: '高位兑现压力释放，资金流向低估值/补涨方向' },
  rotation: { label: '板块轮动', tagCls: 'tag', desc: '各板块快速轮流表现，缺少持久聚焦合力' },
  cooling: { label: '资金降温', tagCls: 'tag-down', desc: '成交活跃度明显衰减，资金阶段性退潮观望' },
};

export interface PriceVolumeInput {
  changePct: number;        // 价格涨跌幅 %
  amountGrowthPct: number;  // 成交额增速 % (相对历史或昨日)
}

/**
 * 判定量价配合模式
 */
export function detectPriceVolumeMatch(input: PriceVolumeInput): {
  match: PriceVolumeMatch;
  evidence: string;
} {
  const { changePct, amountGrowthPct } = input;
  const isUp = changePct >= 0;
  const isVolumeExpand = amountGrowthPct >= 10;

  if (isUp && isVolumeExpand) {
    return {
      match: 'up_volume',
      evidence: `上涨(+${changePct.toFixed(2)}%)伴随成交显著放量(+${amountGrowthPct.toFixed(0)}%)，正向承接证据充足`,
    };
  }
  if (isUp && !isVolumeExpand) {
    return {
      match: 'up_shrink',
      evidence: `上涨(+${changePct.toFixed(2)}%)但成交未同步放大(${amountGrowthPct.toFixed(0)}%)，强势延续但增量有限`,
    };
  }
  if (!isUp && isVolumeExpand) {
    return {
      match: 'down_volume',
      evidence: `下跌(${changePct.toFixed(2)}%)且成交放量(+${amountGrowthPct.toFixed(0)}%)，存在明显获利抛压与分歧`,
    };
  }
  return {
    match: 'down_shrink',
    evidence: `回调(${changePct.toFixed(2)}%)伴随成交萎缩(${amountGrowthPct.toFixed(0)}%)，交投转弱或惜售沉淀`,
  };
}

export interface MigrationInput {
  todayTopBoards: string[];       // 今日前列板块代码
  yesterdayTopBoards: string[];   // 昨日前列板块代码
  todayScore: number;             // 当前板块今日评分
  yesterdayScore?: number;        // 当前板块昨日评分
  isHighPosition?: boolean;       // 是否处于近20日相对高位
  diffusionRatio?: number;        // 产业链扩散度
}

/**
 * 判定板块资金方向迁移状态
 */
export function detectCapitalMigration(input: MigrationInput): {
  type: CapitalMigrationType;
  reasons: string[];
} {
  const {
    todayTopBoards,
    yesterdayTopBoards,
    todayScore,
    yesterdayScore = todayScore,
    isHighPosition = false,
    diffusionRatio = 0.5,
  } = input;

  const reasons: string[] = [];

  // 计算今日与昨日前列重合度
  const overlap = todayTopBoards.filter((b) => yesterdayTopBoards.includes(b)).length;
  const overlapRatio = yesterdayTopBoards.length > 0 ? overlap / yesterdayTopBoards.length : 0;

  // 1. 降温判定
  if (todayScore < 45 && yesterdayScore >= 70) {
    reasons.push('昨日强势但今日活跃度与涨幅断崖下滑，资金明显降温离场');
    return { type: 'cooling', reasons };
  }

  // 2. 扩散判定
  if (todayScore >= 75 && diffusionRatio >= 0.7) {
    reasons.push('不仅核心股维持强度，整个板块与产业链各环节均出现同步扩散');
    return { type: 'diffusion', reasons };
  }

  // 3. 高低切换判定
  if (overlapRatio <= 0.3 && !isHighPosition && todayScore >= 70) {
    reasons.push('前期高位板块退烧，资金转向低位启动/补涨方向（高低切换）');
    return { type: 'high_low_switch', reasons };
  }

  // 4. 延续判定
  if (overlapRatio >= 0.5 && todayScore >= 70) {
    reasons.push('昨日强势主线今日继续占据领涨前列，资金承接与惯性良好');
    return { type: 'continuation', reasons };
  }

  // 5. 轮动判定
  reasons.push('领涨板块日内轮转速度快，暂未形成持续深度抱团的单极主线');
  return { type: 'rotation', reasons };
}
