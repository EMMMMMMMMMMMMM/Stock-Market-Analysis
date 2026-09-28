// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { emGet } from '../market';
import { fetchSectorBoardQuotes } from '../sectorBoardQuotes';

vi.mock('../market', () => ({ emGet: vi.fn() }));

const mockedEmGet = vi.mocked(emGet);
const row = { f12: 'BK0420', f14: '行业板块', f3: 2.5, f6: 123_000_000 };

beforeEach(() => {
  localStorage.clear();
  mockedEmGet.mockReset();
});

describe('板块榜单真实缓存与请求复用', () => {
  test('并发面板共用一次请求，成功结果记录来源时间', async () => {
    mockedEmGet.mockResolvedValue({ data: { diff: [row] } });
    const first = fetchSectorBoardQuotes('industry');
    const second = fetchSectorBoardQuotes('industry');
    expect(first).toBe(second);
    const result = await first;
    expect(result).toMatchObject({ rows: [row], stale: false });
    expect(mockedEmGet).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem('sr-sector-board-quotes-v1-industry') || 'null').rows).toEqual([row]);
  });

  test('接口失败时只使用 24 小时内带时间戳的真实记录', async () => {
    localStorage.setItem('sr-sector-board-quotes-v1-concept', JSON.stringify({ rows: [row], updatedAt: Date.now() - 60_000 }));
    mockedEmGet.mockRejectedValue(new Error('网络失败'));
    const result = await fetchSectorBoardQuotes('concept');
    expect(result).toMatchObject({ rows: [row], stale: true });
    expect(mockedEmGet).toHaveBeenCalledTimes(1);
  });

  test('没有可用记录时自动重试一次，仍失败则交给页面显示失败态', async () => {
    mockedEmGet.mockRejectedValue(new Error('网络失败'));
    await expect(fetchSectorBoardQuotes('industry')).rejects.toThrow('网络失败');
    expect(mockedEmGet).toHaveBeenCalledTimes(2);
  });

  test('超过 24 小时的记录不作为当前板块数据展示', async () => {
    localStorage.setItem('sr-sector-board-quotes-v1-industry', JSON.stringify({ rows: [row], updatedAt: Date.now() - 25 * 60 * 60 * 1000 }));
    mockedEmGet.mockRejectedValue(new Error('网络失败'));
    await expect(fetchSectorBoardQuotes('industry')).rejects.toThrow('网络失败');
    expect(mockedEmGet).toHaveBeenCalledTimes(2);
  });
});
