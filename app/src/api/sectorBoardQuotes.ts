import { emGet } from './market';

export type SectorBoardKind = 'industry' | 'concept';

export interface SectorBoardQuoteRow {
  f3?: number;
  f6?: number;
  f8?: number;
  f12?: string;
  f14?: string;
  f104?: number;
  f105?: number;
  f128?: string;
  f136?: number;
  f140?: string;
}

export interface SectorBoardQuoteResult {
  rows: SectorBoardQuoteRow[];
  updatedAt: number;
  stale: boolean;
}

const CACHE_PREFIX = 'sr-sector-board-quotes-v1-';
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const pending = new Map<SectorBoardKind, Promise<SectorBoardQuoteResult>>();

function validRows(value: unknown): SectorBoardQuoteRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && typeof row.f12 === 'string' && row.f12.length > 0
    && typeof row.f14 === 'string' && row.f14.length > 0 && Number.isFinite(row.f3));
}

function readCache(kind: SectorBoardKind): SectorBoardQuoteResult | null {
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_PREFIX + kind) || 'null');
    if (typeof saved?.updatedAt !== 'number' || !Number.isFinite(saved.updatedAt)) return null;
    const age = Date.now() - saved?.updatedAt;
    const rows = validRows(saved?.rows);
    if (age < 0 || age > CACHE_MAX_AGE_MS || rows.length === 0) return null;
    return { rows, updatedAt: saved.updatedAt, stale: true };
  } catch {
    return null;
  }
}

function saveCache(kind: SectorBoardKind, result: SectorBoardQuoteResult) {
  try {
    localStorage.setItem(CACHE_PREFIX + kind, JSON.stringify(result));
  } catch { /* 浏览器禁用存储时仍可使用实时数据 */ }
}

async function loadFresh(kind: SectorBoardKind): Promise<SectorBoardQuoteResult> {
  const fs = kind === 'industry' ? 'm:90+t:2+f:!50' : 'm:90+t:3+f:!50';
  const payload = await emGet<{ data?: { diff?: SectorBoardQuoteRow[] } }>(
    `/api/qt/clist/get?pn=1&pz=40&po=1&np=1&fltt=2&invt=2&fid=f3&fs=${fs}&fields=f3,f6,f8,f12,f14,f104,f105,f128,f136,f140`,
  );
  const rows = validRows(payload.data?.diff);
  if (rows.length === 0) throw new Error('板块列表为空');
  const result = { rows, updatedAt: Date.now(), stale: false };
  saveCache(kind, result);
  return result;
}

/** 同一板块类型共用请求；源短暂失败时仅展示 24 小时内的真实历史快照。 */
export function fetchSectorBoardQuotes(kind: SectorBoardKind): Promise<SectorBoardQuoteResult> {
  const existing = pending.get(kind);
  if (existing) return existing;
  const task = (async () => {
    try {
      return await loadFresh(kind);
    } catch (firstError) {
      const cached = readCache(kind);
      if (cached) return cached;
      await new Promise((resolve) => setTimeout(resolve, 600));
      try {
        return await loadFresh(kind);
      } catch {
        throw firstError;
      }
    }
  })();
  pending.set(kind, task);
  void task.finally(() => {
    if (pending.get(kind) === task) pending.delete(kind);
  }).catch(() => {});
  return task;
}
