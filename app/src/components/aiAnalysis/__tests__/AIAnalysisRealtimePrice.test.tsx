// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import * as quantModule from '../../../core/quant';
import * as quantApi from '../../../api/quant';
import * as marketApi from '../../../api/market';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';

const request = {
  trigger: 'stock' as const,
  sourcePage: 'stock_detail' as const,
  targetType: 'stock' as const,
  targetId: '159242',
  analysisMode: 'realtime' as const,
};
const bars = [
  { date: '2026-09-29', open: 10, high: 11, low: 9, close: 10.5, volume: 1000 },
];
const today = '2026-09-30';
const validMinutes = [
  { time: '09:31', price: 10.2, avg: 10.2, volume: 500, prevClose: 10.0, date: today },
  { time: '09:44', price: 10.6, avg: 10.4, volume: 800, prevClose: 10.0, date: today },
];

describe('诊断快照实时触发价与盘中有效分钟门控', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('报价晚于页面加载时等待真价，报价就绪与手动刷新均使用最新价', async () => {
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'intraday', isTradingDay: true, tradeDate: today,
      latestCompletedTradeDate: '2026-09-29', minuteOfDay: 585,
      timeStr: '09:45:00', triggerPriceType: 'last',
    });
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:45:00+08:00`));
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([]);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, data: { id: 'snap_test_1' } } as any);

    const { rerender, findByText } = render(
      <AIAnalysisDrawer
        open
        onClose={() => {}}
        request={request}
        dailyBars={bars}
        dailyState="ok"
        intradayBars={validMinutes}
      />,
    );
    await findByText('行情价格数据尚未就绪，请等待实时数据加载完成后重试');
    expect(saveSpy).not.toHaveBeenCalled();

    rerender(
      <AIAnalysisDrawer
        open
        onClose={() => {}}
        request={request}
        dailyBars={bars}
        dailyState="ok"
        intradayBars={validMinutes}
        currentPrice={10.8}
      />,
    );
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(saveSpy.mock.lastCall?.[0]).toMatchObject({ triggerPrice: 10.8, triggerPriceType: 'realtime' });

    rerender(
      <AIAnalysisDrawer
        open
        onClose={() => {}}
        request={request}
        dailyBars={bars}
        dailyState="ok"
        intradayBars={validMinutes}
        currentPrice={11}
        refreshKey={1}
      />,
    );
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    expect(saveSpy.mock.lastCall?.[0]).toMatchObject({ triggerPrice: 11, triggerPriceType: 'realtime' });
  });

  it('异常场景：无有效分钟数据时，即便已有实时价格也不落库不伪造', async () => {
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'intraday', isTradingDay: true, tradeDate: today,
      latestCompletedTradeDate: '2026-09-29', minuteOfDay: 585,
      timeStr: '09:45:00', triggerPriceType: 'last',
    });
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:45:00+08:00`));
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([]);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, data: { id: 'snap_test_2' } } as any);

    render(
      <AIAnalysisDrawer
        open
        onClose={() => {}}
        request={request}
        dailyBars={bars}
        dailyState="ok"
        intradayBars={[]}
        currentPrice={10.8}
      />,
    );

    // 等待异步处理周期
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('边界场景：昨日分钟与未来分钟均被过滤为无效，不触发盘中持久化', async () => {
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'intraday', isTradingDay: true, tradeDate: today,
      latestCompletedTradeDate: '2026-09-29', minuteOfDay: 585,
      timeStr: '09:45:00', triggerPriceType: 'last',
    });
    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => new Date(`${today}T09:45:00+08:00`));
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([]);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, data: { id: 'snap_test_3' } } as any);

    const invalidMinutes = [
      { time: '09:35', price: 10.1, avg: 10.1, volume: 100, prevClose: 10.0, date: '2026-09-29' }, // 昨日数据
      { time: '09:55', price: 10.9, avg: 10.5, volume: 200, prevClose: 10.0, date: today }, // 未来时间（当前时钟09:45）
    ];

    render(
      <AIAnalysisDrawer
        open
        onClose={() => {}}
        request={request}
        dailyBars={bars}
        dailyState="ok"
        intradayBars={invalidMinutes}
        currentPrice={10.8}
      />,
    );

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(saveSpy).not.toHaveBeenCalled();
  });
});
