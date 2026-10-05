import { afterEach, expect, it, vi } from 'vitest';
import { fetchQuotes } from '../market';
import { fetchDetailFundFlow } from '../detailFundFlow';
afterEach(() => vi.unstubAllGlobals());
const fund = { code:'601086', basis:'eastmoney', source:'东方财富', sourceUrl:'https://data.eastmoney.com/zjlx/601086.html', mainLabel:'主力净流入', definition:'原口径', labels:['超大单','大单','中单','小单'], data:[{ date:'2026-09-30', main:4, mainPct:10, smallPct:-5, breakdown:[3,1,-2,-2] }] };
it('报价同码按市场隔离、ETF浮点直取，源缺失不伪造零', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data:{ diff:[{f13:1,f12:'000001',f2:4000,f3:0},{f13:0,f12:'000001',f2:10,f3:1},{f13:1,f12:'515050',f2:1.234,f3:-1,source:'腾讯行情'}] } }))));
  const q = await fetchQuotes(['sh000001','000001','515050']); expect(q.sh000001.price).toBe(4000); expect(q['000001'].price).toBe(10); expect(q['515050'].price).toBe(1.234); expect(q['515050'].source).toBe('腾讯行情'); expect(q['515050'].turnover).toBeNaN(); expect(q['515050'].vel5m).toBeUndefined();
});
it('报价空数据或失败不能保留假价格，传递取消信号', async () => {
  for (const body of [{}, {data:{diff:[]}}, {data:{diff:[{f13:1,f12:'601398',f2:13,f3:0}]}}]) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body)))); await expect(fetchQuotes(['601086'])).rejects.toThrow();
  }
  const ctrl = new AbortController(); ctrl.abort(); vi.stubGlobal('fetch', vi.fn(async (_url, init) => { expect(init.signal.aborted).toBe(true); throw new DOMException('已取消','AbortError'); })); await expect(fetchQuotes(['601086'],ctrl.signal)).rejects.toThrow('已取消');
});
it('东财协议字段保持原口径，新浪备源隔离于卖出协议', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(fund))));
  expect((await fetchDetailFundFlow('601086',new AbortController().signal)).protocolData[0]).toEqual({date:'2026-09-30',main:4,mainPct:10,smallPct:-5,superLarge:3,large:1,mid:-2,small:-2});
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({...fund,basis:'sina',protocolData:[{main:999}]})))); expect((await fetchDetailFundFlow('601086',new AbortController().signal)).protocolData).toEqual([]);
});
it('资金换股／坏字段／空值拒绝，失败允许重新请求', async () => {
  for (const data of [{...fund,code:'601398'},{...fund,data:[]},{...fund,data:[{...fund.data[0],breakdown:[null,1,2,3]}]}]) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(data)))); await expect(fetchDetailFundFlow('601086',new AbortController().signal)).rejects.toThrow();
  }
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response('{}',{status:502})).mockResolvedValueOnce(new Response(JSON.stringify(fund)))); await expect(fetchDetailFundFlow('601086',new AbortController().signal)).rejects.toThrow(); expect((await fetchDetailFundFlow('601086',new AbortController().signal)).data).toHaveLength(1);
});
it('资金取消后不发请求，解析阶段取消也不返回迟到数据', async () => {
  const ctrl = new AbortController(); ctrl.abort(); const request = vi.fn(); vi.stubGlobal('fetch',request);
  await expect(fetchDetailFundFlow('601086',ctrl.signal)).rejects.toHaveProperty('name','AbortError'); expect(request).not.toHaveBeenCalled();
  const late = new AbortController(); vi.stubGlobal('fetch',vi.fn(async () => ({ok:true,json:async () => {late.abort(); return fund;}})));
  await expect(fetchDetailFundFlow('601086',late.signal)).rejects.toHaveProperty('name','AbortError');
});
it('显式选源传参并核对来源，拒绝另一来源的缓存结果', async()=>{
  const requests:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async url=>{requests.push(String(url));return new Response(JSON.stringify({data:{diff:[{f13:1,f12:'515050',f2:1.234,f3:0,sourceId:'eastmoney',source:'东方财富'}]}}));}));
  expect((await fetchQuotes(['515050'],undefined,'eastmoney'))['515050'].price).toBe(1.234);expect(requests[0]).toContain('source=eastmoney');await expect(fetchQuotes(['515050'],undefined,'tencent')).rejects.toThrow();
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({...fund,sourceId:'sina',basis:'sina'}))));expect((await fetchDetailFundFlow('601086',new AbortController().signal,'sina')).protocolData).toEqual([]);await expect(fetchDetailFundFlow('601086',new AbortController().signal,'eastmoney')).rejects.toThrow('来源');
});
