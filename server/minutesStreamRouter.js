const express = require('express');

function createMinutesStreamRouter(fetchers) {
  const router = express.Router();
  const cache = new Map();
  router.get('/api/market/minutes-stream', async (req, res) => {
    const code = String(req.query.code || '');
    const date = String(req.query.date || '');
    const base = { ok: false, code, date, source: null, granularity: null, cacheHit: false, prevClose: null, items: [], retryable: false };
    const fail = (reason, retryable = false) => res.json({ ...base, reason, retryable });
    if (!/^(?:(?:sh|sz|bj))?\d{6}$/i.test(code)) return fail('仅支持 A 股个股及场内基金代码');
    const bare = code.replace(/^(sh|sz|bj)/i, '');
    if (!/^(?:[02345689]|1[568]|92)\d{4,5}$/.test(bare) || /^399\d{3}$/.test(bare) || /^sh000001$/i.test(code)) return fail('代码无法映射为个股或场内基金');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail('日期格式须为 YYYY-MM-DD');
    const now = new Date();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const day = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date || date > today || [0, 6].includes(day.getUTCDay())) return fail('日期不是可查询交易日');
    const key = `${code.toLowerCase()}|${date}`;
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return res.json({ ...hit.body, cacheHit: true });
    try {
      let items;
      let prevClose;
      let source;
      let granularity;
      if (date === today) {
        const result = await fetchers.fetchMinute(code);
        prevClose = result.prevClose;
        items = result.items;
        source = '腾讯'; granularity = '1分钟';
      } else {
        const days = await fetchers.klt5ToDayItems(bare, await fetchers.fetchMinuteKLine(code));
        const result = days.get(date);
        items = result?.items;
        const dates = [...days.keys()];
        const previous = days.get(dates[dates.indexOf(date) - 1]);
        prevClose = previous?.close ?? null;
        source = '东方财富'; granularity = '5分钟';
      }
      if (!Array.isArray(items) || items.length === 0 || !prevClose || prevClose <= 0) return fail('该日分钟数据或前收盘价不可得', true);
      const normalized = items.filter((p) => p.time <= '15:00' && Number.isFinite(p.price) && p.price > 0)
        .map((p) => ({ ...p, prevClose }));
      if (!normalized.length) return fail('该日没有有效分钟数据', true);
      const body = { ...base, ok: true, source, granularity, prevClose: normalized[0].prevClose, items: normalized, reason: null };
      cache.set(key, { until: Date.now() + 300000, body });
      if (cache.size > 50) cache.delete(cache.keys().next().value);
      return res.json(body);
    } catch {
      return fail('第三方分钟接口暂不可用', true);
    }
  });
  return router;
}

module.exports = { createMinutesStreamRouter };
