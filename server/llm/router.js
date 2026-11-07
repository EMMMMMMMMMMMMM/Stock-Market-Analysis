const express = require('express');
const { generate, MODEL } = require('./deepseek');
const { allowLocalChat } = require('./localAccess');
const {
  isIsolatedBackendMode, ISOLATED_MAX_BODY_BYTES, verifiedPermit,
  validMessages, validIsolatedPayload, verifyLlmPermit,
} = require('./isolation');

function createLlmRouter(generator = generate) {
  const router = express.Router();
  const isolated = isIsolatedBackendMode();
  const gateToken = process.env.LLM_GATE_TOKEN;
  let permitAvailable = isolated && Boolean(gateToken) && process.env.LLM_GATE_PERMITS === '1';
  const parseIsolated = express.json({
    limit: ISOLATED_MAX_BODY_BYTES,
    inflate: false,
    verify: (req, _res, bytes) => { req.llmRawBody = bytes; },
  });

  router.post('/api/llm', allowLocalChat, ...(isolated ? [parseIsolated] : []), async (req, res) => {
    const { messages, stream = false, timeoutMs = 120000 } = req.body || {};
    let permit;
    if (isolated) {
      const binding = verifyLlmPermit(gateToken, req.headers, req.llmRawBody);
      if (!permitAvailable || !binding) return res.status(403).json({ error: '隔离后端拒绝未获场景6许可的请求' });
      if (!validIsolatedPayload(req.body)) return res.status(400).json({ error: '隔离生成请求格式错误或超过输入上限' });
      if (res.destroyed) return;
      // 校验后同步消费，生成失败或客户端取消都不会恢复。
      permitAvailable = false;
      permit = { ...binding, [verifiedPermit]: true };
    } else if (!validMessages(messages, 100, 100000)) {
      return res.status(400).json({ error: 'messages格式错误' });
    }

    const ctrl = new AbortController();
    const duration = Number.isFinite(timeoutMs) ? Math.max(1000, Math.min(timeoutMs, 180000)) : 120000;
    const timer = setTimeout(() => ctrl.abort(), duration);
    const close = () => { if (!res.writableEnded) ctrl.abort(); };
    res.on('close', close);
    const send = (event, value) => {
      if (ctrl.signal.aborted || res.destroyed) throw new Error('请求已取消');
      if (!res.headersSent) {
        res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
      }
      return res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
    };
    try {
      const result = await generator({
        messages,
        signal: ctrl.signal,
        onDelta: stream ? content => send('delta', { content }) : undefined,
        isolatedPermit: permit,
      });
      if (stream) {
        if (ctrl.signal.aborted || res.destroyed) throw new Error('请求已取消');
        if (!result || result.model !== MODEL) throw new Error('DeepSeek返回模型不匹配');
        const donePayload = permit
          ? { model: result.model, requestId: permit.requestId, payloadDigest: permit.payloadDigest }
          : { model: result.model };
        send('done', donePayload);
        res.end();
      } else {
        res.json(result);
      }
    } catch (error) {
      // 不返回供应商正文、原生凭据错误或任何敏感输入。
      const message = ctrl.signal.aborted ? '生成超时或请求已取消，请重试' : /钥匙串/.test(error.message) ? 'DeepSeek系统钥匙串凭据不可用' : /high能力/.test(error.message) ? '账户模型不支持deepseek-flash high' : 'DeepSeek生成失败或回答不完整，请重试';
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) { res.write(`event: error\ndata: ${JSON.stringify({ error: message })}\n\n`); res.end(); }
        else res.status(/钥匙串/.test(message) ? 503 : 502).json({ error: message });
      }
    } finally { clearTimeout(timer); res.off('close', close); }
  });
  return router;
}

module.exports = { createLlmRouter };
