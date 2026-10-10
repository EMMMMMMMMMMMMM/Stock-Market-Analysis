import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emGet } from '../market';
import {
  fetchSectorCatalog,
  clearSectorCatalogCache,
  resolveBoardByName,
  resolveBoardCodeByName,
  type SectorCatalogResult,
} from '../sectorNavigation';

vi.mock('../market', () => ({
  emGet: vi.fn(),
}));

const mockedEmGet = vi.mocked(emGet);

describe('api/sectorNavigation: 全量目录与板块解析 (AC001, AC002, AC003)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    clearSectorCatalogCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC001: 共享并发请求并按真实名称解析 BK 代码', async () => {
    // 模拟行业响应（1页86项）与概念响应（1页100项）
    mockedEmGet.mockImplementation(async (url: string) => {
      if (url.includes('t:2')) {
        return {
          data: {
            total: 2,
            diff: [
              { f12: 'BK0475', f14: '银行', f3: 1.25 },
              { f12: 'BK0456', f14: '通信设备', f3: -0.45 },
            ],
          },
        } as never;
      }
      return {
        data: {
          total: 2,
          diff: [
            { f12: 'BK0980', f14: '5G概念', f3: 2.1 },
            { f12: 'BK0801', f14: '印制电路板', f3: 0.8 },
          ],
        },
      } as never;
    });

    // 并发调用两次，验证 Promise 共享
    const p1 = fetchSectorCatalog();
    const p2 = fetchSectorCatalog();
    expect(p1).toBe(p2);

    const catalog: SectorCatalogResult = await p1;
    expect(catalog.boards.length).toBe(4);
    expect(catalog.industryCount).toBe(2);
    expect(catalog.conceptCount).toBe(2);

    // 验证按真实名称解析 BK 代码
    const resExact = await resolveBoardByName('银行', catalog.boards);
    expect(resExact.status).toBe('exact');
    expect(resExact.matchedBoard?.code).toBe('BK0475');

    const code5G = await resolveBoardCodeByName('5G概念', catalog.boards);
    expect(code5G).toBe('BK0980');

    // 再次调用使用缓存，不再发起新网络请求
    const p3 = await fetchSectorCatalog();
    expect(p3.updatedAt).toBe(catalog.updatedAt);
    expect(mockedEmGet).toHaveBeenCalledTimes(2); // 行业1次 + 概念1次
  });

  it('AC003: 必须全量分页获取，杜绝仅拉取前20/40名导致冷门板块无法跳转', async () => {
    // 模拟概念板块包含多页，非热门板块位于第 3 页 (排名 200+)
    mockedEmGet.mockImplementation(async (url: string) => {
      if (url.includes('t:2')) {
        // 行业 1 页
        return {
          data: {
            total: 1,
            diff: [{ f12: 'BK0475', f14: '银行', f3: 1.0 }],
          },
        } as never;
      }
      // 概念根据 pn 返回不同页
      if (url.includes('pn=1')) {
        return {
          data: {
            total: 250,
            diff: Array.from({ length: 100 }, (_, i) => ({
              f12: `BK_TOP_${i}`,
              f14: `热门概念_${i}`,
              f3: 5.0 - i * 0.01,
            })),
          },
        } as never;
      }
      if (url.includes('pn=2')) {
        return {
          data: {
            total: 250,
            diff: Array.from({ length: 100 }, (_, i) => ({
              f12: `BK_MID_${i}`,
              f14: `中游概念_${i}`,
              f3: 1.0 - i * 0.01,
            })),
          },
        } as never;
      }
      if (url.includes('pn=3')) {
        return {
          data: {
            total: 250,
            diff: [
              { f12: 'BK0999', f14: '冷门稀缺概念', f3: -3.5 }, // 排名第 201 名的冷门板块
            ],
          },
        } as never;
      }
      return { data: { total: 250, diff: [] } } as never;
    });

    const catalog = await fetchSectorCatalog();
    expect(catalog.boards.length).toBe(202); // 1 行业 + 201 概念

    // 验证排在第 201 名的冷门板块依然能被解析并正常跳转
    const coldRes = await resolveBoardByName('冷门稀缺概念', catalog.boards);
    expect(coldRes.status).toBe('exact');
    expect(coldRes.matchedBoard?.code).toBe('BK0999');
    expect(coldRes.matchedBoard?.name).toBe('冷门稀缺概念');

    const code = await resolveBoardCodeByName('冷门稀缺概念', catalog.boards);
    expect(code).toBe('BK0999');
  });

  it('AC002 & ISSUE-001: 两个分页请求在 10 秒超时后迟到 resolve，严防污染缓存且下次必须重新请求', async () => {
    vi.useFakeTimers();

    let industryResolve!: (val: unknown) => void;
    let conceptResolve!: (val: unknown) => void;

    // 行业与概念两个分页请求并发挂起
    mockedEmGet.mockImplementation((url: string) => {
      if (url.includes('t:2')) {
        return new Promise((resolve) => {
          industryResolve = resolve;
        });
      }
      return new Promise((resolve) => {
        conceptResolve = resolve;
      });
    });

    const task = fetchSectorCatalog();
    const rejection = expect(task).rejects.toThrow('全量板块目录拉取超时');

    // 推进 10 秒触发 deadline
    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;

    // 两个旧请求在超时后迟到完整 resolve (模拟底层网络未及时被中断)
    industryResolve({
      data: { total: 1, diff: [{ f12: 'BK_LATE_IND', f14: '迟到行业', f3: 0.5 }] },
    });
    conceptResolve({
      data: { total: 1, diff: [{ f12: 'BK_LATE_CPT', f14: '迟到概念', f3: -0.5 }] },
    });

    // 推进微任务队列，确保旧 callback 全部跑完
    await Promise.resolve();
    await Promise.resolve();

    // 验证：即使旧请求迟到 resolve，缓存绝未被污染，下一次调用必须重新向底层发起真实请求 (ISSUE-001)
    mockedEmGet.mockImplementation(async (url: string) => {
      if (url.includes('t:2')) {
        return {
          data: { total: 1, diff: [{ f12: 'BK0475', f14: '银行', f3: 1.0 }] },
        } as never;
      }
      return {
        data: { total: 1, diff: [{ f12: 'BK0980', f14: '5G概念', f3: 2.0 }] },
      } as never;
    });

    const retryTask = fetchSectorCatalog();
    expect(retryTask).not.toBe(task);

    const retryResult = await retryTask;
    // 数据来自全新重试请求，绝非迟到的 BK_LATE 数据
    expect(retryResult.boards.length).toBe(2);
    expect(retryResult.boards.some((b) => b.code === 'BK0475')).toBe(true);
    expect(retryResult.boards.some((b) => b.code === 'BK_LATE_IND')).toBe(false);
  });
});
