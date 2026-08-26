/**
 * 板块归属 / 上下游产业链 / 个股消息面（模拟数据 + LLM 产业链生成）
 */
import { llmChat, llmJson } from '../api/llm';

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

/** 概念是否命中本地链字典（供 UI 首帧判断：未命中且未加载完成时显示 AI 生成占位） */
export function hasLocalChain(concepts: string[]): boolean {
  return concepts.some((c) => CHAIN_DB[c] != null);
}

/** 产业链获取结果：source 标记链来源（ai 缓存或 LLM 生成 / local 本地字典 / fallback 兜底） */
export interface ChainResult {
  chain: ChainNode[];
  source: 'ai' | 'local' | 'fallback';
}

const CHAIN_CACHE_KEY = 'chain_cache';

/** 读 localStorage 产业链缓存（AI 生成结果，概念 → 链，永久缓存） */
function readChainCache(): Record<string, ChainNode[]> {
  try {
    return JSON.parse(localStorage.getItem(CHAIN_CACHE_KEY) ?? '{}') as Record<string, ChainNode[]>;
  } catch {
    return {};
  }
}

function writeChainCache(concept: string, chain: ChainNode[]): void {
  try {
    const cache = readChainCache();
    cache[concept] = chain;
    localStorage.setItem(CHAIN_CACHE_KEY, JSON.stringify(cache));
  } catch { /* 存储满/隐私模式，忽略不缓存 */ }
}

/** LLM 产业链输出校验并转 ChainNode[]：三段齐全、每段 items 至少 2 个非空字符串 */
function validChain(v: unknown): ChainNode[] | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, { title?: unknown; items?: unknown }>;
  const stages: [string, string][] = [['上游', 'up'], ['中游', 'mid'], ['下游', 'down']];
  const out: ChainNode[] = [];
  for (const [stage, k] of stages) {
    const node = o[k];
    const items = Array.isArray(node?.items)
      ? (node.items as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : [];
    if (items.length < 2) return null;
    out.push({ stage, title: typeof node?.title === 'string' && node.title ? node.title : stage, items: items.slice(0, 6) });
  }
  return out;
}

/**
 * 按概念获取产业链（优先级：AI 缓存 → 本地字典 → LLM 生成并缓存 → 兜底）
 * LLM 不可用/输出不合法时回落现有 getChain 行为，页面不报错
 */
export async function getChainAsync(concepts: string[]): Promise<ChainResult> {
  const cache = readChainCache();
  for (const c of concepts) {
    if (cache[c]) return { chain: cache[c], source: 'ai' };
  }
  for (const c of concepts) {
    if (CHAIN_DB[c]) return { chain: CHAIN_DB[c], source: 'local' };
  }
  const topic = concepts.find((c) => c && c !== '综合');
  if (topic) {
    try {
      const text = await llmChat([
        { role: 'system', content: '你是 A 股产业链研究助手，只输出 JSON，不输出任何解释文字。' },
        {
          role: 'user',
          content: `请为「${topic}」概念生成上下游产业链。严格按此 JSON 结构输出：`
            + '{"up":{"title":"环节概述(6字内)","items":["环节1","环节2","环节3","环节4"]}'
            + ',"mid":{...同结构...},"down":{...同结构...}}，'
            + '每段 4~6 个具体环节（每个 2~6 字），只写行业环节，不要出现公司名。',
        },
      ], { temperature: 0.2 });
      const chain = validChain(llmJson(text));
      if (chain) {
        writeChainCache(topic, chain);
        return { chain, source: 'ai' };
      }
    } catch { /* LLM 不可用，落到兜底 */ }
  }
  return { chain: getChain(concepts), source: 'fallback' };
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
