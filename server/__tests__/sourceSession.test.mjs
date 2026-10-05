import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequire } from 'node:module';
import { createSourceSession } from '../sourceSession.mjs';
import { loadDomesticQuotes } from '../domesticQuotes.mjs';
import { loadDetailFundFlow } from '../detailFundFlow.mjs';
const { createDetailMarketRouter } = createRequire(import.meta.url)('../detailMarketRouter.js');
const fail = async () => { throw new Error('受控网络失败'); };
const provider = (session, channel, id) => session.snapshot().channels[channel].providers.find(p => p.id === id);
test('第1／2次可临时备源，第3次隔离并记为自动默认，第4次跳过坏接口，重启重置', async () => {
  const session = createSourceSession(); let tencent = 0;
  const request = async url => {
    if (url.includes('qt.gtimg')) { tencent++; throw Error('失败'); }
    return new Response(JSON.stringify({data:{diff:[{f13:1,f12:'515050',f2:1.234,f3:0}]}}));
  };
  for (let i = 1; i <= 4; i++) {
    const result = await loadDomesticQuotes(['1.515050'],request,{session});
    assert.equal(result.data.diff[0].f2,1.234); assert.equal(result.data.diff[0].sourceId,'eastmoney');
    assert.equal(session.snapshot().channels.quotes.active, i < 3 ? 'tencent' : 'eastmoney');
    assert.equal(provider(session,'quotes','tencent').isolated,i >= 3);
  }
  assert.equal(tencent,3); assert.equal(provider(createSourceSession(),'quotes','tencent').failures,0);
});
test('成功清零，报价与资金同名接口独立，手动成功解除隔离且不强迫自动回切', async () => {
  const session = createSourceSession();
  await assert.rejects(session.attempt('quotes','tencent',fail)); await session.attempt('quotes','tencent',async()=>1);
  assert.equal(provider(session,'quotes','tencent').failures,0);
  for (let i=0;i<3;i++) await assert.rejects(session.attempt('quotes','tencent',fail));
  await session.attempt('quotes','eastmoney',async()=>1);
  assert.deepEqual(session.candidates('quotes'),['eastmoney','eastmoney-delay']);
  assert.equal(provider(session,'funds','eastmoney').failures,0);
  await session.attempt('quotes','tencent',async()=>1,'tencent');
  assert.equal(provider(session,'quotes','tencent').isolated,false); assert.equal(session.snapshot().channels.quotes.active,'eastmoney');
});
test('手动请求不静默换源，资金选源整段归一，ETF不调用新浪', async () => {
  const session = createSourceSession(); const urls=[];
  await assert.rejects(loadDomesticQuotes(['1.515050'],async url=>{urls.push(url);throw Error('失败');},{mode:'eastmoney',session}));
  assert.equal(urls.length,1); assert(urls[0].startsWith('https://push2.eastmoney.com/'));
  const funds=await loadDetailFundFlow('601086',async url=>{urls.push(url);return new Response(JSON.stringify([{opendate:'2026-09-30',r0_net:'60000',r1_net:'-20000',r2_net:'10000',r3_net:'-50000'}]));},{mode:'sina',session});
  assert.equal(funds.basis,'sina'); assert.equal(funds.data[0].main,4); assert.equal(funds.data[0].mainPct,null);
  const count=urls.length; await assert.rejects(loadDetailFundFlow('515050',async url=>{urls.push(url);return new Response('{}');},{mode:'sina',session})); assert.equal(urls.length,count);
});
test('取消与不支持不计故障，限时超时计故障，客户端取消不触发后续备源', async () => {
  const session=createSourceSession();
  for (const error of [new DOMException('取消','AbortError'),Object.assign(Error('不支持'),{code:'UNSUPPORTED_SOURCE'})]) await assert.rejects(session.attempt('quotes','tencent',async()=>{throw error;}));
  assert.equal(provider(session,'quotes','tencent').failures,0);
  await assert.rejects(session.attempt('quotes','tencent',async()=>{throw new DOMException('超时','TimeoutError');})); assert.equal(provider(session,'quotes','tencent').failures,1);
  const ctrl=new AbortController();let calls=0;
  await assert.rejects(loadDomesticQuotes(['1.601086'],async()=>{calls++;ctrl.abort();throw new DOMException('取消','AbortError');},{signal:ctrl.signal,session})); assert.equal(calls,1); assert.equal(provider(session,'quotes','tencent').failures,1);
});
test('隔离前在途成功不复活故障源，不覆盖新自动默认', async () => {
  const session=createSourceSession();let done;const pending=session.attempt('quotes','tencent',()=>new Promise(resolve=>{done=resolve;}));
  for(let i=0;i<3;i++)await assert.rejects(session.attempt('quotes','tencent',fail));
  await session.attempt('quotes','eastmoney',async()=>1);done(1);await pending;
  assert.equal(provider(session,'quotes','tencent').isolated,true);assert.equal(session.snapshot().channels.quotes.active,'eastmoney');
});
test('状态接口、模式校验、资金缓存按选源与资金健康隔离，报价故障不误清资金缓存', async()=>{
  const session=createSourceSession();let calls=0;
  const app=express();app.use(createDetailMarketRouter({session,fundLoader:async(code,_request,{mode})=>{calls++;return{code,sourceId:mode};}}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const base=`http://127.0.0.1:${server.address().port}/api/market`;
  try{
    assert.equal((await(await fetch(base+'/sources')).json()).threshold,3);
    assert.equal((await fetch(base+'/quotes?secids=1.601086&source=sina')).status,400);
    assert.equal((await fetch(base+'/fund-flow/601086?source=tencent')).status,400);
    const load=source=>fetch(base+'/fund-flow/601086?source='+source);
    await load('sina');await load('sina');assert.equal(calls,1);await load('eastmoney-history');assert.equal(calls,2);
    await assert.rejects(session.attempt('quotes','tencent',fail));await load('sina');assert.equal(calls,2);
    await assert.rejects(session.attempt('funds','sina',fail));await load('sina');assert.equal(calls,3);
  }finally{await new Promise(resolve=>server.close(resolve));}
});
