const express = require('express');

/** 缓存仅驻内存，按证券及页号隔离，失败不缓存。 */
function createAnnouncementsRouter({ loader, now = Date.now } = {}) {
  const router = express.Router();
  const cache = new Map();
  router.get('/announcements/:code', async (req, res) => {
    const code = req.params.code;
    const page = Number(req.query.page ?? 1);
    if (!/^\d{6}$/.test(code) || !Number.isInteger(page) || page < 1 || page > 100) return res.status(400).json({ error: '证券代码或页号无效' });
    const key = `${code}:${page}`;
    try {
      const cached = cache.get(key);
      if (cached && now() - cached.time < 300_000) return res.json(cached.data);
      const load = loader ?? (await import('./companyAnnouncements.mjs')).loadAnnouncements;
      const data = await load(code, page);
      cache.delete(key);
      if (cache.size >= 200) cache.delete(cache.keys().next().value);
      cache.set(key, { data, time: now() });
      res.json(data);
    } catch {
      res.status(502).json({ error: '公司公告源暂不可用，请重试' });
    }
  });
  return router;
}
module.exports = { createAnnouncementsRouter };
