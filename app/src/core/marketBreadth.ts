/**
 * 市场全景与宏观水温计算模型（设计方案 v1.1 第四节）
 * 包含：
 * 1. 市场宽度计算（涨跌比、强势股/弱势股占比、涨停/跌停/炸板率）
 * 2. 盘中成交量能相对强度（同时间点相对历史均量 VR_intraday 与收盘 VR_close）
 * 3. 短线情绪状态机（增强 / 活跃 / 分歧 / 弱化 / 退潮）
 * 4. 市场环境状态机（放量普涨 / 放量结构活跃 / 缩量震荡 / 权重分化 / 高位分歧 / 情绪退潮 / 极端风险）
 */

/** 短线情绪状态 */
export type SentimentState = 'strengthening' | 'active' | 'divergent' | 'weakening' | 'retreating';

export const SENTIMENT_STATE_DESC: Record<SentimentState, { label: string; tagCls: string; desc: string }> = {
  strengthening: { label: '情绪增强', tagCls: 'tag-up', desc: '连板梯队扩张，涨停扩散，炸板率低' },
  active: { label: '情绪活跃', tagCls: 'tag-accent', desc: '赚钱效应良好，热点有承接，梯队良性' },
  divergent: { label: '高位分歧', tagCls: 'tag-warn', desc: '炸板率抬升，连板晋级受阻，多空博弈加剧' },
  weakening: { label: '情绪弱化', tagCls: 'tag-warn', desc: '跌停开始增多，亏钱效应蔓延，接力意愿下降' },
  retreating: { label: '情绪退潮', tagCls: 'tag-down', desc: '高位股集中补跌，破位扩散，防御观望为主' },
};

/** 市场宏观环境状态 */
export type EnvironmentState =
  | 'bull_surge'       // 放量普涨
  | 'struct_active'    // 放量结构活跃
  | 'volume_shrink'    // 缩量震荡
  | 'weight_diverge'   // 权重分化
  | 'high_divergence'  // 高位分歧
  | 'sentiment_retreat'// 情绪退潮
  | 'extreme_risk';    // 极端风险

export const ENV_STATE_DESC: Record<EnvironmentState, { label: string; tagCls: string; desc: string }> = {
  bull_surge: { label: '放量普涨', tagCls: 'tag-up', desc: '成交显著放量，个股普涨，赚钱效应极佳' },
  struct_active: { label: '放量结构活跃', tagCls: 'tag-accent', desc: '量能充沛，主线板块聚焦，多头结构健康' },
  volume_shrink: { label: '缩量震荡', tagCls: 'tag', desc: '交投相对平淡，资金观望，局部轮动为主' },
  weight_diverge: { label: '权重分化', tagCls: 'tag-warn', desc: '指数或权重护盘，多数个股滞涨，结构失真' },
  high_divergence: { label: '高位分歧', tagCls: 'tag-warn', desc: '分歧加剧，炸板率升高，警惕冲高回落' },
  sentiment_retreat: { label: '情绪退潮', tagCls: 'tag-down', desc: '热点降温，高位兑现，赚钱效应骤降' },
  extreme_risk: { label: '极端风险', tagCls: 'tag-down', desc: '大跌/跌停家数激增，流动性承压，严格控仓' },
};

/** 市场宽度入参 */
export interface MarketBreadthInput {
  upCount: number;
  downCount: number;
  flatCount: number;
  strongCount?: number; // 涨幅 >= 5% 家数
  weakCount?: number;   // 跌幅 <= -5% 家数
}

/** 市场宽度输出指标 */
export interface MarketBreadthResult {
  totalCount: number;
  breadthRatio: number; // (上涨 + 0.5 * 平盘) / 总家数，[0, 1]
  upRatio: number;      // 上涨占比
  downRatio: number;    // 下跌占比
  strongRatio: number;  // 涨幅 >= 5% 占比
  weakRatio: number;    // 跌幅 <= -5% 占比
}

/**
 * 计算市场宽度指标
 */
