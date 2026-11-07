/**
 * 板块导航与产业链/ETF关系解析模块 (core/sectorNavigation.ts)
 * 职责：
 * 1. 板块名称规范化与核心词提取（去罗马数字后缀、去概念/行业尾缀等）
 * 2. 产业环节严格别名映射与复合节点拆分
 * 3. 候选板块匹配与消歧（多候选绝不静默选第一项，无对应板块不虚构涨幅）
 * 4. ETF 跟踪指数与关联主题关系解析（来源与类型明确，宽基与主题分流，绝不复用卖出侧 ETF_SIDE_MAP）
 */

/** 基础板块条目接口（与目录数据结构兼容） */
export interface BoardSummary {
  code: string; // 板块代码，如 "BK0475"
  name: string; // 板块名称，如 "银行" 或 "5G概念"
}

/** 板块候选匹配类型 */
export type BoardMatchType = 'exact' | 'alias' | 'compound_split' | 'keyword';

/** 匹配到的板块候选 */
export interface BoardCandidate {
  code: string;
  name: string;
  matchType: BoardMatchType;
  relevance: number; // 匹配相关度权重（高者优先）
}

/** 板块解析状态 */
export type BoardResolutionStatus = 'exact' | 'ambiguous' | 'unmapped';

/** 板块解析结果 */
export interface BoardResolution {
  query: string;
  status: BoardResolutionStatus;
  matchedBoard: BoardCandidate | null; // 仅当 status === 'exact' 且唯一命中时非空
  candidates: BoardCandidate[];        // 匹配到的全部候选（包含多候选消歧项）
  reason?: string;                     // 状态说明
}

/** 产业链环节与板块映射结果 */
export interface ChainNodeMapping {
  rawName: string;                     // 原始环节名称（如 "服务器/PCB"）
  normalizedTerms: string[];           // 规范化与拆分后的关键词（如 ["服务器", "PCB"]）
  resolution: BoardResolution;         // 板块解析结果
  hasBoard: boolean;                   // 是否存在确定的单一板块可导航
}

/** ETF 关系类型：宽基跟踪指数 / 主题跟踪指数 / 启发候选查询（未核验） */
export type EtfRelationType = 'broad_index' | 'theme_index' | 'candidate_search';

/** ETF 关系来源标注：官方招募说明书 / 指数编制方案 / 基金名称推导 / 未收录 */
export type EtfSourceType = 'official_filing' | 'index_company_spec' | 'fund_name_heuristic' | 'unmapped';

/** 跟踪指数信息 */
export interface TargetIndexInfo {
  code: string;           // 指数代码，如 "931079" 或 "000300"
  name: string;           // 指数全称或规范名，如 "中证5G通信主题指数"
  marketPrefix?: string;  // 市场前缀，如 "csi" / "sh" / "sz"
}

/** ETF 关系解析详细信息 */
export interface EtfRelationInfo {
  etfCode: string;
  etfName?: string;
  relationType: EtfRelationType;
  source: EtfSourceType;
  isVerified: boolean;                   // 是否经官方公告/资料核验
  targetIndex?: TargetIndexInfo;         // 标的/跟踪指数
  themeSectorKeywords?: string[];        // 关联主题板块关键词（供目录查询，不在此硬填未核验BK代码）
  hasChain: boolean;                     // 是否具备可展示的产业链（宽基为 false，主题为 true）
  searchQuery?: string;                  // 供候选查询的建议检索词
  notice?: string;                       // 边界与口径提示说明
}

/**
 * 板块名称规范化：去除前后空白、全角空格、末尾罗马数字级别后缀（如「银行Ⅱ」→「银行」）
 */
export function normalizeBoardName(name: string): string {
  if (!name) return '';
  return name
    .replace(/\s+/g, '')
    .replace(/[ⅠⅡⅢⅣⅤ]+$/u, '')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .trim();
}

/**
 * 提取板块或环节核心词（去除「概念」、「行业」、「板块」等尾缀）
 */
