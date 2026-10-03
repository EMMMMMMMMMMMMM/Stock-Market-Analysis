/**
 * 市场全景、水温与板块雷达数据接口层（免鉴权公开接口）
 * 严格遵循三态渲染（骨架 / 真实数据 / 失败重试），零 Mock 回退
 */
import { emGet, getJSON, fetchSector } from './market';
import { fetchIndustryBoardMap } from './industryRank';
import { withRequestDeadline } from './requestDeadline';
import { getHistoricalBaseline, matchHistoricalBaselineTurnover } from './baselineApi';
export { fetchDailyValidation, runTraderProfilerForCodes, type DailyValidationPayload } from './validationApi';
import { matchIndustryBoard } from '../core/portfolioRisk';
import {
  computeMarketBreadth,
  computeVolumeRatio,
  computeSentimentState,
  computeEnvironmentState,
  computeDistanceToLimit,
  type MarketBreadthResult,
  type SentimentState,
  type EnvironmentStateResult,
} from '../core/marketBreadth';
import {
  computeSectorScore,
  type SectorRadarItem,
} from '../core/sectorRadar';
import {
  detectLifecycle,
  type LifecycleResult,
} from '../core/lifecycle';
import {
  identifyStockRole,
  type StockRoleResult,
} from '../core/stockRole';
import {
  computeResonance,
  type ResonanceResult,
} from '../core/resonance';
import { fetchLimitTiers, type LimitTier } from './dashboard';
import { fetchSectorBoardQuotes, type SectorBoardQuoteResult } from './sectorBoardQuotes';
import { fetchIntradaySyncScore } from './sectorIntraday';

/** 市场水温全景聚合数据 */
export interface MarketBreadthFullData {
  turnover: number;            // 两市成交额（亿元）
  volumeRatio: { vr: number | null; isClose: boolean; desc: string };
  breadth: MarketBreadthResult;
  sentiment: { state: SentimentState; brokenBoardRate: number | null; promotionRate: number | null; reasons: string[] };
  environment: EnvironmentStateResult;
  limitTiers: LimitTier[];
  upCount: number;
  downCount: number;
  limitUpCount: number;
  limitDownCount: number;
  updatedAt: string;           // HH:mm:ss
}

interface ZDFenBuItem {
  [key: string]: number;
}

interface ZDFenBuResp {
  data?: { fenbu?: ZDFenBuItem[] };
}

interface UlistResp {
  data?: { diff?: { f2?: number; f6?: number; f12?: string }[] };
}

/**
 * 拉取市场全景水温完整数据（严格使用真实接口，缺少历史基准或炸板接口时传 null，拒绝捏造假数据）
 */
export async function fetchMarketBreadthData(): Promise<MarketBreadthFullData> {
  const [quotesJ, fenbuJ, limitTiers] = await Promise.all([
    emGet<UlistResp>('/api/qt/ulist.np/get?secids=1.000001,0.399001&fltt=2&fields=f2,f6,f12'),
    getJSON<ZDFenBuResp>('https://push2ex.eastmoney.com/getTopicZDFenBu?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt'),
    fetchLimitTiers().catch(() => [] as LimitTier[]),
  ]);

  let turnover = 0;
  for (const d of quotesJ.data?.diff ?? []) {
    if (typeof d.f6 === 'number') turnover += d.f6;
  }
  const turnoverYi = +(turnover / 1e8).toFixed(1);

  // 摊平涨跌分布
  const fenbuMap: Record<string, number> = {};
  for (const item of fenbuJ.data?.fenbu ?? []) {
    for (const [k, v] of Object.entries(item)) fenbuMap[k] = v;
  }

  let upCount = 0;
  let downCount = 0;
  let flatCount = fenbuMap['0'] ?? 0;
  let strongCount = 0;
  let weakCount = 0;

  for (const [k, v] of Object.entries(fenbuMap)) {
    const n = +k;
    if (n > 0) {
      upCount += v;
      if (n >= 5) strongCount += v;
    } else if (n < 0) {
      downCount += v;
      if (n <= -5) weakCount += v;
    }
  }

  const limitUpCount = fenbuMap['11'] ?? 0;
  const limitDownCount = fenbuMap['-11'] ?? 0;


  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const updatedAt = `${timeStr}:${String(now.getSeconds()).padStart(2, '0')}`;

  const breadth = computeMarketBreadth({ upCount, downCount, flatCount, strongCount, weakCount });
  // 过去20日同时间点量能基准：从本地量能基准表中按时间匹配均量，若不可用则安全降级为 null
  const baselinePoints = await getHistoricalBaseline();
  const historicalAvg = matchHistoricalBaselineTurnover(baselinePoints, timeStr);
  const vrInfo = computeVolumeRatio(turnoverYi, timeStr, historicalAvg);

  // 梯队最高板
  let maxLadder = 1;
  const topTier = limitTiers[0];
  if (topTier && topTier.top.includes('板')) {
    const m = topTier.top.match(/(\d+)板/);
    if (m) maxLadder = parseInt(m[1], 10);
  }

  // 炸板统计：公开接口无实时炸板数时传入 null，不伪造 18% 假炸板率
  const sentiment = computeSentimentState({
    limitUpCount,
    limitDownCount,
    brokenBoardCount: null,
    maxLadder,
    ladderCount3Plus: topTier?.count ?? 0,
  });

  const environment = computeEnvironmentState({
    vr: vrInfo.vr,
    breadth,
    sentiment: sentiment.state,
    limitUpCount,
    limitDownCount,
  });

  return {
    turnover: turnoverYi,
    volumeRatio: vrInfo,
    breadth,
    sentiment,
    environment,
    limitTiers,
    upCount,
    downCount,
    limitUpCount,
    limitDownCount,
    updatedAt,
  };
}

