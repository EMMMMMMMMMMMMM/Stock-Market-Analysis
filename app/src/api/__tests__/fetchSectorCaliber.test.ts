import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchSector } from '../market';

// 单独 mock sectorDetail 中的 fetchIndustrySectorChangePct 以便测试口径流转
vi.mock('../sectorDetail', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sectorDetail')>();
  return {
    ...actual,
    fetchIndustrySectorChangePct: vi.fn(),
  };
});

import { fetchIndustrySectorChangePct } from '../sectorDetail';

describe('AC005: fetchSector 板块今日取数口径与缺项保护', () => {
  const mockedFetchIndustryChange = vi.mocked(fetchIndustrySectorChangePct);

  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('行业存在且真实板块行情返回有效涨幅时，sectorChangePct 取板块行情而非股票自身 f3 (AC005)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: {
        f58: '工商银行',
        f127: '银行',
        f128: '北京',
        f129: '中字头,银行',
        f3: 2.5, // 股票自身的 f3
      },
    }))));

    // 模拟从 90.BK... 读取真实板块涨跌幅为 1.35%
    mockedFetchIndustryChange.mockResolvedValueOnce(1.35);

    const res = await fetchSector('601398');
    expect(res.name).toBe('工商银行');
    expect(res.industry).toBe('银行');
    // 核心断言：sectorChangePct 必须是板块真实涨跌幅 1.35，而不是股票自身的 2.5 或 0.025
    expect(res.sectorChangePct).toBe(1.35);
    expect(mockedFetchIndustryChange).toHaveBeenCalledWith('银行', undefined);
  });

  it('板块行情缺失或返回 null 时，sectorChangePct 保持 null，禁止以 0 补齐 (AC005)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: {
        f58: '华夏中证5G通信主题ETF',
        f127: '', // ETF 无所属行业
        f128: '',
        f129: '',
        f3: 0.88,
      },
    }))));

    const res = await fetchSector('515050');
    expect(res.industry).toBe('');
    // 核心断言：无行业或板块缺失时，禁止伪造为 0，必须为 null
    expect(res.sectorChangePct).toBeNull();
    expect(mockedFetchIndustryChange).not.toHaveBeenCalled();
  });

  it('板块行情请求异常时，sectorChangePct 安全降级为 null，禁止以 0 补齐且不击穿基础信息', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      data: {
        f58: '测试股票',
        f127: '计算机设备',
        f128: '广东',
        f129: '算力',
        f3: -1.2,
      },
    }))));

    mockedFetchIndustryChange.mockResolvedValueOnce(null);

    const res = await fetchSector('000001');
    expect(res.industry).toBe('计算机设备');
    expect(res.sectorChangePct).toBeNull();
  });
});
