import { describe, expect, it } from 'vitest';
import { computeIntradaySyncScore } from '../intradaySync';
import type { IntradayItem } from '../types';

function series(date: string, moves: number[]): IntradayItem[] {
  let price = 100;
  return moves.map((move, index) => {
    price *= 1 + move;
    return {
      date,
      time: `${String(9 + Math.floor((30 + index) / 60)).padStart(2, '0')}:${String((30 + index) % 60).padStart(2, '0')}`,
      price,
      avg: price,
      volume: 1,
      prevClose: 100,
    };
  });
}

const alternating = Array.from({ length: 40 }, (_, index) => index % 2 === 0 ? 0.002 : -0.001);
const window = { tradeDate: '2026-09-30', cutoffTime: '15:00' };

describe('个股与板块分时同步度', () => {
  it('同日同分钟同向与反向分别得到高分和低分', () => {
    const sector = series('2026-09-30', alternating);
    expect(computeIntradaySyncScore(series('2026-09-30', alternating), sector, window)).toBe(100);
    expect(computeIntradaySyncScore(series('2026-09-30', alternating.map((value) => -value)), sector, window)).toBe(0);
  });

  it('异日、重合分钟不足或平盘序列均不生成分数', () => {
    const sector = series('2026-09-30', alternating);
    expect(computeIntradaySyncScore(series('2026-09-29', alternating), sector, window)).toBeNull();
    expect(computeIntradaySyncScore(series('2026-09-30', alternating.slice(0, 20)), sector, window)).toBeNull();
    expect(computeIntradaySyncScore(series('2026-09-30', Array(40).fill(0)), sector, window)).toBeNull();
  });

  it('双方同为旧交易日不能进入当前同步评分', () => {
    const old = series('2026-09-30', alternating);
    expect(computeIntradaySyncScore(old, old, { ...window, tradeDate: '2026-10-08' })).toBeNull();
  });

  it('按唯一分钟统计29/30点边界，重复或乱序不虚增样本', () => {
    const points = series('2026-09-30', alternating);
    const duplicated = points.slice(0, 15).flatMap((point) => [point, point]);
    expect(computeIntradaySyncScore(duplicated, duplicated, window)).toBeNull();
    expect(computeIntradaySyncScore(points.slice(0, 29), points, window)).toBeNull();
    expect(computeIntradaySyncScore(points.slice(0, 30), points, window)).toBe(100);
    expect(computeIntradaySyncScore([...points].reverse(), [...points, ...points], window)).toBe(100);
  });

  it('未来分钟和午休点不计入样本，无效价格与缺日期也不会补足门槛', () => {
    const points = series('2026-09-30', alternating);
    expect(computeIntradaySyncScore(points, points, { ...window, cutoffTime: '09:58' })).toBeNull();
    expect(computeIntradaySyncScore(points, points, { ...window, cutoffTime: '09:59' })).toBe(100);
    const invalid = points.map((point, index) => index < 15 ? point : { ...point, time: '12:00' });
    expect(computeIntradaySyncScore(invalid, invalid, window)).toBeNull();
    expect(computeIntradaySyncScore(points.map((point) => ({ ...point, price: NaN })), points, window)).toBeNull();
    expect(computeIntradaySyncScore(points.map((point) => ({ ...point, date: undefined })), points, window)).toBeNull();
    const malformed = points.map((point, i) => ({ ...point, time: `09:${60 + i}` }));
    expect(computeIntradaySyncScore(malformed, malformed, window)).toBeNull();
  });
});
