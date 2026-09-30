// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import * as marketApi from '../../api/market';
import type { IntradayItem } from '../../core/types';
import { hasCurrentIntradayMinute, useDiagnosticIntradayCatchup } from '../useDiagnosticIntradayCatchup';

const today = '2026-09-30';
const minute = (time: string, date = today): IntradayItem => ({
  time, date, price: 10.5, avg: 10.5, volume: 100, prevClose: 10,
});

describe('诊断抽屉非分时图的分钟补拉', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('过滤昨日和未来分钟点', () => {
    const now = new Date('2026-09-30T09:18:00+08:00');
    expect(hasCurrentIntradayMinute([minute('09:30')], today, now)).toBe(false);
    expect(hasCurrentIntradayMinute([minute('09:15', '2026-09-29')], today, now)).toBe(false);
    expect(hasCurrentIntradayMinute([minute('09:16')], today, now)).toBe(true);
  });

  it('09:18 不请求，开盘后未来点持续返回也只按退避间隔有限重试', async () => {
    vi.setSystemTime(new Date('2026-09-30T09:18:00+08:00'));
    const fetchSpy = vi.spyOn(marketApi, 'fetchIntraday').mockResolvedValue([minute('15:00')]);
    const onBars = vi.fn();
    renderHook(() => useDiagnosticIntradayCatchup({ code: '159242', enabled: true, bars: [], onBars }));

    await act(async () => { await vi.advanceTimersByTimeAsync(12 * 60 * 1000); });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onBars).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60 * 1000); });
    expect(fetchSpy).toHaveBeenCalledTimes(7);
    expect(onBars).not.toHaveBeenCalled();
  });

  it('盘前缓存的 09:30 点到时只通知一次，不重复请求', async () => {
    vi.setSystemTime(new Date('2026-09-30T09:18:00+08:00'));
    const fetchSpy = vi.spyOn(marketApi, 'fetchIntraday').mockResolvedValue([]);
    const onBars = vi.fn();
    renderHook(() => useDiagnosticIntradayCatchup({ code: '159242', enabled: true, bars: [minute('09:30')], onBars }));

    await act(async () => { await vi.advanceTimersByTimeAsync(12 * 60 * 1000 + 2_000); });
    expect(onBars).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(onBars).toHaveBeenCalledTimes(1);
  });

  it('接口失败后延时重试，首个有效分钟点到达即停止', async () => {
    vi.setSystemTime(new Date('2026-09-30T09:31:00+08:00'));
    const fetchSpy = vi.spyOn(marketApi, 'fetchIntraday')
      .mockRejectedValueOnce(new Error('网络失败'))
      .mockResolvedValue([minute('09:30')]);
    const onBars = vi.fn();
    renderHook(() => useDiagnosticIntradayCatchup({ code: '159242', enabled: true, bars: [], onBars }));

    await act(async () => { await Promise.resolve(); });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(onBars).toHaveBeenCalledWith([minute('09:30')]);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
