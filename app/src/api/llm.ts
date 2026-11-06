import { readLlmStream } from './llmStream';
/**
 * LLM 统一封装（经本地 server /api/llm 代理转发 DeepSeek，前端不接触 API key）
 * 支持回答流与取消，凭据不可用可重试
 */

/** 兼容旧调用方的状态导出，新请求始终允许重试。 */
export const llmDisabled = { current: false };

/** 对话消息（OpenAI 兼容格式） */
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 服务端钥匙串配置可在会话中恢复，不永久熔断。 */
export async function llmChat(messages: LlmMessage[], opts: {
  temperature?: number; timeoutMs?: number; signal?: AbortSignal; onDelta?: (content: string) => void;
} = {}): Promise<string> {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  opts.signal?.addEventListener('abort', cancel, { once: true });
  if (opts.signal?.aborted) ctrl.abort();
  const timer = setTimeout(cancel, opts.timeoutMs ?? 120000);
  try {
    const response = await fetch('/api/llm', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages, timeoutMs: opts.timeoutMs, stream: Boolean(opts.onDelta) }),
    });
    if (!response.ok) throw new Error(response.status === 503 ? 'DeepSeek系统钥匙串凭据未配置或不可用' : `LLM请求失败：HTTP ${response.status}`);
    if (opts.onDelta) return await readLlmStream(response, opts.onDelta);
    const value = await response.json() as { content?: string };
    if (typeof value.content !== 'string' || !value.content.trim()) throw new Error('LLM响应异常');
    return value.content;
  } catch (error) {
    if (ctrl.signal.aborted) throw new Error('AI请求已取消或超时，请重试');
    throw error;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', cancel);
  }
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
