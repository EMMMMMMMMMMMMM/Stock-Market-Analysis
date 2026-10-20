// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - AIAnalysisDrawer 历史快照身位展示独立回归测试
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 验证 I001：历史快照不可变、绝不出现永久骨架屏、不补拉实时行情、已存评分完整展示、缺项显式终态
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup, screen } from '@testing-library/react';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';

describe('AIAnalysisDrawer 历史快照只读身位与五态分流回归', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const baseMetrics: QuantMetrics = {
    return1d: 1.2, return3d: 2.8, return5d: 4.5, return10d: 6.8, return20d: 9.5,
    rs1d: 0.8, rs3d: 1.5, rs5d: 2.3, rs10d: 3.5, rs20d: 4.8,
    volumeRatio5dClose: 1.25,
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 65,
    leaderScore: null,
    centerScore: null,
    roleType: 'unknown',
    roleScoreMissingFields: [],
  };

  const baseStage: QuantStageResult = {
    stage: 'strengthening',
    stageLabel: '强化期',
    reasons: ['超额收益稳步放大'],
    session: 'close',
    volumeRatioSource: 'close',
  };

  const createHistoricalSnapshot = (
    metricsOverrides: Partial<QuantMetrics> = {},
    sectorCode = 'BK0475',
    targetId = '601398',
  ): AnalysisSnapshot => {
    return buildAnalysisSnapshot({
      targetId,
      targetType: 'stock',
      sectorCode,
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30T15:00:00Z',
      trigger: 'stock',
      triggerPrice: 6.20,
      metrics: {
        ...baseMetrics,
        resonanceState: 'stock_leads_sector',
        ...metricsOverrides,
      },
      stageResult: baseStage,
      resonanceResult: {
        state: 'stock_leads_sector',
        stateLabel: '个股领跑板块',
        diffRs5d: 2.1,
        reasons: ['个股5日RS显著跑赢所属板块'],
      },
      signals: ['超额收益稳步放大'],
    });
  };

  // 1. 正常场景：历史完整快照展示保存的评分与特征，绝不展示骨架屏
  it('I001-正常：打开保存的历史快照（含中军78分），身位页立即呈现78分与特征，无骨架屏', async () => {
    const historicalSnapshot = createHistoricalSnapshot({
      centerScore: 78,
      leaderScore: null,
      roleType: 'center',
      sectorResolveStatus: 'success',
      sectorConstituentsStatus: 'success',
      turnoverContributionPct: 15.6,
      marketCapPercentile: 3.8,
      sectorReturn5d: 5.2,
      sectorRs5d: 2.1,
      sectorSync: 82,
      sectorSyncAlignedDays: 5,
    });

    const originalJson = JSON.stringify(historicalSnapshot);

    render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'workbench',
          targetType: 'stock',
          targetId: '601398',
          analysisMode: 'historical_review',
          focus: { tradeDate: '2026-09-30' },
        }}
        preloadedSnapshot={historicalSnapshot}
      />
    );

    // 切换到“板块身位”页签
    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    // 断言绝无骨架屏
    expect(document.body.querySelector('.ant-skeleton')).toBeNull();
    expect(document.body.querySelector('[aria-label="板块身位数据加载中"]')).toBeNull();

    // 断言保存的评分完整显示
    expect(document.body.textContent).toContain('中军核心评分 (Center)');
    expect(document.body.textContent).toContain('78 / 100');
    expect(document.body.textContent).toContain('大容量中军 (Center)');
    expect(document.body.textContent).toContain('全板块成交额占比 15.6%');
    expect(document.body.textContent).toContain('板块内市值分位 3.8%');

    // 历史快照不可变性断言：对象本体没有被修改
    expect(JSON.stringify(historicalSnapshot)).toBe(originalJson);
    // 历史视图不提供重试按钮
    expect(document.body.querySelector('button[aria-label="重试板块数据"]')).toBeNull();
  });

  // 2. 异常场景：历史旧快照缺失状态或保存了 loading 时，显示明确终态，绝不无限骨架
  it('I001-异常：旧快照保存了 loading 状态且无评分时，派生为明确缺项终态，不卡在骨架屏', async () => {
    const historicalSnapshot = createHistoricalSnapshot({
      centerScore: null,
      leaderScore: null,
      roleType: 'unknown',
      sectorResolveStatus: 'loading' as any,
      sectorConstituentsStatus: 'loading' as any,
      roleScoreMissingFields: ['行业板块与成分数据加载中...'],
    });

    render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'workbench',
          targetType: 'stock',
          targetId: '601398',
          analysisMode: 'historical_review',
        }}
        preloadedSnapshot={historicalSnapshot}
      />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    // 断言绝无骨架屏
    expect(document.body.querySelector('.ant-skeleton')).toBeNull();
    expect(document.body.querySelector('[aria-label="板块身位数据加载中"]')).toBeNull();

    // 断言显示明确终态，不虚构 success
    expect(document.body.textContent).toContain('板块数据源失败');
    expect(document.body.textContent).toContain('数据不足（暂不评分）');
  });

  // 3. 异常场景：历史快照未关联行业时展示暂无板块身位数据
  it('I001-异常：历史快照无板块代码且无打分时，展示暂无板块身位数据终态', async () => {
    const historicalSnapshot = createHistoricalSnapshot({
      centerScore: null,
      leaderScore: null,
      roleType: 'unknown',
      sectorResolveStatus: 'no_sector',
      roleScoreMissingFields: ['当前标的未关联确定行业板块'],
    }, '');

    render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'workbench',
          targetType: 'stock',
          targetId: '601398',
          analysisMode: 'historical_review',
        }}
        preloadedSnapshot={historicalSnapshot}
      />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    expect(document.body.querySelector('.ant-skeleton')).toBeNull();
    expect(document.body.textContent).toContain('暂无板块身位数据');
    expect(document.body.textContent).toContain('当前标的未关联确定行业板块');
  });

  // 4. 边界场景：ETF 标的历史快照依然优先展示不适用
  it('I001-边界：ETF 标的历史快照优先判定为不适用，绝无骨架屏或错误面板', async () => {
    const etfSnapshot = buildAnalysisSnapshot({
      targetId: '515050',
      targetType: 'stock',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30T15:00:00Z',
      trigger: 'stock',
      triggerPrice: 1.20,
      metrics: { ...baseMetrics, resonanceState: 'not_computable' },
      stageResult: baseStage,
      signals: ['指数基金'],
    });

    render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'workbench',
          targetType: 'stock',
          targetId: '515050',
          analysisMode: 'historical_review',
        }}
        preloadedSnapshot={etfSnapshot}
      />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    expect(document.body.querySelector('.ant-skeleton')).toBeNull();
    expect(document.body.textContent).toContain('个股身位评分不适用');
    expect(document.body.textContent).toContain('指数基金（不适用）');
  });

  // 5. 边界场景：同股不同历史快照切换（78分 -> 42分），身位页必须更新为42分，两个原始JSON不变
  it('I001-边界：同股不同历史快照切换必须更新评分（78 -> 42）', async () => {
    const snapA = createHistoricalSnapshot({ centerScore: 78, roleType: 'center', sectorResolveStatus: 'success' }, 'BK0475', '601398');
    const snapB = createHistoricalSnapshot({ centerScore: 42, roleType: 'follower', sectorResolveStatus: 'success' }, 'BK0475', '601398');
    const jsonA = JSON.stringify(snapA);
    const jsonB = JSON.stringify(snapB);

    const request = {
      trigger: 'stock' as const,
      sourcePage: 'workbench' as const,
      targetType: 'stock' as const,
      targetId: '601398',
      analysisMode: 'historical_review' as const,
    };

    const { rerender } = render(
      <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snapA} />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    expect(document.body.textContent).toContain('78 / 100');

    // 在保持 open=true 且标的相同时，切换 preloadedSnapshot 为 snapB
    rerender(
      <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snapB} />
    );

    expect(document.body.textContent).toContain('42 / 100');
    expect(document.body.textContent).not.toContain('78 / 100');

    // 两个快照原始数据未被修改
    expect(JSON.stringify(snapA)).toBe(jsonA);
    expect(JSON.stringify(snapB)).toBe(jsonB);
  });

  // 6. 边界场景：preloadedSnapshot 存在但 request 为 null 时正常渲染
  it('I001-边界：preloadedSnapshot 存在但 request 为 null 时正常渲染快照', async () => {
    const snap = createHistoricalSnapshot({ centerScore: 78, roleType: 'center', sectorResolveStatus: 'success' }, 'BK0475', '601398');

    render(
      <AIAnalysisDrawer open={true} onClose={() => {}} request={null} preloadedSnapshot={snap} />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    expect(document.body.textContent).toContain('78 / 100');
    expect(document.body.querySelector('.ant-skeleton')).toBeNull();
  });

  // 7. 边界场景：关闭抽屉后再重新打开相同快照正常渲染
  it('I001-边界：关闭抽屉后再重新打开相同快照正常渲染', async () => {
    const snap = createHistoricalSnapshot({ centerScore: 78, roleType: 'center', sectorResolveStatus: 'success' }, 'BK0475', '601398');
    const request = {
      trigger: 'stock' as const,
      sourcePage: 'workbench' as const,
      targetType: 'stock' as const,
      targetId: '601398',
      analysisMode: 'historical_review' as const,
    };

    const { rerender } = render(
      <AIAnalysisDrawer open={false} onClose={() => {}} request={request} preloadedSnapshot={snap} />
    );

    expect(document.body.querySelector('.ant-drawer-open')).toBeNull();

    rerender(
      <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snap} />
    );

    const sectorTabBtn = screen.getByText('板块身位');
    fireEvent.click(sectorTabBtn);

    expect(document.body.textContent).toContain('78 / 100');
  });

  // 8. 边界场景：从历史模式切换回实时模式，旧历史快照清除并进入实时分支
  it('I001-边界：从历史模式切换回实时模式，旧快照清除', async () => {
    const snap = createHistoricalSnapshot({ centerScore: 78, roleType: 'center', sectorResolveStatus: 'success' }, 'BK0475', '601398');
    const request = {
      trigger: 'stock' as const,
      sourcePage: 'stock_detail' as const,
      targetType: 'stock' as const,
      targetId: '601398',
      analysisMode: 'realtime' as const,
    };

    const { rerender } = render(
      <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snap} />
    );

    expect(document.body.textContent).toContain('601398');

    // preloadedSnapshot 变为 null，进入实时模式
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={request}
        preloadedSnapshot={null}
        dailyState="loading"
      />
    );

    // 旧历史数据清除，显示加载骨架
    expect(document.body.querySelector('.ant-skeleton')).not.toBeNull();
  });
});
