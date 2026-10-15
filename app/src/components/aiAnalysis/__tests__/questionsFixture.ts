/** 问答回归共用的真实快照构造，保持组件测试与浏览器场景口径一致。 */
import { buildAnalysisSnapshot, type AnalysisSnapshot, type QuantMetrics, type QuantStageResult } from '../../../core/quant';

export const baseMetrics: QuantMetrics = {
  return1d: 1.2,
  return3d: 2.5,
  return5d: 4.8,
  return10d: 7.2,
  return20d: 11.0,
  rs1d: 0.8,
  rs3d: 1.5,
  rs5d: 3.2,
  rs10d: 4.5,
  rs20d: 6.0,
  volumeRatio5dClose: 1.35,
  volumeRatioIntraday: null,
  volumeRatioSource: 'close',
  upRatio: 65,
  benchmarkCode: 'sh000300',
  isBenchmarkAligned: true,
};

export const baseStage: QuantStageResult = {
  stage: 'strengthening',
  stageLabel: '强化期',
  reasons: ['均线多头排列', '超额收益为正'],
  session: 'close',
  volumeRatioSource: 'close',
};

export const createSnapshot = (
  overrides?: Partial<Parameters<typeof buildAnalysisSnapshot>[0]> & {
    snapshotId?: string;
    stage?: any;
  }
): AnalysisSnapshot => {
  const stageResult = overrides?.stageResult ?? (overrides?.stage ? { ...baseStage, stage: overrides.stage } : baseStage);
  const resonanceResult = overrides?.resonanceResult ?? (
    overrides?.metrics?.resonanceState
      ? {
          state: overrides.metrics.resonanceState as any,
          stateLabel: (overrides.metrics.resonanceState as string),
          diffRs5d: null,
          reasons: [],
        }
      : undefined
  );
  const snap = buildAnalysisSnapshot({
    targetId: '600519',
    targetType: 'stock',
    sectorCode: 'BK0475',
    tradeDate: '2026-09-30',
    session: 'close',
    dataAsOf: '2026-09-30 15:00:00',
    trigger: 'manual',
    triggerPrice: 1650.0,
    triggerPriceType: 'close',
    metrics: { ...baseMetrics, ...(overrides?.metrics || {}) },
    stageResult,
    resonanceResult,
    signals: ['放量突破'],
    ...overrides,
  });
  return {
    ...snap,
    ...(overrides?.snapshotId ? { snapshotId: overrides.snapshotId } : {}),
    ...(overrides?.stage ? { stage: overrides.stage } : {}),
  };
};
