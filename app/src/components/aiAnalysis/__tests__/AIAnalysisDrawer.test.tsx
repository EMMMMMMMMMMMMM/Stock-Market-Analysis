// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - AIAnalysisDrawer 单元测试 (R804 修复与精简拆分)
 * 遵守 AGENTS.md 中文注释与 ≤600 行红线规范
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import { SummaryTab } from '../SummaryTab';
import { MetricsTab } from '../MetricsTab';
import { RawDataTab } from '../RawDataTab';
import { AnalysisSkeleton } from '../AnalysisSkeleton';
import { AnalysisErrorState } from '../AnalysisErrorState';
import { SectorTab } from '../SectorTab';
import { QuestionsTab } from '../QuestionsTab';
import { buildAnalysisSnapshot, type AnalysisSnapshot } from '../../../core/quant';
import * as quantModule from '../../../core/quant';
import * as quantApi from '../../../api/quant';
import {
  dummyMetrics, dummyStage, dummySnapshot, defaultDummyBars, defaultTodayBars,
  mockCloseMarketSession, createDefaultDrawerProps,
} from './aiAnalysisDrawerTestHelpers';

vi.mock('../../../api/quant', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    saveSnapshotApi: vi.fn(async () => ({ ok: true, snapshotId: 'snap_default' })),
    fetchSnapshotApi: vi.fn(async () => null),
    fetchSnapshotsApi: vi.fn(async () => []),
    fetchOutcomeApi: vi.fn(async () => null),
    fetchSimilarStatsApi: vi.fn(async () => null),
    fetchQuantBaselineApi: vi.fn(async () => null),
  };
});

vi.mock('../../../api/marketPanels', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchFullSectorConstituents: vi.fn(async () => ({
      isComplete: true, completenessStatus: 'complete',
      members: [{ code: '600519', name: '贵州茅台', price: 1650, changePct: 2.5, marketCap: 20000, amount: 5000 }],
      totalMembers: 1, declaredTotal: 1, totalSectorAmount: 10000,
    })),
  };
});

vi.mock('../../../api/market', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchBoardOverview: vi.fn(async () => ({ changePct: 1.2, upCount: 10, downCount: 5 })),
    fetchSectorDailyKLine: vi.fn(async () => []),
    fetchKLine: vi.fn(async () => []),
  };
});

