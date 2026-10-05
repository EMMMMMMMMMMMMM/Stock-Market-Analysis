import { sourceSession } from './sourceSession.mjs';
const numeric = value => typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : typeof value === 'number' && Number.isFinite(value) ? value : null;
const symbolsFor = secids => new Map(secids.map(id => { const [market, code] = id.split('.'); return [`${market === '1' ? 'sh' : market === '2' || code === '899050' ? 'bj' : 'sz'}${code}`, id]; }));

/** 各源统一为浮点元／百分点；源缺项保持空，不补零。 */
export function parseTencentQuotes(text, secids) {
  const symbols = symbolsFor(secids);
  const diff = [];
  for (const match of text.matchAll(/v_([a-z]{2}\d{6})="([^"]*)"/g)) {
    const id = symbols.get(match[1]);
    const f = match[2].split('~');
    const price = numeric(f[3]); const change = numeric(f[32]);
    if (!id || f[2] !== id.split('.')[1] || !f[1] || !(price > 0) || change == null) continue;
    const time = f[30]?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    const milliseconds = time ? Date.parse(`${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}+08:00`) : NaN;
    const amount = numeric(f[37]);
    diff.push({ f13: Number(id.split('.')[0]), f12: f[2], f14: f[1], f2: price, f3: change, f10: numeric(f[49]), f8: numeric(f[38]), f17: numeric(f[5]), f6: amount != null && amount >= 0 ? amount * 10000 : null, f124: Number.isFinite(milliseconds) ? milliseconds / 1000 : null, source: '腾讯行情' });
  }
  return diff;
}

export async function loadDomesticQuotes(secids, request = fetch, { mode = 'auto', session = sourceSession, signal } = {}) {
  const quotes = new Map();
  for (const id of session.candidates('quotes', mode)) {
    const missing = secids.filter(key => !quotes.has(key));
    if (!missing.length) break;
    signal?.throwIfAborted();
    try {
      const rows = await session.attempt('quotes', id, async () => {
        const host = id === 'eastmoney-delay' ? 'https://push2delay.eastmoney.com' : 'https://push2.eastmoney.com';
        const url = id === 'tencent' ? 'https://qt.gtimg.cn/q=' + [...symbolsFor(missing).keys()].join(',') : host + '/api/qt/ulist.np/get?secids=' + missing.join(',') + '&fltt=2&fields=f2,f3,f6,f8,f10,f12,f13,f14,f17,f22,f124';
        const timeout = AbortSignal.timeout(2000);
        const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { 'User-Agent': 'Mozilla/5.0', Referer: id === 'tencent' ? 'https://gu.qq.com/' : 'https://quote.eastmoney.com/' } });
        if (!response.ok) throw new Error('报价源不可用');
        const bytes = await response.arrayBuffer();
        signal?.throwIfAborted();
        if (bytes.byteLength > 2_000_000) throw new Error('报价响应过大');
        const data = id === 'tencent' ? parseTencentQuotes(new TextDecoder('gbk').decode(bytes), missing) : JSON.parse(new TextDecoder().decode(bytes)).data?.diff;
        const rows = Array.isArray(data) ? data.filter(row => missing.includes(row.f13 + '.' + row.f12) && Number.isFinite(row.f2) && row.f2 > 0 && Number.isFinite(row.f3)) : [];
        if (!rows.length) throw new Error('源未返回有效报价');
        return rows.map(row => ({ ...row, source: id === 'tencent' ? '腾讯行情' : id === 'eastmoney-delay' ? '东方财富延迟行情' : '东方财富', sourceId: id }));
      }, mode);
      for (const row of rows) quotes.set(row.f13 + '.' + row.f12, row);
    } catch (error) { if (signal?.aborted) throw error; }
  }
  if (!quotes.size) throw new Error('报价源暂不可用');
  return { data: { diff: [...quotes.values()] } };
}
