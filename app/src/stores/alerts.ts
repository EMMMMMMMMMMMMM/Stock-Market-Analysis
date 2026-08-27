import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** 预警规则类型 */
export interface AlertRule {
  id: string;
  code: string;
  name: string;
  condition: string; // 条件类型：价格/涨跌幅/金叉死叉/RSI/量比/开板
  threshold?: number;
  enabled: boolean;
}

/** 触发记录 */
export interface AlertEvent {
  id: string;
  time: string;
  code: string;
  name: string;
  level: 'info' | 'warn' | 'critical';
  message: string;
  read: boolean;
}

/**
 * 预警 store（P3-1b）：规则与触发记录均以服务端 data/alerts.json 为准
 * - 规则增删改：本地即时生效 + PUT /api/alerts/rules 全量上传
 * - 触发记录：本地即时追加 + POST /api/alerts/events（带 key 时服务端当日去重并顺带推送，
 *   前端 AlertEngine 与服务端引擎共用同一 key，双引擎同触发只推一次）
 * - 服务未启动时回退 localStorage（persist 镜像），恢复后 loadAll 自动合并迁移（事件按 id 去重）
 */
interface AlertsState {
  rules: AlertRule[];
  events: AlertEvent[];
  online: boolean;
  synced: boolean;
  loadAll: () => Promise<void>;
  addRule: (r: AlertRule) => void;
  toggleRule: (id: string) => void;
  removeRule: (id: string) => void;
  addEvent: (e: AlertEvent, key?: string) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
}

interface AlertsDb {
  rules: AlertRule[];
  events: AlertEvent[];
}

async function api<T = AlertsDb>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/alerts${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error(`预警服务 HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

/** 规则全量上传（规则仅前端写入，服务端引擎只读） */
function uploadRules(rules: AlertRule[]): Promise<AlertsDb> {
  return api('/rules', { method: 'PUT', body: JSON.stringify({ rules }) });
}

export const useAlerts = create<AlertsState>()(
  persist(
    (set, get) => ({
      rules: [],
      events: [],
      online: false,
      synced: false,

      loadAll: async () => {
        if (get().synced) return;
        try {
          let data = await api('');
          const st = get();
          if (st.rules.length > 0 || st.events.length > 0) {
            // 本地有存量：备份后合并迁移（规则仅在服务端为空时接收，事件按 id 去重并入）
            const backup = localStorage.getItem('sr-alerts');
            if (backup) localStorage.setItem('sr-alerts-backup', backup);
            data = await api('/migrate', {
              method: 'POST',
              body: JSON.stringify({ rules: st.rules, events: st.events }),
            });
          }
          set({ rules: data.rules, events: data.events, online: true, synced: true });
        } catch {
          set({ online: false, synced: true }); // 服务未启动：沿用 localStorage 缓存
        }
      },

      addRule: (r) => {
        set((st) => ({ rules: [r, ...st.rules] }));
        uploadRules(get().rules).catch(() => set({ online: false }));
      },

      toggleRule: (id) => {
        set((st) => ({ rules: st.rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)) }));
        uploadRules(get().rules).catch(() => set({ online: false }));
      },

      removeRule: (id) => {
        set((st) => ({ rules: st.rules.filter((r) => r.id !== id) }));
        uploadRules(get().rules).catch(() => set({ online: false }));
      },

      addEvent: (e, key) => {
        set((st) => ({ events: [e, ...st.events].slice(0, 500) }));
        api<{ created: boolean; events: AlertEvent[] }>('/events', {
          method: 'POST',
          body: JSON.stringify({ key, event: e }),
        })
          .then((r) => { if (Array.isArray(r.events)) set({ events: r.events, online: true }); })
          .catch(() => set({ online: false }));
      },

      markRead: (id) => {
        set((st) => ({ events: st.events.map((e) => (e.id === id ? { ...e, read: true } : e)) }));
        api('/events/read', { method: 'PUT', body: JSON.stringify({ ids: [id] }) })
          .then((r) => set({ events: r.events }))
          .catch(() => {/* 离线时保留本地标记 */ });
      },

      markAllRead: () => {
        set((st) => ({ events: st.events.map((e) => ({ ...e, read: true })) }));
        api('/events/read', { method: 'PUT', body: JSON.stringify({ all: true }) })
          .then((r) => set({ events: r.events }))
          .catch(() => {/* 离线时保留本地标记 */ });
      },
    }),
    // 仅镜像规则与事件（online/synced 会话态不落盘，重启后重新同步）
    { name: 'sr-alerts', partialize: (s) => ({ rules: s.rules, events: s.events }) },
  ),
);
