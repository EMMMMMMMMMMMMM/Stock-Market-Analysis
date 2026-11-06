import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchStockResonanceData } from '../marketPanels';
import { emGet, fetchSector } from '../market';
import { fetchIndustryBoardMap } from '../industryRank';
import { fetchIntradaySyncScore } from '../sectorIntraday';

vi.mock('../market', () => ({
  emGet: vi.fn(),
  fetchSector: vi.fn(),
  getJSON: vi.fn(),
}));
vi.mock('../industryRank', () => ({ fetchIndustryBoardMap: vi.fn() }));
vi.mock('../sectorIntraday', () => ({ fetchIntradaySyncScore: vi.fn() }));
vi.mock('../../core/portfolioRisk', () => ({ matchIndustryBoard: vi.fn(() => 'BK0475') }));

describe('个股板块共振真实数据缺项', () => {
  let breadth: { f104?: number; f105?: number };

  beforeEach(() => {
    vi.resetAllMocks();
    breadth = { f104: 10, f105: 10 };
    vi.mocked(fetchSector).mockResolvedValue({ industry: '白酒' } as never);
    vi.mocked(fetchIndustryBoardMap).mockResolvedValue({ 白酒: 'BK0475' });
    vi.mocked(fetchIntradaySyncScore).mockResolvedValue(null);
    vi.mocked(emGet).mockImplementation(async (path: string) => {
      if (path.includes('/api/qt/stock/get')) {
        return { data: { f3: 2, ...breadth } } as never;
      }
      return {
        data: {
          total: 1,
          diff: [{ f12: '600519', f14: '贵州茅台', f2: 100, f3: 3, f6: 1000, f20: 100000 }],
        },
      } as never;
    });
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['所属行业', '行业映射', '板块行情', '成分股'])('%s永久挂起时限时失败，源恢复可重新请求', async (stage) => {
    vi.useFakeTimers();
    if (stage === '所属行业') vi.mocked(fetchSector).mockImplementationOnce(() => new Promise(() => {}));
    if (stage === '行业映射') vi.mocked(fetchIndustryBoardMap).mockImplementationOnce(() => new Promise(() => {}));
    if (stage === '板块行情') {
      vi.mocked(emGet)
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockImplementationOnce(() => new Promise(() => {}));
    }
    if (stage === '成分股') {
      vi.mocked(emGet).mockResolvedValueOnce({ data: { f3: 2, ...breadth } } as never)
        .mockImplementationOnce(() => new Promise(() => {}));
    }
    const pending = fetchStockResonanceData('600519', 3, 1.5);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await pending).status).toBe('source_failed');
    expect((await fetchStockResonanceData('600519', 3, 1.5)).status).toBe('success');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('量比缺失时保留真实行业身位，但不生成共振分数', async () => {
    const result = await fetchStockResonanceData('600519', 3);
    expect(result.status).toBe('success');
    if (result.status !== 'success') return;
    expect(result.resonance).toBeNull();
    expect(result.resonanceMissingReason).toContain('量比');
  });

  it('上涨家数缺失时不补造五成扩散率', async () => {
    breadth = {};
    const result = await fetchStockResonanceData('600519', 3, 1.5);
    expect(result.status).toBe('success');
    if (result.status !== 'success') return;
    expect(result.resonance).toBeNull();
    expect(result.resonanceMissingReason).toContain('上涨与下跌家数');
  });

  it('缺少真实分时同步度时仍不生成五维共振分数', async () => {
    const result = await fetchStockResonanceData('600519', 3, 1.5);
    expect(result.status).toBe('success');
    if (result.status !== 'success') return;
    expect(result.resonance).toBeNull();
    expect(result.resonanceMissingReason).toContain('分时同步度');
  });

  it('分时数据源失败时保留身位且挂起评分', async () => {
    vi.mocked(fetchIntradaySyncScore).mockRejectedValue(new Error('网络中断'));
    const result = await fetchStockResonanceData('600519', 3, 1.5);
    expect(result.status).toBe('success');
    if (result.status !== 'success') return;
    expect(result.role.label).toBeTruthy();
    expect(result.resonance).toBeNull();
    expect(result.resonanceMissingReason).toContain('分时同步度');
  });

  it('五维真实输入齐全时生成共振结果', async () => {
    vi.mocked(fetchIntradaySyncScore).mockResolvedValue(80);
    const result = await fetchStockResonanceData('600519', 3, 1.5);
    expect(result.status).toBe('success');
    if (result.status !== 'success') return;
    expect(result.resonance?.score).toBeGreaterThan(0);
    expect(result.resonanceMissingReason).toBeUndefined();
  });
});
