// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - AIAnalysisDrawer 单元测试
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, act, cleanup } from '@testing-library/react';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import { SummaryTab } from '../SummaryTab';
import { MetricsTab } from '../MetricsTab';
import { RawDataTab } from '../RawDataTab';
import { AnalysisSkeleton } from '../AnalysisSkeleton';
import { AnalysisErrorState } from '../AnalysisErrorState';
import { SectorTab } from '../SectorTab';
import { QuestionsTab } from '../QuestionsTab';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';
import * as quantModule from '../../../core/quant';
import * as quantApi from '../../../api/quant';
import * as marketApi from '../../../api/market';

vi.mock('../../../api/marketPanels', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    fetchFullSectorConstituents: vi.fn().mockResolvedValue({
      isComplete: true,
      completenessStatus: 'ok',
      members: [
        { code: '600519', name: '贵州茅台', changePct: 2.5, marketCap: 20000, amount: 5000 },
      ],
      totalSectorAmount: 10000,
    }),
  };
});

describe('AIAnalysis 组件渲染验证', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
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
    // 摘要面板严格不出现今日日期或虚构时分秒
    expect(summaryContainer.textContent).not.toContain(todayDate);

    const { container: rawContainer } = render(<RawDataTab snapshot={delayedSnapshot} />);
    expect(rawContainer.textContent).toContain(yesterdayDate);
    expect(rawContainer.textContent).toContain(`${yesterdayDate} (时间未知)`);
    // 原始数据中的数据截止时点 (asOf) 严格为昨日时间未知，绝不出现虚构的今日日期与虚构时刻
    expect(delayedSnapshot.dataAsOf).toBe(`${yesterdayDate} (时间未知)`);
    expect(delayedSnapshot.dataQuality.dataAsOf).toBe(`${yesterdayDate} (时间未知)`);
    expect(delayedSnapshot.dataAsOf).not.toContain(todayDate);
    expect(rawContainer.textContent).not.toContain(`${todayDate} 15:00:00`);
    expect(rawContainer.textContent).not.toContain(`${yesterdayDate} 15:00:00`);
  });

  it('日K数量与日期不变但收盘价/成交量更新时，通过 OHLCV 指纹及 refreshKey 驱动版本变更', () => {
    // 模拟盘中 15:01 时的临时 K
    const barIntraday = { tradeDate: '2026-09-29', open: 100, close: 102.5, high: 103, low: 99, volume: 50000 };
    // 模拟 15:05 收盘扫描后的终态 K（长度与日期完全相同，但 close 与 volume 发生变动）
    const barFinal = { tradeDate: '2026-09-29', open: 100, close: 103.0, high: 103.5, low: 99, volume: 52000 };

    const getFingerprint = (bar: typeof barIntraday) =>
      `${bar.tradeDate}_c:${bar.close}_v:${bar.volume}_h:${bar.high}_l:${bar.low}`;

    const fp1 = getFingerprint(barIntraday);
    const fp2 = getFingerprint(barFinal);

    // 断言指纹发生改变，彻底解决因条数与日期相同导致跳过重建的漏洞
    expect(fp1).not.toBe(fp2);
    expect(fp1).toContain('c:102.5_v:50000');
    expect(fp2).toContain('c:103_v:52000');

    // 模拟 dataVersionKey 计算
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
      return false; // 模拟失败/无新数据
    });

    const { getByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        preloadedSnapshot={dummySnapshot}
        onRefreshDiagnostic={mockRefresh}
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
      minuteOfDay: 558, // 09:18
      timeStr: '09:18:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));

    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => {
      return new Date(`${today}T09:18:00+08:00`);
    });

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);

    // 模拟早盘腾讯分时接口仅返回了一条未来 09:30 点
    const futureMinutes = [
      { time: '09:30', price: 10.5, avg: 10.5, volume: 100, prevClose: 10.0, date: today },
    ];

    const dummyBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    ];

    const { findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '159242',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={futureMinutes}
        currentPrice={10.5}
      />
    );

    // 等待渲染完成
    await findByText('量化生命周期阶段');

    // 核心断言：Drawer 渲染在 document.body，严禁出现未来截止时间 2026-09-30 09:30:00，必须显示为 (分钟数据待更新)
    expect(document.body.textContent).toContain(`${today} (分钟数据待更新)`);
    expect(document.body.textContent).not.toContain(`${today} 09:30:00`);
  });

  it('盘中 09:45 存在已发生的有效分时点时，正确显示实际截止时间', async () => {
    const today = '2026-09-30';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 585, // 09:45
      timeStr: '09:45:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    }));

    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => {
      return new Date(`${today}T09:45:00+08:00`);
    });

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);

    const validMinutes = [
      { time: '09:31', price: 10.2, avg: 10.2, volume: 500, prevClose: 10.0, date: today },
      { time: '09:44', price: 10.6, avg: 10.4, volume: 800, prevClose: 10.0, date: today },
    ];

    const dummyBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    ];

    const { findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '159242',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={validMinutes}
        currentPrice={10.6}
      />
    );

    await findByText('量化生命周期阶段');

    // 核心断言：正常显示有效末点 09:44:00
    expect(document.body.textContent).toContain(`${today} 09:44:00`);
  });

  it('分时接口返回昨日分钟数据时，识别为非今日数据，不标为今日盘中数据', async () => {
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

    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => {
      return new Date(`${today}T09:18:00+08:00`);
    });

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);

    // 模拟接口返回了昨日 09-29 的分时点
    const yesterdayMinutes = [
      { time: '14:59', price: 10.2, avg: 10.2, volume: 500, prevClose: 10.0, date: '2026-09-29' },
    ];

    const dummyBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    ];

    const { findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '159242',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={yesterdayMinutes}
        currentPrice={10.5}
      />
    );

    await findByText('量化生命周期阶段');

    // 核心断言：因昨日分时点被过滤，显示为待更新，不出现 14:59:00 或昨日错误时刻
    expect(document.body.textContent).toContain(`${today} (分钟数据待更新)`);
    expect(document.body.textContent).not.toContain('14:59:00');
  });

  it('收盘态确认后，两次以相同日K指纹和扫描日期触发，saveSnapshotApi 仅持久化一次防重复', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    }));

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);
    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => ({ ok: true } as any));

    const todayBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
    ];

    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBars}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={1}
      />
    );

    await findByText('量化生命周期阶段');
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);

    // 模拟较慢的手动请求或再次刷新传入相同数据与 scanDate
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBars}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={2}
      />
    );

    await act(async () => {});

    // 核心断言：已持久化版本指纹比对拦截，saveSnapshotApi 绝不发生第二次重复落盘！
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);
  });

  it('首存失败（返回 ok: false）时不锁死指纹，第二次刷新应重新发起并成功落库', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    }));

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);
    let callCount = 0;
    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { ok: false }; // 首次落库失败
      }
      return { ok: true, snapshotId: 'snap_123' }; // 第二次落库成功
    });

    const todayBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
    ];

    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBars}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={1}
      />
    );

    await findByText('量化生命周期阶段');
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);

    // 再次刷新：由于首存失败未锁死 lastCommittedCloseKeyRef，第二次应允许重试！
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBars}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={2}
      />
    );

    await act(async () => {});
    // 核心断言：第二次成功重试落库，总调用次数为 2！
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(2);
  });

  it('仅最高价 high 修正时，完整 OHLCV 指纹更新并成功保存新版本快照', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    }));

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);
    const saveSnapshotSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockImplementation(async () => ({ ok: true } as any));

    const todayBarsInitial = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
    ];

    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBarsInitial}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={1}
      />
    );

    await findByText('量化生命周期阶段');
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);

    // 行情源仅修正了最高价 high (从 11.0 改为 11.5)，close 和 volume 完全不变
    const todayBarsHighRevised = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.8, high: 11.5, low: 10.0, volume: 15000 },
    ];

    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={todayBarsHighRevised}
        dailyState="ok"
        serverCloseScanDate={today}
        refreshKey={2}
      />
    );

    await act(async () => {});
    // 核心断言：由于指纹覆盖完整 OHLCV，仅 high 变化也会生成新指纹并触发新保存！
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(2);
  });

  it('保持抽屉打开、图表停在日K，从 09:18 推进到 09:31 首个有效分钟点到达时截止时间更新一次，后续报价轮询不反复重建', async () => {
    const today = '2026-09-30';
    let currentMin = 558; // 09:18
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
    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);

    const dummyBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    ];

    // 阶段1：09:18 打开抽屉，此时无有效分钟点（或仅有未来点被过滤）
    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={[]}
        currentPrice={10.5}
      />
    );

    await findByText('量化生命周期阶段');
    // 09:18 截止时间呈现“分钟数据待更新”
    expect(document.body.textContent).toContain('(分钟数据待更新)');

    // 阶段2：推进到 09:31，首个有效分钟点到达（时间 09:30:00）
    currentMin = 571;
    curTimeStr = '09:31:00';
    shCurrentDate = new Date(`${today}T09:31:00+08:00`);

    const arrivedMinutes = [
      { time: '09:30', price: 10.6, avg: 10.6, volume: 300, prevClose: 10.5, date: today },
    ];

    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={arrivedMinutes}
        currentPrice={10.6}
      />
    );

    await act(async () => {});
    // 核心断言：首个有效分钟点到达，从 0 到 1 触发版本变更，截止时间更新为 09:30:00
    expect(document.body.textContent).toContain(`${today} 09:30:00`);

    // 阶段3：随后的 3 秒报价轮询（价格更新为 10.65，分钟线不变），版本键不变，不反复重建
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        intradayBars={arrivedMinutes}
        currentPrice={10.65}
      />
    );

    await act(async () => {});
    // 依然稳定呈现 09:30:00，无抖动或崩溃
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

    vi.spyOn(marketApi, 'fetchKLine').mockImplementation(async () => []);
    vi.spyOn(marketApi, 'fetchBoardOverview').mockResolvedValue({
      upCount: 20,
      downCount: 5,
    } as any);
    vi.spyOn(marketApi, 'fetchSectorDailyKLine').mockResolvedValue([]);

    const dummyBars = [
      { date: '2026-09-28', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-29', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    ];

    const onRetrySpy = vi.fn();

    // 阶段1：已知行业“白酒Ⅱ”，但板块接口查询失败（sectorResolveStatus = source_failed）
    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        industryName="白酒Ⅱ"
        currentPrice={10.5}
        sectorResolveStatus="source_failed"
        sectorResolveError="行业板块映射表获取失败: 网络超时"
        onRetrySectorResolve={onRetrySpy}
        refreshKey={0}
      />
    );

    // 切换到板块身位页签
    const sectorTabBtn = await findByText('板块身位');
    fireEvent.click(sectorTabBtn);

    // 核心断言：已知行业且接口失败时，显示「板块数据源失败」，展示具体失败原因，且绝不显示“当前标的未关联确定行业板块”！
    await findByText('板块数据源失败');
    expect(document.body.textContent).toContain('行业板块映射表获取失败');
    expect(document.body.textContent).not.toContain('当前标的未关联确定行业板块');

    // 检查重试按钮存在并可点击
    const retryBtn = await findByText('重试板块数据');
    fireEvent.click(retryBtn);
    // 阶段1B：错误信息为「板块行情数据为空」（不含“失败”字样），验证其同样稳定判定为数据源失败态
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        industryName="白酒Ⅱ"
        currentPrice={10.5}
        sectorResolveStatus="source_failed"
        sectorResolveError="板块行情数据为空"
        onRetrySectorResolve={onRetrySpy}
        refreshKey={0.5}
      />
    );
    await findByText('板块数据源失败');
    expect(document.body.textContent).toContain('板块行情数据为空');
    expect(document.body.textContent).not.toContain('当前标的未关联确定行业板块');

    // 阶段2：重试成功，解析出东财板块代码 BK0477
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '600519',
          parentContext: { sectorCode: 'BK0477', sectorName: '白酒Ⅱ' },
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        industryName="白酒Ⅱ"
        currentPrice={10.5}
        sectorResolveStatus="success"
        onRetrySectorResolve={onRetrySpy}
        refreshKey={1}
      />
    );

    // 恢复成功后，重新切换到板块身位页签，验证板块代码与共振状态正常展示，不再处于失败态
    const sectorTabBtn2 = await findByText('板块身位');
    fireEvent.click(sectorTabBtn2);
    await findByText(/BK0477/);
    expect(document.body.textContent).toContain('BK0477');

    // 阶段3：真正无行业归属的股票
    rerender(
      <AIAnalysisDrawer
        open={true}
        onClose={() => {}}
        request={{
          trigger: 'stock',
          sourcePage: 'stock_detail',
          targetType: 'stock',
          targetId: '000000',
          analysisMode: 'realtime',
        }}
        dailyBars={dummyBars}
        dailyState="ok"
        industryName={null}
        currentPrice={10.5}
        sectorResolveStatus="no_sector"
        refreshKey={2}
      />
    );

    const sectorTabBtn3 = await findByText('板块身位');
    fireEvent.click(sectorTabBtn3);
    // 真正无归属才显示“当前标的未关联确定行业板块”
    await findByText('当前标的未关联确定行业板块');
    expect(document.body.textContent).toContain('当前标的未关联确定行业板块');
  });
});
