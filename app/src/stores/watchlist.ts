import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { WATCHLIST, type StockInfo } from '../mock/data';

/**
 * 自选股 store（P3-1b）：服务端 data/watchlist.json 为 source of truth
 * - 启动时 syncFromServer 拉取；服务端为空且本地有数据时自动上传并入（迁移只增不删，先备份 localStorage）
 * - 本地服务未启动时回退 localStorage 缓存（persist 镜像），写操作暂存本地待下次同步
 * - 服务端常驻引擎以 data/watchlist.json 为扫描输入，页面关闭不影响盯盘
 * - groups 为自定义分组名列表（StockInfo.group === '' 表示未分组）；旧格式文件（无 groups 键）首次同步时迁移
 */

/** 分组数量上限（不含"全部/未分组"） */
export const MAX_GROUPS = 10;

/** 旧数据迁移预置分组（原硬编码下拉选项，保留现有功能） */
const PRESET_GROUPS = ['核心持仓', '观察仓', '打板池'];

/** 分组名保留字（与列表 Tab / 下拉固定选项冲突） */
const RESERVED_GROUPS = ['全部', '未分组', '不分组'];

/** 分组名校验：trim 非空、≤10 字符、非保留字、不重名；合法返回 null，否则返回错误提示 */
export function validateGroupName(name: string, existing: string[]): string | null {
  const n = name.trim();
  if (!n) return '分组名不能为空';
  if (n.length > 10) return '分组名最多 10 个字符';
  if (RESERVED_GROUPS.includes(n)) return `「${n}」为保留字，请换一个名称`;
  if (existing.includes(n)) return '分组已存在';
  return null;
}

interface WatchlistState {
  stocks: StockInfo[];
  groups: string[];                // 自定义分组名，按创建顺序
  online: boolean;                 // 本地数据服务是否可用
  synced: boolean;                 // 是否完成首次服务端同步
  syncFromServer: () => Promise<void>;
  addStock: (s: StockInfo) => void;
  removeStock: (code: string) => void;
  addGroup: (name: string) => boolean;              // 校验并创建，返回是否成功
  removeGroup: (name: string) => void;              // 删除分组，组内个股置为未分组
  moveStock: (code: string, group: string) => void; // 调整个股分组，'' = 移出分组
}

async function wlApi(path: string, init?: RequestInit): Promise<{ stocks: StockInfo[]; groups?: string[] }> {
  const res = await fetch(`/api/watchlist${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error(`自选股服务 HTTP ${res.status}`);
  return res.json() as Promise<{ stocks: StockInfo[]; groups?: string[] }>;
}

/** 本地自选股全量上传（整存整取：数据量小最稳） */
function upload(stocks: StockInfo[], groups: string[]): Promise<{ stocks: StockInfo[]; groups?: string[] }> {
  return wlApi('', { method: 'PUT', body: JSON.stringify({ stocks, groups }) });
}

export const useWatchlist = create<WatchlistState>()(
  persist(
    (set, get) => ({
      stocks: WATCHLIST,
      groups: PRESET_GROUPS,
      online: false,
      synced: false,

      syncFromServer: async () => {
        if (get().synced) return;
        try {
          let data = await wlApi('');
          let groups = data.groups;
          if (!groups) {
            // 旧格式（无 groups 键）：预置分组 ∪ 现有个股分组值，一次性迁移并回传服务端
            groups = [...new Set([...PRESET_GROUPS, ...data.stocks.map((s) => s.group).filter(Boolean)])]
              .slice(0, MAX_GROUPS);
            upload(data.stocks, groups).catch(() => set({ online: false }));
          }
          if (data.stocks.length === 0 && get().stocks.length > 0) {
            // 服务端为空 + 本地有数据：备份旧值后上传（迁移只增不删，失败保留本地）
            const backup = localStorage.getItem('sr-watchlist');
            if (backup) localStorage.setItem('sr-watchlist-backup', backup);
            data = await upload(get().stocks, get().groups);
            groups = data.groups ?? get().groups;
          }
          set({ stocks: data.stocks, groups: groups!, online: true, synced: true });
        } catch {
          set({ online: false, synced: true }); // 服务未启动：沿用 localStorage 缓存
        }
      },

      addStock: (s) => {
        set((st) => ({ stocks: [s, ...st.stocks.filter((x) => x.code !== s.code)] }));
        upload(get().stocks, get().groups).catch(() => set({ online: false }));
      },

      removeStock: (code) => {
        set((st) => ({ stocks: st.stocks.filter((x) => x.code !== code) }));
        upload(get().stocks, get().groups).catch(() => set({ online: false }));
      },

      addGroup: (name) => {
        const n = name.trim();
        const st = get();
        if (validateGroupName(n, st.groups)) return false;
        const groups = [...st.groups, n];
        set({ groups });
        upload(st.stocks, groups).catch(() => set({ online: false }));
        return true;
      },

      removeGroup: (name) => {
        const st = get();
        const stocks = st.stocks.map((s) => (s.group === name ? { ...s, group: '' } : s));
        const groups = st.groups.filter((g) => g !== name);
        set({ stocks, groups });
        upload(stocks, groups).catch(() => set({ online: false }));
      },

      moveStock: (code, group) => {
        const st = get();
        const stocks = st.stocks.map((s) => (s.code === code ? { ...s, group } : s));
        set({ stocks });
        upload(stocks, st.groups).catch(() => set({ online: false }));
      },
    }),
    // 仅镜像股票与分组数据到 localStorage（online/synced 等会话态不落盘，重启后重新同步）
    { name: 'sr-watchlist', partialize: (s) => ({ stocks: s.stocks, groups: s.groups }) },
  ),
);
