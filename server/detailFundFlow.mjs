import { sourceSession } from './sourceSession.mjs';
const numberOf = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : null;
const dateOf = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;

/** 原资金协议仅接受东财原口径；备源仅供显示，不伪装成东财分档。 */
export function parseEastmoneyFunds(payload, code) {
  if (payload?.data?.code != null && String(payload.data.code) !== code) throw new Error('资金证券代码不匹配');
  const items = [];
  for (const line of payload?.data?.klines ?? []) {
    if (typeof line !== 'string') continue;
    const [date, ...fields] = line.split(',');
    const amounts = fields.slice(0, 5).map(numberOf);
    if (!dateOf(date) || amounts.length !== 5 || amounts.some(v => v == null)) continue;
    const [main, small, mid, large, superLarge] = amounts.map(v => Math.round(v / 10000));
    items.push({ date, main, breakdown: [superLarge, large, mid, small], mainPct: numberOf(fields[5]), smallPct: numberOf(fields[6]) });
  }
  if (!items.length) throw new Error('东财资金数据为空');
  return { code, basis: 'eastmoney', data: items, source: '东方财富', mainLabel: '主力净流入', definition: '主力＝超大单＋大单；沿用东方财富成交分档口径。', labels: ['超大单', '大单', '中单', '小单'], sourceUrl: `https://data.eastmoney.com/zjlx/${code}.html` };
}

export function parseSinaFunds(rows, code) {
  if (!Array.isArray(rows)) throw new Error('新浪资金响应无效');
  const items = [];
  for (const row of rows) {
    if (!dateOf(row.opendate)) continue;
    const values = [row.r0_net, row.r1_net, row.r2_net, row.r3_net].map(numberOf);
    if (values.some(v => v == null)) continue;
    const buckets = [row.r0, row.r1, row.r2, row.r3].map(numberOf);
    const total = buckets.every(v => v != null && v >= 0) ? buckets.reduce((sum, v) => sum + v, 0) : null;
    const main = values[0] + values[1];
    items.push({ date: row.opendate, main: main / 10000, breakdown: values.map(v => v / 10000), mainPct: total > 0 ? main / total * 100 : null, smallPct: null });
  }
  if (!items.length) throw new Error('新浪资金数据为空');
  return { code, basis: 'sina', data: items, source: '新浪财经历史成交分布', mainLabel: '大额净流入', definition: '大额＝新浪超大单＋大单；小单／散单沿用新浪分档，与东财口径不同，仅供资金展示。', labels: ['超大单（新浪）', '大单（新浪）', '小单（新浪）', '散单（新浪）'], sourceUrl: `https://vip.stock.finance.sina.com.cn/moneyflow/#!ssfx!${/^[569]/.test(code) ? 'sh' : 'sz'}${code}` };
}

export async function loadDetailFundFlow(code, request = fetch, { mode = 'auto', session = sourceSession, signal } = {}) {
  const secid = (/^[569]/.test(code) ? 1 : /^92|^[48]/.test(code) ? 2 : 0) + '.' + code;
  const path = '/api/qt/stock/fflow/daykline/get?secid=' + secid + '&lmt=20&klt=101&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65';
  const eligible = !/^[59]|^1[5-8]|^[48]|^92|^(?:sh|sz)/.test(code);
  const ids = session.candidates('funds', mode).filter(id => id !== 'sina' || eligible);
  if (!ids.length) throw new Error('此品种不支持所选资金源');
  for (const id of ids) {
    signal?.throwIfAborted();
    try {
      return await session.attempt('funds', id, async () => {
        const host = id === 'eastmoney-history' ? 'https://push2his.eastmoney.com' : id === 'eastmoney-delay' ? 'https://push2delay.eastmoney.com' : 'https://push2.eastmoney.com';
        const symbol = (/^6/.test(code) ? 'sh' : 'sz') + code;
        const url = id === 'sina' ? 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_lscjfb?page=1&num=20&sort=opendate&asc=0&daima=' + symbol : host + path;
        const timeout = AbortSignal.timeout(id === 'sina' ? 4000 : 2000);
        const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { 'User-Agent': 'Mozilla/5.0', Referer: id === 'sina' ? 'https://vip.stock.finance.sina.com.cn/moneyflow/' : 'https://data.eastmoney.com/' } });
        if (!response.ok) throw new Error('资金源不可用');
        const body = await response.text();
        signal?.throwIfAborted();
        if (Buffer.byteLength(body) > 2_000_000) throw new Error('资金响应过大');
        const payload = JSON.parse(body);
        const result = id === 'sina' ? parseSinaFunds(payload, code) : parseEastmoneyFunds(payload, code);
        return { ...result, sourceId: id, source: id === 'sina' ? result.source : id === 'eastmoney-history' ? '东方财富历史资金' : id === 'eastmoney-delay' ? '东方财富延迟资金' : '东方财富资金' };
      }, mode);
    } catch (error) { if (signal?.aborted) throw error; }
  }
  throw new Error('资金源暂不可用');
}
