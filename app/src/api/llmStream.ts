/** 解析本地服务的回答事件，缺少完成事件或模型不匹配一律视为中断或异常。 */
export async function readLlmStream(response: Response, onDelta?: (content: string) => void): Promise<string> {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('AI未返回回答流');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', content = '', done = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) { buffer += decoder.decode(); break; }
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 1024 * 1024) throw new Error('AI事件过大');
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const lines = frame.split(/\r?\n/);
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const value = JSON.parse(data) as { content?: string; error?: string; model?: string };
        if (event === 'error') throw new Error(value.error || 'AI回答未完成，请重试');
        if (event === 'delta' && typeof value.content === 'string') { content += value.content; onDelta?.(content); }
        if (event === 'done') {
          if (value.model && value.model !== 'deepseek-flash') throw new Error('AI返回模型不匹配，请重试');
          done = true;
          break;
        }
      }
      if (done) break;
    }
    if (!done || !content.trim()) throw new Error('AI回答流中断或为空，请重试');
    return content;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