export function computeMarketBreadth(input: MarketBreadthInput): MarketBreadthResult {
  const { upCount, downCount, flatCount, strongCount = 0, weakCount = 0 } = input;
  const total = upCount + downCount + flatCount;
  if (total <= 0) {
    return { totalCount: 0, breadthRatio: 0.5, upRatio: 0, downRatio: 0, strongRatio: 0, weakRatio: 0 };
  }
  const breadthRatio = (upCount + 0.5 * flatCount) / total;
  return {
    totalCount: total,
    breadthRatio: +breadthRatio.toFixed(4),
    upRatio: +(upCount / total).toFixed(4),
    downRatio: +(downCount / total).toFixed(4),
    strongRatio: +(strongCount / total).toFixed(4),
    weakRatio: +(weakCount / total).toFixed(4),
  };
}

/**
 * 获取个股所属板块涨跌幅限制比例（根据代码前缀与 ST 标记）
 * - ST / *ST：5%
 * - 创业板（300/301）、科创板（688）：20%
 * - 北交所（8/4/920）：30%
 * - 主板普通股（60/00）：10%
 */
export function getStockLimitPct(code: string, name?: string): number {
  if (name && (name.includes('ST') || name.includes('*ST'))) return 0.05;
  if (code.startsWith('300') || code.startsWith('301') || code.startsWith('688')) return 0.20;
  if (code.startsWith('8') || code.startsWith('4') || code.startsWith('920')) return 0.30;
  return 0.10;
}

/**
 * 计算相对涨停距离与触板状态
 * distanceToLimit = limitPct * 100 - changePct
 * 若距离 <= 0.25% 判定为触板/涨停
 */
export function computeDistanceToLimit(
  code: string,
  changePct: number,
  name?: string
): { limitPct: number; distanceToLimit: number; isLimitUp: boolean } {
  const limitPct = getStockLimitPct(code, name);
  const maxPct = limitPct * 100;
  const distanceToLimit = Math.max(0, +(maxPct - changePct).toFixed(2));
  const isLimitUp = distanceToLimit <= 0.25;
  return { limitPct, distanceToLimit, isLimitUp };
}

/**
 * 盘中同时间点成交量能相对强度（VR_intraday / VR_close）
 * @param currentTurnover 当前累计成交额（亿元）
 * @param timeStr 当前时间 'HH:mm'（若 >= 15:00 则为收盘比较）
 * @param historicalAvgTurnover 过去20日同时间点（或全天）平均累计成交额（亿元），缺失传 null
 */
export function computeVolumeRatio(
  currentTurnover: number,
  timeStr: string,
  historicalAvgTurnover?: number | null,
): { vr: number | null; isClose: boolean; desc: string } {
  const isClose = timeStr >= '15:00';
  if (historicalAvgTurnover == null || historicalAvgTurnover <= 0 || currentTurnover <= 0) {
    return { vr: null, isClose, desc: '缺少历史同期量能基准' };
  }
  const vr = +(currentTurnover / historicalAvgTurnover).toFixed(2);
  let desc = '成交持平历史同期';
  if (vr >= 1.3) desc = '较历史同期显著放量';
  else if (vr >= 1.1) desc = '较历史同期温和放量';
  else if (vr <= 0.75) desc = '较历史同期显著缩量';
  else if (vr <= 0.9) desc = '较历史同期温和缩量';

  return { vr, isClose, desc };
}

/** 短线情绪入参 */
export interface SentimentInput {
  limitUpCount: number;               // 涨停家数
  limitDownCount: number;             // 跌停家数
  brokenBoardCount?: number | null;   // 炸板家数（无真实接口时传入 null，不捏造）
  maxLadder?: number;                 // 最高连板数
  ladderCount3Plus?: number;          // 3板及以上家数
  promotedCount?: number | null;      // 连板晋级数
  yesterdayLimitUp?: number | null;   // 昨日连板池总数
}

/**
 * 短线情绪状态判定
 */
