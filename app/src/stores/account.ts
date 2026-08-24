import { create } from 'zustand';
import { persist } from 'zustand/middleware';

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

/** A 股现行税费率（P1 提供自定义配置） */
export const FEE = {
  stampTaxRate: 0.0005,     // 印花税 0.05% 仅卖出
  commissionRate: 0.00025,  // 佣金 万2.5
  commissionMin: 5,         // 佣金最低 5 元
  transferRate: 0.00001,    // 过户费 0.001%
};

/** 计算一笔交易的税费明细 */
export function calcFees(direction: 'buy' | 'sell', price: number, qty: number) {
  const amount = price * qty;
  const commission = Math.max(amount * FEE.commissionRate, FEE.commissionMin);
  const stampTax = direction === 'sell' ? amount * FEE.stampTaxRate : 0;
  const transferFee = amount * FEE.transferRate;
  return { amount, commission, stampTax, transferFee };
}

/**
 * 账户与交易 store（localStorage 持久化）
 */
interface AccountState {
  accounts: AccountInfo[];
  trades: TradeRecord[];
  addAccount: (a: AccountInfo) => void;
  removeAccount: (id: string) => void;
  addTrade: (t: TradeRecord) => void;
  removeTrade: (id: string) => void;
}

export const useAccount = create<AccountState>()(
  persist(
    (set) => ({
      accounts: [],
      trades: [],
      addAccount: (a) => set((st) => ({ accounts: [...st.accounts, a] })),
      removeAccount: (id) => set((st) => ({ accounts: st.accounts.filter((a) => a.id !== id) })),
      addTrade: (t) => set((st) => ({ trades: [t, ...st.trades] })),
      removeTrade: (id) => set((st) => ({ trades: st.trades.filter((t) => t.id !== id) })),
    }),
    { name: 'sr-account' },
  ),
);
