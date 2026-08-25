/**
 * 板块归属 / 上下游产业链 / 个股消息面（模拟数据）
 */

/** 板块归属信息 */
export interface SectorInfo {
  code: string;
  name: string;
  /** 所属指数 */
  index: string;
  /** 概念板块列表 */
  concepts: string[];
  /** 板块今日表现 */
  sectorChangePct: number;
}

/** 产业链条目 */
export interface ChainNode {
  stage: string;   // 上游/中游/下游
  title: string;
  items: string[];
}

/** 个股消息 */
export interface StockNews {
  time: string;
  title: string;
  sentiment: 'bull' | 'bear' | 'neutral';
  source: string;
  id?: string;   // 真实数据的唯一键（Art_Code）
  url?: string;  // 原文链接（真实数据才有）
}

/** 各股板块归属（模拟，覆盖自选股默认标的 + 兜底） */
const SECTOR_DB: SectorInfo[] = [
  { code: '600519', name: '贵州茅台', index: '上证50 · 沪深300', concepts: ['白酒', '消费龙头', '机构重仓'], sectorChangePct: 0.82 },
  { code: '002415', name: '海康威视', index: '沪深300 · 中证500', concepts: ['安防设备', '人工智能', '机器视觉'], sectorChangePct: -0.45 },
  { code: '688981', name: '中芯国际', index: '科创50', concepts: ['半导体', '晶圆代工', '国产替代'], sectorChangePct: 3.21 },
  { code: '300750', name: '宁德时代', index: '创业板指 · 沪深300', concepts: ['动力电池', '新能源车', '储能'], sectorChangePct: 1.87 },
  { code: '601899', name: '紫金矿业', index: '上证50 · 沪深300', concepts: ['黄金', '铜矿', '有色'], sectorChangePct: -1.05 },
];

export function getSector(code: string): SectorInfo {
  return SECTOR_DB.find((s) => s.code === code) ?? {
    code, name: code, index: '沪深300', concepts: ['综合'], sectorChangePct: 0,
  };
}

/** 产业链图谱（按概念主题，模拟） */
const CHAIN_DB: Record<string, ChainNode[]> = {
  '半导体': [
    { stage: '上游', title: '材料与设备', items: ['硅片', '光刻胶', '溅射靶材', '刻蚀设备', '薄膜沉积设备'] },
    { stage: '中游', title: '制造与封测', items: ['晶圆代工', 'IDM', '封装测试', '掩模版'] },
    { stage: '下游', title: '芯片应用', items: ['消费电子', '汽车芯片', 'AI 算力', '工业控制'] },
  ],
  '动力电池': [
    { stage: '上游', title: '锂资源与材料', items: ['锂矿', '碳酸锂', '正极材料', '负极材料', '电解液', '隔膜'] },
    { stage: '中游', title: '电池制造', items: ['电芯', '电池组', 'PACK', 'BMS 电池管理'] },
    { stage: '下游', title: '终端应用', items: ['新能源车', '储能电站', '消费电子', '电动工具'] },
  ],
  '白酒': [
    { stage: '上游', title: '原料与包材', items: ['高粱小麦', '基酒', '玻璃瓶', '纸箱包装'] },
    { stage: '中游', title: '酿造生产', items: ['浓香型', '酱香型', '老酒储备'] },
    { stage: '下游', title: '渠道与消费', items: ['经销商', '电商', '直营店', '宴席场景'] },
  ],
};

export function getChain(concepts: string[]): ChainNode[] {
  for (const c of concepts) {
    if (CHAIN_DB[c]) return CHAIN_DB[c];
  }
  return CHAIN_DB['半导体'];
}

/** 个股消息面（模拟，按股票名生成） */
export function getStockNews(code: string, name: string): StockNews[] {
  const db: Record<string, StockNews[]> = {
    '600519': [
      { time: '08-23 19:30', title: '半年报：营收 819 亿同比 +15.8%，净利润同比 +13.2%', sentiment: 'bull', source: '公司公告' },
      { time: '08-22 09:15', title: '多家券商维持买入评级，目标价上调至 1750 元', sentiment: 'bull', source: '研报摘要' },
      { time: '08-21 14:20', title: '白酒板块整体回调，批价略有松动', sentiment: 'bear', source: '行业资讯' },
    ],
    '688981': [
      { time: '08-23 21:00', title: '获国家大基金三期增资传闻，公司未回应', sentiment: 'bull', source: '市场传闻' },
      { time: '08-22 10:30', title: '三季度产能利用率提升，先进制程占比扩大', sentiment: 'bull', source: '调研纪要' },
      { time: '08-21 16:45', title: '美股半导体板块回调，费城半导体指数跌 1.8%', sentiment: 'bear', source: '隔夜外盘' },
    ],
  };
  return (
    db[code] ?? [
      { time: '08-23 20:00', title: `${name}：纳入融资融券标的范围`, sentiment: 'neutral', source: '交易所公告' },
      { time: '08-22 11:20', title: `${name} 获北向资金连续三日净买入`, sentiment: 'bull', source: '资金流向' },
      { time: '08-21 15:05', title: `机构调研 ${name}：关注下半年订单情况`, sentiment: 'neutral', source: '调研纪要' },
    ]
  );
}
