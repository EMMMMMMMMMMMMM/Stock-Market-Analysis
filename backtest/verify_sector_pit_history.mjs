import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCniAdjustmentResponse, parseSwsClassificationHtml } from './fetch_sector_pit_history.mjs';

test('国证历史调样缺失文本不能被误判为表格', () => {
  const result = parseCniAdjustmentResponse(Buffer.from('399381的样本历史调样文件不存在！', 'utf8'));
  assert.equal(result.available, false);
  assert.match(result.message, /不存在/);
});

test('国证历史调样 xlsx 以 ZIP 文件头识别', () => {
  const result = parseCniAdjustmentResponse(Uint8Array.from([0x50, 0x4b, 0x03, 0x04]));
  assert.equal(result.available, true);
  assert.equal(result.format, 'xlsx');
});

test('申万当前分类无终止区间时不得标记为 PIT', () => {
  const html = [
    '<table>',
    '<tr><th>行业名称</th><th>股票代码</th><th>股票名称</th><th>开始日期</th><th>结束日期</th></tr>',
    '<tr><td>银行</td><td>000001</td><td>平安银行</td><td>2021/7/30</td><td></td></tr>',
    '<tr><td>电子</td><td>000063</td><td>中兴通讯</td><td>2021/7/30</td><td></td></tr>',
    '</table>',
  ].join('');
  const result = parseSwsClassificationHtml(html, ['000001', '000063']);
  assert.equal(result.poolMatchedCount, 2);
  assert.equal(result.historicalIntervalsPresent, false);
});

test('申万分类存在终止日期或重复代码时才视为历史区间候选', () => {
  const html = [
    '<table>',
    '<tr><th>行业名称</th><th>股票代码</th><th>股票名称</th><th>开始日期</th><th>结束日期</th></tr>',
    '<tr><td>电子</td><td>000063</td><td>中兴通讯</td><td>2010/1/1</td><td>2020/12/31</td></tr>',
    '<tr><td>通信</td><td>000063</td><td>中兴通讯</td><td>2021/1/1</td><td></td></tr>',
    '</table>',
  ].join('');
  const result = parseSwsClassificationHtml(html, ['000063']);
  assert.equal(result.endedRowCount, 1);
  assert.equal(result.duplicateCodeCount, 1);
  assert.equal(result.historicalIntervalsPresent, true);
});
