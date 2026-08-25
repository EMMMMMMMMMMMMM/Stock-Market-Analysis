/**
 * 今日看板回退数据（2026-08-25 收盘快照，真实接口失败时展示）
 */

/** 外盘行情条目 */
export interface OverseasItem {
  name: string;
  value: string;
  changePct: number;
}

/** 隔夜外盘（美股收盘 + 沪深300期指 + 亚太/欧洲） */
export const OVERSEAS: OverseasItem[] = [
  { name: '道琼斯', value: '53,453.12', changePct: 0.07 },
  { name: '纳斯达克', value: '26,118.31', changePct: 0.53 },
  { name: '标普500', value: '7,666.60', changePct: 0.18 },
  { name: '沪深300期指', value: '4,521.8', changePct: 0.20 },
  { name: '恒生指数', value: '25,511.10', changePct: -0.02 },
  { name: '日经225', value: '65,856.43', changePct: 0.50 },
  { name: '德国DAX', value: '26,284.69', changePct: 0.68 },
];

/** 汇率与商品 */
export const FX_COMMODITY: OverseasItem[] = [
  { name: '离岸人民币', value: '6.7174', changePct: -0.07 },
  { name: 'COMEX黄金', value: '4,682.1', changePct: -0.33 },
  { name: 'COMEX白银', value: '67.99', changePct: -0.89 },
  { name: 'WTI原油', value: '82.59', changePct: -2.85 },
  { name: '美元指数', value: '98.95', changePct: -0.04 },
];

/** 昨日 A 股回顾指标 */
export interface AShareStat {
  label: string;
  value: string;
  trend: 'up' | 'down' | 'flat';
}

/** A 股市场概览指标（北向资金自 2024-08 起停止披露，以融资净买入替代；两融为 T-1 快照） */
export const A_SHARE_STATS: AShareStat[] = [
  { label: '两市成交额', value: '18,319 亿', trend: 'up' },
  { label: '上涨家数', value: '4,089', trend: 'up' },
  { label: '下跌家数', value: '1,202', trend: 'down' },
  { label: '涨停 / 跌停', value: '65 / 2', trend: 'up' },
  { label: '融资净买入', value: '-42.4 亿', trend: 'down' },
  { label: '两融余额', value: '26,565 亿', trend: 'up' },
];

/** 隔夜要闻（含利好利空标注 + 所属板块 + 原文链接） */
export interface NewsItem {
  time: string;
  title: string;
  sentiment: 'bull' | 'bear' | 'neutral';
  sector: string;    // 影响板块
  link?: string;     // 原文链接（可跳转）
}

export const OVERNIGHT_NEWS: NewsItem[] = [
  { time: '04:32', title: '美联储会议纪要：多数官员支持年内再降息一次', sentiment: 'bull', sector: '大盘 · 贵金属', link: 'https://www.jin10.com' },
  { time: '03:15', title: '美国 8 月 Markit 制造业 PMI 初值 48.1，不及预期', sentiment: 'bear', sector: '大盘 · 出口链', link: 'https://www.jin10.com' },
  { time: '01:48', title: '英伟达财报超预期，盘后涨超 4%，AI 算力链受益', sentiment: 'bull', sector: 'AI 算力 · 半导体', link: 'https://www.cls.cn' },
  { time: '00:20', title: '国际油价回落，布伦特原油跌 1.2%', sentiment: 'bear', sector: '石油石化 · 油服', link: 'https://www.jin10.com' },
  { time: '22:05', title: '国常会：部署扩大内需促进消费相关政策', sentiment: 'bull', sector: '大消费 · 白酒家电', link: 'https://www.gov.cn' },
  { time: '21:30', title: '欧盟对中国电动车反补贴调查落地，税率低于预期', sentiment: 'bull', sector: '新能源车 · 汽车零部件' },
  { time: '20:48', title: '某股份行下调存款挂牌利率 10BP', sentiment: 'neutral', sector: '银行 · 保险' },
];

/** 今日财经日历 */
export interface CalendarItem {
  time: string;
  event: string;
  prev: string;
  forecast: string;
  importance: 'high' | 'mid' | 'low';
  /** 预期相对前值/市场共识的方向：bull 利好(红) / bear 利空(绿) / neutral 中性 */
  impact: 'bull' | 'bear' | 'neutral';
}

export const CALENDAR: CalendarItem[] = [
  { time: '09:30', event: '中国 8 月 LPR 报价', prev: '3.35%', forecast: '3.30%', importance: 'high', impact: 'bull' },
  { time: '14:00', event: '德国二季度 GDP 终值', prev: '-0.1%', forecast: '-0.1%', importance: 'mid', impact: 'neutral' },
  { time: '16:00', event: '欧元区 8 月消费者信心初值', prev: '-13.0', forecast: '-12.5', importance: 'mid', impact: 'bull' },
  { time: '20:30', event: '美国当周初请失业金人数', prev: '22.0 万', forecast: '22.5 万', importance: 'high', impact: 'bear' },
  { time: '22:00', event: '美国 7 月成屋销售总数', prev: '395 万户', forecast: '393 万户', importance: 'low', impact: 'bear' },
];

/** 涨停梯队（最近交易日复盘） */
export interface LimitTier {
  tier: string;
  count: number;
  top: string;
}

export const LIMIT_TIERS: LimitTier[] = [
  { tier: '3连板+', count: 5, top: '深中华A·4板' },
  { tier: '2连板', count: 12, top: '海鸥住工' },
  { tier: '首板', count: 48, top: '—' },
];

