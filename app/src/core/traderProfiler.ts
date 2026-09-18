/**
 * 交易者操作反推速查器 TraderProfiler 10 问分析引擎（设计方案 v1.1 第十九节）
 * 解决交易复盘中“还原当时盘面情境”的核心诉求：
 * ① 当时属于哪些板块/题材？
 * ② 当时这些板块处于什么市场排名？
 * ③ 当时板块的量能与宽度如何？
 * ④ 当时短线情绪和涨停梯队如何？
 * ⑤ 当时个股属于什么身位？
 * ⑥ 当时个股处于什么量价位置？
 * ⑦ 当时资金活跃方向是什么？
 * ⑧ 当时题材处于什么生命周期？
 * ⑨ 这些股票之间是否存在共同结构？（聚类提取）
 * ⑩ 次日及后续是否得到市场验证？
 */
import type { StockRoleType } from './stockRole';
import { STOCK_ROLE_DESC } from './stockRole';
import type { LifecycleStage } from './lifecycle';
import { LIFECYCLE_META } from './lifecycle';

/** 量价位置分类 */
export type PriceLocationType =
  | 'low_starter'     // 低位启动
  | 'platform_break'  // 平台突破
  | 'mid_trend'       // 趋势中段
  | 'high_accel'      // 高位加速
  | 'high_stagnation';// 高位滞涨

export const PRICE_LOCATION_DESC: Record<PriceLocationType, string> = {
  low_starter: '低位启动（近20日相对滞后，突破均线密集区）',
  platform_break: '平台突破（放量突破数周盘整箱体上沿）',
  mid_trend: '趋势中段（均线多头排列，回踩均线企稳）',
  high_accel: '高位加速（脱离成本区，连续阳线主升）',
  high_stagnation: '高位滞涨（高位放量但涨幅推进受阻）',
};

/** 单股反推输入快照 */
export interface StockProfilerSnapshot {
  code: string;
  name: string;
  baseDate: string;           // 基准日期 YYYY-MM-DD
  price: number;
  changePct: number;
  amount: number;             // 成交额（亿元）
  sectorCode: string;
  sectorName: string;
  themes: string[];           // 概念/题材标签
  sectorRank: number;         // 当日板块排名
  sectorRank3dAvg?: number;   // 近3日平均排名
  sectorAmountGrowthPct: number;// 板块成交增量 %
  sectorUpRatio: number;      // 板块上涨家数比
  marketSentiment: string;    // 当日大盘短线情绪（增强/活跃/分歧/弱化/退潮）
  maxMarketLadder: number;    // 当日市场最高连板
  stockRole: StockRoleType;   // 个股身位
  priceLocation: PriceLocationType;// 量价位置
  capitalDirection: string;   // 资金活跃方向（如「主线延续」、「高低切换」）
  lifecycle: LifecycleStage;  // 题材生命周期
  // 第 10 问验证数据（若有后续数据）
  nextDayChangePct?: number;  // 次日个股涨幅 %
  nextDaySectorChangePct?: number; // 次日板块涨幅 %
  next3dChangePct?: number;   // 3日累计涨幅 %
  next5dChangePct?: number;   // 5日累计涨幅 %
}

/** 单股 10 问结构化画像 */
export interface SingleStockProfile {
  code: string;
  name: string;
  q1_themes: string;          // ① 板块与题材
  q2_sectorRank: string;      // ② 当时板块排名
  q3_volumeBreadth: string;   // ③ 板块量能与宽度
  q4_sentimentLadder: string; // ④ 短线情绪与梯队
  q5_stockRole: string;       // ⑤ 个股身位
  q6_priceLocation: string;   // ⑥ 量价位置
  q7_capitalFlow: string;     // ⑦ 资金活跃方向
  q8_lifecycle: string;       // ⑧ 题材生命周期
  q10_validation: string;     // ⑩ 次日及后续验证
}

/** 共同结构聚类特征（第 9 问） */
export interface CommonStructureFeature {
  commonSectors: string[];    // 共同板块
  commonThemes: string[];     // 共同题材
  commonRoles: string[];      // 共同身位偏好
  commonLocations: string[];  // 共同量价形态
  insightSummary: string;     // 提炼的选股画像总结
}

/** 反推报告整体输出 */
export interface TraderProfilerReport {
  baseDate: string;
  stockCount: number;
  profiles: SingleStockProfile[];
  q9_commonStructure: CommonStructureFeature;
  overallValidationText: string;
}

/**
 * 运行 TraderProfiler 10 问反推分析
 */
