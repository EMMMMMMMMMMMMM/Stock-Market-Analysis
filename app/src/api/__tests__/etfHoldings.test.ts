import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchHoldingQuotes, fetchEtfHoldings, type EtfHolding } from '../etfHoldings';
const items: EtfHolding[] = ['0.000001', '1.000001', '1.600000'].map(secid => ({ secid, code: secid.split('.')[1], name: secid, route: null, weight: null }));
afterEach(() => vi.unstubAllGlobals());
describe('ETF 名单与证券行情口径', () => {
  it('同码不同市场隔离，缺失涨幅不变成零', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { diff: [{ f13: 0, f12: '000001', f3: 2 }, { f13: 1, f12: '000001', f3: -1 }, { f13: 1, f12: '600000', f3: '-' }] } }))));
    const result = await fetchHoldingQuotes(items, new AbortController().signal);
    expect(result['0.000001'].changePct).toBe(2); expect(result['1.000001'].changePct).toBe(-1); expect(result['1.600000']).toBeUndefined();
  });
  it('名单属于其他基金或有持仓却无截止日期时拒绝展示', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: '159915', items, sourceUrl: 'https://fundf10.eastmoney.com/ccmx_159915.html' }))));
    await expect(fetchEtfHoldings('515050', new AbortController().signal)).rejects.toThrow('不完整');
  });
});
