import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchFundFlow, fetchStockNews } from '../market';
afterEach(() => vi.unstubAllGlobals());
describe('详情数据请求取消与降级', () => {
  it('资金历史源为空时保留备源实际一天，单位仍为万元', async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: { klines: [] } }))).mockResolvedValueOnce(new Response(JSON.stringify({ data: { klines: ['2026-09-30,100000,0,0,40000,60000,2,0'] } })));
    vi.stubGlobal('fetch', request);
    const result = await fetchFundFlow('601398', 20, new AbortController().signal);
    expect(result.data).toHaveLength(1); expect(result.data[0].main).toBe(10); expect(result.data[0].mainPct).toBe(2);
  });
  it('取消资金或新闻请求后不继续发起备源请求', async () => {
    for (const load of [fetchFundFlow, fetchStockNews]) {
      const ctrl = new AbortController();
      const request = vi.fn().mockImplementation(async () => { ctrl.abort(); throw new Error('已取消'); });
      vi.stubGlobal('fetch', request);
      await expect(load('601398', 20, ctrl.signal)).rejects.toThrow('已取消'); expect(request).toHaveBeenCalledTimes(1);
    }
  });
  it('新闻备源保留完整年份和原文来源', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('主源失败')).mockResolvedValueOnce(new Response(JSON.stringify({ data: { list: [{ Art_Code: 'a', Art_ShowTime: '2025-12-30 14:35:00', Art_Title: '拟回购股份', Art_OriginUrl: 'https://stock.eastmoney.com/a/1.html' }] } }))));
    const result = await fetchStockNews('601398'); expect(result[0].time).toBe('2025-12-30 14:35'); expect(result[0].url).toBe('https://stock.eastmoney.com/a/1.html');
  });
});
