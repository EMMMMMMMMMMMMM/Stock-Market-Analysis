import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const { createLlmRouter } = require('../llm/router');
const { buildLlmPermitHeaders, isIsolatedBackendMode } = require('../llm/isolation');
async function withServer(generator, action) {
  const app = express();
  if (!isIsolatedBackendMode()) app.use(express.json());
  app.use(createLlmRouter(generator));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.on('listening', resolve));
  try { await action(`http://127.0.0.1:${server.address().port}/api/llm`); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
const post = (url, body, extraHeaders = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) });
const messages = [{ role: 'user', content: '测试' }];
test('非流式旧契约与流式增量均可用', async () => {
  await withServer(async ({ onDelta }) => { await onDelta?.('回答'); return { content: '回答', model: 'deepseek-flash' }; }, async url => {
    assert.equal((await (await post(url, { messages })).json()).content, '回答');
    const response = await post(url, { messages, stream: true });
    const text = await response.text(); assert.match(text, /event: delta/); assert.match(text, /event: done/);
  });
});
test('无效入参不调用上游', async () => {
  await withServer(() => { throw new Error('不得执行'); }, async url => assert.equal((await post(url, { messages: [] })).status, 400));
});
test('部分回答后错误明确失败且不输出供应商敏感文本', async () => {
  await withServer(async ({ onDelta }) => { await onDelta('部分回答'); throw new Error('敏感供应商原文'); }, async url => {
    const text = await (await post(url, { messages, stream: true })).text();
    assert.match(text, /event: error/); assert.doesNotMatch(text, /event: done|敏感供应商原文/);
  });
});
test('浏览器关闭连接时取消上游', async () => {
  let cancelled;
  const cancelledPromise = new Promise(resolve => { cancelled = resolve; });
  await withServer(async ({ signal, onDelta }) => {
    signal.addEventListener('abort', () => cancelled());
    await onDelta('开始');
    await cancelledPromise;
    throw new Error('已取消');
  }, async url => {
    const ctrl = new AbortController();
    const response = await fetch(url, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, stream: true }) });
    await response.body.getReader().read(); ctrl.abort();
    await Promise.race([cancelledPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('上游未取消')), 1000))]);
  });
});
test('模型调用拒绝跨源网页和远程代理伪装', async () => {
  await withServer(() => { throw new Error('不得调用'); }, async url => {
    for (const extra of [{Origin:'https://attacker.example'},{'X-StockRadar-Client-Address':'192.168.1.2'}]) {
      const response = await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...extra},body:JSON.stringify({messages})});
      assert.equal(response.status,403);
    }
  });
});
test('隔离门控先校验目标绑定签名与输入上限再原子消费，非目标/畸形不耗许可，并发仅放行一次 (R811C2)', async () => {
  const oldGate = process.env.LLM_GATE_TOKEN;
  const oldPermits = process.env.LLM_GATE_PERMITS;
  process.env.LLM_GATE_TOKEN = 'gate-secret-r811c2';
  process.env.LLM_GATE_PERMITS = '1';
  let generatorCalls = 0;
  try {
    await withServer(async ({ onDelta, isolatedPermit }) => {
      generatorCalls++;
      assert.ok(isolatedPermit?.requestId);
      assert.ok(isolatedPermit?.payloadDigest);
      await onDelta?.('目标回答');
      return { content: '目标回答', model: 'deepseek-flash' };
    }, async url => {
      const targetBody = { stream: true, messages: [{ role: 'user', content: '场景6目标问题' }] };
      const validHeaders = buildLlmPermitHeaders('gate-secret-r811c2', 'req_target_001', targetBody);

      // 1. 仅带 gate token 缺少目标签名头 -> 403 且不耗许可
      assert.equal((await post(url, targetBody, { 'x-llm-gate-token': 'gate-secret-r811c2' })).status, 403);
      // 2. 负载与绑定摘要不符（非目标请求）-> 403 且不耗许可
      assert.equal((await post(url, { stream: true, messages: [{ role: 'user', content: '非目标问题' }] }, validHeaders)).status, 403);
      // 3. 畸形 messages 或 ping -> 400 且不耗许可
      const pingBody = { stream: true, messages: [{ role: 'user', content: 'ping' }] };
      assert.equal((await post(url, pingBody, buildLlmPermitHeaders('gate-secret-r811c2', 'req_ping_01', pingBody))).status, 400);
      // 4. 超出核定输入上限 (>2000字符) -> 400 且不耗许可
      const hugeBody = { stream: true, messages: [{ role: 'user', content: 'a'.repeat(2005) }] };
      assert.equal((await post(url, hugeBody, buildLlmPermitHeaders('gate-secret-r811c2', 'req_huge_01', hugeBody))).status, 400);
      assert.equal(generatorCalls, 0);

      // 5. 两个完全匹配的合法目标请求并发到达 -> 最多放行一个
      const [r1, r2] = await Promise.all([
        post(url, targetBody, validHeaders),
        post(url, targetBody, validHeaders),
      ]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [200, 403]);
      assert.equal(generatorCalls, 1);
    });
  } finally {
    if (oldGate === undefined) delete process.env.LLM_GATE_TOKEN;
    else process.env.LLM_GATE_TOKEN = oldGate;
    if (oldPermits === undefined) delete process.env.LLM_GATE_PERMITS;
    else process.env.LLM_GATE_PERMITS = oldPermits;
  }
});

test('仅设置隔离模式或空令牌时依旧关闭生成', async () => {
  const old = process.env.ISOLATED_BACKEND;
  process.env.ISOLATED_BACKEND = 'true';
  try {
    await withServer(() => assert.fail('不得调用生成'), async url => {
      assert.equal((await post(url, { messages, stream: true })).status, 403);
    });
  } finally {
    if (old === undefined) delete process.env.ISOLATED_BACKEND;
    else process.env.ISOLATED_BACKEND = old;
  }
});
