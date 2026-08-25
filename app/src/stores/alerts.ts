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
 * 预警 store：规则 + 触发记录（localStorage 持久化）
 */
interface AlertsState {
  rules: AlertRule[];
  events: AlertEvent[];
  addRule: (r: AlertRule) => void;
  toggleRule: (id: string) => void;
  removeRule: (id: string) => void;
  addEvent: (e: AlertEvent) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
}

export const useAlerts = create<AlertsState>()(
  persist(
    (set) => ({
      rules: [],
      events: [],
      addRule: (r) => set((st) => ({ rules: [r, ...st.rules] })),
      toggleRule: (id) =>
        set((st) => ({ rules: st.rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)) })),
      removeRule: (id) => set((st) => ({ rules: st.rules.filter((r) => r.id !== id) })),
      addEvent: (e) => set((st) => ({ events: [e, ...st.events].slice(0, 500) })),
      markRead: (id) =>
        set((st) => ({ events: st.events.map((e) => (e.id === id ? { ...e, read: true } : e)) })),
      markAllRead: () => set((st) => ({ events: st.events.map((e) => ({ ...e, read: true })) })),
    }),
    { name: 'sr-alerts' },
  ),
);
