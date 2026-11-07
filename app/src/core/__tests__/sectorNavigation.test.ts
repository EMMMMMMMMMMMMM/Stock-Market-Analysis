/**
 * 板块导航与产业链/ETF关系解析单测 (core/__tests__/sectorNavigation.test.ts)
 * 验证 AC001 ~ AC005 验收标准：
 * - AC001: core/sectorNavigation.ts 板块名规范化、严格别名匹配、候选消歧、产业环节映射与 ETF 关系解析
 * - AC002: 产业链匹配纳入真实已知行业，并统一本地匹配规则
 * - AC003: ETF 关系携带来源及关系类型；未核验基金名称或仅模糊命中时提供候选查询，不宣称确定所属或确定跟踪
 * - AC004: 不复用卖出侧 ETF_SIDE_MAP 作为主题或跟踪指数映射
 * - AC005: 多匹配不静默选第一项；无对应板块不虚构涨幅
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeBoardName,
  extractBoardCoreKeywords,
  splitCompoundNode,
  resolveBoardCandidates,
  resolveChainNodeMapping,
  resolveEtfRelation,
  type BoardSummary,
} from '../sectorNavigation';
import {
  getChain,
  getChainAsync,
  hasLocalChain,
  extractChainTokens,
  matchLocalChain,
} from '../sector';
import { ETF_SIDE_MAP } from '../sellProtocol';

describe('AC001: sectorNavigation 基础能力与板块名规范化', () => {
  it('normalizeBoardName 应剔除前后空白、罗马数字级别后缀与括号内容', () => {
    expect(normalizeBoardName(' 银行Ⅱ ')).toBe('银行');
    expect(normalizeBoardName('证券Ⅱ')).toBe('证券');
    expect(normalizeBoardName('保险Ⅲ')).toBe('保险');
    expect(normalizeBoardName('5G通信（概念）')).toBe('5G通信');
    expect(normalizeBoardName('半导体(行业)')).toBe('半导体');
  });

  it('extractBoardCoreKeywords 应提取核心词并去除常见后缀', () => {
    const kw1 = extractBoardCoreKeywords('5G概念');
    expect(kw1).toContain('5G');
    expect(kw1).toContain('5G概念');

    const kw2 = extractBoardCoreKeywords('人工智能概念');
    expect(kw2).toContain('人工智能');

    const kw3 = extractBoardCoreKeywords('通信设备行业');
    expect(kw3).toContain('通信设备');
  });

  it('splitCompoundNode 应正确拆分复合环节', () => {
    expect(splitCompoundNode('服务器/PCB')).toEqual(['服务器', 'PCB']);
    expect(splitCompoundNode('AI芯片、GPU')).toEqual(['AI芯片', 'GPU']);
    expect(splitCompoundNode('射频芯片/滤波器|天线')).toEqual(['射频芯片', '滤波器', '天线']);
    expect(splitCompoundNode('单一环节')).toEqual(['单一环节']);
  });
});

describe('AC002: 产业链匹配纳入已知行业，并统一本地匹配规则', () => {
  it('extractChainTokens 应支持行业与概念统一输入，且已知行业优先', () => {
    // 行业 + 概念
    const tokens1 = extractChainTokens({ industry: '银行Ⅱ', concepts: ['破净股', '中字头'] });
    expect(tokens1[0]).toBe('银行'); // 规范化后排在首位
    expect(tokens1).toContain('破净股');

    // 数组 + 第二参数 industry
    const tokens2 = extractChainTokens(['破净股'], '银行');
    expect(tokens2[0]).toBe('银行');
    expect(tokens2).toContain('破净股');

    // 标的名称中包含核心主题词
    const tokens3 = extractChainTokens({ concepts: [] }, null);
    expect(tokens3).toEqual([]);
    const tokens4 = extractChainTokens({ stockName: '华夏中证5G通信主题ETF' });
    expect(tokens4).toContain('5G');
  });

  it('matchLocalChain 应支持精确匹配、去除常见后缀及子串匹配', () => {
    // 精确匹配
    const m1 = matchLocalChain(['银行']);
    expect(m1).not.toBeNull();
    expect(m1?.matchedKey).toBe('银行');

    // 5G通信与5G别名
    const m2 = matchLocalChain(['5G通信']);
    expect(m2).not.toBeNull();
    expect(m2?.matchedKey).toBe('5G通信');

    const m3 = matchLocalChain(['5G']);
    expect(m3).not.toBeNull();
    expect(m3?.matchedKey).toBe('5G通信');

    // 去后缀匹配：半导体设备 -> 半导体
    const m4 = matchLocalChain(['半导体设备']);
    expect(m4).not.toBeNull();
    expect(m4?.matchedKey).toBe('半导体');

    // 子串双向匹配：机器人 -> 机器人概念
    const m5 = matchLocalChain(['机器人']);
    expect(m5).not.toBeNull();
    expect(m5?.matchedKey).toBe('机器人概念');
  });

  it('用户样本 601398 (工商银行) 仅有行业=银行也能命中本地链', () => {
    const chain1 = getChain({ industry: '银行', concepts: ['央企改革'] });
    expect(chain1.length).toBe(3);
    expect(chain1[0].stage).toBe('上游');
    expect(chain1[0].items).toContain('储蓄存款吸收');

    const chain2 = getChain([], '银行Ⅱ');
    expect(chain2.length).toBe(3);
    expect(chain2[0].items).toContain('储蓄存款吸收');

    expect(hasLocalChain({ industry: '银行', concepts: [] })).toBe(true);
  });

  it('用户样本 515050 (华夏5G通信ETF) 命中 5G通信 产业链', () => {
    const chain = getChain(['5G通信']);
    expect(chain.length).toBe(3);
    expect(chain[0].stage).toBe('上游');
    expect(chain[0].title).toBe('网络元器件与基站部件');
    expect(chain[0].items).toContain('射频芯片/滤波器');
    expect(chain[0].items).toContain('天线振子');
    expect(chain[1].items).toContain('5G通信主设备');
  });

  it('getChainAsync 与 getChain 同步匹配结果一致，避免异步本地分支遗漏', async () => {
    // 异步查询银行（无 AI 缓存），应走本地 local 分支且数据与同步全等
    const resBank = await getChainAsync({ industry: '银行' });
    expect(resBank.source).toBe('local');
    expect(resBank.chain).toEqual(getChain({ industry: '银行' }));

    // 异步查询 5G通信
    const res5G = await getChainAsync(['5G通信']);
    expect(res5G.source).toBe('local');
    expect(res5G.chain).toEqual(getChain(['5G通信']));

    // 异步查询带后缀的「机器人」，过去异步仅精确匹配导致返回空，现在统一 matchLocalChain
    const resRobot = await getChainAsync(['机器人']);
    expect(resRobot.source).toBe('local');
    expect(resRobot.chain).toEqual(getChain(['机器人']));
  });
});

describe('AC003: ETF 关系携带来源与类型，区分宽基/主题与未核验候选查询', () => {
  it('用户样本 515050 (华夏中证5G通信主题ETF) 返回已核验的主题跟踪指数与关联主题赛道', () => {
    const rel = resolveEtfRelation('515050');
    expect(rel.etfCode).toBe('515050');
    expect(rel.relationType).toBe('theme_index');
    expect(rel.source).toBe('official_filing');
    expect(rel.isVerified).toBe(true);
    expect(rel.hasChain).toBe(true);
    expect(rel.targetIndex).toEqual({
      code: '931079',
      name: '中证5G通信主题指数',
      marketPrefix: 'csi',
    });
    expect(rel.themeSectorKeywords).toContain('5G通信');
  });

  it('核心宽基 ETF (510300/159915/588000) 返回宽基跟踪指数，且明确 hasChain=false', () => {
    const rel300 = resolveEtfRelation('510300');
    expect(rel300.relationType).toBe('broad_index');
    expect(rel300.source).toBe('official_filing');
    expect(rel300.isVerified).toBe(true);
    expect(rel300.hasChain).toBe(false); // 宽基 ETF 不强行生成产业链
    expect(rel300.targetIndex?.code).toBe('000300');
    expect(rel300.targetIndex?.name).toBe('沪深300指数');

    const relChiNext = resolveEtfRelation('159915');
    expect(relChiNext.relationType).toBe('broad_index');
    expect(relChiNext.hasChain).toBe(false);
    expect(relChiNext.targetIndex?.code).toBe('399006');
  });

  it('未核验 ETF 名称仅提供 candidate_search，明确注明不宣称确定所属或确定跟踪', () => {
    const relUnverified = resolveEtfRelation('512890', '红利低波ETF');
    expect(relUnverified.relationType).toBe('candidate_search');
    expect(relUnverified.source).toBe('fund_name_heuristic');
    expect(relUnverified.isVerified).toBe(false);
    expect(relUnverified.searchQuery).toBe('红利');
    expect(relUnverified.notice).toContain('仅供候选查询，未经官方核验，不代表确定所属或确定跟踪');
  });

  it('未知 ETF 返回 unmapped 候选查询', () => {
    const relUnknown = resolveEtfRelation('999999');
    expect(relUnknown.relationType).toBe('candidate_search');
    expect(relUnknown.source).toBe('unmapped');
    expect(relUnknown.isVerified).toBe(false);
    expect(relUnknown.hasChain).toBe(false);
  });
});

describe('AC004: 不复用卖出侧 ETF_SIDE_MAP 作为主题或跟踪指数映射', () => {
  it('卖出侧 ETF_SIDE_MAP 仅包含极粗粒度的 bank/tech 轮动分组', () => {
    // 证明 sellProtocol 中的 ETF_SIDE_MAP 是卖出协议专用的二元/轮动侧口径
    expect(ETF_SIDE_MAP['515050']).toBe('tech');
    expect(ETF_SIDE_MAP['512800']).toBe('bank');
    // 宽基 510300 在 ETF_SIDE_MAP 中不存在（走 null/通用协议）
    expect(ETF_SIDE_MAP['510300']).toBeUndefined();
  });

  it('sectorNavigation 独立维护权威的跟踪指数与关联主题，与 ETF_SIDE_MAP 解耦', () => {
    // 515050 在 sectorNavigation 中明确对应「中证5G通信主题指数 (931079)」和「5G通信」
    const etf515050 = resolveEtfRelation('515050');
    expect(etf515050.targetIndex?.code).toBe('931079');
    expect(etf515050.themeSectorKeywords).toEqual(['5G通信', '通信设备', '5G概念']);

    // 510300 在 sectorNavigation 中明确对应「沪深300指数 (000300)」
    const etf510300 = resolveEtfRelation('510300');
    expect(etf510300.targetIndex?.code).toBe('000300');
    expect(etf510300.relationType).toBe('broad_index');

    // 512800 在 sectorNavigation 中明确对应「中证银行指数 (399986)」
    const etf512800 = resolveEtfRelation('512800');
    expect(etf512800.targetIndex?.code).toBe('399986');
    expect(etf512800.themeSectorKeywords).toEqual(['银行']);
  });
});

describe('AC005: 候选消歧（多匹配不静默选第一项；无对应板块不虚构涨幅）', () => {
  const mockBoards: BoardSummary[] = [
    { code: 'BK0475', name: '银行' },
    { code: 'BK0456', name: '通信设备' },
    { code: 'BK0980', name: '5G概念' },
    { code: 'BK0800', name: '计算机设备' },
    { code: 'BK0801', name: '印制电路板' },
    { code: 'BK0802', name: 'PCB' },
    { code: 'BK0700', name: '半导体' },
  ];

  it('唯一精确匹配返回 exact 状态并绑定 matchedBoard', () => {
    const res = resolveBoardCandidates('银行', mockBoards);
    expect(res.status).toBe('exact');
    expect(res.matchedBoard?.code).toBe('BK0475');
    expect(res.candidates.length).toBe(1);
  });

  it('带罗马数字后缀的行业名规范化后唯一精确匹配', () => {
    const res = resolveBoardCandidates('银行Ⅱ', mockBoards);
    expect(res.status).toBe('exact');
    expect(res.matchedBoard?.code).toBe('BK0475');
  });

  it('多匹配时不静默选择第一项，matchedBoard 为 null 并返回全部候选供用户消歧', () => {
    // PCB 在 mockBoards 中同时有「印制电路板」与「PCB」两条匹配
    const res = resolveBoardCandidates('PCB', mockBoards);
    expect(res.status).toBe('ambiguous');
    expect(res.matchedBoard).toBeNull(); // 绝不静默选取第一项！
    expect(res.candidates.length).toBeGreaterThanOrEqual(2);
    expect(res.candidates.some((c) => c.code === 'BK0801')).toBe(true);
    expect(res.candidates.some((c) => c.code === 'BK0802')).toBe(true);
    expect(res.reason).toContain('需手动选择');
  });

  it('复合环节匹配到多个板块时不静默选择第一项', () => {
    // 服务器/PCB 拆分匹配到 计算机设备 + 印制电路板 + PCB
    const res = resolveBoardCandidates('服务器/PCB', mockBoards);
    expect(res.status).toBe('ambiguous');
    expect(res.matchedBoard).toBeNull();
    expect(res.candidates.length).toBeGreaterThan(1);
  });

  it('无对应板块时返回 unmapped，matchedBoard 为 null，绝不虚构涨幅或板块', () => {
    const res = resolveBoardCandidates('一个完全不存在的环节名称XYZ', mockBoards);
    expect(res.status).toBe('unmapped');
    expect(res.matchedBoard).toBeNull();
    expect(res.candidates).toEqual([]);
    expect(res.reason).toBe('暂无对应板块指数');
  });

  it('未在别名表的“银行核心IT系统”即使包含“银行”也不得静默升级为确定板块', () => {
    // 仅有“银行”目录时，未核验包含词严格返回 unmapped，绝不能升级为 exact 或让 hasBoard=true
    const bankOnlyBoards: BoardSummary[] = [{ code: 'BK0475', name: '银行' }];
    const res = resolveBoardCandidates('银行核心IT系统', bankOnlyBoards);
    expect(res.status).toBe('unmapped');
    expect(res.matchedBoard).toBeNull();
    expect(res.candidates).toEqual([]);

    const mapping = resolveChainNodeMapping('银行核心IT系统', bankOnlyBoards);
    expect(mapping.hasBoard).toBe(false);
    expect(mapping.resolution.matchedBoard).toBeNull();
    expect(mapping.resolution.status).toBe('unmapped');
  });

  it('已核验别名仍 exact 并成功匹配到对应板块', () => {
    // "储蓄存款吸收" 在 NODE_ALIAS_MAP 中明确映射为 "银行"
    const res = resolveBoardCandidates('储蓄存款吸收', mockBoards);
    expect(res.status).toBe('exact');
    expect(res.matchedBoard?.code).toBe('BK0475');
    expect(res.matchedBoard?.name).toBe('银行');

    const mapping = resolveChainNodeMapping('储蓄存款吸收', mockBoards);
    expect(mapping.hasBoard).toBe(true);
    expect(mapping.resolution.matchedBoard?.code).toBe('BK0475');
  });

  it('未在别名表中的复合环节拆分命中多个板块时仍为 ambiguous 且 matchedBoard 为 null', () => {
    const res = resolveBoardCandidates('银行/半导体', mockBoards);
    expect(res.status).toBe('ambiguous');
    expect(res.matchedBoard).toBeNull();
    expect(res.candidates.length).toBe(2);
    expect(res.candidates.map((c) => c.code)).toEqual(expect.arrayContaining(['BK0475', 'BK0700']));
  });

  it('resolveChainNodeMapping 封装：hasBoard 仅在单一唯一匹配时为 true', () => {
    const mappingExact = resolveChainNodeMapping('银行', mockBoards);
    expect(mappingExact.hasBoard).toBe(true);
    expect(mappingExact.resolution.matchedBoard?.code).toBe('BK0475');

    const mappingAmbiguous = resolveChainNodeMapping('服务器/PCB', mockBoards);
    expect(mappingAmbiguous.hasBoard).toBe(false); // 多候选时不能直接导航，需消歧
    expect(mappingAmbiguous.resolution.status).toBe('ambiguous');

    const mappingUnmapped = resolveChainNodeMapping('未知环节', mockBoards);
    expect(mappingUnmapped.hasBoard).toBe(false);
    expect(mappingUnmapped.resolution.status).toBe('unmapped');
  });
});
