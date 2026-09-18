/**
 * 板块内部身位识别模型（设计方案 v1.1 第十节）
 * 不再只定义单一“龙头”，而是细分六大核心身位：
 * 1. 情绪核心 (emotion_core)：首板早或弹性大，最具短线带动性
 * 2. 连板核心 (limit_core)：连板高度最高，空间标杆
 * 3. 容量核心 (capacity_core)：大市值、大成交，机构与大资金主战场（中军）
 * 4. 趋势核心 (trend_core)：中期走势平稳向上，波段形态完整
 * 5. 低位启动/补涨 (starter)：前期滞涨，今日首次放量突破
 * 6. 跟风 (follower)：明显弱于板块，缺乏独立主动性
 */

import { computeDistanceToLimit } from './marketBreadth';

export type StockRoleType =
  | 'emotion_core'
  | 'limit_core'
  | 'capacity_core'
  | 'trend_core'
  | 'starter'
  | 'follower';

export const STOCK_ROLE_DESC: Record<StockRoleType, { label: string; tagCls: string; desc: string }> = {
  emotion_core: { label: '情绪核心', tagCls: 'tag-up', desc: '领涨先锋，上攻坚决，带动短线情绪' },
  limit_core: { label: '连板核心', tagCls: 'tag-up', desc: '板块连板高度标杆，封板稳定' },
  capacity_core: { label: '容量核心', tagCls: 'tag-accent', desc: '大市值大成交中军，承载大资金沉淀' },
  trend_core: { label: '趋势核心', tagCls: 'tag-accent', desc: '波段趋势向上，均线良性发散' },
  starter: { label: '低位启动', tagCls: 'tag', desc: '低位滞涨首次放量突破，具补涨潜力' },
  follower: { label: '跟风', tagCls: 'tag-faint', desc: '被动跟随板块，主动性与成交偏弱' },
};

export interface StockRoleInput {
  code: string;
  name: string;
  changePct: number;          // 今日涨跌幅 %
  amount: number;             // 成交额（元或亿元，与板块同量纲）
  marketCap?: number;         // 总市值（元或亿元）
  ladder?: number;            // 连板数
  isLimitUp?: boolean;        // 今日是否封死涨停
  amountGrowthPct?: number;   // 成交额增速 %
  past20dChangePct?: number;  // 近20日累计涨幅 %
}

export interface SectorContext {
  sectorAvgChangePct: number; // 板块整体涨跌幅 %
  totalMembers: number;       // 成分总数
  maxLadderInSector: number;  // 板块最高连板
  memberAmounts: number[];    // 板块各成员成交额数组（用于计算成交排名/分位数）
  memberMarketCaps?: number[];// 板块各成员市值数组
}

export interface StockRoleResult {
  role: StockRoleType;
  label: string;
  reasons: string[];
}

/**
 * 判定个股在所属板块内部的身位
 */
export function identifyStockRole(stock: StockRoleInput, ctx: SectorContext): StockRoleResult {
  const {
    changePct,
    amount,
    marketCap = 0,
    ladder = 1,
    isLimitUp = false,
    amountGrowthPct = 0,
    past20dChangePct = 0,
  } = stock;

  const { sectorAvgChangePct, maxLadderInSector, memberAmounts, memberMarketCaps = [] } = ctx;

  const reasons: string[] = [];

  // 计算成交额在板块内的分位数与排名
  const sortedAmounts = [...memberAmounts].sort((a, b) => b - a);
  const amountRank = sortedAmounts.indexOf(amount) + 1;
  const isTopAmount = amountRank >= 1 && (amountRank <= 3 || (sortedAmounts.length > 0 && amountRank / sortedAmounts.length <= 0.1));

  // 计算市值在板块内的排名
  const sortedCaps = [...memberMarketCaps].sort((a, b) => b - a);
  const capRank = memberMarketCaps.length > 0 ? sortedCaps.indexOf(marketCap) + 1 : 999;
  const isTopCap = capRank >= 1 && (capRank <= 3 || (sortedCaps.length > 0 && capRank / sortedCaps.length <= 0.15));

  // 统一计算不同市场涨幅限制与相对涨停状态（主板10%、双创20%、北交所30%、ST 5%）
  const { limitPct, distanceToLimit, isLimitUp: calcLimitUp } = computeDistanceToLimit(stock.code, changePct, stock.name);
  const realLimitUp = isLimitUp || calcLimitUp;
  const relStrength = (limitPct > 0) ? changePct / (limitPct * 100) : 0;

  // 1. 连板核心：拥有板块内最高连板且连板 >= 2
  if (ladder >= 2 && ladder === maxLadderInSector && (realLimitUp || distanceToLimit <= 0.5)) {
    reasons.push(`连板高度达到 ${ladder} 板，为板块内最高连板空间标杆`);
    return { role: 'limit_core', label: STOCK_ROLE_DESC.limit_core.label, reasons };
  }

  // 2. 情绪核心：今日触板或相对板度 >= 85%（大幅领跑板块），且不是大市值大象
  if ((realLimitUp || relStrength >= 0.85) && changePct >= sectorAvgChangePct + 3 && !isTopCap) {
    reasons.push(`涨幅 +${changePct.toFixed(2)}% 大幅领跑板块，具备短线主动攻击性与带动性`);
    return { role: 'emotion_core', label: STOCK_ROLE_DESC.emotion_core.label, reasons };
  }

  // 3. 容量核心（中军）：市值和成交双前列，且今日表现稳健
  if ((isTopAmount || isTopCap) && changePct >= -1) {
    reasons.push(`板块成交排名第 ${amountRank || 1}位，市值规模较大，具备大资金承接力（容量中军）`);
    return { role: 'capacity_core', label: STOCK_ROLE_DESC.capacity_core.label, reasons };
  }

  // 4. 低位启动/补涨：近20日相对滞后，今日放量明显走强
  if (past20dChangePct <= 10 && amountGrowthPct >= 40 && changePct >= Math.max(3.0, sectorAvgChangePct)) {
    reasons.push(`近20日涨幅仅 +${past20dChangePct.toFixed(1)}% 处于低位，今日放量(+${amountGrowthPct.toFixed(0)}%)启动上行`);
    return { role: 'starter', label: STOCK_ROLE_DESC.starter.label, reasons };
  }

  // 5. 趋势核心：中期平稳上涨且今日走势良好
  if (past20dChangePct >= 20 && changePct >= 0) {
    reasons.push(`近20日稳健上行 +${past20dChangePct.toFixed(1)}%，均线与走势结构良好`);
    return { role: 'trend_core', label: STOCK_ROLE_DESC.trend_core.label, reasons };
  }

  // 6. 跟风：弱于板块
  if (changePct < sectorAvgChangePct - 1.5 || (changePct <= 0 && sectorAvgChangePct >= 2.0)) {
    reasons.push(`涨幅明显落后于板块均值(${sectorAvgChangePct.toFixed(2)}%)，缺少主动买盘`);
    return { role: 'follower', label: STOCK_ROLE_DESC.follower.label, reasons };
  }

  // 默认归入正常跟随或普通角色
  reasons.push('表现与板块均值基本同步');
  return { role: 'follower', label: STOCK_ROLE_DESC.follower.label, reasons };
}
