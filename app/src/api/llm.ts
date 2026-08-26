/**
 * LLM 统一封装（经本地 server /api/llm 代理转发 DeepSeek，前端不接触 API key）
 * 无 key（503）后本会话内自动熔断，不再发起任何 LLM 请求；调用方各自处理降级
 */

/** 会话级熔断标记：置 true 后 llmChat 直接抛错，避免无谓请求刷 console */
export const llmDisabled = { current: false };

/** 对话消息（OpenAI 兼容格式） */
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 调用 LLM 并返回文本内容；无 key / 超时 / 上游异常均抛错 */
export async function llmChat(messages: LlmMessage[], opts: { temperature?: number; timeoutMs?: number } = {}): Promise<string> {
  if (llmDisabled.current) throw new Error('LLM 未配置');
  let r: Response;
  try {
    r = await fetch('/api/llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages, temperature: opts.temperature, timeoutMs: opts.timeoutMs }),
    });
  } catch {
    throw new Error('本地服务不可达（server 未启动？）');
  }
  if (r.status === 503) {
    llmDisabled.current = true;
    throw new Error('LLM 未配置');
  }
  if (!r.ok) throw new Error(`LLM 请求失败：HTTP ${r.status}`);
  const j = (await r.json()) as { content?: string };
  if (typeof j.content !== 'string') throw new Error('LLM 响应异常');
  return j.content;
}

/**
 * 从 LLM 输出文本中提取 JSON（容错：截取首个 { 到末个 } / 首个 [ 到末个 ]）
 * 解析失败抛错，由调用方走降级路径
 */
export function llmJson<T>(text: string): T {
  const s = text.indexOf('{');
  const b = text.indexOf('[');
  const start = b >= 0 && (b < s || s < 0) ? b : s;
  const endChar = start === b ? ']' : '}';
  const end = text.lastIndexOf(endChar);
  if (start < 0 || end <= start) throw new Error('LLM 输出无 JSON');
  return JSON.parse(text.slice(start, end + 1)) as T;
}
