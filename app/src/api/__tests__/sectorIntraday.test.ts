import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchSectorIntraday, fetchIntradaySyncScore, invalidateSectorIntraday } from '../sectorIntraday';
import { fetchIntraday, getJSON } from '../market';

vi.mock('../market', () => ({ fetchIntraday: vi.fn(), getJSON: vi.fn() }));

const response = { data: { preClose: 100, trends: ['2026-10-02 09:30,101,10,,101'] } };

describe('分钟同步请求限时与恢复', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('板块源永久挂起也会超时，失败缓存清除后可重试', async () => {
    vi.mocked(getJSON).mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(response as never);
    const pending = fetchSectorIntraday('BK9001');
    const rejected = expect(pending).rejects.toThrow('分钟数据请求超时');
    await vi.advanceTimersByTimeAsync(8_000);
    await rejected;
    expect(await fetchSectorIntraday('BK9001')).toHaveLength(1);
    expect(vi.mocked(getJSON)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(getJSON).mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(vi.mocked(getJSON).mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('个股源永久挂起时结束等待，板块请求仍可被共享', async () => {
    vi.mocked(fetchIntraday).mockImplementation(() => new Promise(() => {}));
    vi.mocked(getJSON).mockResolvedValue(response as never);
    const pending = fetchIntradaySyncScore('600519', 'BK9002');
    const rejected = expect(pending).rejects.toThrow('分钟数据请求超时');
    await vi.advanceTimersByTimeAsync(8_000);
    await rejected;
    expect(vi.mocked(fetchIntraday).mock.calls[0][1]?.aborted).toBe(true);
  });

  it('数据源忽略取消并迟到返回时，不污染下一次板块请求', async () => {
    let resolveLate!: (value: typeof response) => void;
    vi.mocked(getJSON).mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve as typeof resolveLate; }))
      .mockResolvedValueOnce({ data: { preClose: 90, trends: ['2026-10-02 09:30,91,10,,91'] } } as never);
    const first = fetchSectorIntraday('BK9003');
    const rejected = expect(first).rejects.toThrow('分钟数据请求超时');
    await vi.advanceTimersByTimeAsync(8_000);
    await rejected;
    const fresh = await fetchSectorIntraday('BK9003');
    resolveLate(response);
    await Promise.resolve();
    expect(fresh[0].prevClose).toBe(90);
    expect((await fetchSectorIntraday('BK9003'))[0].prevClose).toBe(90);
    expect(vi.mocked(getJSON)).toHaveBeenCalledTimes(2);
  });
  function minutes(date: string) {
    return Array.from({ length: 40 }, (_, i) => ({ date,
      time: `${String(9 + Math.floor((30 + i) / 60)).padStart(2, '0')}:${String((30 + i) % 60).padStart(2, '0')}`,
      price: 100 + i + i % 2, avg: 100, volume: 1, prevClose: 100 }));
  }

  function boardResponse(date: string) {
    return { data: { preClose: 100, trends: minutes(date).map((point) => `${point.date} ${point.time},${point.price},1,,100`) } };
  }

  it('盘中拒绝双边旧交易日，假期允许最近已完结交易日', async () => {
    vi.setSystemTime(new Date('2026-10-08T02:30:00Z'));
    vi.mocked(fetchIntraday).mockResolvedValue(minutes('2026-09-30'));
    vi.mocked(getJSON).mockResolvedValue(boardResponse('2026-09-30') as never);
    expect(await fetchIntradaySyncScore('600519', 'BK9004')).toBeNull();
    vi.setSystemTime(new Date('2026-10-03T02:30:00Z'));
    expect(await fetchIntradaySyncScore('600519', 'BK9005')).toBe(100);
  });

  it('未来分钟不能补足盘中29/30个有效分钟边界', async () => {
    vi.setSystemTime(new Date('2026-10-08T01:58:00Z'));
    vi.mocked(fetchIntraday).mockResolvedValue(minutes('2026-10-08'));
    vi.mocked(getJSON).mockResolvedValue(boardResponse('2026-10-08') as never);
    expect(await fetchIntradaySyncScore('600519', 'BK9006')).toBeNull();
    vi.setSystemTime(new Date('2026-10-08T01:59:00Z'));
    expect(await fetchIntradaySyncScore('600519', 'BK9006')).toBe(100);
  });

  it('人工重试立即清除所属板块旧缓存，其他板块仍共享有效缓存', async () => {
    vi.mocked(getJSON).mockResolvedValue(response as never);
    await fetchSectorIntraday('BK9009');
    await fetchSectorIntraday('BK9010');
    invalidateSectorIntraday('BK9009');
    await fetchSectorIntraday('BK9009');
    await fetchSectorIntraday('BK9010');
    expect(getJSON).toHaveBeenCalledTimes(3);
  });

  it('跨交易日不复用前一日缓存，跨日迟到请求也不评分', async () => {
    vi.setSystemTime(new Date('2026-10-08T15:59:59Z'));
    vi.mocked(getJSON).mockResolvedValue(boardResponse('2026-10-08') as never);
    await fetchSectorIntraday('BK9007');
    vi.setSystemTime(new Date('2026-10-08T16:00:01Z'));
    await fetchSectorIntraday('BK9007');
    expect(getJSON).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date('2026-10-08T15:59:59Z'));
    let finish!: (value: ReturnType<typeof minutes>) => void;
    vi.mocked(fetchIntraday).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = fetchIntradaySyncScore('600519', 'BK9008');
    vi.setSystemTime(new Date('2026-10-08T16:00:01Z'));
    finish(minutes('2026-10-08'));
    expect(await pending).toBeNull();
  });
});
