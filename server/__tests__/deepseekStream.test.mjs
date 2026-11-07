import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { generate } = require('../llm/deepseek');
const { readEvents } = require('../llm/sse');
const event = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`;
const part = (content, finish_reason = null, model = undefined) => ({
  ...(model ? { model } : {}),
  choices: [{ delta: { content }, finish_reason }],
});
function options(text, levels = ['high']) {
  let calls = 0;
  return { messages: [{ role: 'user', content: '测试' }], getKey: async () => '测试专用凭据', fetchImpl: async (_url, opts) => {
    calls++;
    if (calls === 1) return Response.json({ data: [{ id: 'deepseek-flash', effort: { supported_levels: levels } }] });
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'deepseek-flash'); assert.equal(body.reasoning_effort, 'high'); assert.equal(body.thinking.type, 'enabled');
    return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
  } };
}
test('中文按字节拆分与多行事件无损', async () => {
  const bytes = new TextEncoder().encode('data: 中文\r\ndata: 第二行\r\n\r\n');
  async function* chunks() { for (const b of bytes) yield new Uint8Array([b]); }
  const result = []; for await (const data of readEvents(chunks())) result.push(data);
  assert.deepEqual(result, ['中文\n第二行']);
});
test('仅最终回答增量展示，推理不泄露，必须正常结束', async () => {
  let seen = '';
  const text = event({ choices: [{ delta: { reasoning_content: '不应展示' } }] }) + event(part('你好')) + event(part('世界', 'stop')) + event('[DONE]');
  const result = await generate({ ...options(text), onDelta: x => { seen += x; } });
  assert.equal(result.content, '你好世界'); assert.equal(seen, '你好世界');
});
for (const [name, text] of [
  ['断流', event(part('一半'))], ['缺少结束标记', event(part('一半', 'stop'))],
  ['额度截断', event(part('一半', 'length')) + event('[DONE]')],
  ['空回答', event(part('', 'stop')) + event('[DONE]')], ['无效事件', event('not-json')],
  ['模型不匹配', event(part('你好', 'stop', 'deepseek-chat')) + event('[DONE]')],
]) test(name + '明确失败', async () => { await assert.rejects(generate(options(text))); });
test('模型high能力不符不能静默切模', async () => { await assert.rejects(generate(options('', ['low'])), /high/); });
test('请求已取消不调用模型', async () => {
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(generate({ ...options(''), signal: ctrl.signal }), /取消/);
});
test('503临时错误退避中收到取消立即结束，不等待退避延时 (R810)', async () => {
  const ctrl = new AbortController();
  const start = Date.now();
  let calls = 0;
  const opts = {
    messages: [{ role: 'user', content: '测试' }],
    getKey: async () => '测试专用凭据',
    signal: ctrl.signal,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return Response.json({ data: [{ id: 'deepseek-flash', effort: { supported_levels: ['high'] } }] });
      setTimeout(() => ctrl.abort(), 20);
      return Response.json({ error: '临时服务不可用' }, { status: 503 });
    },
  };
  await assert.rejects(generate(opts), /取消/);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 600, `退避取消耗时过长: ${elapsed}ms，应立即退出`);
});
test('生产请求维持模型核验与503重试，普通对象不改变规则', async () => {
  const seen = [];
  const text = event(part('完成', 'stop', 'deepseek-flash')) + event('[DONE]');
  const result = await generate({
    messages: [{ role: 'user', content: '生产请求' }],
    getKey: async () => '测试专用凭据',
    isolatedPermit: { requestId: 'req_s6_1', payloadDigest: 'a'.repeat(64) },
    fetchImpl: async (url, opts) => {
      seen.push([new URL(url).pathname, opts.method ?? 'GET']);
      if (seen.length === 1) return Response.json({ data: [{ id: 'deepseek-flash', effort: { supported_levels: ['high'] } }] });
      if (seen.length === 2) return new Response(null, { status: 503 });
      assert.equal(JSON.parse(opts.body).max_tokens, 8192);
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  assert.equal(result.content, '完成');
  assert.deepEqual(seen, [['/models', 'GET'], ['/chat/completions', 'POST'], ['/chat/completions', 'POST']]);
});

test('隔离生成入口拒绝未经路由校验的许可对象且不读凭据', async () => {
  const old = process.env.ISOLATED_BACKEND;
  process.env.ISOLATED_BACKEND = 'true';
  try {
    await assert.rejects(generate({
      messages: [{ role: 'user', content: '测试' }],
      getKey: () => assert.fail('不得进入凭据层'),
      isolatedPermit: { requestId: 'req_s6_1', payloadDigest: 'a'.repeat(64) },
    }), /未绑定目标许可/);
  } finally {
    if (old === undefined) delete process.env.ISOLATED_BACKEND;
    else process.env.ISOLATED_BACKEND = old;
  }
});
