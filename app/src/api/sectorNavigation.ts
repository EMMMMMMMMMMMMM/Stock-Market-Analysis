/**
 * 板块导航与全量目录解析接口 (api/sectorNavigation.ts)
 * 职责：
 * 1. 共享分页拉取全量行业与概念板块目录，不截断冷门/非热门板块 (AC001, AC003)
 * 2. 具备有限超时保护 (withRequestDeadline)、失败清理缓存与重试能力 (AC002)
 * 3. 结合 core/sectorNavigation 进行真实名称/规范化/别名到 BK 板块代码的消歧解析
 * 4. 维护独立的加载/成功/失败状态模型 (AC006)
 */
import { emGet } from './market';
import { withRequestDeadline } from './requestDeadline';
import {
  resolveBoardCandidates,
  type BoardSummary,
  type BoardResolution,
} from '../core/sectorNavigation';

/** 板块类别：行业 (industry, m:90+t:2) 或 概念 (concept, m:90+t:3) */
export type SectorKind = 'industry' | 'concept';

/** 全量板块目录项 */
export interface SectorCatalogItem extends BoardSummary {
  kind: SectorKind;
  changePct?: number;
}

/** 全量板块目录集合 */
export interface SectorCatalogResult {
  boards: SectorCatalogItem[];
  industryCount: number;
  conceptCount: number;
  updatedAt: number;
}

/** 异步资源状态类型 (AC006) */
export type AsyncResourceStatus = 'idle' | 'loading' | 'success' | 'error';

/** 异步资源状态容器 */
export interface AsyncResourceState<T> {
  status: AsyncResourceStatus;
  data: T | null;
  error: string | null;
  updatedAt: number | null;
}

/** 初始化异步资源状态 */
export function createInitialAsyncState<T>(initialData: T | null = null): AsyncResourceState<T> {
  return {
    status: 'idle',
    data: initialData,
    error: null,
    updatedAt: null,
  };
}

/** 东财 clist 板块列表响应接口定义 */
interface EmClistCatalogResp {
  data?: {
    total?: number;
    diff?: Array<{
      f3?: number;  // 涨跌幅 %
      f12?: string; // 板块代码 BKxxxx
      f14?: string; // 板块名称
    }>;
  };
}

// 模块级缓存、在途共享 Promise 与请求代际令牌
let cachedCatalog: SectorCatalogResult | null = null;
let pendingCatalogPromise: Promise<SectorCatalogResult> | null = null;
let currentCatalogRequestId = 0;

/**
 * 分页拉取单类别的全量板块（行业约 86 个，概念约 400~500 个）
 * 严格按照 total 与分页拉取完全部数据，杜绝仅拉取前 20/40 项导致冷门板块无法跳转 (AC003)
 */
async function fetchCatalogByKind(
  kind: SectorKind,
  signal: AbortSignal,
): Promise<SectorCatalogItem[]> {
  const fs = kind === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const items: SectorCatalogItem[] = [];
  const seenCodes = new Set<string>();
  const pz = 100;
  // 行业与概念在东财 clist 中各约 500 项，统一按单页 100 项翻页，上限 10 页安全裕度 (AC003)
  const maxPages = 10;

  for (let pn = 1; pn <= maxPages; pn++) {
    signal.throwIfAborted();
    const resp = await emGet<EmClistCatalogResp>(
      `/api/qt/clist/get?pn=${pn}&pz=${pz}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=f3,f12,f14`,
      signal,
    );

    const total = resp?.data?.total ?? 0;
    const diff = resp?.data?.diff ?? [];

    for (const d of diff) {
      const code = String(d.f12 ?? '').trim();
      const name = String(d.f14 ?? '').trim();
      if (!code || !name || seenCodes.has(code)) continue;
      seenCodes.add(code);
      items.push({
        code,
        name,
        kind,
        changePct: typeof d.f3 === 'number' && Number.isFinite(d.f3) ? d.f3 : undefined,
      });
    }

    // 翻页终止判定：满足 total 声明总数或当前页返回不足一整页
    if ((total > 0 && pn * pz >= total) || diff.length < pz) {
      break;
    }
  }

  if (items.length === 0) {
    throw new Error(`${kind === 'industry' ? '行业' : '概念'}全量板块目录拉取为空`);
  }

  return items;
}

/**
 * 共享获取行业与概念全量目录 (AC001, AC002)
 * 特性：
 * - 并发请求共享同一个 Promise，避免重复发起请求
 * - 成功后内存缓存
 * - 超时限制 10 秒 (withRequestDeadline)
 * - 具备请求代际令牌，超时或失败后迟到响应绝不写回缓存，确保下次可发起全新重试 (ISSUE-001)
 */
export function fetchSectorCatalog(forceReload = false): Promise<SectorCatalogResult> {
  if (!forceReload && cachedCatalog) {
    return Promise.resolve(cachedCatalog);
  }
  if (!forceReload && pendingCatalogPromise) {
    return pendingCatalogPromise;
  }

  const requestId = ++currentCatalogRequestId;

  const task = withRequestDeadline(async (signal) => {
    // 行业与概念并发拉取
    const [industryItems, conceptItems] = await Promise.all([
      fetchCatalogByKind('industry', signal),
      fetchCatalogByKind('concept', signal),
    ]);

    const boards = [...industryItems, ...conceptItems];
    const result: SectorCatalogResult = {
      boards,
      industryCount: industryItems.length,
      conceptCount: conceptItems.length,
      updatedAt: Date.now(),
    };

    return result;
  }, '全量板块目录拉取超时', 10_000);

  pendingCatalogPromise = task;

  task
    .then((result) => {
      // 仅当当前任务依然有效且代际匹配时才写入缓存，防止超时迟到响应污染 (ISSUE-001)
      if (requestId === currentCatalogRequestId && pendingCatalogPromise === task) {
        cachedCatalog = result;
      }
    })
    .catch(() => {
      // 失败或超时废弃当前 requestId 并清理缓存与在途 Promise (AC002, ISSUE-001)
      if (requestId === currentCatalogRequestId) {
        currentCatalogRequestId++;
      }
      if (pendingCatalogPromise === task) {
        pendingCatalogPromise = null;
      }
      cachedCatalog = null;
    })
    .finally(() => {
      if (pendingCatalogPromise === task) {
        pendingCatalogPromise = null;
      }
    });

  return task;
}

/**
 * 手动清理全量板块目录缓存
 */
export function clearSectorCatalogCache(): void {
  currentCatalogRequestId++;
  cachedCatalog = null;
  pendingCatalogPromise = null;
}

/**
 * 根据板块/行业/概念名称解析板块候选结果 (AC001)
 * 若未传入自定义目录，则自动调用 fetchSectorCatalog 获取共享全量目录
 */
export async function resolveBoardByName(
  name: string,
  customCatalog?: BoardSummary[],
): Promise<BoardResolution> {
  const catalog = customCatalog ?? (await fetchSectorCatalog()).boards;
  return resolveBoardCandidates(name, catalog);
}

/**
 * 快捷解析：返回唯一确定的板块代码 (BKxxxx)；若有歧义或未收录则返回 null
 */
export async function resolveBoardCodeByName(
  name: string,
  customCatalog?: BoardSummary[],
): Promise<string | null> {
  const res = await resolveBoardByName(name, customCatalog);
  return res.status === 'exact' && res.matchedBoard ? res.matchedBoard.code : null;
}
