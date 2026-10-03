import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emGet } from '../market';

vi.mock('../market', () => ({ emGet: vi.fn(), fetchSector: vi.fn() }));
beforeEach(() => { vi.resetModules(); vi.resetAllMocks(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('行业映射超时缓存隔离', () => {
  it('共享请求8秒后失败并取消，重试新请求不被迟到旧响应污染', async () => {
    let resolveOld!: (value: unknown) => void;
    let signal: AbortSignal | undefined;
    vi.mocked(emGet).mockImplementationOnce((_, inputSignal) => {
      signal = inputSignal;
      return new Promise((resolve) => { resolveOld = resolve; });
    }).mockResolvedValue({ data: { total: 1, diff: [{ f12: 'BK0475', f14: '白酒' }] } } as never);
    const { fetchIndustryBoardMap } = await import('../industryRank');
    const old = fetchIndustryBoardMap();
    expect(fetchIndustryBoardMap()).toBe(old);
    const rejection = expect(old).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(8_000);
    await rejection;
    expect(signal?.aborted).toBe(true);
    const fresh = fetchIndustryBoardMap();
    expect(await fresh).toEqual({ 白酒: 'BK0475' });
    resolveOld({ data: { total: 600, diff: [{ f12: 'BK0000', f14: '旧板块' }] } });
    await Promise.resolve();
    expect(fetchIndustryBoardMap()).toBe(fresh);
    expect(await fetchIndustryBoardMap()).toEqual({ 白酒: 'BK0475' });
    expect(emGet).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
