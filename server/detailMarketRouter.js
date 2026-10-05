const express = require('express');

function createDetailMarketRouter({ quoteLoader, fundLoader, session } = {}) {
  const router = express.Router();
  const fundCache = new Map();
  const sessionPromise = session ? Promise.resolve(session) : import('./sourceSession.mjs').then(m => m.sourceSession);
  const requestSignal = (req, res) => {
    const ctrl = new AbortController();
    req.once('aborted', () => ctrl.abort());
    res.once('close', () => { if (!res.writableEnded) ctrl.abort(); });
    return ctrl.signal;
  };
  router.get('/api/market/sources', async (_req, res) => res.json((await sessionPromise).snapshot()));
  router.get('/api/market/quotes', async (req, res) => {
    const secids = typeof req.query.secids === 'string' ? [...new Set(req.query.secids.split(','))] : [];
    if (!secids.length || secids.length > 60 || secids.some(id => !/^[012]\.\d{6}$/.test(id))) return res.status(400).json({ error: '国内证券列表无效或超限' });
    const state = await sessionPromise;
    const mode = req.query.source ?? 'auto';
    try { state.candidates('quotes', mode); } catch { return res.status(400).json({ error: '报价源无效' }); }
    const signal = requestSignal(req, res);
    try {
      const load = quoteLoader ?? (await import('./domesticQuotes.mjs')).loadDomesticQuotes;
      res.json(await load(secids, undefined, { mode, session: state, signal }));
    } catch { res.json({ status: 'unavailable', error: '报价源暂不可用，请重试' }); }
  });
  router.get('/api/market/fund-flow/:code', async (req, res) => {
    const code = req.params.code;
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: '资金证券代码无效' });
    const state = await sessionPromise;
    const mode = req.query.source ?? 'auto';
    try { state.candidates('funds', mode); } catch { return res.status(400).json({ error: '资金源无效' }); }
    const key = () => `${code}|${mode}|${JSON.stringify(state.snapshot().channels.funds)}`;
    const cached = fundCache.get(key());
    if (cached && Date.now() - cached.time < 30_000) return res.json(cached.data);
    const signal = requestSignal(req, res);
    try {
      const load = fundLoader ?? (await import('./detailFundFlow.mjs')).loadDetailFundFlow;
      const data = await load(code, undefined, { mode, session: state, signal });
      signal.throwIfAborted();
      if (fundCache.size >= 100) fundCache.delete(fundCache.keys().next().value);
      // 阈值前临时备源和并发旧源不覆盖新的自动默认源缓存。
      if (mode !== 'auto' || !data.sourceId || data.sourceId === state.snapshot().channels.funds.active) fundCache.set(key(), { time: Date.now(), data });
      res.json(data);
    } catch { res.json({ status: 'unavailable', error: '资金源暂不可用，请重试' }); }
  });
  return router;
}
module.exports = { createDetailMarketRouter };
