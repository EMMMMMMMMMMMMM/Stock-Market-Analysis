/**
 * 板块实时行情主备双源策略与有限数值验证单测
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as marketApi from '../market';
import {
  fetchSectorRealtimeQuote,
  fetchSectorQuotePrimary,
  fetchSectorQuoteFallback,
  isValidFiniteNumber,
  parseNonNegativeInt,
} from '../sectorRealtimeQuote';

describe('sectorRealtimeQuote', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('基础辅助校验函数', () => {
    it('isValidFiniteNumber 正确校验有限数字与异常值', () => {
      expect(isValidFiniteNumber(0)).toBe(true);
      expect(isValidFiniteNumber(-2.35)).toBe(true);
      expect(isValidFiniteNumber(100)).toBe(true);
      expect(isValidFiniteNumber(NaN)).toBe(false);
      expect(isValidFiniteNumber(Infinity)).toBe(false);
      expect(isValidFiniteNumber(-Infinity)).toBe(false);
      expect(isValidFiniteNumber(null)).toBe(false);
      expect(isValidFiniteNumber(undefined)).toBe(false);
      expect(isValidFiniteNumber('3.5')).toBe(false);
    });

    it('parseNonNegativeInt 正确提取非负整数', () => {
      expect(parseNonNegativeInt(0)).toBe(0);
      expect(parseNonNegativeInt(42)).toBe(42);
      expect(parseNonNegativeInt(-1)).toBeUndefined();
      expect(parseNonNegativeInt(3.14)).toBeUndefined();
      expect(parseNonNegativeInt(NaN)).toBeUndefined();
      expect(parseNonNegativeInt('42')).toBeUndefined();
    });

    it('fetchSectorQuotePrimary 单独调用正常解析有限数值', async () => {
      vi.spyOn(marketApi, 'emGet').mockResolvedValueOnce({ data: { f3: 1.5, f104: 10, f105: 5 } });
      const q = await fetchSectorQuotePrimary('BK0475');
      expect(q).toEqual({ f3: 1.5, f104: 10, f105: 5 });
    });

    it('fetchSectorQuoteFallback 单独调用正常解析有限数值', async () => {
      vi.spyOn(marketApi, 'emGet').mockResolvedValueOnce({ data: { diff: [{ f3: -0.5, f104: 8, f105: 20 }] } });
      const q = await fetchSectorQuoteFallback('BK0475');
      expect(q).toEqual({ f3: -0.5, f104: 8, f105: 20 });
    });
  });

  describe('fetchSectorRealtimeQuote 主备源协同机制', () => {
    it('主源正常返回合法数值时，使用主源结果并标记 source=primary', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: 2.34, f104: 35, f105: 12 } };
        }
        throw new Error('不应请求备用源');
      });

      const res = await fetchSectorRealtimeQuote('BK0475');
      expect(res.ok).toBe(true);
      expect(res.source).toBe('primary');
      expect(res.data).toEqual({ f3: 2.34, f104: 35, f105: 12 });
    });

    it('主源返回 NaN 或空数据时，无缝回退至备用源且标记 source=fallback', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: NaN } }; // 主源返回 NaN
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: 1.88, f104: 28, f105: 15 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await fetchSectorRealtimeQuote('BK0475');
      expect(res.ok).toBe(true);
      expect(res.source).toBe('fallback');
      expect(res.data).toEqual({ f3: 1.88, f104: 28, f105: 15 });
    });

    it('主源抛出 500 或网络异常时，平滑回退至备用源', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('HTTP 500 主源不可用');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: -0.92, f104: 10, f105: 40 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await fetchSectorRealtimeQuote('BK0475');
      expect(res.ok).toBe(true);
      expect(res.source).toBe('fallback');
      expect(res.data?.f3).toBe(-0.92);
      expect(res.data?.f104).toBe(10);
      expect(res.data?.f105).toBe(40);
    });

    it('主源与备用源均抛出异常时，返回明确失败信息', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('主源网络故障');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          throw new Error('备用源网络故障');
        }
        throw new Error('未知路径');
      });

      const res = await fetchSectorRealtimeQuote('BK0475');
      expect(res.ok).toBe(false);
      expect(res.data).toBeNull();
      expect(res.error).toContain('主备源均失败');
    });

    it('主源异常且备用源返回空列表时，返回明确数据为空信息', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('主源 404');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [] } };
        }
        throw new Error('未知路径');
      });

      const res = await fetchSectorRealtimeQuote('BK0475');
      expect(res.ok).toBe(false);
      expect(res.data).toBeNull();
      expect(res.error).toContain('备用源返回空或非有限数值');
    });

    it('外部 signal 主动取消时立即抛出 AbortError，不吞没取消信号', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(fetchSectorRealtimeQuote('BK0475', controller.signal)).rejects.toThrow();
    });

    it('无效板块代码时直接返回错误而不发起请求', async () => {
      const spy = vi.spyOn(marketApi, 'emGet');
      const res = await fetchSectorRealtimeQuote('   ');
      expect(res.ok).toBe(false);
      expect(res.error).toBe('板块代码无效');
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('market.fetchBoardOverview 公开入口边界与在途取消回归 (R704)', () => {
    it('主源正常返回完整上涨下跌家数与涨跌幅（经公开 market.fetchBoardOverview 入口）', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: 1.68, f104: 30, f105: 15 } };
        }
        throw new Error('不应请求备用源');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toEqual({ changePct: 1.68, upCount: 30, downCount: 15 });
    });

    it('主源 500 异常时平滑切至备用源并返回正确数值', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('HTTP 500 主源不可用');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: -2.15, f104: 5, f105: 45 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toEqual({ changePct: -2.15, upCount: 5, downCount: 45 });
    });

    it('主源返回 NaN 时平滑切至备用源', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: NaN, f104: 10, f105: 10 } };
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: 0.88, f104: 25, f105: 12 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toEqual({ changePct: 0.88, upCount: 25, downCount: 12 });
    });

    it('缺上涨或下跌家数时返回 null（不可用，绝不人为伪造 0 家数）', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: 1.25, f104: 20 } };
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: 1.25, f104: 20 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toBeNull();
    });

    it('主备双源均抛出异常时返回 null', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async () => {
        throw new Error('网络断开');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toBeNull();
    });

    it('外部 signal 主动取消时立即抛出 AbortError', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(marketApi.fetchBoardOverview('BK0475', controller.signal)).rejects.toThrow();
    });

    it('主源在途取消时立即向外抛出 AbortError 且通知底层 signal，迟到 resolve 合法数据严格丢弃', async () => {
      const controller = new AbortController();
      let innerSignal: AbortSignal | undefined;
      let resolvePrimary: any;

      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string, signal?: AbortSignal) => {
        if (path.includes('/api/qt/stock/get')) {
          innerSignal = signal;
          return new Promise((resolve) => {
            resolvePrimary = resolve;
          });
        }
        throw new Error('不应进入备用源');
      });

      const promise = marketApi.fetchBoardOverview('BK0475', controller.signal);
      // 在途取消
      controller.abort();

      // 断言立即 reject AbortError 且底层 signal 已中止
      await expect(promise).rejects.toThrow();
      expect(innerSignal?.aborted).toBe(true);

      // 底层源忽略取消迟到 resolve 合法数据
      if (resolvePrimary) {
        resolvePrimary({ data: { f3: 1.0, f104: 10, f105: 20 } });
      }
    });

    it('主源在途取消后底层忽略 signal 迟到 reject，不向外泄漏 unhandled rejection 且外层保持 AbortError', async () => {
      const controller = new AbortController();
      let rejectPrimary: any;

      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return new Promise((_, reject) => {
            rejectPrimary = reject;
          });
        }
        throw new Error('不应进入备用源');
      });

      const promise = marketApi.fetchBoardOverview('BK0475', controller.signal);
      controller.abort();

      await expect(promise).rejects.toThrow();

      // 底层迟到抛出网络异常，通过 Promise.resolve 捕获确保不产生未捕获异常
      if (rejectPrimary) {
        rejectPrimary(new Error('迟到底层网络故障'));
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    it('备用源在途取消时立即抛出 AbortError，且忽略取消的迟到 resolve 严格丢弃', async () => {
      const controller = new AbortController();
      let resolveFallback: any;
      let fallbackSignal: AbortSignal | undefined;

      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string, signal?: AbortSignal) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('主源异常');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          fallbackSignal = signal;
          return new Promise((resolve) => {
            resolveFallback = resolve;
          });
        }
        throw new Error('未知路径');
      });

      const promise = marketApi.fetchBoardOverview('BK0475', controller.signal);
      await new Promise((r) => setTimeout(r, 20)); // 等主源失败切入备用源
      controller.abort();

      await expect(promise).rejects.toThrow();
      expect(fallbackSignal?.aborted).toBe(true);

      if (resolveFallback) {
        resolveFallback({ data: { diff: [{ f3: 2.5, f104: 15, f105: 5 }] } });
      }
    });

    it('备用源在途取消后底层迟到 reject，外层保持 AbortError', async () => {
      const controller = new AbortController();
      let rejectFallback: any;

      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          throw new Error('主源异常');
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return new Promise((_, reject) => {
            rejectFallback = reject;
          });
        }
        throw new Error('未知路径');
      });

      const promise = marketApi.fetchBoardOverview('BK0475', controller.signal);
      await new Promise((r) => setTimeout(r, 20));
      controller.abort();

      await expect(promise).rejects.toThrow();

      if (rejectFallback) {
        rejectFallback(new Error('备用源迟到故障'));
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    it('主源永久挂起时在超时后平滑切至备用源', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return new Promise(() => {}); // 永久挂起
        }
        if (path.includes('/api/qt/ulist.np/get')) {
          return { data: { diff: [{ f3: 0.65, f104: 18, f105: 22 }] } };
        }
        throw new Error('未知路径');
      });

      const res = await marketApi.fetchBoardOverview('BK0475', undefined, 100);
      expect(res).toEqual({ changePct: 0.65, upCount: 18, downCount: 22 });
    });

    it('主备源均永久挂起时在超时后有限结束并返回 null，且无残留监听器', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async () => {
        return new Promise(() => {}); // 均永久挂起
      });

      const controller = new AbortController();
      const res = await marketApi.fetchBoardOverview('BK0475', controller.signal, 80);
      expect(res).toBeNull();
      // 验证未残留 abort 监听触发抛错
      controller.abort();
    });

    it('零家数合法返回（upCount: 0, downCount: 0）', async () => {
      vi.spyOn(marketApi, 'emGet').mockImplementation(async (path: string) => {
        if (path.includes('/api/qt/stock/get')) {
          return { data: { f3: 0.0, f104: 0, f105: 0 } };
        }
        throw new Error('不应进入备用源');
      });

      const res = await marketApi.fetchBoardOverview('BK0475');
      expect(res).toEqual({ changePct: 0.0, upCount: 0, downCount: 0 });
    });

    it('无效板块代码直接返回 null 且不发请求', async () => {
      const spy = vi.spyOn(marketApi, 'emGet');
      const res = await marketApi.fetchBoardOverview('');
      expect(res).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    });
  });
});
