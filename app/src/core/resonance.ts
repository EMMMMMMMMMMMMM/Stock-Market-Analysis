/**
 * 个股与板块共振模型及量价风险提示（设计方案 v1.1 第十一节、第十二节）
 * 包含：
 * 1. 五维共振评分（相对强弱 30% + 量价配合 25% + 分时同步 20% + 板块扩散 15% + 身位核心度 10%）
 * 2. 五大共振状态（主动领涨 / 健康同步 / 正常跟随 / 独立走强 / 明显滞涨）
 * 3. 三大量价风险提示（高位放量滞涨 / 板块强个股弱 / 板块虚胖）
 */
import type { StockRoleType } from './stockRole';

export type ResonanceState =
  | 'active_lead'           // 主动领涨
  | 'healthy_sync'          // 健康同步
  | 'normal_follow'         // 正常跟随
  | 'independent_strength'  // 独立走强
  | 'lagging';              // 明显滞涨

export const RESONANCE_STATE_DESC: Record<ResonanceState, { label: string; tagCls: string; desc: string }> = {
  active_lead: { label: '主动领涨', tagCls: 'tag-up', desc: '持续强于所属板块，进攻主动性与带动性极强' },
  healthy_sync: { label: '健康同步', tagCls: 'tag-accent', desc: '与板块同向上扬，涨幅与量价配合协调' },
  normal_follow: { label: '正常跟随', tagCls: 'tag', desc: '跟随板块节奏运行，被动跟随居多' },
  independent_strength: { label: '独立走强', tagCls: 'tag-warn', desc: '个股走强但所属板块未协同，需防孤军深入' },
  lagging: { label: '明显滞涨', tagCls: 'tag-down', desc: '板块强势但个股明显落后，买盘主动性偏弱' },
};

export interface ResonanceInput {
  stockCode: string;
  stockName: string;
  stockChangePct: number;    // 个股涨跌幅 %
  sectorChangePct: number;   // 板块涨跌幅 %
  volumeRatio?: number;      // 个股量比（如 1.5）
  intradaySyncScore?: number;// 分时同步度 (0~100，默认 70)
  sectorUpRatio: number;     // 板块上涨家数占比 (0~1)
  stockRole: StockRoleType;  // 个股身位
  isHighPosition?: boolean;  // 是否处于近20日高位
  openPct?: number;          // 今日开盘涨幅 %
  highPct?: number;          // 今日最高涨幅 %
  isFakeBoom?: boolean;      // 所属板块是否虚胖
}

export interface ResonanceResult {
  score: number;             // 共振评分 [0, 100]
  state: ResonanceState;
  stateLabel: string;
  evidence: string[];        // 事实依据
  riskAlerts: string[];      // 风险提示
}

/**
 * 计算个股与板块共振模型
 */
