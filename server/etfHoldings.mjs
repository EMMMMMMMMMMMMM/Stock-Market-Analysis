/** 基金档案解析仅提取字符串与表格，不执行上游 JavaScript。 */
function plain(value) {
  return value.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
}

export function parseEtfHoldings(body, code) {
  const field = body.match(/\bcontent\s*:\s*("(?:\\.|[^"\\])*")/);
  if (!field) throw new Error('基金档案格式发生变化');
  const html = JSON.parse(field[1]);
  if (!html.trim()) return { code, asOf: null, items: [], scope: '暂无披露股票持仓' };
  const sections = [...html.matchAll(/<h4\b[^>]*>([\s\S]*?)<\/h4>[\s\S]*?<table\b[^>]*>([\s\S]*?)<\/table>/gi)].map(m => ({ header: m[1], table: m[2], date: plain(m[1]).match(/\d{4}-\d{2}-\d{2}/)?.[0] }));
  const section = sections.filter(s => s.date && /股票投资明细/.test(plain(s.header))).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!section) throw new Error('未识别到带截止日期的股票持仓表');
  const headers = [...section.table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(m => plain(m[1]).replace(/\s/g, ''));
  const codeIndex = headers.findIndex(h => /股票代码|证券代码/.test(h));
  const nameIndex = headers.findIndex(h => /股票名称|股票简称|证券名称/.test(h));
  const weightIndex = headers.findIndex(h => /占净值.*比例/.test(h));
  if (codeIndex < 0 || nameIndex < 0 || weightIndex < 0) throw new Error('持仓表列结构无法识别');
  const tbody = section.table.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i)?.[1];
  if (tbody == null) throw new Error('股票持仓表缺少数据区');
  const rows = [...tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const items = [];
  const seen = new Set();
  for (const row of rows) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    const stockCode = plain(cells[codeIndex] ?? '');
    const name = plain(cells[nameIndex] ?? '');
    const secid = cells[codeIndex]?.match(/unify\/r\/(\d+\.\d{5,6})/)?.[1] ?? null;
    const weightText = plain(cells[weightIndex] ?? '');
    const weight = /^\d+(?:\.\d+)?%$/.test(weightText) ? Number(weightText.slice(0, -1)) : null;
    if (!/^\d{5,6}$/.test(stockCode) || !name || (secid && secid.split('.')[1] !== stockCode)) throw new Error('持仓表存在无法解析的证券，禁止静默省略');
    const key = secid ?? stockCode;
    if (seen.has(key)) continue;
    seen.add(key);
    const route = secid && /^(0|1|2)\.\d{6}$/.test(secid) ? stockCode : null;
    items.push({ code: stockCode, name, secid, route, weight: weight != null && weight <= 100 ? weight : null });
  }
  return { code, asOf: section.date, items, scope: `最新一期已披露股票持仓，共 ${items.length} 只（不代表实时全部成分）` };
}

export async function loadEtfHoldings(code, fetcher = fetch) {
  const url = `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${code}&topline=10000&year=&month=`;
  const response = await fetcher(url, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: `https://fundf10.eastmoney.com/ccmx_${code}.html` }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`基金档案上游 HTTP ${response.status}`);
  const body = await response.text();
  if (body.length > 2_000_000) throw new Error('持仓响应超出大小限制');
  return { ...parseEtfHoldings(body, code), source: '东方财富／天天基金公开基金档案', sourceUrl: `https://fundf10.eastmoney.com/ccmx_${code}.html`, fetchedAt: new Date().toISOString() };
}

/** 复用东财双源与本站 Referer，避免浏览器外域请求受 WAF 干扰。 */
export async function loadHoldingQuotes(secids, fetcher = fetch) {
  for (const host of ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com']) {
    try {
      const response = await fetcher(`${host}/api/qt/ulist.np/get?secids=${secids.join(',')}&fltt=2&fields=f3,f12,f13,f124`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' }, signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`行情上游 HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.data?.diff)) throw new Error('行情响应不完整');
      const diff = data.data.diff.filter(row => secids.includes(`${row.f13}.${row.f12}`));
      if (!diff.some(row => typeof row.f3 === 'number' && Number.isFinite(row.f3))) throw new Error('行情数值缺失');
      return { source: host.includes('delay') ? '东方财富延迟行情' : '东方财富', data: { diff } };
    } catch { /* 第一源失败继续请求延迟源。 */ }
  }
  const symbols = new Map(secids.filter(id => /^(0|1|2)\.\d{6}$/.test(id)).map(id => { const [market, code] = id.split('.'); return [`${market === '1' ? 'sh' : market === '2' ? 'bj' : 'sz'}${code}`, id]; }));
  if (!symbols.size) throw new Error('持仓股行情源暂不可用');
  const response = await fetcher(`https://qt.gtimg.cn/q=${[...symbols.keys()].join(',')}`, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('腾讯持仓股行情暂不可用');
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  const diff = [];
  for (const match of text.matchAll(/v_([a-z]{2}\d{6})="([^"]*)"/g)) {
    const id = symbols.get(match[1]);
    const fields = match[2].split('~');
    if (!id || !fields[1] || !(Number(fields[3]) > 0) || fields[2] !== id.split('.')[1] || !/^-?\d+(?:\.\d+)?$/.test(fields[32] ?? '')) continue;
    const time = fields[30]?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    const milliseconds = time ? Date.parse(`${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}+08:00`) : NaN;
    diff.push({ f13: Number(id.split('.')[0]), f12: fields[2], f3: Number(fields[32]), f124: Number.isFinite(milliseconds) ? milliseconds / 1000 : null });
  }
  if (!diff.length) throw new Error('持仓股行情源暂不可用');
  return { source: '腾讯行情', data: { diff } };
}
