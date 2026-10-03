// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStockResonance } from '../useStockResonance';
import { fetchStockResonanceData, type StockResonanceResult } from '../../api/marketPanels';

vi.mock('../../api/marketPanels', () => ({ fetchStockResonanceData: vi.fn() }));
const missing: StockResonanceResult = {
  status: 'success', sectorCode: 'BK0475', sectorName: '白酒', sectorScore: 80,
  role: { role: 'capacity_core', label: '中军', reasons: [] }, resonance: null,
  resonanceMissingReason: '个股与板块分时同步度未就绪',
};
const ready: StockResonanceResult = { ...missing, resonance: { stateLabel: '健康同步' } as never };

describe('共振缺项恢复调度', () => {
  beforeEach(() => {
    vi.resetAllMocks(); vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-08T02:30:00Z'));
    vi.mocked(fetchStockResonanceData).mockResolvedValue(missing);
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('报价恒定时缺项按30秒重试，恢复后停止补查', async () => {
    const { result } = renderHook(() => useStockResonance('600519', 3, 1.5));
    await act(async () => {});
    expect(result.current.data).toBe(missing);
    vi.mocked(fetchStockResonanceData).mockResolvedValue(ready);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(result.current.data).toBe(ready);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(2);
  });

  it('持续缺项最多自动三次，手动重试可恢复且请求中不可重复点击', async () => {
    const { result } = renderHook(() => useStockResonance('600519', 3, 1.5));
    await act(async () => {});
    for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(4);
    let finish!: (value: StockResonanceResult) => void;
    vi.mocked(fetchStockResonanceData).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { result.current.retry(); });
    expect(result.current.pending).toBe(true);
    await act(async () => { result.current.retry(); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(5);
    await act(async () => { finish(ready); });
    expect(result.current.data).toBe(ready);
  });

  it('收盘报价恒定也可恢复，早盘等足30个唯一分钟再补查', async () => {
    vi.setSystemTime(new Date('2026-10-08T08:00:00Z'));
    const close = renderHook(() => useStockResonance('600519', 3, 1.5));
    await act(async () => {});
    vi.mocked(fetchStockResonanceData).mockResolvedValue(ready);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(close.result.current.data).toBe(ready);
    close.unmount();
    vi.clearAllMocks(); vi.mocked(fetchStockResonanceData).mockResolvedValue(missing);
    vi.setSystemTime(new Date('2026-10-09T01:00:00Z'));
    renderHook(() => useStockResonance('600519', 3, 1.5));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(58 * 60_000 + 2_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(2);
  });

  it('换股丢弃迟到请求、卸载取消恢复定时器', async () => {
    let finishOld!: (value: StockResonanceResult) => void;
    vi.mocked(fetchStockResonanceData).mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const { result, rerender, unmount } = renderHook(({ code }) => useStockResonance(code, 3, 1.5), { initialProps: { code: '600519' } });
    rerender({ code: '000001' });
    await act(async () => {});
    await act(async () => { finishOld(ready); });
    expect(result.current.data).toBe(missing);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(2);
  });

  it('源失败与不适用不自动轰炸请求，禁用标的零请求', async () => {
    vi.mocked(fetchStockResonanceData).mockResolvedValueOnce({ status: 'source_failed', error: '断网' });
    const failed = renderHook(() => useStockResonance('600519', 3, 1.5));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(1);
    failed.unmount();
    vi.mocked(fetchStockResonanceData).mockResolvedValueOnce({ status: 'no_sector', sectorCode: null, sectorName: '' });
    const noSector = renderHook(() => useStockResonance('000001', 3, 1.5));
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(2);
    noSector.unmount();
    renderHook(() => useStockResonance('159242', 3, 1.5, false));
    expect(fetchStockResonanceData).toHaveBeenCalledTimes(2);
  });
});