export function computeResonance(input: ResonanceInput): ResonanceResult {
  const {
    stockChangePct,
    sectorChangePct,
    volumeRatio = 1.0,
    intradaySyncScore = 70,
    sectorUpRatio,
    stockRole,
    isHighPosition = false,
    highPct = stockChangePct,
    isFakeBoom = false,
  } = input;

  const diff = stockChangePct - sectorChangePct; // 相对板块强弱超额
  const evidence: string[] = [];
  const riskAlerts: string[] = [];

  // 1. 相对强弱评分 (30%)
  let relativeScore = 50;
  if (diff >= 3.0) relativeScore = 95;
  else if (diff >= 1.0) relativeScore = 85;
  else if (diff >= -0.5) relativeScore = 70;
  else if (diff >= -2.0) relativeScore = 45;
  else relativeScore = 20;

  // 2. 量价配合评分 (25%)
  let volumeScore = 50;
  if (stockChangePct > 0) {
    if (volumeRatio >= 1.8) volumeScore = 90;
    else if (volumeRatio >= 1.2) volumeScore = 80;
    else if (volumeRatio >= 0.8) volumeScore = 65;
    else volumeScore = 40; // 缩量上涨
  } else {
    if (volumeRatio >= 1.5) volumeScore = 30; // 放量下跌
    else volumeScore = 50;
  }

  // 3. 分时同步评分 (20%)
  const syncScore = Math.min(100, Math.max(0, intradaySyncScore));

  // 4. 板块扩散评分 (15%)
  let diffusionScore = 50;
  if (sectorUpRatio >= 0.75) diffusionScore = 90;
  else if (sectorUpRatio >= 0.55) diffusionScore = 75;
  else if (sectorUpRatio >= 0.40) diffusionScore = 50;
  else diffusionScore = 25;

  // 5. 身位核心度评分 (10%)
  let roleScore = 50;
  if (stockRole === 'emotion_core' || stockRole === 'limit_core') roleScore = 95;
  else if (stockRole === 'capacity_core') roleScore = 85;
  else if (stockRole === 'trend_core' || stockRole === 'starter') roleScore = 75;
  else roleScore = 40;

  // 综合得分
  const score = Math.round(
    relativeScore * 0.3 +
    volumeScore * 0.25 +
    syncScore * 0.2 +
    diffusionScore * 0.15 +
    roleScore * 0.1
  );

  // 状态判定
  let state: ResonanceState = 'normal_follow';

  // 独立走强：个股大幅上涨，但所属板块并不同步上涨（如板块绿或微红，个股涨>3%）
  if (stockChangePct >= 3.5 && sectorChangePct <= 0.8 && sectorUpRatio <= 0.45) {
    state = 'independent_strength';
    evidence.push(`个股逆势走强(+${stockChangePct.toFixed(2)}%)，但板块涨幅仅${sectorChangePct.toFixed(2)}%，未形成集群合力`);
  }
  // 主动领涨：强于板块，且量价和核心地位配合
  else if (diff >= 1.5 && stockChangePct >= 3.0 && (stockRole === 'emotion_core' || stockRole === 'limit_core' || volumeRatio >= 1.3)) {
    state = 'active_lead';
    evidence.push(`超越板块涨幅 +${diff.toFixed(2)}%，交投活跃，具主动攻击带动性`);
  }
  // 明显滞涨：板块大涨，但个股明显落后
  else if (sectorChangePct >= 2.0 && diff <= -1.5) {
    state = 'lagging';
    evidence.push(`板块涨幅达 +${sectorChangePct.toFixed(2)}%，但个股仅 +${stockChangePct.toFixed(2)}%，落后板块超 1.5pp`);
  }
  // 健康同步：与板块同向上行，步调协调
  else if (stockChangePct > 0 && sectorChangePct > 0 && Math.abs(diff) <= 1.8) {
    state = 'healthy_sync';
    evidence.push(`个股(+${stockChangePct.toFixed(2)}%)与板块(+${sectorChangePct.toFixed(2)}%)同向共振，量价结构协调`);
  }
  // 正常跟随
  else {
    state = 'normal_follow';
    evidence.push(`跟随板块正常震荡，相对表现平稳`);
  }

  // 风险提示检验
  // 1. 高位放量滞涨 / 冲高回落
  const fallBack = highPct - stockChangePct;
  if (isHighPosition && volumeRatio >= 1.8 && (stockChangePct <= 1.5 || fallBack >= 3.0)) {
    riskAlerts.push('个股处于近20日高位且量比明显放大，涨幅推进有限或出现冲高回落，注意高位分歧');
  }

  // 2. 板块强但个股弱
  if (sectorChangePct >= 3.0 && stockChangePct <= 0.5) {
    riskAlerts.push('所属板块整体强势，但个股未形成有效共振跟随，承接力度不足');
  }

  // 3. 板块虚胖
  if (isFakeBoom) {
    riskAlerts.push('所属板块表观强势主要由个别权重拉抬，内部多数个股未同步上涨，警惕虚胖陷阱');
  }

  return {
    score,
    state,
    stateLabel: RESONANCE_STATE_DESC[state].label,
    evidence,
    riskAlerts,
  };
}
