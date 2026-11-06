/**
 * AIAnalysisDrawer 单元测试共享辅助工具与 Mock 夹具
 * 遵守 AGENTS.md ≤400 行规范与中文注释规范
 */

import { vi } from 'vitest';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
  type DailyBar,
} from '../../../core/quant';
import * as quantModule from '../../../core/quant';
import type { AIAnalysisDrawerProps } from '../AIAnalysisDrawer';

export const dummyMetrics: QuantMetrics = {
  return1d: 1.5,
  return3d: 3.2,
  return5d: 5.5,
  return10d: 8.0,
  return20d: 12.0,
  rs1d: 1.0,
  rs3d: 2.0,
  rs5d: 3.5,
  rs10d: 5.0,
  rs20d: 7.0,
  volumeRatio5dClose: 1.35,
  volumeRatioIntraday: 1.45,
  volumeRatioSource: 'baseline',
  upRatio: 70,
  leaderScore: 85,
  centerScore: 60,
  roleType: 'leader',
};

export const dummyStage: QuantStageResult = {
  stage: 'accelerating',
  stageLabel: '加速期',
  reasons: ['5日超额收益连续上升', '创20日新高'],
  session: 'close',
  volumeRatioSource: 'baseline',
};

export const dummySnapshot: AnalysisSnapshot = buildAnalysisSnapshot({
  targetId: '600519',
  targetType: 'stock',
  tradeDate: '2026-09-18',
  session: 'close',
  dataAsOf: '2026-09-18T15:00:00Z',
  trigger: 'stock',
  triggerPrice: 1650.0,
  metrics: dummyMetrics,
  stageResult: dummyStage,
  signals: ['5日超额收益连续上升'],
});

export const defaultDummyBars: DailyBar[] = [
  { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
  { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
];

export const defaultTodayBars: DailyBar[] = [
  { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
  { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
];

export function mockCloseMarketSession(today: string) {
  return vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
    session: 'close',
    isTradingDay: true,
    tradeDate: today,
    minuteOfDay: 905,
    timeStr: '15:05:00',
    triggerPriceType: 'close',
    latestCompletedTradeDate: today,
  }));
}

export function createDefaultDrawerProps(overrides: Partial<AIAnalysisDrawerProps> = {}): AIAnalysisDrawerProps {
  return {
    open: true,
    onClose: () => {},
    request: {
      trigger: 'stock',
      sourcePage: 'stock_detail',
      targetType: 'stock',
      targetId: '600519',
      analysisMode: 'realtime',
    },
    dailyBars: [],
    dailyState: 'ok',
    serverCloseScanDate: null,
    refreshKey: 0,
    ...overrides,
  };
}
