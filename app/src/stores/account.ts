import { create } from 'zustand';
import { DEFAULT_FEE, type FeeConfig } from './fees';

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
  for (const t of trades) {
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
      };
    });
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
