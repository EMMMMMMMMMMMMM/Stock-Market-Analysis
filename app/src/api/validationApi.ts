/**
 * 次日复盘量化验证接口层（设计方案 v1.1 第二十一节）
 */
import {
  runTraderProfilerAnalysis,
  type TraderProfilerReport,
  type StockProfilerSnapshot,
} from '../core/traderProfiler';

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
      fetch(`http://localhost:3210/api/research/validation/${date}`).catch(() => null)
    );
    if (!resp || !resp.ok) return null;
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
