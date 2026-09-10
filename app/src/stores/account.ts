import { create } from 'zustand';
import { DEFAULT_FEE, type FeeConfig } from './fees';
import type { BaseSource } from '../core/executionLedger';

/** 券商账户 */
export interface AccountInfo {
  id: string;
  name: string;       // 券商名称
  total: number;      // 总资金
  available: number;  // 可用资金
  frozen: number;     // 冻结资金
}

/** 交易记录 */
export interface TradeRecord {
  id: string;
  accountId: string;
  code: string;
  name: string;
  direction: 'buy' | 'sell';
  price: number;
  qty: number;
  time: string;
  // 税费明细（自动计算后回填）
  stampTax?: number;  // 印花税
  commission?: number; // 佣金
  transferFee?: number; // 过户费
  // —— P2 执行偏差台账（2026-09-10，可选字段旧数据零影响）——
  planId?: string;      // 关联的引擎计划 id
  planPrice?: number;   // 冗余锁定关联时的计划价（防计划被删后台账失联）
  basePrice?: number;   // 关联成交时锁定的最终基准价
  baseSource?: BaseSource; // 基准价来源（plan/open/close），展示须显式标注
  baseDate?: string;    // 基准价对应日期（open 取 execDate，close 取信号日）
}

/** A 股现行税费率（默认值，可在账户页「费率设置」自定义，配置存 localStorage） */
export const FEE: FeeConfig = DEFAULT_FEE;

/** 计算一笔交易的税费明细（fee 缺省用现行标准） */
export function calcFees(direction: 'buy' | 'sell', price: number, qty: number, fee: FeeConfig = FEE) {
  const amount = price * qty;
  const commission = Math.max(amount * fee.commissionRate, fee.commissionMin);
  const stampTax = direction === 'sell' ? amount * fee.stampTaxRate : 0;
  const transferFee = amount * fee.transferRate;
  return { amount, commission, stampTax, transferFee };
}

/** 持仓汇总行（账户页与交易工作台共用） */
export interface PositionRow {
  code: string;
  name: string;
  qty: number;
  avgCost: number;
  price: number;
  pnl: number;
  market: number;
  changePct: number | null; // 实时涨跌幅 %，无行情为 null
  real: boolean;            // 现价是否来自实时行情
  fallbackPrice: boolean;    // 无行情且无自选价、落到 10 元兜底价的标记（集中度等市值聚合须剔除防失真）
}

/**
 * 持仓汇总：按股票聚合买卖（含税费成本，卖出按移动平均摊减）
 * 已存税费明细的记录按成交时费率锁定；明细缺失才按传入费率估算
 */
export function computePositions(
  trades: TradeRecord[],
  stocks: { code: string; name: string; price?: number }[],
  liveQuotes: Record<string, { price: number; changePct?: number }>,
  fee: FeeConfig,
): PositionRow[] {
  const map = new Map<string, { code: string; name: string; qty: number; cost: number }>();
  // 服务端记录为“新→旧”排列，须先按时间正序重排，否则先卖后买的顺序会打乱成本摊减
  const sorted = [...trades].sort((a, b) => tsOf(a.time) - tsOf(b.time));
  for (const t of sorted) {
    const cur = map.get(t.code) ?? { code: t.code, name: t.name, qty: 0, cost: 0 };
    let totalFees: number;
    if (t.commission != null) {
      totalFees = t.commission + (t.stampTax ?? 0) + (t.transferFee ?? 0);
    } else {
      const fees = calcFees(t.direction, t.price, t.qty, fee);
      totalFees = fees.commission + fees.stampTax + fees.transferFee;
    }
    if (t.direction === 'buy') {
      cur.cost += t.price * t.qty + totalFees;
      cur.qty += t.qty;
    } else if (cur.qty > 0) {
      const avg = cur.cost / cur.qty;
      cur.cost -= avg * t.qty;
      cur.qty -= t.qty;
    }
    map.set(t.code, cur);
  }
  return [...map.values()]
    .filter((p) => p.qty > 0)
    .map((p) => {
      const mock = stocks.find((w) => w.code === p.code);
      const live = liveQuotes[p.code];
      const price = live?.price ?? mock?.price ?? 10;
      const avgCost = p.cost / p.qty;
      const pnl = (price - avgCost) * p.qty;
      return {
        ...p, avgCost: +avgCost.toFixed(3), price, pnl: +pnl.toFixed(2), market: +(price * p.qty).toFixed(2),
        changePct: live?.changePct ?? null, real: live != null,
        fallbackPrice: live?.price == null && mock?.price == null,
      };
    });
}

/** 已平仓回合：每笔卖出生成一个回合（成本按移动平均摊减，与 computePositions 同口径） */
export interface RoundTrip {
  code: string;
  name: string;
  accountId: string;
  entryDate: string;  // 本回合首笔买入时间（持仓归零后重新起算）
  exitDate: string;   // 卖出时间
  qty: number;        // 卖出数量（超持仓部分忽略）
  costBasis: number;  // 均摊成本 × 数量（含买入税费）
  proceeds: number;   // 卖出金额 − 卖出税费
  pnl: number;        // proceeds − costBasis
  returnPct: number;  // 收益率 %（相对 costBasis）
  holdDays: number;   // 持有天数
}

/** 解析交易时间（"YYYY-MM-DD HH:mm" 或 ISO）为时间戳 */
function tsOf(time: string): number {
  return new Date(time.replace(' ', 'T')).getTime();
}

