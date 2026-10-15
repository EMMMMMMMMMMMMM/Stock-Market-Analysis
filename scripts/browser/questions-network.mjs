import { quoteRows } from './questions-data.mjs';

// 所有数据请求都停在浏览器拦截层，未知请求即记录失败，绝不回退生产服务。
export async function isolateQuestionsNetwork(page, origin) {
  const requests = [];
  const unexpected = [];
  const aiRequests = [];
  let nextAiGate;
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return request.continue();
    const type = request.resourceType();
    if (url.origin === origin && ['document', 'script', 'stylesheet', 'font', 'image', 'other'].includes(type)
      && !url.pathname.startsWith('/api/')) {
      if (url.pathname === '/favicon.ico') return request.respond({ status: 204 });
      return request.continue();
    }
    requests.push({ path: url.pathname, method: request.method() });
    const json = body => request.respond({ status: 200, contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    if (url.origin === origin && url.pathname === '/api/llm' && request.method() === 'POST') {
      const index = aiRequests.length;
      const entry = { body: JSON.parse(request.postData()), delivered: false,
        answer: index === 0 ? '隔离验收专用旧AI答案：仅属于当前快照。' : `隔离验收专用新AI答案：第${index + 1}次请求。` };
      aiRequests.push(entry);
      const gate = nextAiGate;
      nextAiGate = undefined;
      if (gate) await gate;
      await json({ content: entry.answer });
      entry.delivered = true;
      return;
    }
    if (url.origin === origin && url.pathname === '/api/quant/snapshot' && request.method() === 'POST') {
      return json({ ok: true, data: { snapshotId: `isolated_${requests.length}` } });
    }
    if ((url.origin === origin || url.hostname === 'web.ifzq.gtimg.cn')
      && url.pathname === '/appstock/app/fqkline/get' && request.method() === 'GET') {
      const [symbol, period] = (url.searchParams.get('param') || '').split(',');
      return json({ data: { [symbol]: { [`qfq${period}`]: quoteRows } } });
    }
    unexpected.push({ path: url.pathname, method: request.method(), origin: url.origin });
    return json({ error: '未声明的隔离请求，验收必须失败' });
  });
  return { requests, unexpected, aiRequests,
    holdNextAi() {
      if (nextAiGate) throw new Error('已有待延迟的AI请求');
      let release;
      nextAiGate = new Promise(resolve => { release = resolve; });
      return release;
    },
  };
}
