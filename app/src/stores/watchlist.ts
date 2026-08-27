import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { WATCHLIST, type StockInfo } from '../mock/data';

/**
 * 自选股 store（P3-1b）：服务端 data/watchlist.json 为 source of truth
 * - 启动时 syncFromServer 拉取；服务端为空且本地有数据时自动上传并入（迁移只增不删，先备份 localStorage）
 * - 本地服务未启动时回退 localStorage 缓存（persist 镜像），写操作暂存本地待下次同步
 * - 服务端常驻引擎以 data/watchlist.json 为扫描输入，页面关闭不影响盯盘
 */
interface WatchlistState {
  stocks: StockInfo[];
  online: boolean;                 // 本地数据服务是否可用
  synced: boolean;                 // 是否完成首次服务端同步
  syncFromServer: () => Promise<void>;
  addStock: (s: StockInfo) => void;
  removeStock: (code: string) => void;
}

async function wlApi(path: string, init?: RequestInit): Promise<{ stocks: StockInfo[] }> {
  const res = await fetch(`/api/watchlist${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error(`自选股服务 HTTP ${res.status}`);
  return res.json() as Promise<{ stocks: StockInfo[] }>;
}

/** 本地自选股全量上传（整存整取：数据量小最稳） */
function upload(stocks: StockInfo[]): Promise<{ stocks: StockInfo[] }> {
  return wlApi('', { method: 'PUT', body: JSON.stringify({ stocks }) });
}

export const useWatchlist = create<WatchlistState>()(
  persist(
    (set, get) => ({
      stocks: WATCHLIST,
      online: false,
      synced: false,

      syncFromServer: async () => {
        if (get().synced) return;
        try {
          let data = await wlApi('');
          if (data.stocks.length === 0 && get().stocks.length > 0) {
            // 服务端为空 + 本地有数据：备份旧值后上传（迁移只增不删，失败保留本地）
            const backup = localStorage.getItem('sr-watchlist');
            if (backup) localStorage.setItem('sr-watchlist-backup', backup);
            data = await upload(get().stocks);
          }
          set({ stocks: data.stocks, online: true, synced: true });
        } catch {
          set({ online: false, synced: true }); // 服务未启动：沿用 localStorage 缓存
        }
      },

      addStock: (s) => {
        set((st) => ({ stocks: [s, ...st.stocks.filter((x) => x.code !== s.code)] }));
        upload(get().stocks).catch(() => set({ online: false }));
      },

      removeStock: (code) => {
        set((st) => ({ stocks: st.stocks.filter((x) => x.code !== code) }));
        upload(get().stocks).catch(() => set({ online: false }));
      },
    }),
    // 仅镜像股票数据到 localStorage（online/synced 等会话态不落盘，重启后重新同步）
    { name: 'sr-watchlist', partialize: (s) => ({ stocks: s.stocks }) },
  ),
);
