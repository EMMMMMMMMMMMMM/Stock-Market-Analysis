import type { IntradayItem } from './types';

export interface IntradaySyncWindow {
  tradeDate: string;
  cutoffTime: string;
}

/** 双方按目标交易日的合法分钟去重，过滤未来数据并按时间升序排列。 */
function uniqueMinutes(points: IntradayItem[], window: IntradaySyncWindow): Map<string, number> {
  const prices = new Map<string, number>();
  for (const point of points) {
    const { time, date, price } = point;
    if (date !== window.tradeDate || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
      || !Number.isFinite(price) || price <= 0 || time > window.cutoffTime) continue;
    if ((time >= '09:30' && time <= '11:30') || (time >= '13:00' && time <= '15:00')) prices.set(time, price);
  }
  return new Map([...prices].sort(([a], [b]) => a.localeCompare(b)));
}

/** 按同交易日同分钟的收益变化计算个股与板块分时同步度。 */
export function computeIntradaySyncScore(
  stock: IntradayItem[],
  sector: IntradayItem[],
  window: IntradaySyncWindow,
): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(window.tradeDate) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(window.cutoffTime)) return null;
  const stockByTime = uniqueMinutes(stock, window);
  const sectorByTime = uniqueMinutes(sector, window);
  const pairs = [...stockByTime]
    .map(([time, price]) => ({ stock: price, sector: sectorByTime.get(time) }))
    .filter((point): point is { stock: number; sector: number } => point.sector !== undefined);
  if (pairs.length < 30) return null;

  const x: number[] = [];
  const y: number[] = [];
  for (let i = 1; i < pairs.length; i++) {
    const stockReturn = pairs[i].stock / pairs[i - 1].stock - 1;
    const sectorReturn = pairs[i].sector / pairs[i - 1].sector - 1;
    if (Number.isFinite(stockReturn) && Number.isFinite(sectorReturn)) {
      x.push(stockReturn);
      y.push(sectorReturn);
    }
  }
  if (x.length < 29) return null;
  const meanX = x.reduce((sum, value) => sum + value, 0) / x.length;
  const meanY = y.reduce((sum, value) => sum + value, 0) / y.length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    covariance += dx * dy;
    varianceX += dx * dx;
    varianceY += dy * dy;
  }
  if (varianceX <= 0 || varianceY <= 0) return null;
  return Math.round(Math.max(0, Math.min(100, (covariance / Math.sqrt(varianceX * varianceY) + 1) * 50)));
}
