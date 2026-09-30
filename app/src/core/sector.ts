/**
 * 上下游产业链：本地字典 + LLM 生成（AI 缓存 → 本地字典 → LLM 生成并缓存 → 空兜底）
 * 2026-08-28 由 mock/sector.ts 迁移精简：模拟板块归属（SECTOR_DB）与模拟新闻（getStockNews）已移除
 */
import { llmChat, llmJson } from '../api/llm';

/** 产业链条目 */
export interface ChainNode {
  stage: string;   // 上游/中游/下游
  title: string;
  items: string[];
}

/** 个股消息（真实东财新闻渲染载体；sentiment 由关键词/LLM 分类） */
export interface StockNews {
  time: string;
  title: string;
  sentiment: 'bull' | 'bear' | 'neutral';
  source: string;
  id?: string;   // 真实数据的唯一键（Art_Code）
  url?: string;  // 原文链接（真实数据才有）
}

/** 产业链本地字典（覆盖核心高频主题与主线赛道） */
const CHAIN_DB: Record<string, ChainNode[]> = {
  '人工智能': [
    { stage: '上游', title: '基础算力与硬件', items: ['AI芯片/GPU', '光模块/CPO', '服务器/PCB', '先进封装', '液冷温控'] },
    { stage: '中游', title: '算法与模型工程', items: ['通用大模型', '垂直行业模型', '数据清洗标注', '向量数据库', 'AI中间件'] },
    { stage: '下游', title: '终端场景与落地', items: ['具身智能/机器人', 'AI手机/PC', '自动驾驶', '金融/医疗IT', '智能终端'] },
  ],
  '算力概念': [
    { stage: '上游', title: '核心元器件与芯片', items: ['GPU/ASIC芯片', '高带宽内存HBM', '高端光芯片', '电子布/覆铜板'] },
    { stage: '中游', title: '算力基础设施', items: ['AI服务器', '高速以太网交换机', '数据中心IDC', '电力配套/配电'] },
    { stage: '下游', title: '云算力与智算服务', items: ['智算中心租赁', '公有云/私有云', '模型推理服务', '工业渲染平台'] },
  ],
  '半导体': [
    { stage: '上游', title: '材料与设备', items: ['硅片', '光刻胶', '溅射靶材', '刻蚀设备', '薄膜沉积设备'] },
    { stage: '中游', title: '制造与封测', items: ['晶圆代工', 'IDM', '封装测试', '掩模版'] },
    { stage: '下游', title: '芯片应用', items: ['消费电子', '汽车芯片', 'AI 算力', '工业控制'] },
  ],
  '芯片': [
    { stage: '上游', title: 'EDA工具与半导体材料', items: ['电子级多晶硅', '光掩模', '抛光垫/CMP', '光刻胶', 'EDA软件'] },
    { stage: '中游', title: '晶圆制造与封装', items: ['先进制程代工', '成熟制程代工', 'Chiplet先进封装', '引线框架'] },
    { stage: '下游', title: '芯片应用场景', items: ['通信与基站', '汽车电动化', '工业物联网', '个人计算终端'] },
  ],
  '动力电池': [
    { stage: '上游', title: '锂资源与材料', items: ['锂矿', '碳酸锂', '正极材料', '负极材料', '电解液', '隔膜'] },
    { stage: '中游', title: '电池制造', items: ['电芯', '电池组', 'PACK', 'BMS 电池管理'] },
    { stage: '下游', title: '终端应用', items: ['新能源车', '储能电站', '消费电子', '电动工具'] },
  ],
  '新能源车': [
    { stage: '上游', title: '原材料与三电系统', items: ['动力电芯', '驱动电机', '电控系统', '车载半导体/IGBT', '轻量化铝材'] },
    { stage: '中游', title: '整车与底盘电子', items: ['智能座舱', '线控底盘', '空气悬架', '车身制造', '车载传感器'] },
    { stage: '下游', title: '整车销售与后市场', items: ['新能源整车品牌', '充换电设施', '智能网联运营', '二手车与维保'] },
  ],
  '机器人概念': [
    { stage: '上游', title: '核心零部件', items: ['谐波/RV减速器', '伺服电机', '滚珠丝杠', '力矩/触觉传感器', '编码器'] },
    { stage: '中游', title: '机器人本体制造', items: ['人形机器人本体', '工业六轴机械臂', '协作机器人', '移动底盘AGV'] },
    { stage: '下游', title: '场景集成与交付', items: ['汽车产线焊接', '3C精密装配', '仓储物流搬运', '特种勘探与服务'] },
  ],
  '消费电子': [
    { stage: '上游', title: '基础元器件与光学', items: ['被动元件MLCC', '摄像头模组', '柔性OLED面板', '声学元件', '锂聚合物电池'] },
    { stage: '中游', title: '精密结构与组装', items: ['精密金属中框', '防护盖板玻璃', '代工组装EMS', 'FPC柔性电路板'] },
    { stage: '下游', title: '智能终端品牌', items: ['智能手机', '智能手表/穿戴', 'AR/VR头显', '平板与笔电'] },
  ],
  '创新药': [
    { stage: '上游', title: '原料药与生命科学工具', items: ['生物反应器', '原料药API', '色谱填料', '实验试剂', '培养基'] },
    { stage: '中游', title: '研发与委托生产', items: ['CXO/CRO研发外包', 'CDMO商业化生产', '靶点筛选', '临床试验'] },
    { stage: '下游', title: '商业化应用与渠道', items: ['公立医院采购', 'OTC零售药房', '专科医疗机构', '跨境医药流通'] },
  ],
  '光伏设备': [
    { stage: '上游', title: '硅料与金刚线设备', items: ['工业硅/高纯多晶硅', '单晶炉/拉棒设备', '金刚线切片机', '光伏银浆'] },
    { stage: '中游', title: '电池片与组件', items: ['TOPCon/HJT电池片', '光伏玻璃', '胶膜EVA/POE', '光伏组件PACK'] },
    { stage: '下游', title: '电站建设与逆变', items: ['组串式逆变器', '光伏支架', '分布式屋顶电站', '地面集中式光伏电站'] },
  ],
  '低空经济': [
    { stage: '上游', title: '机体结构与航空动力', items: ['航空碳纤维复合材料', '高能量密度电池', '航空电机与螺旋桨', '航电飞控系统'] },
    { stage: '中游', title: 'eVTOL与无人机整机', items: ['载人eVTOL整机', '工业级物流无人机', '通航小型飞机', '起降跑道与机巢'] },
    { stage: '下游', title: '空域管理与运营服务', items: ['低空空管雷达', '空域管理系统', '低空城际物流', '应急救援与观光旅游'] },
  ],
  '白酒': [
    { stage: '上游', title: '原料与包材', items: ['高粱小麦', '基酒', '玻璃瓶', '纸箱包装'] },
    { stage: '中游', title: '酿造生产', items: ['浓香型', '酱香型', '老酒储备'] },
    { stage: '下游', title: '渠道与消费', items: ['经销商', '电商', '直营店', '宴席场景'] },
  ],
  '证券': [
    { stage: '上游', title: '金融IT与数据基础设施', items: ['核心交易系统', '金融数据库', '行情分发数据源', '算力硬件设施'] },
    { stage: '中游', title: '券商综合业务运营', items: ['经纪业务/财富管理', '投资银行业务', '自营与量化投资', '资产管理业务'] },
    { stage: '下游', title: '终端客户与资本市场', items: ['个人零售投资者', '机构投资者', '拟上市实体企业', '境外合格投资者'] },
  ],
  '银行': [
    { stage: '上游', title: '资金来源与金融科技', items: ['储蓄存款吸收', '同业拆借资金', '银行核心IT系统', '风控反欺诈系统'] },
    { stage: '中游', title: '信贷配置与资产营运', items: ['对公信贷投放', '零售个人按揭', '普惠小微金融', '票据与同业资产'] },
    { stage: '下游', title: '实体经济服务载体', items: ['基础设施建设项目', '制造与实体企业', '消费与居民理财', '地方财政结算'] },
  ],
};

