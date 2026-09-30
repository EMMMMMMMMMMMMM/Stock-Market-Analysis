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

describe('诊断快照实时触发价', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('报价晚于页面加载时等待真价，报价就绪与手动刷新均使用最新价', async () => {
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'intraday', isTradingDay: true, tradeDate: '2026-09-30',
      latestCompletedTradeDate: '2026-09-29', minuteOfDay: 585,
      timeStr: '09:45:00', triggerPriceType: 'last',
    });
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([]);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true } as any);

    const { rerender, findByText } = render(
      <AIAnalysisDrawer open onClose={() => {}} request={request} dailyBars={bars} dailyState="ok" />,
    );
    await findByText('行情价格数据尚未就绪，请等待实时数据加载完成后重试');
    expect(saveSpy).not.toHaveBeenCalled();

    rerender(<AIAnalysisDrawer open onClose={() => {}} request={request} dailyBars={bars} dailyState="ok" currentPrice={10.8} />);
    await waitFor(() => expect(saveSpy).toHaveBeenCalled());
    expect(saveSpy.mock.lastCall?.[0]).toMatchObject({ triggerPrice: 10.8, triggerPriceType: 'realtime' });

    rerender(<AIAnalysisDrawer open onClose={() => {}} request={request} dailyBars={bars} dailyState="ok" currentPrice={11} refreshKey={1} />);
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    expect(saveSpy.mock.lastCall?.[0]).toMatchObject({ triggerPrice: 11, triggerPriceType: 'realtime' });
  });
});
