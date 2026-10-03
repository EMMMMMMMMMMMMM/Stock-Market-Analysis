// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import { useCloseScanSync } from '../../../hooks/useCloseScanSync';
import * as quant from '../../../core/quant';
import * as quantApi from '../../../api/quant';
import * as engine from '../../../api/engine';
import * as market from '../../../api/market';

vi.mock('../SummaryTab', () => ({ SummaryTab: ({ snapshot }: { snapshot: quant.AnalysisSnapshot }) =>
  <div><span data-testid="recovery-rs">{String(snapshot.metrics.rs5d)}</span>
    <span data-testid="recovery-id">{snapshot.snapshotId}</span>
    <span data-testid="recovery-context">{snapshot.contextId}</span></div> }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('主动诊断刷新与保存内容去重', () => {
  it('同日K下基准恢复触发新诊断及保存，再次刷新相同内容不重复保存', async () => {
    const date = '2026-09-30';
    vi.spyOn(quant, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close', isTradingDay: true, tradeDate: date, minuteOfDay: 920,
      timeStr: '15:20:00', triggerPriceType: 'close', latestCompletedTradeDate: date,
    });
    const bars = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-09-${String(i + 1).padStart(2, '0')}`,
      open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1000,
    }));
    vi.spyOn(engine, 'fetchEngineStatus').mockResolvedValue({ persisted: { closeScanDate: date } } as never);
    const daily = vi.spyOn(market, 'fetchDailyKLine').mockResolvedValue(bars);
    const bench = vi.spyOn(market, 'fetchKLine').mockResolvedValue([]);
    const save = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true });
    const request: quant.AIAnalysisRequest = { targetId: '159242', targetType: 'stock', trigger: 'stock', sourcePage: 'stock_detail', analysisMode: 'realtime' };
    function ReviewDrawer() {
      const sync = useCloseScanSync({ code: '159242', validCode: true, isOpen: true });
      return <AIAnalysisDrawer open onClose={() => {}} request={request}
        dailyBars={bars} currentPrice={130} serverCloseScanDate={sync.engineCloseDate}
        refreshKey={sync.refreshKey} onRefreshDiagnostic={sync.refreshDiagnostic} sectorResolveStatus="no_sector" />;
    }
    render(<ReviewDrawer />);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('recovery-rs').textContent).toBe('null');
    const firstId = screen.getByTestId('recovery-id').textContent;
    bench.mockResolvedValue(bars);
    fireEvent.click(screen.getByText('刷新诊断'));
    await waitFor(() => expect(screen.getByTestId('recovery-rs').textContent).toBe('0'));
    expect(screen.getByTestId('recovery-id').textContent).not.toBe(firstId);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0].metrics.rs5d).toBe(0);
    const savedId = save.mock.calls[1][0].snapshotId;
    const priorContext = screen.getByTestId('recovery-context').textContent;
    const count = bench.mock.calls.length;
    await act(async () => { fireEvent.click(screen.getByText('刷新诊断')); });
    await waitFor(() => expect(bench.mock.calls.length).toBeGreaterThan(count));
    await waitFor(() => expect(screen.getByTestId('recovery-context').textContent).not.toBe(priorContext));
    await waitFor(() => expect(screen.getByTestId('recovery-id').textContent).toBe(savedId));
    expect(save).toHaveBeenCalledTimes(2);
    expect(screen.getByText('刷新诊断').closest('button')?.className).not.toContain('loading');
    daily.mockResolvedValueOnce([]);
    await act(async () => { fireEvent.click(screen.getByText('刷新诊断')); });
    expect(screen.getByText('刷新诊断').closest('button')?.className).not.toContain('loading');
  });
});
