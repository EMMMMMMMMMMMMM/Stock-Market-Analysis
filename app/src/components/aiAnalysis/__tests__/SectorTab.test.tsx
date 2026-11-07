// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - SectorTab 板块身位与五态分流单元测试
 * 依据 docs/已实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 验证 AC001、AC002、AC003：严格区分不适用、加载中、数据源失败、数据不完整、暂无数据五态与成功终态
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { SectorTab } from '../SectorTab';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';

describe('SectorTab 板块身位五态分流与特征展示验证', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const baseMetrics: QuantMetrics = {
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
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 70,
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

  const createStockSnapshot = (metricsOverrides: Partial<QuantMetrics> = {}, sectorCode?: string): AnalysisSnapshot => {
    return buildAnalysisSnapshot({
      targetId: '600519',
      targetType: 'stock',
      sectorCode,
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30T15:00:00Z',
      trigger: 'stock',
      triggerPrice: 1700.0,
      metrics: { ...baseMetrics, ...metricsOverrides },
      stageResult: baseStage,
      resonanceResult: {
        state: metricsOverrides.resonanceState || 'not_computable',
        stateLabel: '数据不足（不可判断）',
        diffRs5d: null,
        reasons: [],
      },
      signals: ['超额收益稳步放大'],
    });
  };

  const createEtfSnapshot = (metricsOverrides: Partial<QuantMetrics> = {}): AnalysisSnapshot => {
    return buildAnalysisSnapshot({
      targetId: '159242',
      targetType: 'stock',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30T15:00:00Z',
      trigger: 'stock',
      triggerPrice: 1.25,
      metrics: { ...baseMetrics, resonanceState: 'not_computable', ...metricsOverrides },
      stageResult: baseStage,
      signals: ['指数基金'],
    });
  };

  // 1. ETF 不适用优先
  it('态1：ETF 标的优先判定为不适用，无论处于 loading 或其他状态均展示不适用', () => {
    const etfSnapshot = createEtfSnapshot();
    const { container } = render(
      <SectorTab
        snapshot={etfSnapshot}
        sectorLoading={true}
        sectorResolveStatus="loading"
        sectorConstituentsStatus="loading"
      />
    );

    expect(container.textContent).toContain('个股身位评分不适用');
    expect(container.textContent).toContain('指数基金（不适用）');
    // ETF 不应显示板块身位骨架
    expect(container.querySelector('[data-testid="sector-role-skeleton"]')).toBeNull();
    expect(container.textContent).not.toContain('板块数据源失败');
  });

  // 2. 数据加载中（独立骨架分支）
  it('态2：普通股票行业解析加载中时展示独立骨架屏，绝不提前误判为失败', () => {
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['行业板块与成分数据加载中...'],
    });
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorResolveStatus="loading"
      />
    );

    expect(container.querySelector('.ant-skeleton')).not.toBeNull();
    expect(container.textContent).not.toContain('板块数据源失败');
    expect(container.textContent).not.toContain('未关联确定行业板块');
  });

  it('态2：普通股票成分股拉取加载中时展示独立骨架屏', () => {
    const snapshot = createStockSnapshot({}, 'BK0475');
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorConstituentsStatus="loading"
      />
    );

    expect(container.querySelector('.ant-skeleton')).not.toBeNull();
    expect(container.textContent).not.toContain('板块数据源失败');
  });

  it('态2：抽屉 loading 属性为 true 时，SectorTab 显式展示骨架', () => {
    const snapshot = createStockSnapshot({}, 'BK0475');
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorLoading={true}
      />
    );

    expect(container.querySelector('.ant-skeleton')).not.toBeNull();
    expect(container.textContent).not.toContain('板块数据源失败');
  });

  // 3. 数据源失败（错误面板 + 重试）
  it('态3：板块解析明确失败时展示错误提示面板与重试按钮，点击触发 onRetrySector 回调', () => {
    const onRetry = vi.fn();
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['板块数据接口异常，未获取到所属行业板块代码'],
    });
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorResolveStatus="source_failed"
        sectorResolveError="行情网关超时"
        onRetrySector={onRetry}
      />
    );

    expect(container.textContent).toContain('板块数据源失败');
    expect(container.textContent).toContain('行情网关超时');
    const retryBtn = container.querySelector('button[aria-label="重试板块数据"]') as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('态3：普通股票未获取到板块代码且非明确无行业时，防误报红线归为数据源失败', () => {
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['未获取到所属行业板块代码'],
    });
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
      />
    );

    expect(container.textContent).toContain('板块数据源失败');
    expect(container.textContent).not.toContain('暂无板块身位数据');
  });

  // 4. 数据不完整（缺成分股或字段残缺提示）
  it('态4：板块成分数据不完整时展示警告面板并挂起评分，保留已就绪特征', () => {
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['板块成分股数据未达声明总数(实际45/声明50)'],
      marketCapPercentile: 15.2,
      turnoverContributionPct: 8.6,
      sectorReturn5d: 4.5,
      sectorRs5d: 1.8,
    }, 'BK0475');

    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorConstituentsStatus="incomplete"
      />
    );

    expect(container.textContent).toContain('板块成分数据不完整（评分已挂起）');
    expect(container.textContent).toContain('数据不足（暂不评分）');
    expect(container.textContent).toContain('板块内市值分位 15.2%');
    expect(container.textContent).toContain('全板块成交额占比 8.6%');
    expect(container.textContent).toContain('板块5日超额 1.8pp');
  });

  // 5. 暂无数据（确无归属）
  it('态5：确定无行业归属或所属板块无成分股时展示暂无数据提示', () => {
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['当前标的未关联确定行业板块'],
    });
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorResolveStatus="no_sector"
      />
    );

    expect(container.textContent).toContain('暂无板块身位数据');
    expect(container.textContent).toContain('当前标的未关联确定行业板块');
  });

  it('态5：所属板块成分股列表确为空时展示所属板块无成分股数据', () => {
    const snapshot = createStockSnapshot({
      roleScoreMissingFields: ['所属板块无成分股数据'],
    }, 'BK0999');
    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorConstituentsStatus="empty"
      />
    );

    expect(container.textContent).toContain('暂无板块身位数据');
    expect(container.textContent).toContain('所属板块无成分股数据');
  });

  // 6. 完整成功数据态
  it('成功终态：领涨与中军独立计算，中军达标且龙头待历史时序时如实展示评分与缺项', () => {
    const snapshot = createStockSnapshot({
      leaderScore: null,
      centerScore: 78,
      roleType: 'center',
      roleScoreMissingFields: ['跨日横截面历史排名时序序列'],
      marketCapPercentile: 5.5,
      turnoverContributionPct: 18.2,
      sectorReturn5d: 6.8,
      sectorRs5d: 2.4,
      sectorSync: 85,
      sectorSyncAlignedDays: 5,
      resonanceState: 'stock_leads_sector',
    }, 'BK0475');

    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorResolveStatus="success"
        sectorConstituentsStatus="success"
      />
    );

    expect(container.textContent).toContain('中军核心评分 (Center)');
    expect(container.textContent).toContain('78 / 100');
    expect(container.textContent).toContain('领涨龙头评分 (Leader)');
    expect(container.textContent).toContain('待跨日历史排名时序就绪');
    expect(container.textContent).toContain('大容量中军 (Center)');
    expect(container.textContent).toContain('💡 待补齐数据源：跨日横截面历史排名时序序列');
    expect(container.textContent).toContain('个股领跑板块');
    expect(container.textContent).toContain('全板块成交额占比 18.2%');
    expect(container.textContent).toContain('板块内市值分位 5.5%');
  });

  it('防无限骨架：当上层明确传入 sectorLoading=false 时，即便内部快照有 loading 残留也绝不展示骨架', () => {
    const snapshot = createStockSnapshot({
      centerScore: 78,
      sectorResolveStatus: 'loading' as any,
      roleScoreMissingFields: ['行业板块与成分数据加载中...'],
    }, 'BK0475');

    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorLoading={false}
      />
    );

    expect(container.querySelector('.ant-skeleton')).toBeNull();
    expect(container.textContent).toContain('78 / 100');
  });

  it('双方不可评分分支：当 leaderScore 与 centerScore 均为 null 时，已就绪真实特征在非评分分支依然完整可见', () => {
    const snapshot = createStockSnapshot({
      leaderScore: null,
      centerScore: null,
      roleType: 'unknown',
      roleScoreMissingFields: ['横截面历史排名时序缺失', '成分股样本不足'],
      marketCapPercentile: 6.5,
      turnoverContributionPct: 14.2,
      sectorReturn5d: 5.1,
      sectorRs5d: 2.3,
      sectorSync: 80,
      sectorSyncAlignedDays: 4,
    }, 'BK0475');

    const { container } = render(
      <SectorTab
        snapshot={snapshot}
        sectorResolveStatus="success"
        sectorConstituentsStatus="success"
      />
    );

    // 评分卡片显示暂不评分
    expect(container.textContent).toContain('数据不足（暂不评分）');
    // 共用已就绪真实特征区完整呈现
    expect(container.textContent).toContain('已就绪真实特征：');
    expect(container.textContent).toContain('全板块成交额占比 14.2%');
    expect(container.textContent).toContain('板块内市值分位 6.5%');
    expect(container.textContent).toContain('板块5日收益 5.1%');
    expect(container.textContent).toContain('板块5日超额 2.3pp');
    expect(container.textContent).toContain('同步率 80%');
    expect(container.textContent).toContain('有效对齐 4/5日');
  });
});