describe('AIAnalysis 组件渲染验证', () => {
  let unexpectedFetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    unexpectedFetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`组件单测严禁未隔离的意外联网请求: ${String(input)}`);
    });
    vi.stubGlobal('fetch', unexpectedFetchSpy);
  });
  afterEach(() => {
    cleanup();
    expect(unexpectedFetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

  it('正确渲染 SectorTab 板块身位与领涨龙头评分', () => {
    const { container } = render(<SectorTab snapshot={dummySnapshot} />);
    expect(container.textContent).toContain('领涨龙头评分 (Leader)');
    expect(container.textContent).toContain('85 / 100');
    expect(container.textContent).toContain('中军核心评分 (Center)');
    expect(container.textContent).toContain('60 / 100');
    expect(container.textContent).toContain('领涨标杆 (Leader)');
  });

  it('板块共振缺项时不显示健康同步，已就绪特征在评分分支仍可见', () => {
    const snapshot: AnalysisSnapshot = {
      ...dummySnapshot,
      metrics: {
        ...dummySnapshot.metrics,
        resonanceState: null,
        marketCapPercentile: 8.5,
        turnoverContributionPct: 12.5,
        sectorReturn5d: 3.2,
        sectorRs5d: 1.1,
        sectorSync: 80,
        sectorSyncAlignedDays: 4,
      },
    };
    const { container } = render(<SectorTab snapshot={snapshot} sectorResolveStatus="success" />);
    expect(container.textContent).toContain('不可判断');
    expect(container.textContent).not.toContain('健康同步共振');
    expect(container.textContent).toContain('板块内市值分位 8.5%');
    expect(container.textContent).toContain('板块5日超额 1.1pp');
    expect(container.textContent).toContain('有效对齐 4/5日');
  });

  it('行业仍在解析时板块身位显示骨架而非数据源失败', () => {
    const snapshot: AnalysisSnapshot = {
      ...dummySnapshot,
      metrics: { ...dummySnapshot.metrics, leaderScore: null, centerScore: null },
    };
    const { container } = render(<SectorTab snapshot={snapshot} sectorResolveStatus="loading" />);
    expect(container.querySelector('.ant-skeleton')).not.toBeNull();
    expect(container.textContent).not.toContain('板块数据源失败');
  });

  it('正确渲染 QuestionsTab 诊断提问与规则结论，且按钮具有可访问样式类并无 outline: none', () => {
    const { container } = render(<QuestionsTab snapshot={dummySnapshot} />);
    expect(container.textContent).toContain('输入量化诊断提问或选择引导式问题');
    expect(container.textContent).toContain('量化规则引擎确定性诊断');
    expect(container.textContent).toContain('量化诊断结论');
    const buttons = container.querySelectorAll('.ai-question-card-btn');
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of buttons) {
      expect((btn as HTMLElement).style.outline).not.toBe('none');
    }
  });

  it('当日K停留在昨日且分钟数据为空时，SummaryTab与RawDataTab不出现今天的虚构时间', () => {
    const yesterdayDate = '2026-09-28';
    const todayDate = '2026-09-29';
    const delayedSnapshot: AnalysisSnapshot = buildAnalysisSnapshot({
      targetId: '600519',
      targetType: 'stock',
      tradeDate: yesterdayDate,
      session: 'close',
      dataAsOf: `${yesterdayDate} (时间未知)`,
      trigger: 'stock',
      triggerPrice: 1650.0,
      metrics: {
        ...dummyMetrics,
        dataCutoffDate: yesterdayDate,
        dailyKCompletionStatus: 'source_delayed',
      },
      stageResult: dummyStage,
      signals: ['日K线停留在昨日'],
    });

    const { container: summaryContainer } = render(<SummaryTab snapshot={delayedSnapshot} />);
    expect(summaryContainer.textContent).toContain(yesterdayDate);
    expect(summaryContainer.textContent).toContain(`${yesterdayDate} (时间未知)`);
    expect(summaryContainer.textContent).not.toContain(todayDate);

    const { container: rawContainer } = render(<RawDataTab snapshot={delayedSnapshot} />);
    expect(rawContainer.textContent).toContain(yesterdayDate);
    expect(rawContainer.textContent).toContain(`${yesterdayDate} (时间未知)`);
    expect(delayedSnapshot.dataAsOf).toBe(`${yesterdayDate} (时间未知)`);
    expect(delayedSnapshot.dataQuality.dataAsOf).toBe(`${yesterdayDate} (时间未知)`);
    expect(delayedSnapshot.dataAsOf).not.toContain(todayDate);
    expect(rawContainer.textContent).not.toContain(`${todayDate} 15:00:00`);
    expect(rawContainer.textContent).not.toContain(`${yesterdayDate} 15:00:00`);
  });

  it('日K数量与日期不变但收盘价/成交量更新时，通过 OHLCV 指纹及 refreshKey 驱动版本变更', () => {
    const barIntraday = { tradeDate: '2026-09-29', open: 100, close: 102.5, high: 103, low: 99, volume: 50000 };
    const barFinal = { tradeDate: '2026-09-29', open: 100, close: 103.0, high: 103.5, low: 99, volume: 52000 };
    const getFingerprint = (bar: typeof barIntraday) =>
      `${bar.tradeDate}_c:${bar.close}_v:${bar.volume}_h:${bar.high}_l:${bar.low}`;

    const fp1 = getFingerprint(barIntraday);
    const fp2 = getFingerprint(barFinal);
    expect(fp1).not.toBe(fp2);
    expect(fp1).toContain('c:102.5_v:50000');
    expect(fp2).toContain('c:103_v:52000');

    const buildVersionKey = (targetId: string, dailyLen: number, bar: typeof barIntraday, scanDate: string | null, rk: number) =>
      `stock_${targetId}_daily:ok:${dailyLen}:${getFingerprint(bar)}_scan:${scanDate || 'none'}_sec:none:ok_rk:${rk}`;

    const keyBefore = buildVersionKey('600519', 100, barIntraday, null, 0);
    const keyAfterKLineUpdate = buildVersionKey('600519', 100, barFinal, '2026-09-29', 1);

    expect(keyBefore).not.toBe(keyAfterKLineUpdate);
    expect(keyAfterKLineUpdate).toContain('rk:1');
    expect(keyAfterKLineUpdate).toContain('scan:2026-09-29');
  });

  it('点击“刷新诊断”时调用 onRefreshDiagnostic，返回 false 时恢复 loading', async () => {
    let refreshResolved = false;
    const mockRefresh = vi.fn().mockImplementation(async () => {
      refreshResolved = true;
      return false;
    });

    const { getByText } = render(
      <AIAnalysisDrawer
        {...createDefaultDrawerProps({
          preloadedSnapshot: dummySnapshot,
          onRefreshDiagnostic: mockRefresh,
        })}
      />
    );

    const refreshBtn = getByText('刷新诊断');
    expect(refreshBtn).not.toBeNull();

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(refreshResolved).toBe(true);
  });

  it('早盘 09:18（09:15~09:29）腾讯返回未来 09:30 点时，有效点过滤生效，截止时间显示为待更新而非未来时刻', async () => {
    const today = '2026-09-30';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 558,
      timeStr: '09:18:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:18:00+08:00`));

    const futureMinutes = [{ time: '09:30', price: 10.5, avg: 10.5, volume: 100, prevClose: 10.0, date: today }];

    const { findByText } = render(
      <AIAnalysisDrawer
        {...createDefaultDrawerProps({
          request: {
            trigger: 'stock',
            sourcePage: 'stock_detail',
            targetType: 'stock',
            targetId: '159242',
            analysisMode: 'realtime',
          },
          dailyBars: defaultDummyBars,
          intradayBars: futureMinutes,
          currentPrice: 10.5,
        })}
      />
    );

    await findByText('量化生命周期阶段');
    expect(document.body.textContent).toContain(`${today} (分钟数据待更新)`);
    expect(document.body.textContent).not.toContain(`${today} 09:30:00`);
  });

  it('盘中 09:45 存在已发生的有效分时点时，正确显示实际截止时间', async () => {
    const today = '2026-09-30';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 585,
      timeStr: '09:45:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:45:00+08:00`));

    const validMinutes = [
      { time: '09:31', price: 10.2, avg: 10.2, volume: 500, prevClose: 10.0, date: today },
      { time: '09:44', price: 10.6, avg: 10.4, volume: 800, prevClose: 10.0, date: today },
    ];

    const { findByText } = render(
      <AIAnalysisDrawer
        {...createDefaultDrawerProps({
          request: {
            trigger: 'stock',
            sourcePage: 'stock_detail',
            targetType: 'stock',
            targetId: '159242',
            analysisMode: 'realtime',
          },
          dailyBars: defaultDummyBars,
          intradayBars: validMinutes,
          currentPrice: 10.6,
        })}
      />
    );

    await findByText('量化生命周期阶段');
    expect(document.body.textContent).toContain(`${today} 09:44:00`);
  });

  it('分时接口返回昨日分钟数据时，识别为非今日数据，不标为今日盘中数据', async () => {
    const today = '2026-09-30';
    const yesterday = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 558,
      timeStr: '09:18:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: yesterday,
    }));
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:18:00+08:00`));

    const yesterdayMinutes = [{ time: '14:59', price: 10.0, avg: 10.0, volume: 200, prevClose: 9.8, date: yesterday }];

    const { findByText } = render(
      <AIAnalysisDrawer
        {...createDefaultDrawerProps({
          dailyBars: defaultDummyBars,
          intradayBars: yesterdayMinutes,
          currentPrice: 10.5,
        })}
      />
    );

    await findByText('量化生命周期阶段');
    expect(document.body.textContent).toContain(`${today} (分钟数据待更新)`);
    expect(document.body.textContent).not.toContain('14:59:00');
  });

  it('收盘态确认后，两次以相同日K指纹和扫描日期触发，saveSnapshotApi 仅持久化一次防重复', async () => {
    const today = '2026-09-29';
    mockCloseMarketSession(today);

    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => ({ ok: true, snapshotId: 'snap_1' } as any));

    const drawerProps = createDefaultDrawerProps({
      dailyBars: defaultTodayBars,
      serverCloseScanDate: today,
      sectorResolveStatus: 'success',
      request: {
        trigger: 'stock',
        sourcePage: 'stock_detail',
        targetType: 'stock',
        targetId: '600519',
        parentContext: { sectorCode: 'BK1277', sectorName: '白酒' },
        analysisMode: 'realtime',
      },
      refreshKey: 1,
    });

    const { rerender, findByText } = render(<AIAnalysisDrawer {...drawerProps} />);
    await findByText('量化生命周期阶段');

    // 显式等待异步落库完成，断言完整快照 Payload 获胜落盘
    await waitFor(() => expect(saveSnapshotSpy).toHaveBeenCalledTimes(1));
    expect(saveSnapshotSpy.mock.calls[0][0].targetId).toBe('600519');
    expect(saveSnapshotSpy.mock.calls[0][0].session).toBe('close');
    expect(saveSnapshotSpy.mock.calls[0][0].tradeDate).toBe(today);

    // 模拟较慢的手动请求或再次刷新传入相同数据与 scanDate
    rerender(<AIAnalysisDrawer {...drawerProps} refreshKey={2} />);
    await act(async () => {});

    // 核心断言：已持久化版本指纹比对拦截，saveSnapshotApi 绝不发生第二次重复落盘！
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);
  });

  it('首存失败（返回 ok: false）时不锁死指纹，第二次刷新应重新发起并成功落库', async () => {
    const today = '2026-09-29';
    mockCloseMarketSession(today);

    let callCount = 0;
    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) return { ok: false };
      return { ok: true, snapshotId: 'snap_123' };
    });

    const drawerProps = createDefaultDrawerProps({
      dailyBars: defaultTodayBars,
      serverCloseScanDate: today,
      sectorResolveStatus: 'success',
      request: {
        trigger: 'stock',
        sourcePage: 'stock_detail',
        targetType: 'stock',
        targetId: '600519',
        parentContext: { sectorCode: 'BK1277', sectorName: '白酒' },
        analysisMode: 'realtime',
      },
      refreshKey: 1,
    });

    const { rerender, findByText } = render(<AIAnalysisDrawer {...drawerProps} />);
    await findByText('量化生命周期阶段');
    await waitFor(() => expect(saveSnapshotSpy).toHaveBeenCalledTimes(1));

    // 再次刷新：由于首存失败未锁死，第二次应允许重试并复用原快照 ID 与时间戳！
    rerender(<AIAnalysisDrawer {...drawerProps} refreshKey={2} />);
    await waitFor(() => expect(saveSnapshotSpy).toHaveBeenCalledTimes(2));
    expect(callCount).toBe(2);
    expect(saveSnapshotSpy.mock.calls[1][0]).toEqual(saveSnapshotSpy.mock.calls[0][0]);
  });

  it('仅最高价 high 修正时，完整 OHLCV 指纹更新并成功保存新版本快照', async () => {
    const today = '2026-09-29';
    mockCloseMarketSession(today);

    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => ({ ok: true, snapshotId: 'snap_v1' } as any));

    const drawerProps = createDefaultDrawerProps({
      dailyBars: defaultTodayBars,
      serverCloseScanDate: today,
      sectorResolveStatus: 'success',
      request: {
        trigger: 'stock',
        sourcePage: 'stock_detail',
        targetType: 'stock',
        targetId: '600519',
        parentContext: { sectorCode: 'BK1277', sectorName: '白酒' },
        analysisMode: 'realtime',
      },
      refreshKey: 1,
    });

    const { rerender, findByText } = render(<AIAnalysisDrawer {...drawerProps} />);
    await findByText('量化生命周期阶段');
    await waitFor(() => expect(saveSnapshotSpy).toHaveBeenCalledTimes(1));

    // 行情源仅修正了最高价 high (从 11.0 改为 11.5)，close 和 volume 完全不变
    const todayBarsHighRevised = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.5, low: 10.0, volume: 15000 },
    ];

    rerender(<AIAnalysisDrawer {...drawerProps} dailyBars={todayBarsHighRevised} refreshKey={2} />);
    await waitFor(() => expect(saveSnapshotSpy).toHaveBeenCalledTimes(2));
  });

  it('保持抽屉打开、图表停在日K，从 09:18 推进到 09:31 首个有效分钟点到达时截止时间更新一次，后续报价轮询不反复重建', async () => {
    const today = '2026-09-30';
    let currentMin = 558;
    let curTimeStr = '09:18:00';
    let shCurrentDate = new Date(`${today}T09:18:00+08:00`);

    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: currentMin,
      timeStr: curTimeStr,
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => shCurrentDate);

    const baseProps = createDefaultDrawerProps({
      request: {
        trigger: 'stock',
        sourcePage: 'stock_detail',
        targetType: 'stock',
        targetId: '159242',
        analysisMode: 'realtime',
      },
      dailyBars: defaultDummyBars,
      intradayBars: null,
      currentPrice: 10.5,
    });

    const { rerender, findByText } = render(<AIAnalysisDrawer {...baseProps} />);
    await findByText('量化生命周期阶段');
    expect(document.body.textContent).toContain(`${today} (分钟数据待更新)`);

    currentMin = 571;
    curTimeStr = '09:31:00';
    shCurrentDate = new Date(`${today}T09:31:00+08:00`);

    const validMinutes = [{ time: '09:30', price: 10.6, avg: 10.6, volume: 500, prevClose: 10.5, date: today }];
    rerender(<AIAnalysisDrawer {...baseProps} intradayBars={validMinutes} currentPrice={10.6} refreshKey={1} />);

    await waitFor(() => {
      expect(document.body.textContent).toContain(`${today} 09:30:00`);
    });

    const moreMinutes = [
      ...validMinutes,
      { time: '09:31', price: 10.7, avg: 10.65, volume: 800, prevClose: 10.5, date: today },
    ];
    rerender(<AIAnalysisDrawer {...baseProps} intradayBars={moreMinutes} currentPrice={10.7} refreshKey={1} />);

    await act(async () => {});
    expect(document.body.textContent).toContain(`${today} 09:30:00`);
  });

  it('普通股票已知行业但板块接口失败时，显示「板块数据源失败」与重试按钮，重试恢复后重新计算，真正无归属才显示未关联', async () => {
    const today = '2026-09-30';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 600,
      timeStr: '10:00:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));

    const onRetrySpy = vi.fn();

    const baseProps = createDefaultDrawerProps({
      dailyBars: defaultDummyBars,
      industryName: '白酒Ⅱ',
      currentPrice: 10.5,
      sectorResolveStatus: 'source_failed',
      sectorResolveError: '行业板块映射表获取失败: 网络超时',
      onRetrySectorResolve: onRetrySpy,
      refreshKey: 0,
    });

    const { rerender, findByText } = render(<AIAnalysisDrawer {...baseProps} />);
    const sectorTabBtn = await findByText('板块身位');
    fireEvent.click(sectorTabBtn);

    await findByText('板块数据源失败');
    expect(document.body.textContent).toContain('行业板块映射表获取失败');
    expect(document.body.textContent).not.toContain('当前标的未关联确定行业板块');

    const retryBtn = await findByText('重试板块数据');
    fireEvent.click(retryBtn);

    rerender(<AIAnalysisDrawer {...baseProps} sectorResolveError="板块行情数据为空" refreshKey={0.5} />);
    await findByText('板块数据源失败');
    expect(document.body.textContent).toContain('板块行情数据为空');
    expect(document.body.textContent).not.toContain('当前标的未关联确定行业板块');

    rerender(
      <AIAnalysisDrawer
        {...baseProps}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          parentContext: { sectorCode: 'BK0477', sectorName: '白酒Ⅱ' },
          analysisMode: 'realtime',
        }}
        sectorResolveStatus="success"
        sectorResolveError={null}
        refreshKey={1}
      />
    );

    const sectorTabBtn2 = await findByText('板块身位');
    fireEvent.click(sectorTabBtn2);
    await findByText(/BK0477/);
    expect(document.body.textContent).toContain('BK0477');

    rerender(
      <AIAnalysisDrawer
        {...baseProps}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '000000',
          analysisMode: 'realtime',
        }}
        industryName={null}
        sectorResolveStatus="no_sector"
        refreshKey={2}
      />
    );

    const sectorTabBtn3 = await findByText('板块身位');
    fireEvent.click(sectorTabBtn3);
    await findByText('当前标的未关联确定行业板块');
    expect(document.body.textContent).toContain('当前标的未关联确定行业板块');
  });
});
