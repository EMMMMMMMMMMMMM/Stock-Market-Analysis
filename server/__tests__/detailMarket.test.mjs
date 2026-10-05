import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequire } from 'node:module';
import { parseTencentQuotes, loadDomesticQuotes } from '../domesticQuotes.mjs';
import { parseEastmoneyFunds, parseSinaFunds, loadDetailFundFlow } from '../detailFundFlow.mjs';
const { createDetailMarketRouter } = createRequire(import.meta.url)('../detailMarketRouter.js');
const quote = (symbol, price = '1.234') => {
  const f = Array(60).fill(''); f[1] = 'A'; f[2] = symbol.slice(2); f[3] = price; f[32] = '0'; f[30] = '20260930161458'; f[37] = '123.45'; f[38] = '-';
  return `v_${symbol}="${f.join('~')}";`;
};
const sina = { opendate: '2026-09-30', r0_net: '60000', r1_net: '-20000', r2_net: '10000', r3_net: '-50000', r0: '100000', r1: '100000', r2: '100000', r3: '100000' };
test('报价证券隔离、ETF三位精度、时间与万元成交额，不伪造缺项', () => {
  const rows = parseTencentQuotes(quote('sh515050') + quote('sh000001', '4000') + quote('sz000001', '10') + quote('sh601086', '-'), ['1.515050','1.000001','0.000001','1.601086']);
  assert.equal(rows.length, 3); assert.equal(rows[0].f2, 1.234); assert.equal(rows[0].f6, 1234500); assert.equal(rows[0].f8, null);
  assert.equal(new Date(rows[0].f124 * 1000).toISOString(), '2026-09-30T08:14:58.000Z');
  assert.deepEqual(rows.slice(1).map(r => [r.f13, r.f2]), [[1,4000],[0,10]]);
  assert.equal(parseTencentQuotes(quote('sh601398'), ['1.601086']).length, 0);
});
test('腾讯缺失证券只向东财补齐，整体失败抛错', async () => {
  const urls = [];
  const result = await loadDomesticQuotes(['1.601086','1.515050'], async url => { urls.push(url); return urls.length === 1 ? new Response(quote('sh601086')) : new Response(JSON.stringify({ data: { diff: [{ f13: 1, f12: '515050', f2: 1.234, f3: -1 }] } })); });
  assert.equal(result.data.diff.length, 2); assert.equal(new URL(urls[1]).searchParams.get('secids'), '1.515050'); assert.equal(new URL(urls[1]).searchParams.get('fltt'), '2');
  await assert.rejects(loadDomesticQuotes(['1.601086'], async () => new Response('{}', { status: 502 })));
});
test('东财保持协议原万元整数及分档占比，新浪分档与单位明确', () => {
  const east = parseEastmoneyFunds({ data: { klines: ['2026-09-30,40000,-20000,-20000,10000,30000,10,-5'] } }, '601086');
  assert.deepEqual(east.data[0], { date:'2026-09-30', main:4, breakdown:[3,1,-2,-2], mainPct:10, smallPct:-5 });
  const result = parseSinaFunds([sina, {...sina, opendate:'', r0_net:''}], '601086');
  assert.equal(result.data.length, 1); assert.equal(result.data[0].main, 4); assert.deepEqual(result.data[0].breakdown, [6,-2,1,-5]); assert.equal(result.data[0].mainPct, 10);
  assert.equal(result.labels[2], '小单（新浪）'); assert.equal(result.labels[3], '散单（新浪）');
  assert.throws(() => parseSinaFunds([{ ...sina, r0_net: '-' }], '601086'));
});
test('资金整段换源，不混口径；ETF不套用个股备源', async () => {
  const urls = [];
  const result = await loadDetailFundFlow('601086', async url => { urls.push(url); return new Response(JSON.stringify(url.includes('sina') ? [sina] : {})); });
  assert.equal(result.basis, 'sina'); assert.equal(urls.length, 4); assert(urls.at(-1).includes('MoneyFlow.ssl_qsfx_lscjfb')); assert.equal(new URL(urls.at(-1)).searchParams.get('daima'), 'sh601086');
  const etfUrls = [];
  await assert.rejects(loadDetailFundFlow('515050', async url => { etfUrls.push(url); return new Response('{}'); })); assert.equal(etfUrls.length, 3);
});
test('路由失败可重试，缓存按股票隔离，报价校验上限', async () => {
  let calls = 0;
  const app = express(); app.use(createDetailMarketRouter({ fundLoader: async code => { if (++calls === 1) throw Error('失败'); return {code}; }, quoteLoader: async secids => ({secids}) }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/market`;
  try {
    assert.equal((await fetch(base+'/quotes?secids=x')).status, 400); assert.equal((await fetch(base+'/quotes?secids='+Array(61).fill('1.601086').map((_,i)=>'1.'+String(600000+i)).join(','))).status, 400);
    assert.equal((await fetch(base+'/fund-flow/bad')).status, 400); assert.equal((await (await fetch(base+'/fund-flow/601086')).json()).status, 'unavailable');
    assert.equal((await fetch(base+'/fund-flow/601086')).status, 200); await fetch(base+'/fund-flow/601086'); await fetch(base+'/fund-flow/601398'); assert.equal(calls, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
