import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequire } from 'node:module';
import { parseAnnouncements, loadAnnouncements } from '../companyAnnouncements.mjs';
const { createAnnouncementsRouter } = createRequire(import.meta.url)('../companyAnnouncementsRouter.js');
const row = (code = '601398', id = 'AN123') => ({ art_code: id, codes: [{ stock_code: code }], title: '工商银行半年度报告', display_time: '2026-08-28 16:50:27:123', notice_date: '2026-08-29 00:00:00', columns: [{ column_name: '半年度报告全文' }] });
const payload = (list = [row()], total = list.length) => ({ success: 1, data: { list, total_hits: total } });
test('只保留本公司真实公告，去重并区分发布时间与公告日期', () => {
  const result = parseAnnouncements(payload([row(), row(), row('600519', 'AN124')]), '601398');
  assert.equal(result.items.length, 1); assert.equal(result.items[0].time, '2026-08-28 16:50'); assert.equal(result.items[0].noticeDate, '2026-08-29');
  assert.equal(result.items[0].url, 'https://data.eastmoney.com/notices/detail/601398/AN123.html'); assert.deepEqual(result.items[0].topics, ['半年度报告全文']);
});
test('真实无公告与无效响应区分，全部错代码／空表但有总数报错', () => {
  assert.deepEqual(parseAnnouncements(payload([]), '601398').items, []);
  for (const data of [{}, payload([row('600519')]), payload([], 1), payload([{ ...row(), display_time: '', notice_date: '' }])]) assert.throws(() => parseAnnouncements(data, '601398'));
});
test('历史公告缺发布时间时保留公告日期，不伪造时分', () => {
  const item = parseAnnouncements(payload([{ ...row(), display_time: '' }]), '601398').items[0];
  assert.equal(item.publishedAt, null); assert.equal(item.time, '2026-08-29'); assert.equal(item.noticeDate, '2026-08-29');
});
test('请求页号与股票隔离，失败和大响应拒绝', async () => {
  let called;
  const result = await loadAnnouncements('601398', 2, async url => { called = url; return new Response(JSON.stringify(payload([row()], 210))); });
  assert.equal(new URL(called).searchParams.get('page_index'), '2'); assert.equal(new URL(called).searchParams.get('stock_list'), '601398'); assert.equal(result.page, 2);
  await assert.rejects(loadAnnouncements('601398', 1, async () => new Response('', { status: 500 })));
  await assert.rejects(loadAnnouncements('601398', 1, async () => new Response(' '.repeat(2_000_001))));
});
test('路由校验、分页缓存及失败重试，不缓存失败', async () => {
  let calls = 0; let clock = 0;
  const app = express(); app.use('/api', createAnnouncementsRouter({ now: () => clock, loader: async (code, page) => { calls++; if (calls === 1) throw new Error('受控失败'); return { code, page }; } }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/announcements/`;
  try {
    assert.equal((await fetch(`${base}bad`)).status, 400); assert.equal((await fetch(`${base}601398?page=101`)).status, 400); assert.equal(calls, 0);
    assert.equal((await fetch(`${base}601398`)).status, 502); assert.equal((await fetch(`${base}601398`)).status, 200); await fetch(`${base}601398`); assert.equal(calls, 2);
    await fetch(`${base}601398?page=2`); await fetch(`${base}600519`); assert.equal(calls, 4);
    clock = 300_001; await fetch(`${base}601398`); assert.equal(calls, 5);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
