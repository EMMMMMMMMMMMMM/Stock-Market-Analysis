import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createRequire } from 'node:module';
import { loadEtfHoldings, loadHoldingQuotes, parseEtfHoldings } from '../etfHoldings.mjs';
const { createEtfHoldingsRouter } = createRequire(import.meta.url)('../etfHoldingsRouter.js');

const section = (date, code = '300502', weight = '9.91%') => `<h4>2026年2季度股票投资明细 截止至：${date}</h4><table><thead><tr><th>序号</th><th>股票代码</th><th>股票名称</th><th>占净值<br />比例</th></tr></thead><tbody><tr><td>1</td><td><a href='//quote.eastmoney.com/unify/r/0.${code}'>${code}</a></td><td>新易盛</td><td>${weight}</td></tr></tbody></table>`;
const body = html => `var apidata={ content:${JSON.stringify(html)}, arryear:[2026] };`;
test('最新日期优先且不执行响应脚本', () => {
  const data = parseEtfHoldings(body(section('2026-03-31') + section('2026-06-30')) + ';throw new Error("不执行")', '515050');
  assert.equal(data.asOf, '2026-06-30'); assert.equal(data.items.length, 1);
  assert.equal(data.items[0].weight, 9.91); assert.equal(data.items[0].secid, '0.300502');
});
test('权重缺失不补零，真实空表与结构损坏分开', () => {
  assert.equal(parseEtfHoldings(body(section('2026-06-30', '300502', '--')), '515050').items[0].weight, null);
  assert.deepEqual(parseEtfHoldings(body(''), '511010').items, []);
  assert.throws(() => parseEtfHoldings('var apidata={ content:"<p>未知</p>" };', '515050'), /未识别/);
  assert.throws(() => parseEtfHoldings(body(section('2026-06-30').replace('0.300502', '0.300308')), '515050'), /禁止静默省略/);
});
test('上游非200及超限不得缓存为正常数据', async () => {
  await assert.rejects(loadEtfHoldings('515050', async () => new Response('', { status: 503 })), /503/);
  await assert.rejects(loadEtfHoldings('515050', async () => new Response('x'.repeat(2_000_001))), /大小限制/);
});
test('真实HTTP路由拒绝非法代码，失败可重试，成功复用名单缓存', async () => {
  let calls = 0;
  const app = express(); app.use(createEtfHoldingsRouter(async code => { calls++; if (calls === 1) throw Error('暂时失败'); return { code, items: [] }; }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${url}/api/etf/601398/holdings`)).status, 400);
    assert.equal((await fetch(`${url}/api/etf/holding-quotes?secids=https://example.com`)).status, 400);
    assert.equal((await fetch(`${url}/api/etf/515050/holdings`)).status, 502);
    assert.equal((await fetch(`${url}/api/etf/515050/holdings`)).status, 200);
    assert.equal((await fetch(`${url}/api/etf/515050/holdings`)).status, 200); assert.equal(calls, 2);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('行情双源回退并剔除非请求证券', async () => {
  let calls = 0;
  const result = await loadHoldingQuotes(['0.300502'], async () => { calls++; return calls === 1 ? new Response('', { status: 503 }) : new Response(JSON.stringify({ data: { diff: [{ f13: 0, f12: '300502', f3: 2 }, { f13: 1, f12: '600000', f3: 99 }] } })); });
  assert.equal(calls, 2); assert.equal(result.data.diff.length, 1); assert.equal(result.data.diff[0].f3, 2);
});
test('东财不可用时腾讯兜底，缺失涨幅证券不补零', async () => {
  const fields = Array(40).fill(''); fields[1] = 'A'; fields[2] = '300502'; fields[3] = '100'; fields[30] = '20260930150000'; fields[32] = '-1.20';
  let calls = 0;
  const result = await loadHoldingQuotes(['0.300502', '1.600000'], async () => { calls++; if (calls <= 2) throw Error('东财连接中断'); return new Response(`v_sz300502="${fields.join('~')}";`); });
  assert.equal(result.source, '腾讯行情'); assert.equal(result.data.diff.length, 1); assert.equal(result.data.diff[0].f3, -1.2); assert.equal(result.data.diff[0].f124, Date.parse('2026-09-30T15:00:00+08:00') / 1000);
});
