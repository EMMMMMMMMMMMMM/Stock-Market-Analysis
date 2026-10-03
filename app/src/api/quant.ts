/**
 * 轻量量化 + AI 分析闭环 v2.2 - API 数据请求封装
 * 统一连接 Node 本地服务 (3210 端口)
 */
import { withRequestDeadline } from './requestDeadline';

import type {
  AnalysisSnapshot,
  ForwardOutcome,
  SimilarStatsResult,
} from '../core/quant';

const API_BASE = '/api/quant';
const FALLBACK_BASE = 'http://localhost:3210/api/quant';

async function safeFetch(endpoint: string, options?: RequestInit): Promise<Response | null> {
  try {
    const res = await fetch(`${API_BASE}${endpoint}`, options).catch(() => {
      if (options?.signal?.aborted) return null;
      return fetch(`${FALLBACK_BASE}${endpoint}`, options).catch(() => null);
    });
    return res;
  } catch {
    return null;
  }
}

/**
 * 保存不可变快照
 */
export async function saveSnapshotApi(snapshot: AnalysisSnapshot): Promise<{ ok: boolean; snapshotId?: string }> {
  try {
    return await withRequestDeadline(async (signal) => {
      const res = await safeFetch('/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
        signal,
      });
      if (!res || !res.ok) return { ok: false };
      const data = await res.json();
      return { ok: data.ok, snapshotId: data.data?.snapshotId };
    }, '诊断快照保存超时');
  } catch {
    return { ok: false };
  }
}

/**
 * 按 ID 获取不可变快照
 */
export async function fetchSnapshotApi(snapshotId: string): Promise<AnalysisSnapshot | null> {
  try {
    const res = await safeFetch(`/snapshot/${snapshotId}`);
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data.ok ? data.data : null;
  } catch {
    return null;
  }
}

/**
 * 列表查询历史快照
 */
export async function fetchSnapshotsApi(params: {
  stockCode?: string;
  sectorCode?: string;
  tradeDate?: string;
  limit?: number;
}): Promise<Partial<AnalysisSnapshot>[]> {
  try {
    const query = new URLSearchParams();
    if (params.stockCode) query.set('stockCode', params.stockCode);
    if (params.sectorCode) query.set('sectorCode', params.sectorCode);
    if (params.tradeDate) query.set('tradeDate', params.tradeDate);
    if (params.limit) query.set('limit', String(params.limit));

    const res = await safeFetch(`/snapshots?${query.toString()}`);
    if (!res || !res.ok) return [];
    const data = await res.json();
    return data.ok ? data.data : [];
  } catch {
    return [];
  }
}

/**
 * 获取特定快照的 Outcome 评测结果
 */
export async function fetchOutcomeApi(snapshotId: string): Promise<ForwardOutcome | null> {
  try {
    const res = await safeFetch(`/outcome/${snapshotId}`);
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data.ok ? data.data : null;
  } catch {
    return null;
  }
}

/**
 * 查询历史相似样本聚合统计
 */
export async function fetchSimilarStatsApi(query: Record<string, unknown>): Promise<SimilarStatsResult | null> {
  try {
    const res = await safeFetch('/similar-samples', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
    });
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data.ok ? data.data : null;
  } catch {
    return null;
  }
}

/**
 * 获取盘中基准分布
 */
export async function fetchQuantBaselineApi(): Promise<Record<string, number> | null> {
  try {
    const res = await safeFetch('/baseline');
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data.ok && data.data?.points ? data.data.points : null;
  } catch {
    return null;
  }
}
