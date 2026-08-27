import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/**
 * 仓位资金管理配置（P3-2，localStorage 键 sr-position-config）
 * - riskPct：单笔风险上限（占账户资金百分比，ATR 风险预算法的分子）
 * - sizeA/B/C：V4.1 分级仓位系数覆盖（默认 1.0 / 0.7 / 0.4，与 tier41 同口径）
 * - capital：账户资金覆盖（null = 跟随账户页各账户 total 合计）
 */
interface PositionConfigState {
  riskPct: number;
  sizeA: number;
  sizeB: number;
  sizeC: number;
  capital: number | null;
  setRiskPct: (v: number) => void;
  setSize: (a: number, b: number, c: number) => void;
  setCapital: (v: number | null) => void;
}

export const usePositionConfig = create<PositionConfigState>()(
  persist(
    (set) => ({
      riskPct: 1,
      sizeA: 1.0,
      sizeB: 0.7,
      sizeC: 0.4,
      capital: null,
      setRiskPct: (v) => set({ riskPct: v }),
      setSize: (a, b, c) => set({ sizeA: a, sizeB: b, sizeC: c }),
      setCapital: (v) => set({ capital: v }),
    }),
    { name: 'sr-position-config' },
  ),
);

/** 分级系数映射（A/B/C → 用户覆盖值） */
export function tierSizeOf(cfg: { sizeA: number; sizeB: number; sizeC: number }, level: 'A' | 'B' | 'C'): number {
  return level === 'A' ? cfg.sizeA : level === 'B' ? cfg.sizeB : cfg.sizeC;
}
