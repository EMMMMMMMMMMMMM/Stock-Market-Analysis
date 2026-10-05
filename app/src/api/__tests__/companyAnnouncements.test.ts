import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAnnouncements } from '../companyAnnouncements';
afterEach(() => vi.unstubAllGlobals());
const page = { code: '601398', page: 1, pageSize: 100, total: 0, items: [], source: '', fetchedAt: '' };
describe('公告响应校验', () => {
  it('合法空列表保留为空，不制造公告', async () => { vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(page)))); expect((await fetchAnnouncements('601398', 1, new AbortController().signal)).items).toEqual([]); });
  it('错误代码、页号和伪原文链接均拒绝', async () => {
    for (const data of [{ ...page, code: '600519' }, { ...page, page: 2 }, { ...page, items: [{ id: 'AN1', title: '报告', time: '2026-09-30', topics: [], url: 'https://example.com/' }] }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(data)))); await expect(fetchAnnouncements('601398', 1, new AbortController().signal)).rejects.toThrow();
    }
  });
});
