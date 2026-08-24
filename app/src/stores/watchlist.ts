import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { WATCHLIST, type StockInfo } from '../mock/data';

/**
 * 自选股 store：分组管理 + 动态增删（localStorage 持久化）
 */
interface WatchlistState {
  stocks: StockInfo[];
  addStock: (s: StockInfo) => void;
  removeStock: (code: string) => void;
}

export const useWatchlist = create<WatchlistState>()(
  persist(
    (set) => ({
      stocks: WATCHLIST,
      addStock: (s) => set((st) => ({ stocks: [s, ...st.stocks.filter((x) => x.code !== s.code)] })),
      removeStock: (code) => set((st) => ({ stocks: st.stocks.filter((x) => x.code !== code) })),
    }),
    { name: 'sr-watchlist' },
  ),
);
