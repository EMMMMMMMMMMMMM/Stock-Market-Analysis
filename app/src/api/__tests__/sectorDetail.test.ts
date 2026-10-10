import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emGet } from '../market';
import {
  fetchBoardDetailQuote,
  fetchBoardConstituents,
  fetchSectorFullDetail,
  formatHmsTime,
} from '../sectorDetail';

vi.mock('../market', () => ({
  emGet: vi.fn(),
}));

const mockedEmGet = vi.mocked(emGet);

describe('api/sectorDetail: 板块行情与成分股接口 (AC004, AC005, AC006)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('AC004 & AC005: 板块行情读取、缺项保护与时间语义标注 (不 mock fetchBoardQuotes 真实调用链)', () => {
    it('formatHmsTime 应正确将毫秒时间戳格式化为 HH:mm:ss', () => {
      // 2026-10-09 14:30:25 的毫秒时间戳测试
      const date = new Date(2026, 9, 9, 14, 30, 25);
      expect(formatHmsTime(date.getTime())).toBe('14:30:25');
    });

    it('正常拉取行情，严格将时间标注为「获取时间」，不冒充源报价时间 (AC005)', async () => {
      // 模拟底层真实东财 ulist 响应
      mockedEmGet.mockResolvedValueOnce({
        data: {
          diff: [
            {
              f12: 'BK0475',
              f14: '银行',
              f3: 1.35,
              f104: 38,
              f105: 3,
            },
          ],
        },
      } as never);

      const quote = await fetchBoardDetailQuote('BK0475');
      expect(quote.code).toBe('BK0475');
      expect(quote.name).toBe('银行');
      expect(quote.changePct).toBe(1.35);
      expect(quote.upCount).toBe(38);
      expect(quote.downCount).toBe(3);

      // AC005 核心断言：时间语义不足必须明确标注为获取时间，严禁冒充源报价时间
      expect(quote.sourceQuoteTime).toBeNull();
      expect(quote.timeLabelType).toBe('fetch_time');
      expect(quote.isFallbackFetchTime).toBe(true);
      expect(quote.timeDisplay).toMatch(/^获取时间 \d{2}:\d{2}:\d{2}$/);
    });

    it('ISSUE-001: 真实行情缺项时保留为 null，不被底层 helper 伪造成 0 也不整条丢弃 (AC004)', async () => {
      // 模拟底层东财 ulist 响应：f3 缺失 (未提供)，f104/f105 缺失 (undefined)
      mockedEmGet.mockResolvedValueOnce({
        data: {
          diff: [
            {
              f12: 'BK0980',
              f14: '5G概念',
              // f3 缺失
              // f104 缺失
              // f105 缺失
            },
          ],
        },
      } as never);

      const quote = await fetchBoardDetailQuote('BK0980');
      expect(quote.code).toBe('BK0980');
      expect(quote.name).toBe('5G概念');
      // 严格断言：缺项保留为 null，绝对不伪造为 0，且不因 f3 缺失而整条丢弃报错
      expect(quote.changePct).toBeNull();
      expect(quote.upCount).toBeNull();
      expect(quote.downCount).toBeNull();
    });

    it('ISSUE-001: 真实行情为 0 时正确保留数值 0，不被误判为 null (AC004)', async () => {
      mockedEmGet.mockResolvedValueOnce({
        data: {
          diff: [
            {
              f12: 'BK0475',
              f14: '银行',
              f3: 0,
              f104: 0,
              f105: 0,
            },
          ],
        },
      } as never);

      const quote = await fetchBoardDetailQuote('BK0475');
      expect(quote.changePct).toBe(0);
      expect(quote.upCount).toBe(0);
      expect(quote.downCount).toBe(0);
    });

    it('未找到指定板块行情时抛出明确错误', async () => {
      mockedEmGet.mockResolvedValueOnce({ data: { diff: [] } } as never);
      await expect(fetchBoardDetailQuote('BK9999')).rejects.toThrow('板块行情数据为空');
    });

    it('请求超过 8 秒限制时触发超时中断', async () => {
      vi.useFakeTimers();
      mockedEmGet.mockImplementationOnce(() => new Promise(() => {}));

      const quoteTask = fetchBoardDetailQuote('BK0475');
      const rejection = expect(quoteTask).rejects.toThrow('板块行情请求超时');

      await vi.advanceTimersByTimeAsync(8_000);
      await rejection;
    });
  });

  describe('AC004: 板块成分股截取范围声明与缺项处理', () => {
    it('成分股截取展示前 N 项时显式标注截取范围，不称全量', async () => {
      mockedEmGet.mockImplementation(async (url: string) => {
        if (url.includes('po=1')) {
          return {
            data: {
              total: 100, // 声明总数 100 只
              diff: [{ f12: '601398', f14: '工商银行', f2: 6.2, f3: 1.5 }],
            },
          } as never;
        }
        if (url.includes('po=0')) {
          return {
            data: {
              total: 100,
              diff: [{ f12: '600036', f14: '招商银行', f2: 38.5, f3: -0.8 }],
            },
          } as never;
        }
        return { data: { diff: [] } } as never;
      });

      const res = await fetchBoardConstituents('BK0475', { limit: 2 });
      expect(res.boardCode).toBe('BK0475');
      expect(res.total).toBe(100);
      expect(res.isTruncated).toBe(true);
      expect(res.sampleSummary).toBe('展示前 2 只 / 共 100 只成分股');
      expect(res.up.length).toBe(1);
      expect(res.down.length).toBe(1);
    });

    it('成分股全部覆盖时显示展示全部', async () => {
      mockedEmGet.mockImplementation(async (url: string) => {
        if (url.includes('po=1')) {
          return {
            data: {
              total: 2,
              diff: [
                { f12: '601398', f14: '工商银行', f2: 6.2, f3: 1.5 },
                { f12: '600000', f14: '浦发银行', f2: 9.8, f3: 0.0 },
              ],
            },
          } as never;
        }
        if (url.includes('po=0')) {
          return {
            data: {
              total: 2,
              diff: [],
            },
          } as never;
        }
        return { data: { diff: [] } } as never;
      });

      const res = await fetchBoardConstituents('BK0475');
      expect(res.isTruncated).toBe(false);
      expect(res.sampleSummary).toBe('展示全部 2 只成分股');
    });

    it('成分股请求超时保护', async () => {
      vi.useFakeTimers();
      mockedEmGet.mockImplementation(() => new Promise(() => {}));

      const constituentsTask = fetchBoardConstituents('BK0475');
      const rejection = expect(constituentsTask).rejects.toThrow('板块成分股请求超时');

      await vi.advanceTimersByTimeAsync(8_000);
      await rejection;
    });
  });

  describe('AC006: 行情与成分股分别维护加载、正常、失败重试状态', () => {
    it('成分股失败但行情成功时，行情仍正常返回，成分股独立进入失败态', async () => {
      mockedEmGet.mockImplementation(async (url: string) => {
        if (url.includes('ulist.np')) {
          return {
            data: {
              diff: [{ f12: 'BK0475', f14: '银行', f3: 1.1, f104: 30, f105: 10 }],
            },
          } as never;
        }
        throw new Error('成分股源接口网络抖动');
      });

      const detail = await fetchSectorFullDetail('BK0475');
      expect(detail.quote).not.toBeNull();
      expect(detail.quote?.name).toBe('银行');
      expect(detail.quoteError).toBeNull();

      // 成分股独立失败，不击穿行情
      expect(detail.constituents).toBeNull();
      expect(detail.constituentsError).toContain('成分股源接口网络抖动');
    });

    it('行情失败但成分股成功时，成分股仍正常返回，行情独立进入失败态', async () => {
      mockedEmGet.mockImplementation(async (url: string) => {
        if (url.includes('ulist.np')) {
          throw new Error('行情接口超时');
        }
        return {
          data: {
            total: 10,
            diff: [{ f12: '601398', f14: '工商银行', f2: 6.0, f3: 1.0 }],
          },
        } as never;
      });

      const detail = await fetchSectorFullDetail('BK0475');
      expect(detail.quote).toBeNull();
      expect(detail.quoteError).toContain('行情接口超时');

      expect(detail.constituents).not.toBeNull();
      expect(detail.constituents?.up.length).toBe(1);
      expect(detail.constituentsError).toBeNull();
    });

    it('两者均失败时向上抛出组合错误供重试', async () => {
      mockedEmGet.mockRejectedValue(new Error('东财数据源整体宕机'));

      await expect(fetchSectorFullDetail('BK0475')).rejects.toThrow('板块详情拉取失败');
    });

    it('外部 AbortSignal 取消时能够立即中断在途请求，隔离迟到响应', async () => {
      const controller = new AbortController();
      mockedEmGet.mockImplementation(() => new Promise(() => {}));

      const quotePromise = fetchBoardDetailQuote('BK0475', { signal: controller.signal });
      controller.abort();

      await expect(quotePromise).rejects.toThrow(/aborted|已取消/i);
    });
  });
});
