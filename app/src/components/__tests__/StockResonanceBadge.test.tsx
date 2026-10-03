// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StockResonanceBadge from '../StockResonanceBadge';
import { fetchStockResonanceData } from '../../api/marketPanels';

vi.mock('../../api/marketPanels', () => ({ fetchStockResonanceData: vi.fn() }));

function renderBadge(volumeRatio?: number, onRowClick?: () => void) {
  return render(
    <table><tbody><tr onClick={onRowClick}>
      <StockResonanceBadge stockCode="600519" changePct={3} volumeRatio={volumeRatio} />
    </tr></tbody></table>
  );
}

describe('自选股共振结果新鲜度', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fetchStockResonanceData).mockImplementation(async (_code, _change, ratio) => ({
      status: 'success',
      sectorName: '白酒',
      sectorCode: 'BK0475',
      sectorScore: 80,
      role: { role: 'capacity_core', label: '中军' } as never,
      resonance: ratio ? { stateLabel: '健康同步' } as never : null,
    }));
  });
  afterEach(() => { cleanup(); });

  it('报价缺失后立即撤销旧共振结论，再就绪时重新请求', async () => {
    const view = renderBadge(1.5);
    await screen.findByText('健康同步');

    view.rerender(<table><tbody><tr>
      <StockResonanceBadge stockCode="600519" changePct={undefined} volumeRatio={undefined} />
    </tr></tbody></table>);
    expect(screen.queryByText('健康同步')).toBeNull();
    await screen.findByText('数据不足不可判断');

    view.rerender(<table><tbody><tr>
      <StockResonanceBadge stockCode="600519" changePct={3} volumeRatio={1.5} />
    </tr></tbody></table>);
    await waitFor(() => expect(vi.mocked(fetchStockResonanceData)).toHaveBeenCalledTimes(3));
    await screen.findByText('健康同步');
  });

  it('有效报价持续变化时按节流间隔重算身位与共振', async () => {
    vi.useFakeTimers();
    try {
      const view = renderBadge(1.5);
      expect(vi.mocked(fetchStockResonanceData)).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 6; i++) {
        view.rerender(<table><tbody><tr>
          <StockResonanceBadge stockCode="600519" changePct={4 + i} volumeRatio={1.8} />
        </tr></tbody></table>);
        expect(vi.mocked(fetchStockResonanceData)).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      }
      expect(vi.mocked(fetchStockResonanceData)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetchStockResonanceData)).toHaveBeenLastCalledWith('600519', 9, 1.8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('量比持续缺失时涨幅变化仍每 30 秒刷新身位，且不伪造共振', async () => {
    vi.useFakeTimers();
    try {
      const view = renderBadge(undefined);
      for (let i = 0; i < 6; i++) {
        view.rerender(<table><tbody><tr>
          <StockResonanceBadge stockCode="600519" changePct={4 + i} volumeRatio={undefined} />
        </tr></tbody></table>);
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      }
      expect(vi.mocked(fetchStockResonanceData)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fetchStockResonanceData)).toHaveBeenLastCalledWith('600519', 9, undefined);
      expect(screen.queryByText('健康同步')).toBeNull();
      expect(screen.getByText('数据不足不可判断')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('区分失败、未关联行业和成功，并可从失败重试恢复', async () => {
    vi.mocked(fetchStockResonanceData)
      .mockResolvedValueOnce({ status: 'source_failed', error: '数据源中断' })
      .mockResolvedValueOnce({ status: 'no_sector', sectorName: '未关联行业', sectorCode: null })
      .mockResolvedValueOnce({ status: 'success', sectorName: '白酒', sectorCode: 'BK0475', sectorScore: 80, role: { role: 'capacity_core', label: '中军' } as never, resonance: null });
    const rowClick = vi.fn();
    renderBadge(undefined, rowClick);
    await screen.findByText('板块数据失败');
    expect(screen.getByText('不可判断')).toBeTruthy();
    expect(screen.getByTitle('数据源中断')).toBeTruthy();
    fireEvent.click(screen.getByText('重试'));
    expect(rowClick).not.toHaveBeenCalled();
    await screen.findByText('未关联行业');
    expect(screen.getByText('不适用')).toBeTruthy();
  });

  it('共振缺项可人工恢复，重试不触发行跳转', async () => {
    vi.mocked(fetchStockResonanceData).mockResolvedValueOnce({ status: 'success', sectorName: '白酒', sectorCode: 'BK0475', sectorScore: 80, role: { role: 'capacity_core', label: '中军' } as never, resonance: null, resonanceMissingReason: '分钟数据缺项' });
    const rowClick = vi.fn();
    renderBadge(1.5, rowClick);
    await screen.findByText('数据不足不可判断');
    expect(screen.getByTitle('分钟数据缺项')).toBeTruthy();
    fireEvent.click(screen.getByText('重试'));
    await screen.findByText('健康同步');
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('异步异常显示失败，代码切换不显示上一只股票的板块', async () => {
    vi.mocked(fetchStockResonanceData).mockRejectedValueOnce(new Error('断网'));
    const view = renderBadge(1.5);
    await screen.findByText('板块数据失败');
    view.rerender(<table><tbody><tr>
      <StockResonanceBadge stockCode="000001" changePct={2} volumeRatio={1.5} />
    </tr></tbody></table>);
    expect(screen.queryByText('板块数据失败')).toBeNull();
    expect(screen.getByText('板块测算中…')).toBeTruthy();
    await screen.findByText('白酒');
  });
});