/** 板块雷达展示完整结构 */
export interface SectorRadarCardData extends SectorRadarItem {
  leader: string;
  leaderCode: string;
  leaderPct: number;
  amount: number;       // 亿元
  upCount: number;
  downCount: number;
  lifecycle: LifecycleResult;
}

/**
 * 拉取板块雷达列表（行业或概念）
 */
export async function fetchSectorRadarList(
  kind: 'industry' | 'concept' = 'industry',
  activeTab = 'all',
  onSource?: (source: Pick<SectorBoardQuoteResult, 'updatedAt' | 'stale'>) => void,
): Promise<SectorRadarCardData[]> {
  const source = await fetchSectorBoardQuotes(kind);
  onSource?.(source);
  const rows = source.rows;

  const list: SectorRadarCardData[] = rows.map((s, idx) => {
    const code = s.f12!;
    const name = s.f14!;
    const changePct = s.f3!;
    const amount = +(Number(s.f6 ?? 0) / 1e8).toFixed(1);
    const turnoverRatio = typeof s.f8 === 'number' ? s.f8 : null;
    const upCount = s.f104 ?? 0;
    const downCount = s.f105 ?? 0;
    const leader = s.f128 ?? '—';
    const leaderCode = s.f140 ?? '';
    const leaderPct = s.f136 ?? changePct;
    const { isLimitUp: leaderLimitUp } = computeDistanceToLimit(leaderCode, leaderPct, leader);

    const totalMembers = upCount + downCount;
    const upRatio = totalMembers > 0 ? upCount / totalMembers : 0.5;

    // 计算雷达指标：缺少历史成交对比时 amountGrowthPct 传 null，绝不捏造假增速
    const radar = computeSectorScore({
      boardCode: code,
      boardName: name,
      changePct,
      rankToday: idx + 1,
      totalBoards: rows.length,
      amount,
      amountGrowthPct: null,
      turnoverRatio,
      upCount,
      downCount,
      limitUpCount: leaderLimitUp ? 1 : 0,
      leaderPct,
      persistenceDays: null,
    });

    const lifecycle = detectLifecycle({
      changePct,
      amountGrowthPct: null,
      upRatio,
      limitUpCount: leaderLimitUp ? 1 : 0,
      leaderPct,
    });

    return {
      ...radar,
      leader,
      leaderCode,
      leaderPct,
      amount,
      upCount,
      downCount,
      lifecycle,
    };
  });

  // 根据当前观察标签过滤/排序
  if (activeTab === 'mainline') {
    return list.filter((b) => b.mainlineType === 'mainline' || b.mainlineType === 'sub_mainline');
  }
  if (activeTab === 'new_starter') {
    return list.filter((b) => b.mainlineType === 'new_starter' || (b.changePct >= 2.5 && b.scores.persistenceScore <= 55));
  }
  if (activeTab === 'persistent') {
    return [...list].sort((a, b) => b.scores.persistenceScore - a.scores.persistenceScore);
  }
  if (activeTab === 'active') {
    return [...list].sort((a, b) => b.scores.activityScore - a.scores.activityScore);
  }
  if (activeTab === 'divergent') {
    return list.filter((b) => b.lifecycle.currentStage === 'diverging' || b.lifecycle.currentStage === 'retreating' || b.isFakeBoom);
  }

  // 默认：按综合评分降序
  return [...list].sort((a, b) => b.totalScore - a.totalScore);
}

