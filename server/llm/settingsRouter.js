const express = require('express');
const storage = require('./credentials');
const { testConnection } = require('./deepseek');
const { encryptBackup, decryptBackup } = require('./backup');

const { isIsolatedBackendMode, isModelSettingsPath } = require('./isolation');

/** 隔离模式在进入本地校验与凭据层之前整体拒绝 /api/model-settings 路径族 (R811C1) */
function rejectIsolatedModelSettings(req, res, next) {
  if (
    isIsolatedBackendMode() &&
    (isModelSettingsPath(req.originalUrl) || isModelSettingsPath(req.url) || isModelSettingsPath(req.baseUrl))
  ) {
    return res.status(403).json({ error: '测试隔离后端禁止访问模型设置接口' });
  }
  next();
}

function localOnly(req, res, next) {
  const remote = req.socket.remoteAddress;
  const loopbacks = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
  const forwarded = req.headers['x-stockradar-client-address'];
  const local = loopbacks.includes(remote) && (!forwarded || loopbacks.includes(forwarded));
  const origins = (process.env.MODEL_SETTINGS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:3210,http://127.0.0.1:3210').split(',');
  let host, origin = req.headers.origin;
  if (!origin && req.method === 'GET' && req.headers['sec-fetch-site'] === 'same-origin') {
    try { origin = new URL(req.headers.referer).origin; } catch {}
  }
  try { host = new URL(`http://${req.headers.host}`).hostname; } catch {}
  if (!local || !['localhost', '127.0.0.1', '[::1]'].includes(host) || !origins.includes(origin) || req.headers['x-stockradar-local'] !== 'model-settings') {
    return res.status(403).json({ error: '模型配置仅允许本机受信页面操作' });
  }
  next();
}

function createSettingsRouter(store = storage, connect = testConnection) {
  const router = express.Router();
  router.use(rejectIsolatedModelSettings);
  router.use('/api/model-settings', localOnly, express.json({ limit: '16kb' }));
  router.get('/api/model-settings', async (_req, res) => {
    try { res.json({ ...await store.credentialStatus(), model: 'deepseek-flash', effort: 'high' }); }
    catch { res.status(500).json({ error: '无法读取安全存储状态' }); }
  });
  router.put('/api/model-settings', async (req, res) => {
    try { store.validateKey(req.body?.apiKey); await store.saveApiKey(req.body.apiKey); res.json({ ok: true }); }
    catch { res.status(400).json({ error: '密钥格式不正确或安全存储失败，请检查系统钥匙串' }); }
  });
  router.post('/api/model-settings/test', async (_req, res) => {
    try { res.json({ ok: true, ...await connect() }); }
    catch { res.status(502).json({ error: '连接或模型能力核验失败，请检查密钥与网络' }); }
  });
  router.post('/api/model-settings/export', async (req, res) => {
    try { const secret = await store.readApiKey(); res.json(await encryptBackup(secret, req.body?.password)); }
    catch { res.status(400).json({ error: '无法导出，请检查钥匙串和备份口令（至少12字符）' }); }
  });
  router.post('/api/model-settings/import', async (req, res) => {
    try {
      const secret = await decryptBackup(req.body?.bundle, req.body?.password);
      store.validateKey(secret); await store.saveApiKey(secret); res.json({ ok: true });
    } catch { res.status(400).json({ error: '导入失败：口令、备份完整性或安全存储异常，未接受此备份' }); }
  });
  return router;
}

module.exports = {
  createSettingsRouter,
  localOnly,
  isIsolatedBackendMode,
  isModelSettingsPath,
  rejectIsolatedModelSettings,
};
