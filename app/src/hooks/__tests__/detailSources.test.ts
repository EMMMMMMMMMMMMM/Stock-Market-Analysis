// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStockQuote } from '../useStockQuote';
import { useDetailFundFlow } from '../useDetailFundFlow';
import { useDetailSources } from '../useDetailSources';
import { fetchQuotes } from '../../api/market';
import { fetchDetailFundFlow, type DetailFundFlow } from '../../api/detailFundFlow';
vi.mock('../../api/market',()=>({fetchQuotes:vi.fn(),isMarketOpen:()=>false}));
vi.mock('../../api/detailFundFlow',()=>({fetchDetailFundFlow:vi.fn()}));
const quote={name:'测试',price:13.33,changePct:1,volumeRatio:1,turnover:1};
const fund={code:'601086',basis:'sina',source:'新浪',data:[],protocolData:[]} as unknown as DetailFundFlow;
beforeEach(()=>vi.resetAllMocks());afterEach(cleanup);
it('切报价源首帧撤旧，取消迟到源，指定源失败及重试恢复',async()=>{
  let done!:(q:Record<string,typeof quote>)=>void;
  vi.mocked(fetchQuotes).mockResolvedValueOnce({'601086':quote}).mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;})).mockResolvedValueOnce({'601086':{...quote,price:14}}).mockRejectedValueOnce(Error('失败')).mockResolvedValueOnce({'601086':quote});
  const{result,rerender}=renderHook(({source,reload})=>useStockQuote('601086',true,source,reload),{initialProps:{source:'auto' as 'auto'|'eastmoney'|'tencent',reload:0}});
  await waitFor(()=>expect(result.current.state).toBe('ok'));rerender({source:'eastmoney',reload:0});expect(result.current.quote).toBeNull();
  rerender({source:'tencent',reload:0});await waitFor(()=>expect(result.current.quote?.price).toBe(14));await act(async()=>done({'601086':{...quote,price:999}}));expect(result.current.quote?.price).toBe(14);
  rerender({source:'eastmoney',reload:1});await waitFor(()=>expect(result.current.state).toBe('fail'));expect(result.current.quote).toBeNull();rerender({source:'eastmoney',reload:2});await waitFor(()=>expect(result.current.state).toBe('ok'));
  expect(vi.mocked(fetchQuotes).mock.calls.at(-1)?.[2]).toBe('eastmoney');
});
it('资金切源与换股不串数据，取消解析迟到结果，失败重试恢复',async()=>{
  let done!:(data:DetailFundFlow)=>void;
  vi.mocked(fetchDetailFundFlow).mockResolvedValueOnce(fund).mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;})).mockResolvedValueOnce({...fund,code:'601398'}).mockRejectedValueOnce(Error('失败')).mockResolvedValueOnce(fund);
  const{result,rerender}=renderHook(({code,source,reload})=>useDetailFundFlow(code,true,source,reload),{initialProps:{code:'601086',source:'auto' as 'auto'|'sina',reload:0}});
  await waitFor(()=>expect(result.current.data?.code).toBe('601086'));rerender({code:'601086',source:'sina',reload:0});expect(result.current.data).toBeNull();
  rerender({code:'601398',source:'sina',reload:0});await waitFor(()=>expect(result.current.data?.code).toBe('601398'));await act(async()=>done(fund));expect(result.current.data?.code).toBe('601398');
  rerender({code:'601086',source:'sina',reload:1});await waitFor(()=>expect(result.current.state).toBe('fail'));rerender({code:'601086',source:'sina',reload:2});await waitFor(()=>expect(result.current.state).toBe('ok'));
});
it('页面默认自动，ETF不沿用个股新浪选项',()=>{
  const{result,rerender}=renderHook(({can})=>useDetailSources(can),{initialProps:{can:true}});expect(result.current.quoteSource).toBe('auto');expect(result.current.fundSource).toBe('auto');act(()=>result.current.setFundSource('sina'));expect(result.current.fundSource).toBe('sina');rerender({can:false});expect(result.current.fundSource).toBe('auto');
});
it('全球与国内报价都拒绝非法现价或涨幅，保留原详情有限数值保护',async()=>{
  vi.mocked(fetchQuotes).mockResolvedValueOnce({'100.X':{...quote,price:Infinity}}).mockResolvedValueOnce({'601086':{...quote,changePct:NaN}});
  const{result,rerender}=renderHook(({code})=>useStockQuote(code,true,'auto',0),{initialProps:{code:'100.X'}});
  await waitFor(()=>expect(result.current.state).toBe('fail'));expect(result.current.quote).toBeNull();rerender({code:'601086'});await waitFor(()=>expect(result.current.state).toBe('fail'));expect(result.current.quote).toBeNull();
});
it('资金快速切回原源及同码切为不支持品种，不恢复旧缓存',async()=>{
  let done!:(data:DetailFundFlow)=>void;
  vi.mocked(fetchDetailFundFlow).mockResolvedValueOnce(fund).mockImplementationOnce(()=>new Promise(resolve=>{done=resolve;})).mockImplementation(()=>new Promise(()=>{}));
  const{result,rerender}=renderHook(({source,valid})=>useDetailFundFlow('601086',valid,source,0),{initialProps:{source:'auto' as 'auto'|'sina',valid:true}});
  await waitFor(()=>expect(result.current.state).toBe('ok'));rerender({source:'sina',valid:true});rerender({source:'auto',valid:true});expect(result.current.data).toBeNull();expect(result.current.state).toBe('loading');await act(async()=>done(fund));expect(result.current.data).toBeNull();
  rerender({source:'auto',valid:false});expect(result.current.data).toBeNull();expect(result.current.state).toBe('fail');rerender({source:'auto',valid:true});expect(result.current.data).toBeNull();
});
