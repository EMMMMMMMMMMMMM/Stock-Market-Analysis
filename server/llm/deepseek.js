const { readApiKey } = require('./credentials');
const { readEvents } = require('./sse');
const {
  isIsolatedBackendMode, verifiedPermit, ISOLATED_MAX_OUTPUT_TOKENS, ISOLATED_MAX_OUTPUT_CHARS,
} = require('./isolation');
const MODEL = 'deepseek-flash';

// 支持 AbortSignal 立即中断的退避等待 (R810)
function interruptibleDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('请求已取消'));
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('请求已取消'));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

// 生产模式每次请求核验真实模型能力；已验目标许可的隔离请求跳过 GET /models 且禁重定向、禁重试 (R811C3)
async function generate({ messages, signal, onDelta, fetchImpl = fetch, getKey = readApiKey, maxAttempts, isolatedPermit }) {
  const isolatedMode = isIsolatedBackendMode();
  if (isolatedMode && isolatedPermit?.[verifiedPermit] !== true) {
    throw new Error('测试隔离后端拒绝未绑定目标许可的生成调用');
  }
  const effectiveMaxAttempts = isolatedMode ? 1 : (typeof maxAttempts === 'number' ? maxAttempts : 3);
  if (signal?.aborted) throw new Error('请求已取消');
  const key = await getKey();
  if (signal?.aborted) throw new Error('请求已取消');
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };

  // 仅生产模式请求 GET /models；通过许可校验的隔离请求严格跳过模型探测 (R811C3)
  if (!isolatedMode) {
    await verifyModel({ headers, signal, fetchImpl });
  }

  const maxTokens = isolatedMode ? ISOLATED_MAX_OUTPUT_TOKENS : 8192;
  const maxOutputChars = isolatedMode ? ISOLATED_MAX_OUTPUT_CHARS : Infinity;

  let response;
  for (let attempt = 0; attempt < effectiveMaxAttempts; attempt++) {
    if (signal?.aborted) throw new Error('请求已取消');
    try {
      response = await fetchImpl('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers,
        signal,
        redirect: 'error',
        body: JSON.stringify({
          model: MODEL,
          messages,
          stream: true,
          thinking: { type: 'enabled' },
          reasoning_effort: 'high',
          max_tokens: maxTokens,
        }),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt < effectiveMaxAttempts - 1) {
        await interruptibleDelay(1500, signal);
        continue;
      }
      throw err;
    }

    if (response && response.ok) {
      break;
    }

    const status = response ? response.status : 502;
    if (isolatedMode) await response?.body?.cancel();
    // 永久性客户端或认证错误（4xx）严禁重试，直接抛错
    if (status < 500) {
      throw new Error(`DeepSeek请求失败（HTTP ${status}）`);
    }

    // 5xx 服务端临时性错误重试（受 effectiveMaxAttempts 约束，隔离验证限定至多 1 次）
    if (attempt < effectiveMaxAttempts - 1) {
      await interruptibleDelay(1500, signal);
      continue;
    }

    throw new Error(`DeepSeek请求失败（HTTP ${status}）`);
  }
  if (!response || !response.ok) throw new Error(`DeepSeek请求失败（HTTP ${response ? response.status : 502}）`);
  if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) throw new Error('DeepSeek未返回事件流');
  let content = '', finished = false, ended = false, modelSeen = false;
  for await (const data of readEvents(response.body)) {
    if (signal?.aborted) throw new Error('请求已取消');
    if (ended) throw new Error('DeepSeek流结束后收到额外事件');
    if (data === '[DONE]') { ended = true; continue; }
    let item;
    try { item = JSON.parse(data); } catch { throw new Error('DeepSeek事件格式异常'); }
    if (item.error) throw new Error('DeepSeek流式生成失败');
    if (item.model !== undefined && item.model !== null && item.model !== MODEL) {
      throw new Error(`DeepSeek返回模型不匹配（预期 ${MODEL}，实际 ${item.model}）`);
    }
    if (item.model === MODEL) modelSeen = true;
    const choice = item.choices?.[0];
    if (!choice) continue;
    if (finished) throw new Error('DeepSeek完成帧后收到额外内容');
    // 推理正文不转发到浏览器，仅发送最终回答增量。
    const delta = choice.delta?.content;
    if (typeof delta === 'string' && delta) {
      content += delta;
      if (content.length > maxOutputChars) throw new Error('DeepSeek输出超出核定上限');
      await onDelta?.(delta);
    }
    if (choice.finish_reason) {
      if (choice.finish_reason !== 'stop') throw new Error('回答未完整生成，请重试');
      finished = true;
    }
  }
  if (signal?.aborted) throw new Error('请求已取消');
  if (!ended || !finished || !content.trim() || (isolatedMode && !modelSeen)) throw new Error('回答流中断或内容为空，请重试');
  return { content, model: MODEL };
}

async function verifyModel({ headers, signal, fetchImpl = fetch }) {
  const modelsResponse = await fetchImpl('https://api.deepseek.com/models', { headers, signal, redirect: 'error' });
  if (!modelsResponse.ok) throw new Error(`模型核验失败（HTTP ${modelsResponse.status}）`);
  const models = await modelsResponse.json();
  const model = models.data?.find(item => item.id === MODEL);
  if (!model?.effort?.supported_levels?.includes('high')) throw new Error('账户未提供deepseek-flash的high能力，未切换模型');
  return { model: MODEL, name: model.name, effort: 'high' };
}

async function testConnection() {
  if (isIsolatedBackendMode()) {
    throw new Error('测试隔离后端禁止连接测试与模型探测');
  }
  const key = await readApiKey();
  return verifyModel({ headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
}

module.exports = { generate, MODEL, testConnection };
