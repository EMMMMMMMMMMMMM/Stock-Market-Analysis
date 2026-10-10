/**
 * 板块详情行情与成分股接口 (api/sectorDetail.ts)
 * 职责：
 * 1. 复用 fetchBoardQuotes 读取指定板块行情，补齐 8 秒超时与缺项保护 (AC004)
 * 2. 严格核实时间语义：当源接口未提供独立源报价时间戳时，明确标注「获取时间」，严禁伪造源报价时间 (AC005)
 * 3. 复用 fetchBoardStocksBoth 读取成分股涨跌分布与截取范围声明 (AC004)
 * 4. 独立维护行情与成分股的加载/成功/失败重试状态 (AC006)
 */
import { fetchBoardQuotes, fetchBoardStocksBoth, type BoardStocksView } from './dashboard';
import { withRequestDeadline } from './requestDeadline';
import {
  type AsyncResourceStatus,
  type AsyncResourceState,
  createInitialAsyncState,
  resolveBoardCodeByName,
} from './sectorNavigation';

export { type AsyncResourceStatus, type AsyncResourceState, createInitialAsyncState };

/** 时间戳格式化辅助：HH:mm:ss */
export function formatHmsTime(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** 板块详情行情数据模型 */
export interface SectorDetailQuote {
  code: string;                  // 板块代码 (BKxxxx)
  name: string;                  // 板块名称
  changePct: number | null;      // 涨跌幅 %，缺失时为 null，禁止虚构为 0
  price: number | null;          // 指数点位 (若源未提供则为 null)
  upCount: number | null;        // 上涨家数
  downCount: number | null;      // 下跌家数
  flatCount: number | null;      // 平盘家数
  sourceQuoteTime: string | null;// 源报价时间戳或时间字符串（若无明确源时间则为 null）
  fetchedAt: number;             // 本机获取时间戳 (毫秒)
  timeLabelType: 'quote_time' | 'fetch_time'; // 明确时间标签类型 (AC005)
  timeDisplay: string;           // 格式化展示，如 "获取时间 14:30:25"
  isFallbackFetchTime: boolean;  // 标记是否使用获取时间作为标注 (语义不足时为 true)
}

/** 单只板块成分股简要信息 */
export interface SectorConstituentItem {
  code: string;
  name: string;
  price: number | null;
  changePct: number | null;
}

/** 板块成分股数据模型 */
export interface SectorConstituentsResult {
  boardCode: string;
  total: number;
  up: SectorConstituentItem[];
  down: SectorConstituentItem[];
  flat: SectorConstituentItem[];
  isTruncated: boolean;          // 是否为截取前若干名
  sampleSummary: string;         // 范围说明，如 "展示前 100 只 / 共 150 只成分股"
  fetchedAt: number;
}

/** 完整板块详情组合结果（行情与成分股独立返回） */
export interface SectorFullDetail {
  quote: SectorDetailQuote | null;
  constituents: SectorConstituentsResult | null;
  quoteError: string | null;
  constituentsError: string | null;
}

/** 支持外部 AbortSignal 竞态中断辅助 */
async function raceWithAbort<T>(
  taskPromise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return taskPromise;
  if (signal.aborted) {
    throw signal.reason ?? new Error('请求已取消');
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error('请求已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([taskPromise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * 拉取指定板块详情行情 (AC004, AC005)
 * - 限时保护：默认 8 秒超时
 * - 缺项处理：涨跌幅缺失返回 null，不以 0 补齐
 * - 时间语义：源接口未提供时间戳时标注「获取时间」，绝不将本机时间冒充为源报价时间
 */
export async function fetchBoardDetailQuote(
  boardCode: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<SectorDetailQuote> {
  const cleanCode = (boardCode || '').trim();
  if (!cleanCode) throw new Error('板块代码不能为空');

  const timeoutMs = options?.timeoutMs ?? 8_000;

  const quoteRecord = await raceWithAbort(
    withRequestDeadline(
      async () => fetchBoardQuotes([cleanCode]),
      `板块行情请求超时 (${cleanCode})`,
      timeoutMs,
    ),
    options?.signal,
  );

  const raw = quoteRecord[cleanCode];
  if (!raw) {
    throw new Error(`未获取到该板块行情数据 (${cleanCode})`);
  }

  const fetchedAt = Date.now();
  const timeStr = formatHmsTime(fetchedAt);

  // AC005 明确要求：行情时间语义不足时标注“获取时间”，不能把本机请求时间冒充源报价时间
  const sourceQuoteTime: string | null = null;
  const isFallbackFetchTime = true;
  const timeLabelType = 'fetch_time';
  const timeDisplay = `获取时间 ${timeStr}`;

  return {
    code: raw.code,
    name: raw.name,
    changePct: typeof raw.changePct === 'number' && Number.isFinite(raw.changePct) ? raw.changePct : null,
    price: null,
    upCount: typeof raw.upCount === 'number' && Number.isFinite(raw.upCount) ? raw.upCount : null,
    downCount: typeof raw.downCount === 'number' && Number.isFinite(raw.downCount) ? raw.downCount : null,
    flatCount: null,
    sourceQuoteTime,
    fetchedAt,
    timeLabelType,
    timeDisplay,
    isFallbackFetchTime,
  };
}

/**
 * 拉取指定板块成分股列表 (AC004)
 * - 限时保护：默认 8 秒超时
 * - 截取范围显式说明：展示前 N 只 / 共 Total 只
 * - 缺项保护：价格或涨跌幅异常时安全过滤/置为 null
 */
export async function fetchBoardConstituents(
  boardCode: string,
  options?: { limit?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<SectorConstituentsResult> {
  const cleanCode = (boardCode || '').trim();
  if (!cleanCode) throw new Error('板块代码不能为空');

  const limit = options?.limit ?? 50;
  const timeoutMs = options?.timeoutMs ?? 8_000;

  const view: BoardStocksView = await raceWithAbort(
    withRequestDeadline(
      async () => fetchBoardStocksBoth(cleanCode, limit),
      `板块成分股请求超时 (${cleanCode})`,
      timeoutMs,
    ),
    options?.signal,
  );

  const cleanItem = (item: { code: string; name: string; price?: number; changePct?: number }): SectorConstituentItem => ({
    code: item.code,
    name: item.name,
    price: typeof item.price === 'number' && Number.isFinite(item.price) ? item.price : null,
    changePct: typeof item.changePct === 'number' && Number.isFinite(item.changePct) ? item.changePct : null,
  });

  const up = (view.up || []).map(cleanItem);
  const down = (view.down || []).map(cleanItem);
  const flat = (view.flat || []).map(cleanItem);

  const displayedCount = up.length + down.length + flat.length;
  const total = typeof view.total === 'number' && view.total >= displayedCount ? view.total : displayedCount;
  const isTruncated = total > displayedCount;
  const sampleSummary = isTruncated
    ? `展示前 ${displayedCount} 只 / 共 ${total} 只成分股`
    : `展示全部 ${displayedCount} 只成分股`;

  return {
    boardCode: cleanCode,
    total,
    up,
    down,
    flat,
    isTruncated,
    sampleSummary,
    fetchedAt: Date.now(),
  };
}

/**
 * 组合拉取板块全量详情（行情与成分股独立拉取、独立失败容错，AC006）
 */
export async function fetchSectorFullDetail(
  boardCode: string,
  options?: { limit?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<SectorFullDetail> {
  const [quoteRes, constituentsRes] = await Promise.allSettled([
    fetchBoardDetailQuote(boardCode, options),
    fetchBoardConstituents(boardCode, options),
  ]);

  const quote = quoteRes.status === 'fulfilled' ? quoteRes.value : null;
  const quoteError = quoteRes.status === 'rejected' ? (quoteRes.reason?.message ?? '行情获取失败') : null;

  const constituents = constituentsRes.status === 'fulfilled' ? constituentsRes.value : null;
  const constituentsError = constituentsRes.status === 'rejected' ? (constituentsRes.reason?.message ?? '成分股获取失败') : null;

  if (!quote && !constituents) {
    throw new Error(`板块详情拉取失败: ${quoteError || constituentsError || '未知错误'}`);
  }

  return {
    quote,
    constituents,
    quoteError,
    constituentsError,
  };
}

/**
 * 根据行业名称拉取对应板块今日涨跌幅 (AC005)
 * - 从 90.BK... 板块行情读取真实涨跌幅 %
 * - 缺失或失败时返回 null，禁止以 0 补齐
 */
export async function fetchIndustrySectorChangePct(
  industry: string,
  signal?: AbortSignal,
): Promise<number | null> {
  const norm = (industry || '').trim();
  if (!norm) return null;
  try {
    const bkCode = await resolveBoardCodeByName(norm);
    if (!bkCode) return null;
    const quote = await fetchBoardDetailQuote(bkCode, { signal, timeoutMs: 3000 });
    return quote.changePct;
  } catch {
    return null;
  }
}