/** 按概念或行业查本地链字典；未命中尝试子串匹配；均未命中返回空 */
export function getChain(concepts: string[]): ChainNode[] {
  for (const c of concepts) {
    if (!c) continue;
    if (CHAIN_DB[c]) return CHAIN_DB[c];
    for (const [key, nodes] of Object.entries(CHAIN_DB)) {
      if (c.includes(key) || key.includes(c)) return nodes;
    }
  }
  return [];
}

/** 概念是否命中本地链字典（供 UI 首帧判断：未命中且未加载完成时显示 AI 生成占位） */
export function hasLocalChain(concepts: string[]): boolean {
  return concepts.some((c) => {
    if (!c) return false;
    if (CHAIN_DB[c] != null) return true;
    return Object.keys(CHAIN_DB).some((k) => c.includes(k) || k.includes(c));
  });
}

/** 产业链获取结果：source 标记链来源（ai 缓存或 LLM 生成 / local 本地字典 / fallback 空兜底） */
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
 * 按概念获取产业链（优先级：AI 缓存 → 本地字典 → LLM 生成并缓存 → 空兜底）
 * LLM 不可用/输出不合法时返回空链，页面显示空态不报错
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
    } catch { /* LLM 不可用，落到空兜底 */ }
  }
  return { chain: [], source: 'fallback' };
}
