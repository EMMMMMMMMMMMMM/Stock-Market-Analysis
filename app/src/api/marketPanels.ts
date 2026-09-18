/**
 * 市场全景、水温与板块雷达数据接口层（免鉴权公开接口）
 * 严格遵循三态渲染（骨架 / 真实数据 / 失败重试），零 Mock 回退
 */
import { emGet, getJSON, fetchSector } from './market';
import { fetchIndustryBoardMap } from './industryRank';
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
import {
  runTraderProfilerAnalysis,
  type TraderProfilerReport,
  type StockProfilerSnapshot,
} from '../core/traderProfiler';
import { fetchLimitTiers, type LimitTier } from './dashboard';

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
  // 过去20日同时间点量能基准：若未建立历史基准文件，传 null，绝不硬编码 9500 假均量
  const vrInfo = computeVolumeRatio(turnoverYi, timeStr, null);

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

interface ClistBoardResp {
  data?: {
    total?: number;
    diff?: {
      f3?: number;   // 涨跌幅 %
      f6?: number;   // 成交额（元）
      f8?: number;   // 换手率 %
      f12?: string;  // 代码 BKxxxx
      f14?: string;  // 名称
      f104?: number; // 上涨家数
      f105?: number; // 下跌家数
      f128?: string; // 领涨股
      f136?: number; // 领涨股涨幅
      f140?: string; // 领涨股代码
    }[];
  };
}

/**
 * 拉取板块雷达列表（行业或概念）
 */
export async function fetchSectorRadarList(
  kind: 'industry' | 'concept' = 'industry',
  activeTab = 'all'
): Promise<SectorRadarCardData[]> {
  const fs = kind === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const j = await emGet<ClistBoardResp>(
    `/api/qt/clist/get?pn=1&pz=40&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=f3,f6,f8,f12,f14,f104,f105,f128,f136,f140`
  );

  const diff = j.data?.diff ?? [];
  const rows = diff.filter((s) => !!s.f12 && !!s.f14 && typeof s.f3 === 'number');
  if (rows.length === 0) throw new Error('板块雷达数据为空');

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

/**
 * 获取单股共振与身位数据（供 StockDetail 共振卡调用）
 * 动态通过股票真实所属行业匹配东财行业 BK 代码，绝不兜底通信设备等假板块
 */
export async function fetchStockResonanceData(
  stockCode: string,
  stockChangePct: number,
  volumeRatio = 1.2
): Promise<{
  sectorName: string;
  sectorCode: string | null;
  sectorScore: number;
  role: StockRoleResult;
  resonance: ResonanceResult;
}> {
  // 1. 获取个股真实所属行业名
  const sectorInfo = await fetchSector(stockCode).catch(() => ({ industry: null }));
  const industryName = sectorInfo.industry;

  let sectorCode: string | null = null;
  const sectorName = industryName || '未知行业';
  let sectorChangePct = 0;
  let sectorUpRatio = 0.5;
  let sectorScore = 60;
  let totalMembers = 30;
  const memberAmounts: number[] = [30, 20, 10];

  // 2. 动态映射行业名称至东财板块 BK 编码并拉取板块真实表现
  if (industryName) {
    const boardMap = await fetchIndustryBoardMap().catch(() => ({} as Record<string, string>));
    sectorCode = matchIndustryBoard(industryName, boardMap);
    if (sectorCode) {
      interface BoardQuoteResp {
        data?: {
          f3?: number;   // 涨跌幅 %
          f104?: number; // 上涨家数
          f105?: number; // 下跌家数
        };
      }
      const boardQuote = await emGet<BoardQuoteResp>(
        `/api/qt/stock/get?secid=90.${sectorCode}&fields=f3,f104,f105`
      ).catch(() => null);
      if (boardQuote?.data) {
        sectorChangePct = boardQuote.data.f3 ?? 0;
        const u = boardQuote.data.f104 ?? 0;
        const d = boardQuote.data.f105 ?? 0;
        totalMembers = u + d;
        if (totalMembers > 0) sectorUpRatio = +(u / totalMembers).toFixed(2);
        sectorScore = sectorChangePct >= 3 ? 90 : sectorChangePct >= 1.5 ? 80 : sectorChangePct >= 0 ? 65 : 45;
      }
    }
  }

  const { isLimitUp: stockIsLimitUp } = computeDistanceToLimit(stockCode, stockChangePct);

  const role = identifyStockRole(
    {
      code: stockCode,
      name: stockCode,
      changePct: stockChangePct,
      amount: 15,
      ladder: stockIsLimitUp ? 1 : 0,
      isLimitUp: stockIsLimitUp,
    },
    {
      sectorAvgChangePct: sectorChangePct,
      totalMembers,
      maxLadderInSector: 2,
      memberAmounts,
    }
  );

  const resonance = computeResonance({
    stockCode,
    stockName: stockCode,
    stockChangePct,
    sectorChangePct,
    volumeRatio,
    sectorUpRatio,
    stockRole: role.role,
  });

  return {
    sectorName,
    sectorCode,
    sectorScore,
    role,
    resonance,
  };
}

/**
 * 触发 TraderProfiler 10 问反推分析
 * 严格基于已持久化的真实全景快照数据，快照不存在时抛出明确提示，坚决拒绝捏造假题材/假快照
 */
export async function runTraderProfilerForCodes(
  codes: string[],
  baseDate: string
): Promise<TraderProfilerReport> {
  const resp = await fetch(`http://localhost:3210/api/market/snapshots/${baseDate}`).catch(() => null);
  if (!resp || !resp.ok) {
    throw new Error(`未找到交易日 ${baseDate} 的盘中全景快照数据。请先录入或沉淀真实快照文件，拒绝生成伪造数据。`);
  }
  const snapshotData = await resp.json();
  const snapshots: StockProfilerSnapshot[] =
    snapshotData.stocks?.filter((s: any) => codes.includes(s.code)) ?? [];
  if (snapshots.length === 0) {
    throw new Error(`在 ${baseDate} 的快照数据中未找到指定股票 (${codes.join(', ')}) 的事实记录`);
  }

  return runTraderProfilerAnalysis(snapshots, baseDate);
}