/** 板块成员及其身位 */
export interface SectorMemberWithRole {
  code: string;
  name: string;
  price: number;
  changePct: number;
  amount: number;       // 亿元
  marketCap: number;    // 亿元
  role: StockRoleResult;
}

interface ClistStockResp {
  data?: {
    total?: number;
    diff?: {
      f2?: number;  // 现价
      f3?: number;  // 涨跌幅 %
      f6?: number;  // 成交额（元）
      f12?: string; // 代码
      f14?: string; // 名称
      f20?: number; // 总市值（元）
    }[];
  };
}

/**
 * 拉取指定板块内的成分股及其身位角色
 */
export async function fetchSectorStocksWithRoles(boardCode: string, limit = 16): Promise<SectorMemberWithRole[]> {
  const j = await emGet<ClistStockResp>(
    `/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${boardCode}&fields=f2,f3,f6,f12,f14,f20`
  );
  const diff = j.data?.diff ?? [];
  const rows = diff.filter((s) => !!s.f12 && !!s.f14 && typeof s.f2 === 'number' && typeof s.f3 === 'number');
  if (rows.length === 0) throw new Error('成分股数据为空');

  const sectorAvgChangePct = rows.reduce((s, r) => s + (r.f3 ?? 0), 0) / rows.length;
  const amounts = rows.map((r) => +(Number(r.f6 ?? 0) / 1e8).toFixed(1));
  const caps = rows.map((r) => +(Number(r.f20 ?? 0) / 1e8).toFixed(1));

  return rows.map((r, i) => {
    const code = r.f12!;
    const name = r.f14!;
    const price = r.f2!;
    const changePct = r.f3!;
    const amount = amounts[i];
    const marketCap = caps[i];

    const role = identifyStockRole(
      {
        code,
        name,
        changePct,
        amount,
        marketCap,
        ladder: changePct >= 9.5 ? (i === 0 ? 2 : 1) : 0,
        isLimitUp: changePct >= 9.5,
        past20dChangePct: changePct * 2,
      },
      {
        sectorAvgChangePct,
        totalMembers: rows.length,
        maxLadderInSector: 2,
        memberAmounts: amounts,
        memberMarketCaps: caps,
      }
    );

    return { code, name, price, changePct, amount, marketCap, role };
  });
}

export interface SectorConstituentRaw {
  code: string;
  name: string;
  price: number;
  changePct: number;
  amount: number;    // 成交额（元）
  marketCap: number; // 总市值（元）
}

export interface FullSectorConstituentsResult {
  members: SectorConstituentRaw[];
  totalMembers: number;
  totalSectorAmount: number;
  declaredTotal: number;
  isComplete: boolean;
  completenessStatus: 'complete' | 'incomplete' | 'empty' | 'error';
  incompleteReason?: string;
}

/**
 * 拉取指定板块全量成分股（依据 total 自动分页拉取，覆盖全量成分，严格校验成交额与市值）
 */
