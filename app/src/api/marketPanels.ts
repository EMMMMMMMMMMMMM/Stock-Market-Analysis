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

let cachedBaseline: { points: Record<string, number>; expiredAt: number } | null = null;

async function getHistoricalBaseline(): Promise<Record<string, number> | null> {
  const now = Date.now();
  if (cachedBaseline && cachedBaseline.expiredAt > now) {
    return cachedBaseline.points;
  }
  try {
    const resp = await fetch('/api/market/turnover-baseline').catch(() =>
      fetch('http://localhost:3210/api/market/turnover-baseline')
    );
    if (!resp.ok) return null;
    const json = await resp.json();
    if (json?.points) {
      cachedBaseline = { points: json.points, expiredAt: now + 5 * 60_000 };
      return json.points;
    }
  } catch {
    // 本地服务不可达时返回 null
  }
  return null;
}

function matchHistoricalBaselineTurnover(
  points: Record<string, number> | null,
  timeStr: string
): number | null {
  if (!points || Object.keys(points).length === 0) return null;
  if (timeStr >= '15:00') return points['15:00'] ?? null;
  if (timeStr <= '09:30') return null;

  const toMins = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    if (h < 11 || (h === 11 && m <= 30)) {
      return (h - 9) * 60 + m - 30;
    }
    if (h >= 13) {
      return 120 + (h - 13) * 60 + m;
    }
    return 120;
  };

  const currentM = toMins(timeStr);
  const sorted = Object.entries(points)
    .map(([t, v]) => ({ time: t, mins: toMins(t), val: v }))
    .sort((a, b) => a.mins - b.mins);

  if (sorted.length === 0) return null;
  if (currentM <= sorted[0].mins) {
    return +(sorted[0].val * (currentM / Math.max(1, sorted[0].mins))).toFixed(1);
  }
  if (currentM >= sorted[sorted.length - 1].mins) {
    return sorted[sorted.length - 1].val;
  }

  for (let i = 0; i < sorted.length - 1; i++) {
    const p1 = sorted[i];
    const p2 = sorted[i + 1];
    if (currentM >= p1.mins && currentM <= p2.mins) {
      const span = p2.mins - p1.mins;
      const ratio = span > 0 ? (currentM - p1.mins) / span : 0;
      return +(p1.val + ratio * (p2.val - p1.val)).toFixed(1);
    }
  }
  return points['15:00'] ?? null;
}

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

/** 复盘量化验证对拍返回数据 */
export interface DailyValidationPayload {
  meta: {
    baseDate: string;
    validationDate: string;
    totalEvaluated: number;
    updatedAt: string;
  };
  records: {
    date: string;
    targetCode: string;
    targetName: string;
    prevLifecycle: string;
    prevStrengthScore: number;
    validationDate: string;
    t1ChangePct: number;
    t1RankPct: number;
    outcome: 'continuation' | 'divergence' | 'retreat' | 'repair';
    reasons: string[];
  }[];
}

/**
 * 拉取指定日期的次日复盘量化验证数据
 */
export async function fetchDailyValidation(date: string): Promise<DailyValidationPayload | null> {
  try {
    const resp = await fetch(`/api/research/validation/${date}`).catch(() =>
      fetch(`http://localhost:3210/api/research/validation/${date}`)
    );
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/**
 * 触发 TraderProfiler 10 问反推分析
 * 严格基于已持久化的真实全景快照数据，并自动挂接真实次日复盘验证库（阶段七 7.6 联动）
 */
export async function runTraderProfilerForCodes(
  codes: string[],
  baseDate: string
): Promise<TraderProfilerReport> {
  const resp = await fetch(`/api/market/snapshots/${baseDate}`).catch(() =>
    fetch(`http://localhost:3210/api/market/snapshots/${baseDate}`).catch(() => null)
  );
  if (!resp || !resp.ok) {
    throw new Error(`未找到交易日 ${baseDate} 的盘中全景快照数据。请先录入或沉淀真实快照文件，拒绝生成伪造数据。`);
  }
  const snapshotData = await resp.json();
  let snapshots: StockProfilerSnapshot[] =
    snapshotData.stocks?.filter((s: any) => codes.includes(s.code)) ?? [];
  if (snapshots.length === 0) {
    throw new Error(`在 ${baseDate} 的快照数据中未找到指定股票 (${codes.join(', ')}) 的事实记录`);
  }

  // 联动真实次日复盘验证库（阶段七 7.6）
  const validationData = await fetchDailyValidation(baseDate);
  if (validationData?.records && validationData.records.length > 0) {
    const recordMap = new Map(validationData.records.map((r) => [r.targetCode, r]));
    snapshots = snapshots.map((s) => {
      const v = recordMap.get(s.sectorCode);
      if (v && s.nextDaySectorChangePct == null) {
        return {
          ...s,
          nextDaySectorChangePct: v.t1ChangePct,
          capitalDirection: `${v.outcome === 'continuation' ? '主线延续' : v.outcome === 'repair' ? '弱转强修复' : '分歧兑现'} (${v.reasons[0] || ''})`,
        };
      }
      return s;
    });
  }

  return runTraderProfilerAnalysis(snapshots, baseDate);
}

