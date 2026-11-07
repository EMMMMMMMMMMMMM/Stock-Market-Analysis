/**
 * 板块真实实时行情独立获取模块（主备双源策略、有限数值校验与在途取消支持）
 * 遵循严格三态、纯真实读源、零 Mock 回退、中文注释与 ≤400 行红线
 */
import { emGet } from './market';

export interface SectorRealtimeQuote {
  f3: number;       // 涨跌幅 %
  f104?: number;    // 上涨家数
  f105?: number;    // 下跌家数
}

export interface FetchSectorRealtimeQuoteResult {
  ok: boolean;
  data: SectorRealtimeQuote | null;
  error?: string;
  source?: 'primary' | 'fallback';
}

export interface BoardOverview {
  changePct: number;
  upCount: number;
  downCount: number;
}

/**
 * 校验是否为合法有限数字
 */
export function isValidFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

/**
 * 校验非负整数
 */
export function parseNonNegativeInt(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val) && Number.isInteger(val) && val >= 0) {
    return val;
  }
  return undefined;
}

/**
 * 组合外部 AbortSignal 与有限超时的可取消请求包装器 (R704)
 * 1. 外部 signal 已取消时立即抛出 AbortError；
 * 2. 外部 signal 在途取消时立即通知底层并向外 reject AbortError；
 * 3. 超时触发时通知底层并向外 reject 超时错误；
 * 4. finally 严格移除外部监听器并清理计时器；
 * 5. 若底层源忽略取消迟到成功，再次检查外部取消并严格丢弃迟到结果，抛出 AbortError。
 */