export function computeSentimentState(input: SentimentInput): {
  state: SentimentState;
  brokenBoardRate: number | null;
  promotionRate: number | null;
  reasons: string[];
} {
  const {
    limitUpCount,
    limitDownCount,
    brokenBoardCount,
    maxLadder = 1,
    ladderCount3Plus = 0,
    promotedCount,
    yesterdayLimitUp,
  } = input;

  const hasBrokenData = typeof brokenBoardCount === 'number' && !isNaN(brokenBoardCount);
  const totalZtAttempts = hasBrokenData ? limitUpCount + brokenBoardCount : 0;
  const brokenBoardRate = hasBrokenData && totalZtAttempts > 0 ? +(brokenBoardCount / totalZtAttempts).toFixed(4) : null;
  const promotionRate =
    yesterdayLimitUp && yesterdayLimitUp > 0 && promotedCount != null
      ? +(promotedCount / yesterdayLimitUp).toFixed(4)
      : null;

  const reasons: string[] = [];
  if (!hasBrokenData) {
    reasons.push('（炸板数据暂缺，仅由涨跌停与连板梯队定性）');
  }

  // 1. 退潮判定
  if (limitDownCount >= 15 || (limitDownCount > limitUpCount && limitDownCount >= 8)) {
    reasons.push(`跌停数量激增(${limitDownCount}家)，亏钱效应显著`);
    return { state: 'retreating', brokenBoardRate, promotionRate, reasons };
  }
  if (brokenBoardRate != null && brokenBoardRate >= 0.45 && limitUpCount < 25) {
    reasons.push(`炸板率畸高(${(brokenBoardRate * 100).toFixed(1)}%)且涨停数量较少`);
    return { state: 'retreating', brokenBoardRate, promotionRate, reasons };
  }

  // 2. 弱化判定
  if (limitDownCount >= 6 && limitUpCount <= 30) {
    reasons.push(`跌停偏多(${limitDownCount}家)，涨停承接不足`);
    return { state: 'weakening', brokenBoardRate, promotionRate, reasons };
  }
  if (brokenBoardRate != null && brokenBoardRate >= 0.35 && maxLadder <= 3) {
    reasons.push(`炸板率较高(${(brokenBoardRate * 100).toFixed(1)}%)，高度板被压制`);
    return { state: 'weakening', brokenBoardRate, promotionRate, reasons };
  }

  // 3. 高位分歧判定
  if ((brokenBoardRate != null && brokenBoardRate >= 0.28) || (maxLadder >= 4 && hasBrokenData && brokenBoardCount >= 12)) {
    reasons.push(`高位梯队分歧加剧${brokenBoardRate != null ? `，炸板率 ${(brokenBoardRate * 100).toFixed(1)}%` : ''}`);
    return { state: 'divergent', brokenBoardRate, promotionRate, reasons };
  }

  // 4. 增强判定
  const isBrokenLow = brokenBoardRate == null || brokenBoardRate <= 0.18;
  if (limitUpCount >= 55 && isBrokenLow && (maxLadder >= 4 || ladderCount3Plus >= 3)) {
    reasons.push(`涨停家数达${limitUpCount}家，封板稳定，梯队健全(最高${maxLadder}板)`);
    return { state: 'strengthening', brokenBoardRate, promotionRate, reasons };
  }

  // 5. 默认归入活跃
  reasons.push(`涨停${limitUpCount}家，最高${maxLadder}板，情绪交投正常`);
  return { state: 'active', brokenBoardRate, promotionRate, reasons };
}

/**
 * 获取环境状态的元信息（支持根据 vr 是否缺失进行量能语义脱敏，避免 vr == null 时给出带量能含义的状态）
 */
export function getEnvironmentMeta(
  state: EnvironmentState,
  vr: number | null
): { label: string; tagCls: string; desc: string } {
  const base = ENV_STATE_DESC[state];
  if (vr != null) return base;

  // vr === null 时去除强量能动词，降级为基于市场广度与情绪的审慎定性
  if (state === 'bull_surge') {
    return { label: '广度普涨', tagCls: base.tagCls, desc: '上涨个股超六成，市场广度良好（量能基准待建立）' };
  }
  if (state === 'struct_active') {
    return { label: '结构活跃', tagCls: base.tagCls, desc: '局部主线聚焦，多头结构健康（量能基准待建立）' };
  }
  if (state === 'volume_shrink') {
    return { label: '多空震荡', tagCls: base.tagCls, desc: '交投处于观望震荡区间（量能基准待建立）' };
  }
  return base;
}

/** 市场环境定性输入 */
export interface MarketEnvironmentInput {
  vr: number | null;           // 量比 VR（无历史基准时为 null）
  breadth: MarketBreadthResult;// 市场宽度
  sentiment: SentimentState;   // 短线情绪
  limitUpCount: number;
  limitDownCount: number;
  indexChangePct?: number;     // 代表性指数（如上证或沪深300）涨跌幅 %
}

