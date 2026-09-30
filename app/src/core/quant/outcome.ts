import { QUANT_BUCKET_VERSION, type AnalysisSnapshot } from './types';

export const QUANT_OUTCOME_VERSION = 'v2.2';

export type OutcomeStatus = 'pending' | 'partial' | 'complete' | 'invalid';

export interface ForwardOutcome {
  outcomeId: string;
  snapshotId: string;
  stockCode?: string;
  tradeDate: string;
  status: OutcomeStatus;

  basePrice: number;
  basePriceType: 'last' | 'close' | 'custom';

  return1d: number | null;
  return3d: number | null;
  return5d: number | null;
  return10d: number | null;
  return20d: number | null;

  mfe5d: number | null;
  mae5d: number | null;
  mfe20d: number | null;
  mae20d: number | null;

  marketReturn5d: number | null;
  sectorReturn5d: number | null;
  excessVsMarket5d: number | null;
  excessVsSector5d: number | null;

  completedHorizon: number; // 已经满足的有效交易日数 (0~20)
  targetHorizon: number; // 目标 20
  evaluationVersion: string;
}

export interface DailyBar {
  tradeDate?: string;
  time?: string;
  date?: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume?: number;
}

/**
 * 依据后续有效日K线计算后验收益率与 MFE / MAE
 */
export function computeForwardOutcome(input: {
  snapshotId: string;
  stockCode?: string;
  tradeDate: string;
  basePrice: number;
  basePriceType?: 'last' | 'close' | 'custom';
  futureBars: DailyBar[]; // 严格从 T+1 开始的后续有效交易日 Bar
  futureMarketBars?: DailyBar[];
  futureSectorBars?: DailyBar[];
}): ForwardOutcome {
  const {
    snapshotId,
    stockCode,
    tradeDate,
    basePrice,
    basePriceType = 'close',
    futureBars,
    futureMarketBars = [],
    futureSectorBars = [],
  } = input;

  const outcomeId = `oc_${snapshotId}`;
  if (!basePrice || basePrice <= 0) {
    return {
      outcomeId,
      snapshotId,
      stockCode,
      tradeDate,
      status: 'invalid',
      basePrice: basePrice || 0,
      basePriceType,
      return1d: null,
      return3d: null,
      return5d: null,
      return10d: null,
      return20d: null,
      mfe5d: null,
      mae5d: null,
      mfe20d: null,
      mae20d: null,
      marketReturn5d: null,
      sectorReturn5d: null,
      excessVsMarket5d: null,
      excessVsSector5d: null,
      completedHorizon: 0,
      targetHorizon: 20,
      evaluationVersion: QUANT_OUTCOME_VERSION,
    };
  }

  const n = futureBars.length;
  const getReturnAt = (idx: number) => {
    if (idx >= n) return null;
    return +(((futureBars[idx].close / basePrice) - 1) * 100).toFixed(2);
  };

  const return1d = getReturnAt(0); // T+1
  const return3d = getReturnAt(2); // T+3
  const return5d = getReturnAt(4); // T+5
  const return10d = getReturnAt(9); // T+10
  const return20d = getReturnAt(19); // T+20

  // 计算 MFE 与 MAE
  const computeMfeMae = (horizon: number) => {
    const len = Math.min(n, horizon);
    if (len === 0) return { mfe: null, mae: null };
    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (let i = 0; i < len; i++) {
      if (futureBars[i].high > maxHigh) maxHigh = futureBars[i].high;
      if (futureBars[i].low < minLow) minLow = futureBars[i].low;
    }
    const mfe = +(((maxHigh / basePrice) - 1) * 100).toFixed(2);
    const mae = +(((minLow / basePrice) - 1) * 100).toFixed(2);
    return { mfe, mae };
  };

  const { mfe: mfe5d, mae: mae5d } = computeMfeMae(5);
  const { mfe: mfe20d, mae: mae20d } = computeMfeMae(20);

  // 计算大盘与板块同期收益
  let marketReturn5d: number | null = null;
  let excessVsMarket5d: number | null = null;
  if (futureMarketBars.length >= 5 && return5d !== null) {
    const mktBase = futureMarketBars[0].open;
    const mktClose5 = futureMarketBars[4].close;
    if (mktBase > 0) {
      marketReturn5d = +(((mktClose5 / mktBase) - 1) * 100).toFixed(2);
      excessVsMarket5d = +(return5d - marketReturn5d).toFixed(2);
    }
  }

  let sectorReturn5d: number | null = null;
  let excessVsSector5d: number | null = null;
  if (futureSectorBars.length >= 5 && return5d !== null) {
    const secBase = futureSectorBars[0].open;
    const secClose5 = futureSectorBars[4].close;
    if (secBase > 0) {
      sectorReturn5d = +(((secClose5 / secBase) - 1) * 100).toFixed(2);
      excessVsSector5d = +(return5d - sectorReturn5d).toFixed(2);
    }
  }

  let status: OutcomeStatus = 'pending';
  if (n >= 20) {
    status = 'complete';
  } else if (n >= 1) {
    status = 'partial';
  }

  return {
    outcomeId,
    snapshotId,
    stockCode,
    tradeDate,
    status,
    basePrice,
    basePriceType,
    return1d,
    return3d,
    return5d,
    return10d,
    return20d,
    mfe5d,
    mae5d,
    mfe20d,
    mae20d,
    marketReturn5d,
    sectorReturn5d,
    excessVsMarket5d,
    excessVsSector5d,
    completedHorizon: Math.min(20, n),
    targetHorizon: 20,
    evaluationVersion: QUANT_OUTCOME_VERSION,
  };
}