export function extractBoardCoreKeywords(name: string): string[] {
  const norm = normalizeBoardName(name);
  if (!norm) return [];
  const set = new Set<string>();
  set.add(norm);

  const stripped = norm.replace(/(概念|行业|板块|指数)$/g, '').trim();
  if (stripped && stripped !== norm) {
    set.add(stripped);
  }
  return Array.from(set);
}

/**
 * 拆分复合产业环节（按斜杠、顿号、逗号拆分，如「服务器/PCB」→ ["服务器", "PCB"]）
 */
export function splitCompoundNode(nodeName: string): string[] {
  if (!nodeName) return [];
  return nodeName
    .split(/[/、,，|&]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 产业环节与特定已知板块别名映射表（独立维护，精确名称/已核验别名优先）
 */
export const NODE_ALIAS_MAP: Record<string, string[]> = {
  // 5G通信与网络基础设施
  '5G通信': ['5G通信', '通信设备', '5G概念'], '5G': ['5G通信', '5G概念', '通信设备'],
  '5G主设备商': ['通信设备', '5G概念'], '5G通信主设备': ['通信设备', '5G概念'], '小微基站': ['通信设备', '5G概念'],
  '射频芯片/滤波器': ['射频芯片', '滤波器', '芯片', '半导体'], '天线振子': ['天线', '5G通信', '通信设备'],
  '光模块/光器件': ['光模块', 'CPO概念', '光通信'], '光模块/CPO': ['光模块', 'CPO概念', '通信设备'],
  '高频高速PCB': ['PCB', '印制电路板'], '光纤光缆': ['通信设备', '光通信'],
  // 计算机与硬件算力
  'PCB': ['PCB', '印制电路板'], '服务器/PCB': ['服务器', 'PCB', '计算机设备', '印制电路板'],
  'AI芯片/GPU': ['AI芯片', 'GPU', '芯片', '半导体'], 'GPU/ASIC芯片': ['GPU', '芯片', '半导体'],
  '液冷温控': ['液冷概念', '温控设备'], '具身智能/机器人': ['具身智能', '机器人概念', '人形机器人'],
  // 半导体与芯片制造
  '半导体设备': ['半导体设备', '半导体'], '刻蚀设备': ['半导体设备', '半导体'], '薄膜沉积设备': ['半导体设备', '半导体'],
  '晶圆代工': ['半导体', '芯片'], '封装测试': ['半导体', '芯片'], 'EDA软件': ['EDA概念', '软件开发'],
  // 新能源与电池
  '锂矿': ['能源金属', '盐湖提锂', '锂电池'], '碳酸锂': ['能源金属', '盐湖提锂', '锂电池'],
  '动力电芯': ['电池', '动力电池', '锂电池'], '储能电站': ['储能', '电力行业'],
  // 金融与大消费
  '银行': ['银行'], '储蓄存款吸收': ['银行'], '信贷配置与资产营运': ['银行'],
  '证券': ['证券'], '白酒': ['白酒', '酿酒行业'],
};

/**
 * 在已知板块列表中消歧并匹配板块
 * 规则：
 * 1. 唯一精确匹配 → status: 'exact'
 * 2. 唯一明确别名匹配 → status: 'exact'
 * 3. 存在多个候选板块 → status: 'ambiguous'，candidates 包含全部项，matchedBoard 为 null，绝不静默选第一项！
 * 4. 无匹配项 → status: 'unmapped'，matchedBoard 为 null，candidates 为空，绝不虚构涨幅！
 */
export function resolveBoardCandidates(
  query: string,
  knownBoards: BoardSummary[]
): BoardResolution {
  const normQuery = normalizeBoardName(query);
  const rawQuery = (query || '').trim();
  if (!normQuery || knownBoards.length === 0) {
    return { query, status: 'unmapped', matchedBoard: null, candidates: [], reason: '查询词为空或无板块目录' };
  }

  const seenCodes = new Set<string>();
  const candidates: BoardCandidate[] = [];

  // 1. 完全全等匹配
  // 1.1 若存在原始名称完全逐字全等项（如 "银行" 优先全等命中 "银行"，"银行Ⅱ" 优先全等命中 "银行Ⅱ"），优先采用逐字全等项
  const rawExact: BoardCandidate[] = [];
  for (const b of knownBoards) {
    if (b.name.trim() === rawQuery) {
      if (!seenCodes.has(b.code)) {
        seenCodes.add(b.code);
        rawExact.push({ code: b.code, name: b.name, matchType: 'exact', relevance: 100 });
      }
    }
  }

  if (rawExact.length > 0) {
    candidates.push(...rawExact);
  } else {
    // 1.2 若无逐字全等项，才按规范化名称匹配（如输入 "保险" 命中 "保险Ⅱ"，或输入 "银行Ⅱ" 命中 mock 中的 "银行"）
    for (const b of knownBoards) {
      if (normalizeBoardName(b.name) === normQuery) {
        if (!seenCodes.has(b.code)) {
          seenCodes.add(b.code);
          candidates.push({ code: b.code, name: b.name, matchType: 'exact', relevance: 95 });
        }
      }
    }
  }

  // 2. 检查核验别名字典（NODE_ALIAS_MAP）中的匹配
  const aliases = NODE_ALIAS_MAP[query] ?? NODE_ALIAS_MAP[normQuery] ?? [];
  for (const alias of aliases) {
    const normAlias = normalizeBoardName(alias);
    for (const b of knownBoards) {
      if (normalizeBoardName(b.name) === normAlias && !seenCodes.has(b.code)) {
        seenCodes.add(b.code);
        candidates.push({ code: b.code, name: b.name, matchType: 'alias', relevance: 90 });
      }
    }
  }

  if (candidates.length === 1) {
    return { query, status: 'exact', matchedBoard: candidates[0], candidates };
  }
  if (candidates.length > 1) {
    return { query, status: 'ambiguous', matchedBoard: null, candidates, reason: '环节或别名对应多个已知板块，需手动选择' };
  }

  // 3. 复合节点拆分与关键词匹配（仅当环节包含复合分隔符时拆分）
  const splitTerms = splitCompoundNode(query);
  if (splitTerms.length > 1) {
    const keywordCandidates: BoardCandidate[] = [];

    for (const term of splitTerms) {
      const normTerm = normalizeBoardName(term);
      if (!normTerm) continue;
      // 3.1 拆分子项全等匹配
      for (const b of knownBoards) {
        if (normalizeBoardName(b.name) === normTerm && !seenCodes.has(b.code)) {
          seenCodes.add(b.code);
          keywordCandidates.push({ code: b.code, name: b.name, matchType: 'compound_split', relevance: 80 });
        }
      }
      // 3.2 拆分子项别名匹配
      const termAliases = NODE_ALIAS_MAP[normTerm] || [];
      for (const alias of termAliases) {
        const normAlias = normalizeBoardName(alias);
        for (const b of knownBoards) {
          if (normalizeBoardName(b.name) === normAlias && !seenCodes.has(b.code)) {
            seenCodes.add(b.code);
            keywordCandidates.push({ code: b.code, name: b.name, matchType: 'compound_split', relevance: 75 });
          }
        }
      }
    }

    if (keywordCandidates.length === 1) {
      return { query, status: 'exact', matchedBoard: keywordCandidates[0], candidates: keywordCandidates };
    }
    if (keywordCandidates.length > 1) {
      return { query, status: 'ambiguous', matchedBoard: null, candidates: keywordCandidates, reason: '复合环节匹配到多个板块，需手动选择' };
    }
  }

  // 4. 无对应板块或未收录别名：严禁模糊包含兜底升级为 exact，明确返回 unmapped，绝不虚构涨幅
  return { query, status: 'unmapped', matchedBoard: null, candidates: [], reason: '暂无对应板块指数' };
}

/**
 * 产业环节映射解析：结合显示名称与已知板块目录，输出可导航性与消歧结果
 */
export function resolveChainNodeMapping(
  rawNodeName: string,
  knownBoards: BoardSummary[]
): ChainNodeMapping {
  const normalizedTerms = splitCompoundNode(rawNodeName);
  const resolution = resolveBoardCandidates(rawNodeName, knownBoards);
  const hasBoard = resolution.status === 'exact' && resolution.matchedBoard !== null;

  return { rawName: rawNodeName, normalizedTerms, resolution, hasBoard };
}

/**
 * 官方核验的 ETF 映射数据库
 * 核心原则：
 * 1. 严格依据官方招募说明书、产品资料概要或指数编制方案
 * 2. 宽基 ETF 标明跟踪指数，hasChain 为 false，不强行生成产业链
 * 3. 主题 ETF 标明跟踪指数与关联主题关键词，hasChain 为 true
 * 4. 绝不复用卖出侧 ETF_SIDE_MAP
 */
const VERIFIED_ETF_RELATIONS: Record<string, EtfRelationInfo> = {
  // 用户指定核心样本：515050 华夏中证5G通信主题ETF（官方资料概要核验）
  '515050': {
    etfCode: '515050', etfName: '华夏中证5G通信主题ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '931079', name: '中证5G通信主题指数', marketPrefix: 'csi' },
    themeSectorKeywords: ['5G通信', '通信设备', '5G概念'], notice: '标的指数为中证5G通信主题指数；关联通信产业赛道',
  },
  // 核心宽基 ETF（不强行生成产业链）
  '510300': {
    etfCode: '510300', etfName: '华泰柏瑞沪深300ETF', relationType: 'broad_index', source: 'official_filing',
    isVerified: true, hasChain: false, targetIndex: { code: '000300', name: '沪深300指数', marketPrefix: 'sh' },
    notice: '宽基指数ETF，展示跟踪指数行情，不生成细分产业链',
  },
  '159915': {
    etfCode: '159915', etfName: '易方达创业板ETF', relationType: 'broad_index', source: 'official_filing',
    isVerified: true, hasChain: false, targetIndex: { code: '399006', name: '创业板指数', marketPrefix: 'sz' },
    notice: '宽基指数ETF，展示跟踪指数行情，不生成细分产业链',
  },
  '588000': {
    etfCode: '588000', etfName: '华夏上证科创板50ETF', relationType: 'broad_index', source: 'official_filing',
    isVerified: true, hasChain: false, targetIndex: { code: '000688', name: '上证科创板50成份指数', marketPrefix: 'sh' },
    notice: '宽基指数ETF，展示跟踪指数行情，不生成细分产业链',
  },
  '510500': {
    etfCode: '510500', etfName: '南方中证500ETF', relationType: 'broad_index', source: 'official_filing',
    isVerified: true, hasChain: false, targetIndex: { code: '000905', name: '中证500指数', marketPrefix: 'sh' },
    notice: '宽基指数ETF，展示跟踪指数行情，不生成细分产业链',
  },
  '510050': {
    etfCode: '510050', etfName: '华夏上证50ETF', relationType: 'broad_index', source: 'official_filing',
    isVerified: true, hasChain: false, targetIndex: { code: '000016', name: '上证50指数', marketPrefix: 'sh' },
    notice: '宽基指数ETF，展示跟踪指数行情，不生成细分产业链',
  },
  // 已核验主题与行业 ETF（展示关联主题赛道与产业链）
  '512480': {
    etfCode: '512480', etfName: '国泰中证全指半导体ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '931865', name: '中证全指半导体产品与设备指数', marketPrefix: 'csi' },
    themeSectorKeywords: ['半导体', '半导体设备'],
  },
  '159995': {
    etfCode: '159995', etfName: '华夏国证半导体芯片ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '980017', name: '国证半导体芯片指数', marketPrefix: 'sz' },
    themeSectorKeywords: ['芯片', '半导体'],
  },
  '512690': {
    etfCode: '512690', etfName: '鹏华中证酒ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '399987', name: '中证酒指数', marketPrefix: 'sz' },
    themeSectorKeywords: ['白酒', '酿酒行业'],
  },
  '512880': {
    etfCode: '512880', etfName: '国泰中证全指证券公司ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '399975', name: '中证全指证券公司指数', marketPrefix: 'sz' },
    themeSectorKeywords: ['证券'],
  },
  '512800': {
    etfCode: '512800', etfName: '华宝中证银行ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '399986', name: '中证银行指数', marketPrefix: 'sz' },
    themeSectorKeywords: ['银行'],
  },
  '515790': {
    etfCode: '515790', etfName: '华泰柏瑞中证光伏产业ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '931151', name: '中证光伏产业指数', marketPrefix: 'csi' },
    themeSectorKeywords: ['光伏设备', '光伏'],
  },
  '515030': {
    etfCode: '515030', etfName: '华夏中证新能源汽车ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '399976', name: '中证新能源汽车指数', marketPrefix: 'sz' },
    themeSectorKeywords: ['新能源车', '动力电池'],
  },
  '159869': {
    etfCode: '159869', etfName: '华夏中证动漫游戏ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '930901', name: '中证动漫游戏指数', marketPrefix: 'csi' },
    themeSectorKeywords: ['游戏'],
  },
  '159755': {
    etfCode: '159755', etfName: '广发中证全指电力ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: 'H30199', name: '中证全指电力公用事业指数', marketPrefix: 'csi' },
    themeSectorKeywords: ['电力行业'],
  },
  '512010': {
    etfCode: '512010', etfName: '易方达沪深300医药卫生ETF', relationType: 'theme_index', source: 'official_filing',
    isVerified: true, hasChain: true, targetIndex: { code: '000913', name: '沪深300医药卫生指数', marketPrefix: 'sh' },
    themeSectorKeywords: ['医药商业', '创新药'],
  },
};

/** 常见基金名称主题词（仅用于未核验基金的候选查询提取，不宣称确定跟踪） */
const HEURISTIC_TOPIC_KEYWORDS = [
  '红利', '消费', '医药', '医疗', '军工', '有色', '煤炭', '钢铁',
  '化工', '农业', '养殖', '计算机', '软件', '传媒', '互联网', '环保',
  '机械', '高端制造', '黄金', '能源', '基建', '房地产',
];

/**
 * 解析 ETF 标的与指数/板块关联
 * 逻辑：
 * 1. 优先查官方核验字典（isVerified: true, source: 'official_filing'）
 * 2. 未核验但有基金名称：通过启发规则提取候选关键词，返回 relationType: 'candidate_search', source: 'fund_name_heuristic'
 * 3. 均未命中：返回 relationType: 'candidate_search', source: 'unmapped', isVerified: false
 */
export function resolveEtfRelation(etfCode: string, etfName?: string): EtfRelationInfo {
  const cleanCode = etfCode.replace(/^(sh|sz|bj)/i, '');

  // 1. 已核验字典优先
  if (VERIFIED_ETF_RELATIONS[cleanCode]) {
    const verified = VERIFIED_ETF_RELATIONS[cleanCode];
    return {
      ...verified,
      etfName: etfName || verified.etfName,
    };
  }

  // 2. 未核验基金名称启发分析（仅供候选查询，明确不宣称确定所属）
  if (etfName) {
    for (const kw of HEURISTIC_TOPIC_KEYWORDS) {
      if (etfName.includes(kw)) {
        return {
          etfCode: cleanCode,
          etfName,
          relationType: 'candidate_search',
          source: 'fund_name_heuristic',
          isVerified: false,
          themeSectorKeywords: [kw],
          hasChain: false,
          searchQuery: kw,
          notice: `名称包含「${kw}」，仅供候选查询，未经官方核验，不代表确定所属或确定跟踪`,
        };
      }
    }
  }

  // 3. 未收录兜底
  return {
    etfCode: cleanCode,
    etfName,
    relationType: 'candidate_search',
    source: 'unmapped',
    isVerified: false,
    hasChain: false,
    notice: '暂无确定关联信息，可手动检索相关板块',
  };
}
