// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - SummaryTab 数据质量真实展示独立测试
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 验证 I002：缺失历史数据质量时绝不虚构 80 分，合法存量质量原样展示，边界值安全渲染
 */

import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { SummaryTab } from '../SummaryTab';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type DataQuality,
} from '../../../core/quant';

describe('SummaryTab 数据质量展示与真实边界回归', () => {
  afterEach(() => {
    cleanup();
  });

  const createDataQuality = (overrides: Partial<DataQuality> = {}): DataQuality => ({
    score: 100,
    status: 'complete',
    missingFields: [],
    warnings: [],
    sources: ['test'],
    dataAsOf: '2026-09-30T15:00:00Z',
    ...overrides,
  });

  const createBaseSnapshot = (overrides: Partial<AnalysisSnapshot> = {}): AnalysisSnapshot => {
    const base = buildAnalysisSnapshot({
      targetId: '601398',
      targetType: 'stock',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30T15:00:00Z',
      trigger: 'stock',
      triggerPrice: 6.20,
      metrics: {
        return1d: 1.2, return3d: 2.8, return5d: 4.5, return10d: 6.8, return20d: 9.5,
        rs1d: 0.8, rs3d: 1.5, rs5d: 2.3, rs10d: 3.5, rs20d: 4.8,
        volumeRatio5dClose: 1.25, volumeRatioIntraday: null, volumeRatioSource: 'close',
        upRatio: 65, leaderScore: null, centerScore: null, roleType: 'unknown',
        roleScoreMissingFields: [],
      },
      stageResult: {
        stage: 'strengthening',
        stageLabel: '强化期',
        reasons: ['超额收益稳步放大'],
        session: 'close',
        volumeRatioSource: 'close',
      },
    });
    return { ...base, ...overrides };
  };

  it('I002-正常：合法完整数据质量原样展示分数与状态', () => {
    const base = createBaseSnapshot();
    const snapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({
        status: 'complete',
        score: 95,
        missingFields: [],
      }),
    };

    render(<SummaryTab snapshot={snapshot} />);
    expect(document.body.textContent).toContain('95分 · 完整');
    expect(document.body.textContent).not.toContain('80分');
  });

  it('I002-正常：合法部分数据质量展示实际分数与部分标签', () => {
    const base = createBaseSnapshot();
    const snapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({
        status: 'partial',
        score: 60,
        missingFields: ['所属板块代码未知'],
        warnings: ['缺少板块数据，身位打分挂起'],
      }),
    };

    render(<SummaryTab snapshot={snapshot} />);
    expect(document.body.textContent).toContain('60分 · 部分');
    expect(document.body.textContent).toContain('缺少板块数据，身位打分挂起');
  });

  it('I002-异常：缺失 dataQuality 时显示数据不足·未知，绝不制造80分假数据', () => {
    const full = createBaseSnapshot();
    const { dataQuality, ...legacy } = full;

    render(<SummaryTab snapshot={legacy as AnalysisSnapshot} />);
    expect(document.body.textContent).toContain('数据不足 · 未知');
    expect(document.body.textContent).not.toContain('80分 · 部分');
    expect(document.body.textContent).not.toContain('80分');
  });

  it('I002-异常：dataQuality score 为 null/NaN/Infinity 时显示数据不足·未知', () => {
    const base = createBaseSnapshot();
    const nanSnapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({ status: 'partial', score: NaN as any, missingFields: [] }),
    };
    const { unmount: unmount1 } = render(<SummaryTab snapshot={nanSnapshot} />);
    expect(document.body.textContent).toContain('数据不足 · 未知');
    expect(document.body.textContent).not.toContain('NaN');
    expect(document.body.textContent).not.toContain('80分');
    unmount1();

    const nullSnapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({ status: 'partial', score: null as any, missingFields: [] }),
    };
    const { unmount: unmount2 } = render(<SummaryTab snapshot={nullSnapshot} />);
    expect(document.body.textContent).toContain('数据不足 · 未知');
    expect(document.body.textContent).not.toContain('80分');
    unmount2();

    const infSnapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({ status: 'partial', score: Infinity as any, missingFields: [] }),
    };
    render(<SummaryTab snapshot={infSnapshot} />);
    expect(document.body.textContent).toContain('数据不足 · 未知');
    expect(document.body.textContent).not.toContain('Infinity');
    expect(document.body.textContent).not.toContain('80分');
  });

  it('I002-边界：合法分数为0时原样展示0分，不误判为缺失', () => {
    const base = createBaseSnapshot();
    const zeroSnapshot: AnalysisSnapshot = {
      ...base,
      dataQuality: createDataQuality({ status: 'partial', score: 0, missingFields: ['全部数据源中断'] }),
    };

    render(<SummaryTab snapshot={zeroSnapshot} />);
    expect(document.body.textContent).toContain('0分 · 部分');
    expect(document.body.textContent).toContain('缺项字段：全部数据源中断');
    expect(document.body.textContent).not.toContain('80分');
  });
});