export function runTraderProfilerAnalysis(
  snapshots: StockProfilerSnapshot[],
  baseDate: string,
): TraderProfilerReport {
  if (snapshots.length === 0) {
    return {
      baseDate,
      stockCount: 0,
      profiles: [],
      q9_commonStructure: {
        commonSectors: [],
        commonThemes: [],
        commonRoles: [],
        commonLocations: [],
        insightSummary: '无标的输入',
      },
      overallValidationText: '暂无数据',
    };
  }

  // 1. 生成单股 1~8 问与第 10 问解析
  const profiles: SingleStockProfile[] = snapshots.map((s) => {
    const q1 = `${s.sectorName} · 概念: ${s.themes.slice(0, 3).join('/') || '暂无'}`;
    const q2 = `当日排名: 第 ${s.sectorRank} 位${s.sectorRank3dAvg ? ` (近3日均第 ${s.sectorRank3dAvg.toFixed(1)} 位)` : ''}`;
    const q3 = `板块成交增速 +${s.sectorAmountGrowthPct.toFixed(0)}%，上涨家数占比 ${(s.sectorUpRatio * 100).toFixed(0)}%`;
    const q4 = `市场情绪: ${s.marketSentiment} · 最高板: ${s.maxMarketLadder}板`;
    const q5 = `${STOCK_ROLE_DESC[s.stockRole]?.label || '普通跟随'} (${STOCK_ROLE_DESC[s.stockRole]?.desc || ''})`;
    const q6 = PRICE_LOCATION_DESC[s.priceLocation] || '普通震荡区间';
    const q7 = s.capitalDirection || '正常轮动交投';
    const q8 = `${LIFECYCLE_META[s.lifecycle]?.label || '震荡期'} (${LIFECYCLE_META[s.lifecycle]?.desc || ''})`;

    let q10 = '次日及后续验证待观察';
    if (s.nextDayChangePct != null) {
      const nextDayText = `次日 ${s.nextDayChangePct >= 0 ? '+' : ''}${s.nextDayChangePct.toFixed(2)}% (板块 ${s.nextDaySectorChangePct != null ? `${s.nextDaySectorChangePct >= 0 ? '+' : ''}${s.nextDaySectorChangePct.toFixed(2)}%` : '—'})`;
      const next3dText = s.next3dChangePct != null ? ` · 3日 ${s.next3dChangePct >= 0 ? '+' : ''}${s.next3dChangePct.toFixed(2)}%` : '';
      const next5dText = s.next5dChangePct != null ? ` · 5日 ${s.next5dChangePct >= 0 ? '+' : ''}${s.next5dChangePct.toFixed(2)}%` : '';
      const isWin = s.nextDayChangePct > 0;
      q10 = `${nextDayText}${next3dText}${next5dText} · ${isWin ? '得到正向承接验证' : '次日出现回踩分化'}`;
    }

    return {
      code: s.code,
      name: s.name,
      q1_themes: q1,
      q2_sectorRank: q2,
      q3_volumeBreadth: q3,
      q4_sentimentLadder: q4,
      q5_stockRole: q5,
      q6_priceLocation: q6,
      q7_capitalFlow: q7,
      q8_lifecycle: q8,
      q10_validation: q10,
    };
  });

  // 2. 第 9 问：共同特征提取（聚类统计）
  const sectorCountMap = new Map<string, number>();
  const themeCountMap = new Map<string, number>();
  const roleCountMap = new Map<string, number>();
  const locCountMap = new Map<string, number>();

  for (const s of snapshots) {
    sectorCountMap.set(s.sectorName, (sectorCountMap.get(s.sectorName) ?? 0) + 1);
    for (const t of s.themes) themeCountMap.set(t, (themeCountMap.get(t) ?? 0) + 1);
    roleCountMap.set(s.stockRole, (roleCountMap.get(s.stockRole) ?? 0) + 1);
    locCountMap.set(s.priceLocation, (locCountMap.get(s.priceLocation) ?? 0) + 1);
  }

  // 筛选占比 >= 40% 或数量 >= 2 的共同特征
  const threshold = Math.max(2, Math.ceil(snapshots.length * 0.4));
  const commonSectors = [...sectorCountMap.entries()].filter(([, n]) => n >= threshold || n === snapshots.length).map(([k]) => k);
  const commonThemes = [...themeCountMap.entries()].filter(([, n]) => n >= threshold).map(([k]) => k);
  const commonRoles = [...roleCountMap.entries()].filter(([, n]) => n >= threshold).map(([k]) => STOCK_ROLE_DESC[k as StockRoleType]?.label || k);
  const commonLocations = [...locCountMap.entries()].filter(([, n]) => n >= threshold).map(([k]) => PRICE_LOCATION_DESC[k as PriceLocationType]?.split('（')[0] || k);

  // 总结陈述
  const insights: string[] = [];
  if (commonSectors.length > 0) insights.push(`高度聚焦于【${commonSectors.join('、')}】行业`);
  if (commonThemes.length > 0) insights.push(`共享【${commonThemes.slice(0, 3).join('、')}】等热门题材`);
  if (commonRoles.length > 0) insights.push(`身位偏好呈现【${commonRoles.join(' / ')}】特征`);
  if (commonLocations.length > 0) insights.push(`买点集中于【${commonLocations.join(' / ')}】形态`);

  const insightSummary = insights.length > 0
    ? `当时操作表现出明显的选股一致性：${insights.join('；')}。`
    : '多只标的分属不同板块与形态，选股风格相对分散或属于多线配置。';

  // 3. 总体次日验证总结
  const validWithNext = snapshots.filter((s) => s.nextDayChangePct != null);
  let overallValidationText = '样本暂无次日验证数据';
  if (validWithNext.length > 0) {
    const avgNext = validWithNext.reduce((sum, s) => sum + (s.nextDayChangePct ?? 0), 0) / validWithNext.length;
    const upCount = validWithNext.filter((s) => (s.nextDayChangePct ?? 0) > 0).length;
    overallValidationText = `次日平均涨跌幅: ${avgNext >= 0 ? '+' : ''}${avgNext.toFixed(2)}%，上涨比例 ${upCount}/${validWithNext.length} (${((upCount / validWithNext.length) * 100).toFixed(0)}%)`;
  }

  return {
    baseDate,
    stockCount: snapshots.length,
    profiles,
    q9_commonStructure: {
      commonSectors,
      commonThemes,
      commonRoles,
      commonLocations,
      insightSummary,
    },
    overallValidationText,
  };
}