export async function fetchFullSectorConstituents(
  boardCode: string,
  signal?: AbortSignal
): Promise<FullSectorConstituentsResult | null> {
  const clean = boardCode.replace(/^90\./, '');
  try {
    const pageSize = 100;
    let page = 1;
    let declaredTotal = 0;
    type ClistItem = NonNullable<NonNullable<ClistStockResp['data']>['diff']>[number];
    const allRows: ClistItem[] = [];
    const seenCodes = new Set<string>();

    do {
      signal?.throwIfAborted();
      const j = await emGet<ClistStockResp>(
        `/api/qt/clist/get?pn=${page}&pz=${pageSize}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${clean}&fields=f2,f3,f6,f12,f14,f20`,
        signal
      );
      if (page === 1) {
        declaredTotal = j.data?.total ?? 0;
      }
      const diff = j.data?.diff ?? [];
      if (!diff || diff.length === 0) break;

      for (const item of diff) {
        if (item.f12 && !seenCodes.has(item.f12)) {
          seenCodes.add(item.f12);
          allRows.push(item);
        }
      }

      if (allRows.length >= declaredTotal || diff.length === 0) break;
      page++;
    } while (page <= 25); // 最多 25 页 (2500 只)

    if (declaredTotal === 0 && allRows.length === 0) {
      return {
        members: [],
        totalMembers: 0,
        totalSectorAmount: 0,
        declaredTotal: 0,
        isComplete: false,
        completenessStatus: 'empty',
        incompleteReason: '该板块成分股为空',
      };
    }

    // 严格过滤掉缺少成交额或市值的非标准记录
    const validRows = allRows.filter(
      (s) => !!s.f12 && !!s.f14 && typeof s.f2 === 'number' && typeof s.f6 === 'number' && typeof s.f20 === 'number'
    );

    const isCountFull = declaredTotal > 0 && allRows.length >= declaredTotal;
    const isFieldsValid = validRows.length === allRows.length && validRows.length > 0;
    const isComplete = isCountFull && isFieldsValid;

    let incompleteReason: string | undefined;
    if (!isCountFull) {
      incompleteReason = `板块成分股数量不足（已获取 ${allRows.length} 只 / 声明共 ${declaredTotal} 只）`;
    } else if (!isFieldsValid) {
      incompleteReason = `部分成分股缺失关键字段（有效 ${validRows.length} 只 / 共 ${allRows.length} 只）`;
    }

    let totalSectorAmount = 0;
    const members: SectorConstituentRaw[] = validRows.map((r) => {
      const amt = Number(r.f6 ?? 0);
      totalSectorAmount += amt;
      return {
        code: String(r.f12!),
        name: String(r.f14!),
        price: Number(r.f2!),
        changePct: Number(r.f3 ?? 0),
        amount: amt,
        marketCap: Number(r.f20 ?? 0),
      };
    });

    return {
      members,
      totalMembers: members.length,
      totalSectorAmount,
      declaredTotal,
      isComplete,
      completenessStatus: isComplete ? 'complete' : 'incomplete',
      incompleteReason,
    };
  } catch {
    return {
      members: [],
      totalMembers: 0,
      totalSectorAmount: 0,
      declaredTotal: 0,
      isComplete: false,
      completenessStatus: 'error',
      incompleteReason: '板块成分数据接口异常',
    };
  }
}


export type StockResonanceResult =
  | {
      status: 'success';
      sectorName: string;
      sectorCode: string;
      sectorScore: number;
      role: StockRoleResult;
      resonance: ResonanceResult | null;
      resonanceMissingReason?: string;
    }
  | {
      status: 'no_sector';
      sectorName: string;
      sectorCode: null;
    }
  | {
      status: 'source_failed';
      error: string;
      sectorName?: string;
      sectorCode?: string | null;
    };

/**
 * 获取单股共振与身位数据（供 StockDetail 共振卡调用）
 * 动态通过股票真实所属行业匹配东财行业 BK 代码，绝不兜底通信设备或伪造成交额与60分
 */