/**
 * 22_中层：特征分桶与标准标签提取
 */
export interface SignalLabel {
  snapshotId: string;
  trigger: string;
  sectorStage?: string;
  tags: string[];
  metricBuckets: {
    rs5dBucket: 'NEGATIVE' | '0_3' | '3_6' | '6_10' | 'GT_10';
    volumeBucket: 'LT_085' | '085_105' | '105_130' | '130_160' | 'GT_160';
    upRatioBucket: 'LT_40' | '40_55' | '55_70' | '70_85' | 'GT_85';
    rankBucket: 'TOP3' | 'TOP5' | 'TOP10' | 'TOP20' | 'OTHER';
  };
  bucketHash: string;
  bucketVersion: string;
}

export function bucketRs5d(rs5d: number | null | undefined): SignalLabel['metricBuckets']['rs5dBucket'] {
  if (rs5d === null || rs5d === undefined || rs5d < 0) return 'NEGATIVE';
  if (rs5d < 3) return '0_3';
  if (rs5d < 6) return '3_6';
  if (rs5d < 10) return '6_10';
  return 'GT_10';
}

export function bucketVolumeRatio(vr: number | null | undefined): SignalLabel['metricBuckets']['volumeBucket'] {
  if (vr === null || vr === undefined || vr < 0.85) return 'LT_085';
  if (vr < 1.05) return '085_105';
  if (vr < 1.30) return '105_130';
  if (vr < 1.60) return '130_160';
  return 'GT_160';
}

export function bucketUpRatio(up: number | null | undefined): SignalLabel['metricBuckets']['upRatioBucket'] {
  if (up === null || up === undefined || up < 40) return 'LT_40';
  if (up < 55) return '40_55';
  if (up < 70) return '55_70';
  if (up < 85) return '70_85';
  return 'GT_85';
}

export function bucketRank(rank: number | null | undefined): SignalLabel['metricBuckets']['rankBucket'] {
  if (!rank || rank <= 0) return 'OTHER';
  if (rank <= 3) return 'TOP3';
  if (rank <= 5) return 'TOP5';
  if (rank <= 10) return 'TOP10';
  if (rank <= 20) return 'TOP20';
  return 'OTHER';
}

/**
 * 从快照提取标准标签并生成离散分桶
 */
export function extractSignalLabel(snapshot: AnalysisSnapshot): SignalLabel {
  const m = snapshot.metrics || {};
  const rs5d = typeof m.rs5d === 'number' ? m.rs5d : null;
  const vr = typeof m.volumeRatioIntraday === 'number'
    ? m.volumeRatioIntraday
    : (typeof m.volumeRatio5dClose === 'number' ? m.volumeRatio5dClose : 1.0);
  const up = typeof m.upRatio === 'number' ? m.upRatio : null;
  const rank = typeof m.rank === 'number' ? m.rank : null;

  const metricBuckets = {
    rs5dBucket: bucketRs5d(rs5d),
    volumeBucket: bucketVolumeRatio(vr),
    upRatioBucket: bucketUpRatio(up),
    rankBucket: bucketRank(rank),
  };

  const tags: string[] = [];
  if (rs5d !== null && rs5d > 0) tags.push('RS_POSITIVE');
  if (vr >= 1.05) tags.push('VOLUME_EXPANDING');
  if (up !== null && up >= 60) tags.push('BREADTH_EXPANDING');
  if (m.roleType === 'leader') tags.push('LEADER_STRONG');
  if (m.roleType === 'center') tags.push('CENTER_STRONG');
  if (rank !== null && rank <= 5) tags.push('RANK_TOP5');

  // 生成稳定分桶哈希
  const rawBucketKey = `${snapshot.trigger}|${snapshot.stage || 'unknown'}|${metricBuckets.rs5dBucket}|${metricBuckets.volumeBucket}|${metricBuckets.upRatioBucket}|${metricBuckets.rankBucket}`;
  let hash = 0;
  for (let i = 0; i < rawBucketKey.length; i++) {
    hash = ((hash << 5) - hash) + rawBucketKey.charCodeAt(i);
    hash |= 0;
  }
  const bucketHash = `bkt_${(hash >>> 0).toString(16).padStart(8, '0')}`;

  return {
    snapshotId: snapshot.snapshotId,
    trigger: snapshot.trigger,
    sectorStage: snapshot.stage,
    tags,
    metricBuckets,
    bucketHash,
    bucketVersion: QUANT_BUCKET_VERSION,
  };
}

/**
 * 历史相似样本聚合统计指标定义 (23_中层 §1)
 */
export interface SimilarStatsResult {
  conditionHash: string;
  matchLevel: 'R0' | 'R1' | 'R2' | 'R3' | 'R4';
  matchLevelDesc: string;
  removedConditions: string[];
  sampleSize: number;
  sampleStatus: 'insufficient' | 'small' | 'fair' | 'sufficient';

  // 历史正收益占比（胜率）
  positiveRatio3d: number | null;
  positiveRatio5d: number | null;
  positiveRatio10d: number | null;

  // 收益分布
  avgReturn5d: number | null;
  medianReturn5d: number | null;
  p25Return5d: number | null;
  p75Return5d: number | null;

  // 盈亏幅度
  avgMfe5d: number | null;
  avgMae5d: number | null;

  // 样本时间跨度
  dateFrom: string | null;
  dateTo: string | null;
}