/** 市场环境定性输出 */
export interface EnvironmentStateResult {
  state: EnvironmentState;
  label: string;
  tagCls: string;
  desc: string;
  reasons: string[];
}

/**
 * 市场宏观环境定性判定状态机
 */
export function computeEnvironmentState(input: MarketEnvironmentInput): EnvironmentStateResult {
  const { vr, breadth, sentiment, limitUpCount = 0, limitDownCount, indexChangePct = 0 } = input;
  const reasons: string[] = [];

  // 1. 极端风险
  if (breadth.weakRatio >= 0.25 || limitDownCount >= 30 || (vr != null && vr >= 1.1 && breadth.breadthRatio <= 0.2)) {
    reasons.push(`大跌股票占比(${(breadth.weakRatio * 100).toFixed(1)}%)过高或跌停达${limitDownCount}家`);
    const meta = getEnvironmentMeta('extreme_risk', vr);
    return { state: 'extreme_risk', ...meta, reasons };
  }

  // 2. 情绪退潮
  if (sentiment === 'retreating' || (breadth.breadthRatio < 0.35 && limitDownCount >= 10)) {
    reasons.push(`短线情绪进入退潮期，跌停增加，赚钱效应被压制`);
    const meta = getEnvironmentMeta('sentiment_retreat', vr);
    return { state: 'sentiment_retreat', ...meta, reasons };
  }

  // 3. 高位分歧（短线情绪分歧加剧，获利盘兑现）
  if (sentiment === 'divergent') {
    reasons.push(`短线分歧加剧${vr != null ? `(量能 ${vr}x)` : ''}，获利盘兑现增加`);
    const meta = getEnvironmentMeta('high_divergence', vr);
    return { state: 'high_divergence', ...meta, reasons };
  }

  // 4. 普涨格局（放量普涨 / 广度普涨）
  if (breadth.breadthRatio >= 0.65) {
    if (vr != null && vr >= 1.1) {
      reasons.push(`量能相对强度 ${vr}x，上涨家数占比 ${(breadth.breadthRatio * 100).toFixed(1)}%`);
    } else {
      reasons.push(`上涨家数占比 ${(breadth.breadthRatio * 100).toFixed(1)}%，广度良好（量能基准暂缺，按广度定性）`);
    }
    const meta = getEnvironmentMeta('bull_surge', vr);
    return { state: 'bull_surge', ...meta, reasons };
  }

  // 5. 权重分化（指数涨但个股多数下跌）
  if (breadth.breadthRatio < 0.45 && indexChangePct >= 0.2) {
    reasons.push(`主要指数翻红(+${indexChangePct}%)，但市场宽度仅${(breadth.breadthRatio * 100).toFixed(1)}%，权重拉抬为主`);
    const meta = getEnvironmentMeta('weight_diverge', vr);
    return { state: 'weight_diverge', ...meta, reasons };
  }

  // 6. 缩量震荡：明确量能萎缩观望（必须满足量能数据有效且 <= 0.9）
  if (vr != null && vr <= 0.9) {
    reasons.push(`量能萎缩(${vr}x)，交投处于震荡观望区间`);
    const meta = getEnvironmentMeta('volume_shrink', vr);
    return { state: 'volume_shrink', ...meta, reasons };
  }

  // 7. 结构活跃（放量结构活跃 / 结构活跃）
  // 必须具备：宽度健康(>=0.48)；或者短线情绪明确增强(strengthening) / 局部热点聚焦(涨停>=35)
  const hasThemeFocus = sentiment === 'strengthening' || limitUpCount >= 35;
  if (breadth.breadthRatio >= 0.48 || hasThemeFocus) {
    reasons.push(`${vr != null ? `量能适度扩张(${vr}x)，` : ''}局部热点聚集且结构健康`);
    const meta = getEnvironmentMeta('struct_active', vr);
    return { state: 'struct_active', ...meta, reasons };
  }

  // 8. 震荡兜底（无量能时为多空震荡，有量能平淡时为量能平淡震荡）
  reasons.push(vr != null ? `量能平淡(${vr}x)，交投处于震荡观望区间` : `交投处于震荡观望区间（量能基准暂缺）`);
  const meta = getEnvironmentMeta('volume_shrink', vr);
  return { state: 'volume_shrink', ...meta, reasons };
}
