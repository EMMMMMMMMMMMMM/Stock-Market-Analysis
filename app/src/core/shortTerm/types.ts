/**
 * 1～5 日板块/消息短线研究与模拟账本共享类型契约
 * 价格与资金内部约定：1 元 = 10,000 单位定点整数（price_u / cash_u），展示层再换算为元
 */

export type ShortTermHorizon = 1 | 3 | 5;
export type ShortTermVariant = 'STRAT_C_REBOUND' | 'H1_MOMENTUM' | 'B0_LIQUIDITY' | 'B1_SECTOR';
export type DataQuality = 'complete' | 'partial' | 'unavailable';
export type OutcomeStatus = 'pending' | 'partial' | 'complete' | 'invalid';
export type OrderSide = 'BUY' | 'SELL';
export type OrderState = 'planned' | 'submitted' | 'partial' | 'filled' | 'expired' | 'cancelled' | 'rejected';

export interface ShortTermStatusData {
  enabled: boolean;
  collectionEnabled: boolean;
  paperEnabled: boolean;
  schemaVersion: string;
  dbPath: string;
  marketPilotConnected: boolean;
  marketPoolStocks: number;
  latestMarketDate: string | null;
  intraday1mExecutionReleased: boolean;
  liveTradingAuthorized: boolean;
  gates: {
    g0: string;
    g1: string;
    g2: string;
    g3: string;
    g4: string;
  };
}

export interface ShortTermCandidateItem {
  snapshotId: string;
  variantId: ShortTermVariant;
  securityId: string;
  name: string;
  eligible: boolean;
  rank: number | null;
  ma20Pass?: boolean | null;
  ma20Yuan?: number | null;
  closeYuan: number;
  ret3dPct: number;
  volRatio: number;
  closeInRangePos: number;
  boardName: string | null;
  eventCount: number;
  latestNoticeTitle: string | null;
  reasons: string[];
}

export interface ShortTermSnapshotDetail {
  snapshotId: string;
  strategyVersion: string;
  tradeDate: string;
  decisionAt: string;
  quality: DataQuality;
  inputHash: string;
  executionHash: string;
  candidateCount: number;
  eligibleCount: number;
  candidates: ShortTermCandidateItem[];
}

export interface ShortTermRunSummary {
  runId: string;
  strategyVersion: string;
  variantId: ShortTermVariant;
  horizon: ShortTermHorizon;
  phase: 'development' | 'validation' | 'holdout' | 'forward_pilot';
  status: 'active' | 'paused' | 'completed';
  released?: boolean;
  createdAt: string;
  enableMa20Filter?: boolean;
  stopLossPct?: number | null;
  cashYuan: number | null;
  frozenCashYuan: number | null;
  marketValueYuan: number | null;
  navYuan: number | null;
  totalReturnPct: number | null;
  drawdownPct: number | null;
  paused: boolean | null;
}

export interface ShortTermLotItem {
  lotId: string;
  securityId: string;
  name: string;
  acquiredTradeDate: string;
  qty: number;
  settledQty: number;
  reservedQty: number;
  sellableQty: number;
  costYuan: number;
  lastPriceYuan: number;
  unrealizedPnlYuan: number;
}

export interface ShortTermAccountDetail {
  accountId: string;
  runId: string;
  variantId: ShortTermVariant;
  horizon: ShortTermHorizon;
  enableMa20Filter?: boolean;
  stopLossPct?: number | null;
  asOf: string;
  initialCashYuan: number;
  cashYuan: number;
  frozenCashYuan: number;
  availableCashYuan: number;
  marketValueYuan: number;
  navYuan: number;
  navHighWatermarkYuan: number;
  drawdownPct: number;
  paused: boolean;
  stateVersion: number;
  lots: ShortTermLotItem[];
}

export interface ShortTermOrderItem {
  orderId: string;
  runId: string;
  snapshotId: string | null;
  securityId: string;
  name: string;
  side: OrderSide;
  qty: number;
  filledQty: number;
  limitPriceYuan: number;
  avgFillPriceYuan: number | null;
  feeYuan: number;
  submittedAt: string;
  state: OrderState;
  reason: string | null;
}

export interface ShortTermOutcomeItem {
  outcomeId: string;
  runId: string;
  snapshotId: string | null;
  securityId: string | null;
  horizon: ShortTermHorizon;
  basis: 'signal_observation' | 'executable_trade' | 'account_nav';
  scopeKey: string;
  status: OutcomeStatus;
  tradeDate: string;
  netReturnPct: number | null;
  netPnlYuan: number | null;
  win: boolean | null;
}

export interface ShortTermReportLatest {
  reportId: string;
  runId: string;
  reportVersion: string;
  createdAt: string;
  verdict: 'engineering_pass' | 'candidate' | 'insufficient' | 'failed';
  summary: {
    totalTrades: number;
    winTrades: number;
    winRatePct: number;
    profitFactor: number;
    totalNetPnlYuan: number;
    maxDrawdownPct: number;
  };
  checks: Array<{
    key: string;
    label: string;
    passed: boolean;
    detail: string;
  }>;
}

export interface ShortTermApiResponse<T> {
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
  meta: {
    requestId: string;
    scope: Record<string, string | number | boolean | null>;
    dataAsOf: string;
    quality: DataQuality;
    missingFields: string[];
    nextCursor: string | null;
  };
}
