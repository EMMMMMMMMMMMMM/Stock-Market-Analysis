import { describe, it, expect } from 'vitest';
import { readLlmStream } from '../llmStream';
function response(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(ctrl) { for (const byte of bytes) ctrl.enqueue(new Uint8Array([byte])); ctrl.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
}
describe('流式回答终态', () => {
  it('跨字节中文增量在完成前可见', async () => {
    const seen: string[] = [];
    expect(await readLlmStream(response('event: delta\r\ndata: {"content":"中文"}\r\n\r\nevent: delta\ndata: {"content":"回答"}\n\nevent: done\ndata: {"model":"deepseek-flash"}\n\n'), x => seen.push(x))).toBe('中文回答');
    expect(seen).toEqual(['中文', '中文回答']);
  });
  it.each([
    'event: delta\ndata: {"content":"半段"}\n\n',
    'event: done\ndata: {}\n\n',
    'event: error\ndata: {"error":"上游中断"}\n\n',
    'event: delta\ndata: {"content":"回答"}\n\nevent: done\ndata: {"model":"wrong-model"}\n\n',
  ])('中断、空答案或模型不匹配必须失败', async text => {
    await expect(readLlmStream(response(text))).rejects.toThrow();
  });
});