async function executeWithCancellableTimeout<T>(
  action: (sig: AbortSignal) => Promise<T>,
  timeoutMessage: string,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new DOMException('请求已被主动取消', 'AbortError');
  }

  const internalController = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;

  try {
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        internalController.abort();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
    });

    const abortPromise = new Promise<never>((_, reject) => {
      if (!externalSignal) return;
      onExternalAbort = () => {
        internalController.abort();
        reject(new DOMException('请求已被主动取消', 'AbortError'));
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    });

    const result = await Promise.race([
      action(internalController.signal),
      deadlinePromise,
      abortPromise,
    ]);

    // 关键：若底层源忽略取消延迟返回，必须再次核对外部取消状态，严格丢弃迟到成功
    if (externalSignal?.aborted || internalController.signal.aborted) {
      throw new DOMException('请求已被主动取消', 'AbortError');
    }

    return result;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 尝试从主源 (/api/qt/stock/get) 获取板块行情
 */
export async function fetchSectorQuotePrimary(
  sectorCode: string,
  signal?: AbortSignal
): Promise<SectorRealtimeQuote | null> {
  const resp = await emGet<{ data?: { f3?: number; f104?: number; f105?: number } }>(
    `/api/qt/stock/get?secid=90.${sectorCode}&fields=f3,f104,f105`,
    signal
  );
  const data = resp?.data;
  if (data && isValidFiniteNumber(data.f3)) {
    return {
      f3: data.f3,
      f104: parseNonNegativeInt(data.f104),
      f105: parseNonNegativeInt(data.f105),
    };
  }
  return null;
}

/**
 * 尝试从备用源 (/api/qt/ulist.np/get) 获取板块行情
 */
export async function fetchSectorQuoteFallback(
  sectorCode: string,
  signal?: AbortSignal
): Promise<SectorRealtimeQuote | null> {
  const resp = await emGet<{ data?: { diff?: any[] } }>(
    `/api/qt/ulist.np/get?secids=90.${sectorCode}&fltt=2&fields=f3,f104,f105`,
    signal
  );
  const item = resp?.data?.diff?.[0];
  if (item && isValidFiniteNumber(item.f3)) {
    return {
      f3: item.f3,
      f104: parseNonNegativeInt(item.f104),
      f105: parseNonNegativeInt(item.f105),
    };
  }
  return null;
}

/**
 * 主备双源协同获取板块实时行情
 * 1. 优先调用主源；若主源超时、异常或返回空/NaN/非有限数值，平滑切至备用源；
 * 2. 备用源亦失败时返回明确错误描述；
 * 3. 严格尊重 AbortSignal 取消语义（外部主动取消立即向外抛出异常）；
 * 4. 无论是提前取消还是在途取消，底层信号均被通知，且迟到成功严格丢弃。
 */
export async function fetchSectorRealtimeQuote(
  sectorCode: string,
  externalSignal?: AbortSignal,
  timeoutMs = 3800
): Promise<FetchSectorRealtimeQuoteResult> {
  if (externalSignal?.aborted) {
    throw new DOMException('请求已被主动取消', 'AbortError');
  }
  if (!sectorCode || typeof sectorCode !== 'string' || !sectorCode.trim()) {
    return { ok: false, data: null, error: '板块代码无效' };
  }
  const cleanCode = sectorCode.trim().replace(/^90\./, '');

  let primaryError: string | null = null;

  // 1. 尝试主源
  try {
    const primaryData = await executeWithCancellableTimeout(
      (sig) => fetchSectorQuotePrimary(cleanCode, sig),
      '板块主源请求超时',
      timeoutMs,
      externalSignal
    );
    if (primaryData) {
      return { ok: true, data: primaryData, source: 'primary' };
    }
    primaryError = '主源返回数据为空或非有限数值';
  } catch (err: any) {
    if (externalSignal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    primaryError = err?.message || '主源请求网络异常';
  }

  // 检查是否在主源完成后已被外部取消
  if (externalSignal?.aborted) {
    throw new DOMException('请求已被主动取消', 'AbortError');
  }

  // 2. 尝试备用源
  try {
    const fallbackData = await executeWithCancellableTimeout(
      (sig) => fetchSectorQuoteFallback(cleanCode, sig),
      '板块备用源请求超时',
      timeoutMs,
      externalSignal
    );
    if (fallbackData) {
      return { ok: true, data: fallbackData, source: 'fallback' };
    }
    return {
      ok: false,
      data: null,
      error: `板块行情数据为空 (主源: ${primaryError}; 备用源返回空或非有限数值)`,
    };
  } catch (fallbackErr: any) {
    if (externalSignal?.aborted || fallbackErr?.name === 'AbortError') {
      throw fallbackErr;
    }
    return {
      ok: false,
      data: null,
      error: `板块实时行情主备源均失败 (主源: ${primaryError}; 备用源: ${fallbackErr?.message || '网络异常'})`,
    };
  }
}

/**
 * 板块总览行情（含涨跌幅、全量上涨家数、全量下跌家数）
 * 严格复用主备双源策略：
 * 1. 优先调用主源 (/api/qt/stock/get)；
 * 2. 主源网络故障、HTTP 500、超时或返回非合法有限数值时，平滑切至备用源 (/api/qt/ulist.np/get)；
 * 3. 严格校验：若缺少上涨家数或下跌家数（非有效非负整数），返回 null（不可用），绝不人为制造 0；
 * 4. 严格响应 AbortSignal 取消语义（外部主动取消立即抛出 AbortError）；
 * 5. 有限超时保护与在途取消支持。
 */
export async function fetchBoardOverview(
  boardCode: string,
  signal?: AbortSignal,
  timeoutMs = 3800
): Promise<BoardOverview | null> {
  if (signal?.aborted) {
    throw new DOMException('请求已被主动取消', 'AbortError');
  }
  if (!boardCode || typeof boardCode !== 'string' || !boardCode.trim()) {
    return null;
  }
  const clean = boardCode.trim().replace(/^90\./, '');

  try {
    const res = await fetchSectorRealtimeQuote(clean, signal, timeoutMs);
    if (!res.ok || !res.data) {
      return null;
    }
    const { f3, f104, f105 } = res.data;
    // 必须具备有限涨跌幅，且上涨/下跌家数必须为有效非负整数；缺失返回不可用，严禁人为置 0
    if (!isValidFiniteNumber(f3) || f104 === undefined || f105 === undefined) {
      return null;
    }
    return {
      changePct: f3,
      upCount: f104,
      downCount: f105,
    };
  } catch (err: any) {
    if (signal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    return null;
  }
}
