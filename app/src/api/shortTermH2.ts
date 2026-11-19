/**
 * H2「科技 / 零售 / 银行」三行业短线回测与复盘 API 客户端
 * 纯只读数据请求封装，支持 AbortSignal 取消防竞态
 */

export interface H2TradeItem {
  sigId: string;
  code: string;
  name: string;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  shares: number;
  pnlYuan: number;
  netReturn: number;
  heldDays: number;
  reason: string;
}

export interface H2VariantSummary {
  variantKey: string;
  strategy: string;
  horizon: number;
  trades: number;
  winRatePct: number;
  meanReturnPct: number;
  profitFactor: number;
  netPnlYuan: number;
  maxDrawdownPct: number;
  stressPnl0: number;
  stressPnl20: number;
  top1ExcludedPnl: number;
  robustnessPassed: boolean;
  sampleTier: string;
  isPnlYuan: number;
  holdoutPnlYuan: number;
}

export interface H2StockRanking {
  code: string;
  name: string;
  tradeCount: number;
  winCount: number;
  winRatePct: number;
  totalPnlYuan: number;
}

export interface H2LatestSignal {
  code: string;
  name: string;
  signalDate: string;
  variantKey: string;
  strategy?: string;
  close: number;
  ma20: number;
  atr14: number;
  triggerReason: string;
}

export interface H2LifecycleMetrics {
  totalStocks: number;
  ma20FlatOrUpPct: number;
  lowVolRatioPct: number;
  breakoutPct: number;
  avgAmplitudePct: number;
}

export interface H2LifecycleData {
  phase: 'ambush' | 'launch' | 'trending' | 'consolidation';
  phaseName: string;
  description: string;
  actionGuidance: string;
  metrics: H2LifecycleMetrics;
}

export interface H2CatalystWindowData {
  windowType: string;
  windowName: string;
  stage: string;
  stageName: string;
  targetDate: string;
  daysRemaining: number;
  progressPct: number;
  description: string;
  focusKey?: string;
}

export interface H2DividendWindowData {
  supported: boolean;
  summary: string;
  stage: string;
  stageName: string;
  nextMilestone: string;
  estimatedDividendYield: string;
  description: string;
}

export interface H2RecentEvent {
  id: string;
  code: string;
  name: string;
  title: string;
  date: string;
  type: 'performance' | 'dividend' | 'technology' | 'general';
}

export interface H2CatalystCalendarData {
  available: boolean;
  message?: string;
  sector: string;
  sectorName: string;
  asOfDate?: string;
  lifecycle?: H2LifecycleData;
  catalystWindow?: H2CatalystWindowData;
  dividendWindow?: H2DividendWindowData | null;
  recentEvents?: H2RecentEvent[];
}

export interface H2EquityPoint {
  date: string;
  nav: number;
}

export type H2SummaryData = H2VariantSummary;
export type H2VerdictData = {
  ambushBeatsBreakout: boolean;
  robustnessPassed: boolean;
  holdoutProfitable: boolean;
  worthyForFrontend: boolean;
  recommendation: string;
};

export interface H2OverviewData {
  available: boolean;
  message?: string;
  meta: any;
  dataEndDate?: string;
  sector: 'tech' | 'bank' | 'retail';
  sectorName: string;
  coverage: {
    metaPoolCount: number;
    validStockCount: number;
    calendarDays: number;
    startDate: string;
    endDate: string;
  };
  verdict: H2VerdictData;
  currentVariantKey: string;
  benchmarkKey: string;
  summary: H2VariantSummary;
  summaryTable: H2VariantSummary[];
  equityCurves: {
    selectedVariantKey: string;
    selectedVariant: H2EquityPoint[];
    benchmarkKey: string;
    benchmark: H2EquityPoint[];
  };
  trades: H2TradeItem[];
  stockRankings: H2StockRanking[];
  latestSignals?: H2LatestSignal[];
}

export interface H2StockBar {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
  ma20: number | null;
  isEntry: boolean;
  isExit: boolean;
}

export interface H2StockChartData {
  code: string;
  name: string;
  sector: string;
  entryDate?: string;
  exitDate?: string;
  barsCount: number;
  bars: H2StockBar[];
}

export interface H2RefreshResult {
  success: boolean;
  updatedTime: string;
  reportId: string;
  dataEndDate?: string;
  syncedCount?: number;
  failedCount?: number;
  latestTradeDate?: string;
  totalLatestSignals?: number;
  summary: string;
}

interface ApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; retryable?: boolean };
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 12000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const extSignal = init?.signal;
  if (extSignal) {
    if (extSignal.aborted) ctrl.abort();
    else extSignal.addEventListener('abort', () => ctrl.abort(), { once: true });
  }

  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const json = (await res.json()) as ApiResponse<T>;
    if (!res.ok || !json.ok || json.data === undefined) {
      throw new Error(json?.error?.message || `请求失败 (HTTP ${res.status})`);
    }
    return json.data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取 H2 概览与组合整体回测数据
 */
export async function fetchH2Overview(
  params: { sector?: string; variantKey?: string | null },
  signal?: AbortSignal
): Promise<H2OverviewData> {
  const query = new URLSearchParams();
  if (params.sector) query.set('sector', params.sector);
  if (params.variantKey) query.set('variantKey', params.variantKey);
  const qs = query.toString();
  return fetchJson<H2OverviewData>(`/api/short-term/h2/overview${qs ? `?${qs}` : ''}`, { signal });
}

/**
 * 获取个股日 K 线买卖点复盘数据
 */
export async function fetchH2StockChart(
  params: { sector: string; code: string; entryDate?: string; exitDate?: string },
  signal?: AbortSignal
): Promise<H2StockChartData> {
  const query = new URLSearchParams();
  query.set('sector', params.sector);
  query.set('code', params.code);
  if (params.entryDate) query.set('entryDate', params.entryDate);
  if (params.exitDate) query.set('exitDate', params.exitDate);
  return fetchJson<H2StockChartData>(`/api/short-term/h2/stock-chart?${query.toString()}`, { signal });
}

/**
 * 触发在线增量同步与回测重算
 */
export async function postH2Refresh(): Promise<H2RefreshResult> {
  return fetchJson<H2RefreshResult>(
    '/api/short-term/h2/refresh',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    },
    45000
  );
}

/**
 * 获取 H2 轻量化催化日历与板块生命周期身位
 */
export async function fetchH2CatalystCalendar(
  params: { sector: string },
  signal?: AbortSignal
): Promise<H2CatalystCalendarData> {
  const query = new URLSearchParams();
  if (params.sector) query.set('sector', params.sector);
  const qs = query.toString();
  return fetchJson<H2CatalystCalendarData>(`/api/short-term/h2/catalyst-calendar${qs ? `?${qs}` : ''}`, { signal });
}
