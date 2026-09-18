/**
 * 题材与板块生命周期状态机模型（设计方案 v1.1 第八节）
 * 七大生命周期阶段：
 * 潜伏 (lurking) → 启动 (starting) → 扩散 (diffusing) → 加速 (accelerating) → 高潮 (climax) → 分化 (diverging) → 退潮 (retreating)
 * 支持记录「上一状态 → 当前状态」的状态跃迁追踪与事实证据链生成。
 */

export type LifecycleStage =
  | 'lurking'      // 潜伏
  | 'starting'     // 启动
  | 'diffusing'    // 扩散
  | 'accelerating' // 加速
  | 'climax'       // 高潮
  | 'diverging'    // 分化
  | 'retreating';  // 退潮

export interface LifecycleMeta {
  label: string;
  tagCls: string;
  order: number;
  desc: string;
}

export const LIFECYCLE_META: Record<LifecycleStage, LifecycleMeta> = {
  lurking: { label: '潜伏期', tagCls: 'tag', order: 1, desc: '价格未显突破，成交温和活跃，少数核心先行' },
  starting: { label: '启动期', tagCls: 'tag-accent', order: 2, desc: '核心率先突破，首板/强势股出现，板块开始放量' },
  diffusing: { label: '扩散期', tagCls: 'tag-up', order: 3, desc: '核心稳固，中军放量跟随，上涨家数显著放大' },
  accelerating: { label: '加速期', tagCls: 'tag-up', order: 4, desc: '连板梯队形成，涨停数量增多，板块排名靠前' },
  climax: { label: '高潮期', tagCls: 'tag-up', order: 5, desc: '一致性极高，后排大面积跟随，注意筹码兑现' },
  diverging: { label: '分化期', tagCls: 'tag-warn', order: 6, desc: '核心仍抗跌但后排掉队，炸板率上升，高低切换' },
  retreating: { label: '退潮期', tagCls: 'tag-down', order: 7, desc: '核心补跌，宽度大幅萎缩，亏钱效应蔓延，宜防守' },
};

export interface LifecycleInput {
  changePct: number;          // 板块今日涨跌幅 %
  amountGrowthPct?: number | null; // 成交额较历史增速 %（缺失为 null，不捏造）
  upRatio: number;            // 上涨家数占比 (0~1)
  limitUpCount: number;       // 涨停家数
  brokenBoardCount?: number | null; // 炸板家数
  maxLadder?: number;         // 最高连板数
  leaderPct?: number;         // 领涨龙头涨跌幅 %
  previousStage?: LifecycleStage; // 前期状态
}

export interface LifecycleResult {
  currentStage: LifecycleStage;
  previousStage?: LifecycleStage;
  transitionText: string;     // 如 "扩散 → 加速" 或 "加速期"
  evidence: string[];         // 判定事实依据
}

/**
 * 判定板块或题材当前的生命周期阶段
 */
export function detectLifecycle(input: LifecycleInput): LifecycleResult {
  const {
    changePct,
    amountGrowthPct,
    upRatio,
    limitUpCount,
    brokenBoardCount,
    maxLadder = 1,
    leaderPct = changePct,
    previousStage,
  } = input;

  const evidence: string[] = [];
  let currentStage: LifecycleStage = 'lurking';

  // 1. 退潮期判定：板块大跌或核心股补跌、宽度极低、炸板多
  if (changePct <= -1.5 || upRatio <= 0.28 || (leaderPct < 0 && changePct < 0 && upRatio < 0.4)) {
    currentStage = 'retreating';
    evidence.push(`板块跌幅达 ${changePct.toFixed(2)}% 且上涨家数仅 ${(upRatio * 100).toFixed(0)}%`);
    if (leaderPct < 0) evidence.push('核心股走弱进入补跌调整');
  }
  // 2. 高潮期判定：超高一致性、涨停多、放量大
  else if (upRatio >= 0.82 && limitUpCount >= 4 && (amountGrowthPct == null || amountGrowthPct >= 40)) {
    currentStage = 'climax';
    evidence.push(`板块上涨家数占比 ${(upRatio * 100).toFixed(0)}%，涨停达 ${limitUpCount} 家`);
    if (typeof amountGrowthPct === 'number') evidence.push(`成交显著放量 (+${amountGrowthPct.toFixed(0)}%)，情绪一致性极高`);
  }
  // 3. 分化期判定：核心仍强但后排掉队，或炸板较多
  else if (
    (previousStage === 'climax' || previousStage === 'accelerating') &&
    (upRatio <= 0.55 || (typeof brokenBoardCount === 'number' && brokenBoardCount >= 2))
  ) {
    currentStage = 'diverging';
    evidence.push(`后排个股出现掉队(上涨占比降至 ${(upRatio * 100).toFixed(0)}%)`);
    if (typeof brokenBoardCount === 'number' && brokenBoardCount >= 2) evidence.push(`炸板家数增多(${brokenBoardCount}家)，内部强弱分化`);
  }
  // 4. 加速期判定：连板梯队健全、涨停>=2、核心加速
  else if (limitUpCount >= 2 && maxLadder >= 2 && changePct >= 2.0 && upRatio >= 0.65) {
    currentStage = 'accelerating';
    evidence.push(`形成连板梯队(最高${maxLadder}板)，涨停${limitUpCount}家`);
    evidence.push(`板块涨幅 +${changePct.toFixed(2)}%，主线处于加速推进`);
  }
  // 5. 扩散期判定：中军跟随，上涨家数显著放大但涨停数量还在积累
  else if (changePct >= 1.2 && upRatio >= 0.60 && (amountGrowthPct == null || amountGrowthPct >= 15)) {
    currentStage = 'diffusing';
    evidence.push(`板块上涨比重 ${(upRatio * 100).toFixed(0)}% 明显扩散${typeof amountGrowthPct === 'number' ? `，成交放量 +${amountGrowthPct.toFixed(0)}%` : ''}`);
    evidence.push('核心与中军形成良好正向互动');
  }
  // 6. 启动期判定：核心率先走强突破，首板或强势出现
  else if (leaderPct >= 4.5 && (limitUpCount >= 1 || (typeof amountGrowthPct === 'number' && amountGrowthPct >= 20) || changePct >= 1.0)) {
    currentStage = 'starting';
    evidence.push(`领涨核心大涨 +${leaderPct.toFixed(2)}%，首板/强势突破确立`);
    evidence.push('板块放量启动，关注后排是否同步扩散');
  }
  // 7. 潜伏期：价格波动较小，但成交温和活跃
  else {
    currentStage = 'lurking';
    evidence.push('价格整体仍在平台或底部震荡，波动相对平缓');
    if (typeof amountGrowthPct === 'number' && amountGrowthPct > 0) evidence.push(`成交活跃度开始温和回升(+${amountGrowthPct.toFixed(0)}%)`);
  }

  // 状态转移文案
  let transitionText = LIFECYCLE_META[currentStage].label;
  if (previousStage && previousStage !== currentStage) {
    transitionText = `${LIFECYCLE_META[previousStage].label} → ${LIFECYCLE_META[currentStage].label}`;
  }

  return {
    currentStage,
    previousStage,
    transitionText,
    evidence,
  };
}
