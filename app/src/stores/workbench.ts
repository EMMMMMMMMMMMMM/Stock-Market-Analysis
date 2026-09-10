import { create } from 'zustand';
import type { DiaryEntry, PlanItem, StockNote, DiaryMood } from '../api/workbench';

/**
 * 交易工作台 store：今日计划 / 交易日记 / 个股笔记
 * 数据持久化在本地 Node 服务 data/workbench.json，写操作动态落盘（同 account 模式）
 */
interface WorkbenchState {
  plans: PlanItem[];
  diaries: DiaryEntry[];
  notes: StockNote[];
  loaded: boolean;
  loadAll: () => Promise<void>;
  reload: () => Promise<void>;
  addPlan: (text: string, code?: string, codeName?: string) => Promise<void>;
  togglePlan: (id: string) => Promise<void>;
  updatePlan: (id: string, patch: Partial<PlanItem>) => Promise<void>;
  removePlan: (id: string) => Promise<void>;
  saveDiary: (date: string, mood: DiaryMood, pnlAttribution: string, review: string) => Promise<void>;
  removeDiary: (id: string) => Promise<void>;
  saveNote: (n: StockNote) => Promise<void>;
  removeNote: (code: string) => Promise<void>;
}

async function wbApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/workbench${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error(`工作台服务 HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

export const useWorkbench = create<WorkbenchState>()((set) => ({
  plans: [],
  diaries: [],
  notes: [],
  loaded: false,

  loadAll: async () => {
    if (useWorkbench.getState().loaded) return;
    await useWorkbench.getState().reload();
  },

  // 强制重新拉取：引擎盘后写入的计划/自动日记在本页挂载时刷新可见
  reload: async () => {
    const data = await wbApi<{ plans: PlanItem[]; diaries: DiaryEntry[]; notes: StockNote[] }>('');
    set({ plans: data.plans, diaries: data.diaries, notes: data.notes, loaded: true });
  },

  addPlan: async (text, code, codeName) => {
    const plan: PlanItem = {
      id: `p${Date.now()}`,
      text,
      code,
      codeName,
      done: false,
      date: new Date().toISOString().slice(0, 10),
      createdAt: new Date().toISOString(),
    };
    const plans = await wbApi<PlanItem[]>('/plans', { method: 'POST', body: JSON.stringify(plan) });
    set({ plans });
  },

  togglePlan: async (id) => {
    const cur = useWorkbench.getState().plans.find((p) => p.id === id);
    if (!cur) return;
    const plans = await wbApi<PlanItem[]>(`/plans/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ done: !cur.done }),
    });
    set({ plans });
  },

  // 计划部分字段合并更新（P2 台账：execStatus/missReason 人工落定与撤销）
  updatePlan: async (id, patch) => {
    const plans = await wbApi<PlanItem[]>(`/plans/${id}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    set({ plans });
  },

  removePlan: async (id) => {
    const plans = await wbApi<PlanItem[]>(`/plans/${id}`, { method: 'DELETE' });
    set({ plans });
  },

  saveDiary: async (date, mood, pnlAttribution, review) => {
    const diaries = await wbApi<DiaryEntry[]>('/diaries', {
      method: 'POST',
      body: JSON.stringify({
        id: `d${Date.now()}`,
        date, mood, pnlAttribution, review,
        createdAt: new Date().toISOString(),
      }),
    });
    set({ diaries });
  },

  removeDiary: async (id) => {
    const diaries = await wbApi<DiaryEntry[]>(`/diaries/${id}`, { method: 'DELETE' });
    set({ diaries });
  },

  saveNote: async (n) => {
    const notes = await wbApi<StockNote[]>(`/notes/${n.code}`, {
      method: 'PUT',
      body: JSON.stringify(n),
    });
    set({ notes });
  },

  removeNote: async (code) => {
    const notes = await wbApi<StockNote[]>(`/notes/${code}`, { method: 'DELETE' });
    set({ notes });
  },
}));