/**
 * 已实现盈亏回放：按时间升序逐笔重放，卖出时按移动平均成本结转回合
 * 税费口径与持仓汇总一致：已存明细按成交时费率锁定，缺失才按传入费率估算
 */
export function computeRoundTrips(trades: TradeRecord[], fee: FeeConfig = FEE): RoundTrip[] {
  const sorted = [...trades].sort((a, b) => tsOf(a.time) - tsOf(b.time));
  const state = new Map<string, { qty: number; cost: number; firstBuy: string }>();
  const trips: RoundTrip[] = [];
  for (const t of sorted) {
    const cur = state.get(t.code) ?? { qty: 0, cost: 0, firstBuy: t.time };
    let fees: number;
    if (t.commission != null) {
      fees = t.commission + (t.stampTax ?? 0) + (t.transferFee ?? 0);
    } else {
      const f = calcFees(t.direction, t.price, t.qty, fee);
      fees = f.commission + f.stampTax + f.transferFee;
    }
    if (t.direction === 'buy') {
      if (cur.qty === 0) cur.firstBuy = t.time;
      cur.cost += t.price * t.qty + fees;
      cur.qty += t.qty;
    } else if (cur.qty > 0) {
      const sellQty = Math.min(t.qty, cur.qty);
      const avg = cur.cost / cur.qty;
      // 卖出税费按实际结转数量比例分摊（卖出超持仓时只计部分）
      const sellFees = t.qty > 0 ? fees * (sellQty / t.qty) : fees;
      const proceeds = t.price * sellQty - sellFees;
      const costBasis = avg * sellQty;
      trips.push({
        code: t.code, name: t.name, accountId: t.accountId,
        entryDate: cur.firstBuy, exitDate: t.time, qty: sellQty,
        costBasis: +costBasis.toFixed(2), proceeds: +proceeds.toFixed(2),
        pnl: +(proceeds - costBasis).toFixed(2),
        returnPct: +(((proceeds - costBasis) / costBasis) * 100).toFixed(2),
        holdDays: Math.max(1, Math.round((tsOf(t.time) - tsOf(cur.firstBuy)) / 86_400_000)),
      });
      cur.cost -= costBasis;
      cur.qty -= sellQty;
      if (cur.qty === 0) cur.firstBuy = '';
    }
    state.set(t.code, cur);
  }
  return trips;
}

/** 服务不可用时的降级错误 */
export class ServerUnavailableError extends Error {
  constructor() {
    super('本地数据服务未启动（cd server && npm install && npm start）');
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/account${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    throw new ServerUnavailableError();
  }
  return res.json() as Promise<T>;
}

/** 旧版 localStorage 数据一次性迁移到本地服务（迁移成功后清空旧键） */
async function migrateFromLocalStorage(): Promise<void> {
  const raw = localStorage.getItem('sr-account');
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { state?: { accounts?: AccountInfo[]; trades?: TradeRecord[] } };
    const oldAccounts = parsed.state?.accounts ?? [];
    const oldTrades = parsed.state?.trades ?? [];
    for (const a of oldAccounts) {
      await api('/accounts', { method: 'POST', body: JSON.stringify(a) });
    }
    for (const t of [...oldTrades].reverse()) {
      await api('/trades', { method: 'POST', body: JSON.stringify(t) });
    }
    localStorage.removeItem('sr-account');
    console.info('[account] 旧 localStorage 数据已迁移至本地服务 data/account.json');
  } catch {
    // 服务不可用时保留旧数据，下次再迁移
  }
}

/**
 * 账户与交易 store（数据持久化在本地 Node 服务 data/account.json，写操作动态落盘）
 */
interface AccountState {
  accounts: AccountInfo[];
  trades: TradeRecord[];
  loaded: boolean;              // 是否已完成首次加载
  loadAll: () => Promise<void>; // 启动时从服务端拉取
  addAccount: (a: AccountInfo) => Promise<void>;
  removeAccount: (id: string) => Promise<void>;
  addTrade: (t: TradeRecord) => Promise<void>;
  removeTrade: (id: string) => Promise<void>;
}

export const useAccount = create<AccountState>()((set) => ({
  accounts: [],
  trades: [],
  loaded: false,

  loadAll: async () => {
    // 幂等：已加载过则跳过（多页面共用时避免重复请求）
    if (useAccount.getState().loaded) return;
    let data = await api<{ accounts: AccountInfo[]; trades: TradeRecord[] }>('');
    // 服务端无数据时尝试迁移旧 localStorage 数据
    if (data.accounts.length === 0 && data.trades.length === 0) {
      await migrateFromLocalStorage();
      data = await api<{ accounts: AccountInfo[]; trades: TradeRecord[] }>('');
    }
    set({ accounts: data.accounts, trades: data.trades, loaded: true });
  },

  addAccount: async (a) => {
    const accounts = await api<AccountInfo[]>('/accounts', {
      method: 'POST',
      body: JSON.stringify(a),
    });
    set({ accounts });
  },

  removeAccount: async (id) => {
    const accounts = await api<AccountInfo[]>(`/accounts/${id}`, { method: 'DELETE' });
    const { trades } = useAccount.getState();
    set({ accounts, trades: trades.filter((t) => t.accountId !== id) });
  },

  addTrade: async (t) => {
    const trades = await api<TradeRecord[]>('/trades', {
      method: 'POST',
      body: JSON.stringify(t),
    });
    set({ trades });
  },

  removeTrade: async (id) => {
    const trades = await api<TradeRecord[]>(`/trades/${id}`, { method: 'DELETE' });
    set({ trades });
  },
}));
