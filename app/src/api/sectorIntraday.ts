import { fetchIntraday, getJSON } from './market';
import type { IntradayItem } from '../core/types';
import { computeIntradaySyncScore } from '../core/intradaySync';
import { getShanghaiMarketSession } from '../core/quant/session';
import { withRequestDeadline } from './requestDeadline';

interface SectorTrendsResponse {
  data?: { preClose?: number; trends?: string[] };
}

const sectorCache = new Map<string, { expiresAt: number; promise: Promise<IntradayItem[]> }>();

/** 人工重试只清理所属板块的分钟缓存，迟到的旧请求不重新入缓存。 */
export function invalidateSectorIntraday(boardCode?: string | null): void {
  if (!boardCode) return;
  for (const key of sectorCache.keys()) {
    if (key.startsWith(`${boardCode}_`)) sectorCache.delete(key);
  }
}

export async function fetchSectorIntraday(boardCode: string): Promise<IntradayItem[]> {
  const cacheKey = `${boardCode}_${getShanghaiMarketSession().tradeDate}`;
  for (const [key, entry] of sectorCache) {
    if (entry.expiresAt <= Date.now()) sectorCache.delete(key);
  }
  const cached = sectorCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  const promise = withRequestDeadline((signal) => getJSON<SectorTrendsResponse>(
    `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=90.${boardCode}&ndays=1&iscr=0&fields1=f1,f2,f3,f7,f8&fields2=f51,f53,f56,f57,f58`,
    { signal },
  ), '分钟数据请求超时').then((response) => {
    const prevClose = response.data?.preClose;
    const rows = response.data?.trends;
    if (!Number.isFinite(prevClose) || !prevClose || !Array.isArray(rows)) throw new Error('板块分时数据缺失');
    return rows.map((row) => {
      const [timestamp, rawPrice, rawVolume, , rawAverage] = row.split(',');
      const [date, time] = timestamp.split(' ');
      const price = Number(rawPrice);
      return {
        date,
        time: time?.slice(0, 5) ?? '',
        price,
        avg: Number(rawAverage) || price,
        volume: Number(rawVolume),
        prevClose,
      };
    }).filter((point) => point.time >= '09:30' && point.time <= '15:00');
  });
  sectorCache.set(cacheKey, { expiresAt: Date.now() + 30_000, promise });
  promise.catch(() => { if (sectorCache.get(cacheKey)?.promise === promise) sectorCache.delete(cacheKey); });
  return promise;
}

export async function fetchIntradaySyncScore(stockCode: string, boardCode: string): Promise<number | null> {
  const requestDate = getShanghaiMarketSession().tradeDate;
  const [stock, sector] = await Promise.all([
    withRequestDeadline((signal) => fetchIntraday(stockCode, signal), '分钟数据请求超时'),
    fetchSectorIntraday(boardCode),
  ]);
  const session = getShanghaiMarketSession();
  if (requestDate !== session.tradeDate) return null;
  return computeIntradaySyncScore(stock, sector, {
    tradeDate: session.tradeDate,
    cutoffTime: session.session === 'close' ? '15:00' : session.timeStr,
  });
}
