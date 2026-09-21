import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMinutesStreamRouter } = require('../minutesStreamRouter.js');

test('分钟流路由校验、历史粒度和内存命中', async () => {
  let calls = 0;
  const app = express();
  app.use(createMinutesStreamRouter({
    fetchMinute: async () => ({ prevClose: 10, items: [{ time: '15:00', price: 11, avg: 10.5, volume: 3 }] }),
    fetchMinuteKLine: async () => { calls++; return []; },
    klt5ToDayItems: () => new Map([
      ['2026-09-17', { close: 10, items: [{ time: '15:00', price: 10, avg: 10, volume: 2 }] }],
      ['2026-09-18', { close: 11, items: [{ time: '09:35', price: 11, avg: 11, volume: 3 }, { time: '15:06', price: 12, avg: 12, volume: 1 }] }],
    ]),
  }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/market/minutes-stream`;
    const bad = await (await fetch(`${base}?code=sh000001&date=2026-09-18`)).json();
    assert.equal(bad.ok, false);
    const first = await (await fetch(`${base}?code=600519&date=2026-09-18`)).json();
    assert.equal(first.ok, true);
    assert.equal(first.granularity, '5分钟');
    assert.equal(first.prevClose, 10);
    assert.equal(first.items.length, 1);
    const second = await (await fetch(`${base}?code=600519&date=2026-09-18`)).json();
    assert.equal(second.cacheHit, true);
    assert.equal(calls, 1);
  } finally { server.close(); }
});
