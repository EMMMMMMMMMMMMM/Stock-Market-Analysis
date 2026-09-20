// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - AIAnalysisDrawer 单元测试
 */

import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { SummaryTab } from '../SummaryTab';
import { MetricsTab } from '../MetricsTab';
import { RawDataTab } from '../RawDataTab';
import { AnalysisSkeleton } from '../AnalysisSkeleton';
import { AnalysisErrorState } from '../AnalysisErrorState';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';

describe('AIAnalysis 组件渲染验证', () => {
  const dummyMetrics: QuantMetrics = {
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

  const dummyStage: QuantStageResult = {
    stage: 'accelerating',
    stageLabel: '加速期',
    reasons: ['5日超额收益连续上升', '创20日新高'],
    session: 'close',
    volumeRatioSource: 'baseline',
  };

  const dummySnapshot: AnalysisSnapshot = buildAnalysisSnapshot({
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

  it('正确渲染 SummaryTab 摘要面板', () => {
    const { container } = render(<SummaryTab snapshot={dummySnapshot} />);
    expect(container.textContent).toContain('加速期');
    expect(container.textContent).toContain('600519');
  });

  it('正确渲染 MetricsTab 指标明细面板', () => {
    const { container } = render(<MetricsTab snapshot={dummySnapshot} />);
    expect(container.textContent).toContain('收益率与 RS 超额矩阵');
    expect(container.textContent).toContain('+5.50%');
  });

  it('正确渲染 RawDataTab 原始数据面板', () => {
    const { container } = render(<RawDataTab snapshot={dummySnapshot} />);
    expect(container.textContent).toContain('快照 ID');
    expect(container.textContent).toContain(dummySnapshot.snapshotId);
  });

  it('正确渲染 AnalysisSkeleton 骨架屏', () => {
    const { container } = render(<AnalysisSkeleton />);
    expect(container.querySelector('.ant-skeleton')).not.toBeNull();
  });

  it('正确渲染 AnalysisErrorState 错误重试面板', () => {
    const { container } = render(<AnalysisErrorState errorMessage="网络连接中断" />);
    expect(container.textContent).toContain('网络连接中断');
  });
});
