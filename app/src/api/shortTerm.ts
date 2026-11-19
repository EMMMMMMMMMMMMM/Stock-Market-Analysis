import type {
  ShortTermAccountDetail,
  ShortTermApiResponse,
  ShortTermCandidateItem,
  ShortTermHorizon,
  ShortTermOrderItem,
  ShortTermOutcomeItem,
  ShortTermReportLatest,
  ShortTermRunSummary,
  ShortTermStatusData,
  ShortTermVariant,
} from '../core/shortTerm/types';

export interface CoverageData {
  tradeDate: string;
  quality: 'complete' | 'partial' | 'unavailable';
  dailyStocks: number;
  pricePoints: number;
  minuteBars1m: number;
  eventsUpToDate: number;
  missingReasons: string[];
}

export interface CandidatesResponseData {
  snapshotId: string | null;
  tradeDate: string;
  decisionAt: string;
  enableMa20Filter?: boolean;
  totalCount: number;
  eligibleCount: number;
  items: ShortTermCandidateItem[];
}

async function requestJson<T>(url: string, init?: RequestInit, timeoutMs = 8000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const externalSignal = init?.signal;

  const onAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const json = (await res.json()) as ShortTermApiResponse<T>;
    if (!res.ok || !json.ok || json.data === undefined) {
      throw new Error(json?.error?.message || `请求失败 (HTTP ${res.status})`);
    }
    return json.data;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

export function fetchShortTermStatus(signal?: AbortSignal) {
  return requestJson<ShortTermStatusData>('/api/short-term/status', { signal });
}

export function fetchShortTermCoverage(tradeDate?: string, signal?: AbortSignal) {
  const qs = tradeDate ? `?tradeDate=${encodeURIComponent(tradeDate)}` : '';
  return requestJson<CoverageData>(`/api/short-term/coverage${qs}`, { signal });
}

export function fetchShortTermCandidates(
  params: { tradeDate?: string; variantId?: ShortTermVariant; enableMa20Filter?: boolean; limit?: number },
  signal?: AbortSignal,
) {
  const q = new URLSearchParams();
  if (params.tradeDate) q.set('tradeDate', params.tradeDate);
  if (params.variantId) q.set('variantId', params.variantId);
  if (params.enableMa20Filter !== undefined) q.set('enableMa20Filter', String(params.enableMa20Filter));
  if (params.limit) q.set('limit', String(params.limit));
  return requestJson<CandidatesResponseData>(`/api/short-term/candidates?${q.toString()}`, { signal });
}

export function fetchShortTermRuns(signal?: AbortSignal) {
  return requestJson<ShortTermRunSummary[]>('/api/short-term/runs', { signal });
}

export function fetchShortTermAccount(runId: string, signal?: AbortSignal) {
  return requestJson<ShortTermAccountDetail>(`/api/short-term/runs/${encodeURIComponent(runId)}/account`, { signal });
}

export function fetchShortTermOrders(runId: string, signal?: AbortSignal) {
  return requestJson<ShortTermOrderItem[]>(`/api/short-term/runs/${encodeURIComponent(runId)}/orders`, { signal });
}

export function fetchShortTermOutcomes(runId: string, signal?: AbortSignal) {
  return requestJson<ShortTermOutcomeItem[]>(`/api/short-term/runs/${encodeURIComponent(runId)}/outcomes`, { signal });
}

export function fetchShortTermLatestReport(runId: string, signal?: AbortSignal) {
  return requestJson<ShortTermReportLatest | null>(`/api/short-term/runs/${encodeURIComponent(runId)}/reports/latest`, { signal });
}

export function createShortTermRun(
  body: {
    variantId: ShortTermVariant;
    horizon: ShortTermHorizon;
    tradeDate?: string;
    enableMa20Filter?: boolean;
    stopLossPct?: number | null;
  },
  idempotencyKey: string,
) {
  return requestJson<{ reused: boolean; jobId: string; result: Record<string, unknown> }>(
    '/api/short-term/runs',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(body),
    },
    10000,
  );
}

export function submitShortTermJob(
  body: {
    action: 'freeze' | 'paper';
    variantId: ShortTermVariant;
    horizon: ShortTermHorizon;
    tradeDate?: string;
    enableMa20Filter?: boolean;
    stopLossPct?: number | null;
  },
  idempotencyKey: string,
) {
  return requestJson<{ reused: boolean; jobId: string; result: Record<string, unknown> }>(
    '/api/short-term/jobs',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(body),
    },
    10000,
  );
}