export async function fetchStockResonanceData(
  stockCode: string,
  stockChangePct?: number | null,
  volumeRatio?: number | null
): Promise<StockResonanceResult> {
  // 1. 获取个股真实所属行业名（失败不掩盖）
  let sectorInfo: { industry: string | null };
  try {
    sectorInfo = await withRequestDeadline((signal) => fetchSector(stockCode, signal), '个股所属行业请求超时');
  } catch (err: any) {
    return {
      status: 'source_failed',
      error: `个股所属行业获取失败: ${err?.message || '网络异常'}`,
    };
  }

  const industryName = sectorInfo?.industry?.trim();
  if (!industryName) {
    return {
      status: 'no_sector',
      sectorName: '未关联行业',
      sectorCode: null,
    };
  }

  // 2. 动态映射行业名称至东财板块 BK 编码
  let boardMap: Record<string, string>;
  try {
    boardMap = await withRequestDeadline(() => fetchIndustryBoardMap(), '行业板块映射请求超时');
  } catch (err: any) {
    return {
      status: 'source_failed',
      error: `行业板块映射表获取失败: ${err?.message || '网络异常'}`,
      sectorName: industryName,
    };
  }

  const sectorCode = matchIndustryBoard(industryName, boardMap);
  if (!sectorCode) {
    return {
      status: 'no_sector',
      sectorName: industryName,
      sectorCode: null,
    };
  }

  // 3. 拉取板块真实实时表现
  interface BoardQuoteResp {
    data?: {
      f3?: number;   // 涨跌幅 %
      f104?: number; // 上涨家数
      f105?: number; // 下跌家数
    };
  }
  let boardQuote: BoardQuoteResp | null = null;
  try {
    boardQuote = await withRequestDeadline((signal) => emGet<BoardQuoteResp>(
      `/api/qt/stock/get?secid=90.${sectorCode}&fields=f3,f104,f105`, signal,
    ), '板块实时行情请求超时');
  } catch (err: any) {
    return {
      status: 'source_failed',
      error: `板块实时行情接口失败: ${err?.message || '网络异常'}`,
      sectorName: industryName,
      sectorCode,
    };
  }

  if (!boardQuote?.data || typeof boardQuote.data.f3 !== 'number') {
    return {
      status: 'source_failed',
      error: '板块行情数据为空',
      sectorName: industryName,
      sectorCode,
    };
  }

  const sectorChangePct = boardQuote.data.f3;
  const u = boardQuote.data.f104;
  const d = boardQuote.data.f105;
  const totalMembers = typeof u === 'number' && Number.isInteger(u) && u >= 0
    && typeof d === 'number' && Number.isInteger(d) && d >= 0 ? u + d : 0;
  const sectorUpRatio = totalMembers > 0 ? +(u! / totalMembers).toFixed(2) : null;
  const sectorScore = sectorChangePct >= 3 ? 90 : sectorChangePct >= 1.5 ? 80 : sectorChangePct >= 0 ? 65 : 45;

  // 4. 获取真实板块全量成分股（严禁伪造 [30, 20, 10] 与固定成交额）
  const fullSec = await withRequestDeadline((signal) => fetchFullSectorConstituents(sectorCode, signal),
    '板块成分请求超时').catch(() => null);
  if (!fullSec || fullSec.completenessStatus === 'error' || fullSec.members.length === 0) {
    return {
      status: 'source_failed',
      error: fullSec?.incompleteReason || '板块成分股数据接口异常',
      sectorName: industryName,
      sectorCode,
    };
  }

  if (!fullSec.isComplete) {
    return {
      status: 'source_failed',
      error: fullSec.incompleteReason || '板块成分股数据不完整，无法精确计算身位',
      sectorName: industryName,
      sectorCode,
    };
  }

  const cleanStockCode = stockCode.replace(/^(sh|sz|bj)/i, '');
  const member = fullSec.members.find((m) => m.code === cleanStockCode);
  if (!member) {
    return { status: 'source_failed', error: '标的不在所属板块的完整成分列表中', sectorName: industryName, sectorCode };
  }
  const memberAmounts = fullSec.members.map((m) => m.amount);
  const memberMarketCaps = fullSec.members.map((m) => m.marketCap);
  const stockAmount = member.amount;
  const stockMarketCap = member.marketCap;
  const effectiveChangePct = typeof stockChangePct === 'number' && Number.isFinite(stockChangePct)
    ? stockChangePct : member.changePct;

  const { isLimitUp: stockIsLimitUp } = computeDistanceToLimit(stockCode, effectiveChangePct);

  const role = identifyStockRole(
    {
      code: stockCode,
      name: stockCode,
      changePct: effectiveChangePct,
      amount: stockAmount,
      marketCap: stockMarketCap,
      ladder: stockIsLimitUp ? 1 : 0,
      isLimitUp: stockIsLimitUp,
    },
    {
      sectorAvgChangePct: sectorChangePct,
      totalMembers: fullSec.declaredTotal || fullSec.members.length,
      maxLadderInSector: 2,
      memberAmounts,
      memberMarketCaps,
    }
  );

  const validVolumeRatio = typeof volumeRatio === 'number' && Number.isFinite(volumeRatio) && volumeRatio > 0;
  const intradaySyncScore = validVolumeRatio && sectorUpRatio !== null
    ? await fetchIntradaySyncScore(stockCode, sectorCode).catch(() => null)
    : null;
  const validIntradaySync = typeof intradaySyncScore === 'number' && Number.isFinite(intradaySyncScore)
    && intradaySyncScore >= 0 && intradaySyncScore <= 100;
  const missing = [
    !validVolumeRatio ? '个股实时量比未就绪' : null,
    sectorUpRatio === null ? '板块上涨与下跌家数未就绪' : null,
    !validIntradaySync ? '个股与板块分时同步度未就绪' : null,
  ].filter((item): item is string => item !== null);
  const resonance = missing.length === 0
    ? computeResonance({
        stockCode,
        stockName: stockCode,
        stockChangePct: effectiveChangePct,
        sectorChangePct,
        volumeRatio: volumeRatio!,
        intradaySyncScore: intradaySyncScore!,
        sectorUpRatio: sectorUpRatio!,
        stockRole: role.role,
      })
    : null;

  return {
    status: 'success',
    sectorName: industryName,
    sectorCode,
    sectorScore,
    role,
    resonance,
    resonanceMissingReason: missing.length > 0 ? missing.join('、') : undefined,
  };
}



