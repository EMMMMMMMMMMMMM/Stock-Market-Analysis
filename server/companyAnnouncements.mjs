/** 公告只接受本证券代码匹配的真实条目，不执行远端脚本。 */
export function parseAnnouncements(payload, code, page = 1) {
  const data = payload?.data;
  if (payload?.success !== 1 || !Array.isArray(data?.list) || !Number.isInteger(data.total_hits) || data.total_hits < 0) throw new Error('公告源返回无效');
  if (!data.list.length && (page - 1) * 100 < data.total_hits) throw new Error('公告列表缺失');
  const items = [];
  const seen = new Set();
  for (const row of data.list) {
    if (!Array.isArray(row.codes) || !row.codes.some(c => c.stock_code === code)) continue;
    if (!/^AN\d+$/.test(row.art_code) || typeof row.title !== 'string' || !row.title.trim() || seen.has(row.art_code)) continue;
    const displayTime = String(row.display_time ?? '').slice(0, 16);
    const publishedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(displayTime) ? displayTime : null;
    const rawDate = String(row.notice_date ?? '').slice(0, 10);
    const noticeDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';
    const time = publishedAt ?? noticeDate;
    if (!time) continue;
    seen.add(row.art_code);
    items.push({ id: row.art_code, title: row.title.trim(), time, publishedAt, noticeDate, source: '公司公告 · 东财披露库', sentiment: 'neutral', kind: 'announcement', topics: (row.columns ?? []).map(c => c.column_name).filter(n => typeof n === 'string'), url: `https://data.eastmoney.com/notices/detail/${code}/${row.art_code}.html` });
  }
  if (data.list.length && !items.length) throw new Error('公告代码或字段校验失败');
  return { code, page, pageSize: 100, total: data.total_hits, items, source: '东方财富证券公告库', fetchedAt: new Date().toISOString() };
}

export async function loadAnnouncements(code, page = 1, request = fetch) {
  const query = new URLSearchParams({ sr: '-1', page_size: '100', page_index: String(page), ann_type: 'A', client_source: 'web', stock_list: code });
  const response = await request(`https://np-anotice-stock.eastmoney.com/api/security/ann?${query}`, { signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' } });
  if (!response.ok) throw new Error(`公告源 HTTP ${response.status}`);
  const body = await response.text();
  if (body.length > 2_000_000) throw new Error('公告响应过大');
  return parseAnnouncements(JSON.parse(body), code, page);
}
