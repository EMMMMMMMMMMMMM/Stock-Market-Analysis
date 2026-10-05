const express = require('express');

/** 短期缓存仅存公开披露名单；失败不缓存，行情不落盘。 */
function createEtfHoldingsRouter(loader) {
  const router = express.Router();
  const cache = new Map();
  router.get('/api/etf/holding-quotes', async (req, res) => {
    const secids = typeof req.query.secids === 'string' ? req.query.secids.split(',') : [];
    if (!secids.length || secids.length > 60 || secids.some(id => !/^\d{1,3}\.\d{5,6}$/.test(id))) return res.status(400).json({ error: '证券列表格式错误或数量超限' });
    try {
      const { loadHoldingQuotes } = await import('./etfHoldings.mjs');
      res.json(await loadHoldingQuotes([...new Set(secids)]));
    } catch (err) { res.status(502).json({ error: err.message }); }
  });
  router.get('/api/etf/:code/holdings', async (req, res) => {
    const code = req.params.code;
    if (!/^(5\d{5}|1[5-8]\d{4})$/.test(code)) return res.status(400).json({ error: '请输入场内基金代码' });
    try {
      const entry = cache.get(code);
      if (entry && entry.expires > Date.now()) return res.json(entry.data);
      const load = loader ?? (await import('./etfHoldings.mjs')).loadEtfHoldings;
      const data = await load(code);
      if (cache.size >= 100) cache.delete(cache.keys().next().value);
      cache.set(code, { data, expires: Date.now() + 5 * 60_000 });
      res.json(data);
    } catch (err) {
      res.status(502).json({ error: `披露持仓获取失败：${err.message}` });
    }
  });
  return router;
}

module.exports = { createEtfHoldingsRouter };
