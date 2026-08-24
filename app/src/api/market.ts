/**
 * 真实行情数据层（免鉴权公开接口，浏览器可直连）
 * - 日 K / 分时：腾讯行情（web.ifzq.gtimg.cn）
 * - 批量实时行情：东方财富（push2.eastmoney.com）
 * 均为按需拉取，失败时由调用方回退到 mock 数据
 */
import type { IntradayItem, KLineItem } from '../mock/data';

/** 6 位代码转腾讯/东财市场前缀（沪：6/9 开头，深：0/2/3，其余按北交所处理） */
const mktOf = (code: string) => (/^(6|9)/.test(code) ? 'sh' : /^(0|2|3)/.test(code) ? 'sz' : 'bj');

/** 东财批量行情响应（f2/f3/f8/f10 为放大 100 倍的定点数，停牌时为字符串占位） */
interface EmUlistResp {
  data?: { diff?: Record<string, number | string>[] };
}

/** 腾讯日 K 响应（qfqday/day 元素为 [date, open, close, high, low, volume(手)]） */
interface TxKlineResp {
  data?: Record<string, { qfqday?: string[][]; day?: string[][] }>;
}

/** 腾讯分时响应（data.data 元素为 "HHmm price cumVolume(手) cumAmount(元)"，qt[sym][4] 为昨收） */
interface TxMinuteResp {
  data?: Record<string, { data?: { data?: string[] }; qt?: Record<string, string[]> }>;
}

async function getJSON<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

/** 实时行情快照（东财批量接口，f2/f3/f8/f10 为放大 100 倍的定点数） */
export interface LiveQuote {
  name: string;
  price: number;
  changePct: number;
  volumeRatio: number;
  turnover: number;
}

export async function fetchQuotes(codes: string[]): Promise<Record<string, LiveQuote>> {
  if (codes.length === 0) return {};
  const secids = codes
    .map((c) => (mktOf(c) === 'sh' ? `1.${c}` : `0.${c}`))
    .join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${secids}&fields=f2,f3,f8,f10,f12,f14`;
  const j = await getJSON<EmUlistResp>(url);
  const out: Record<string, LiveQuote> = {};
  for (const d of j.data?.diff ?? []) {
    const code = String(d.f12 ?? '');
    if (!code || typeof d.f2 !== 'number') continue; // 停牌/退市等无有效报价
    out[code] = {
      name: String(d.f14 ?? code),
      price: d.f2 / 100,
      changePct: (d.f3 as number) / 100,
      volumeRatio: (d.f10 as number) / 100,
      turnover: (d.f8 as number) / 100,
    };
  }
  if (Object.keys(out).length === 0) throw new Error('行情数据为空');
  return out;
}

/** 日 K（前复权，元素为 [date, open, close, high, low, volume(手)]） */
export async function fetchDailyKLine(code: string, count = 320): Promise<KLineItem[]> {
  const sym = mktOf(code) + code;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,${count},qfq`;
  const j = await getJSON<TxKlineResp>(url);
  const rows = j.data?.[sym]?.qfqday ?? j.data?.[sym]?.day;
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('日K数据为空');
  return rows.map((r) => ({
    date: r[0],
    open: +r[1],
    close: +r[2],
    high: +r[3],
    low: +r[4],
    volume: +r[5],
  }));
}

/** 当日分时（"HHmm price cumVolume(手) cumAmount(元)"，均价线 = 累计额/累计量） */
export async function fetchIntraday(code: string): Promise<IntradayItem[]> {
  const sym = mktOf(code) + code;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`;
  const j = await getJSON<TxMinuteResp>(url);
  const node = j.data?.[sym];
  const rows = node?.data?.data;
  const qt = node?.qt?.[sym];
  if (!Array.isArray(rows) || rows.length === 0 || !qt) throw new Error('分时数据为空');
  const prevClose = +qt[4];
  let prevCumVol = 0;
  return rows.map((row) => {
    const [t, p, cumVol, cumAmount] = row.split(' ');
    const price = +p;
    const volume = Math.max(0, +cumVol - prevCumVol);
    prevCumVol = +cumVol;
    const avg = +cumVol > 0 ? +cumAmount / (+cumVol * 100) : price;
    return {
      time: `${t.slice(0, 2)}:${t.slice(2)}`,
      price,
      avg: +avg.toFixed(3),
      volume,
      prevClose,
    };
  });
}
