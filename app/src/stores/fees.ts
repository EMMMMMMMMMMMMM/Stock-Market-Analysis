import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/** 税费费率配置（小数存储，界面按习惯单位展示） */
export interface FeeConfig {
  stampTaxRate: number;    // 印花税率（仅卖出）
  commissionRate: number;  // 佣金率
  commissionMin: number;   // 最低佣金（元）
  transferRate: number;    // 过户费率
}

/** A 股现行税费率（默认值） */
export const DEFAULT_FEE: FeeConfig = {
  stampTaxRate: 0.0005,     // 印花税 0.05% 仅卖出
  commissionRate: 0.00025,  // 佣金 万2.5
  commissionMin: 5,         // 佣金最低 5 元
  transferRate: 0.00001,    // 过户费 0.001%
};

interface FeeState {
  fee: FeeConfig;
  setFee: (f: FeeConfig) => void;
  resetFee: () => void;
}

/** 费率配置 store（localStorage 持久化；修改仅影响新录入交易，历史记录与持仓成本锁定成交时费率） */
export const useFeeConfig = create<FeeState>()(
  persist(
    (set) => ({
      fee: DEFAULT_FEE,
      setFee: (f) => set({ fee: f }),
      resetFee: () => set({ fee: DEFAULT_FEE }),
    }),
    { name: 'sr-fee-config' },
  ),
);
