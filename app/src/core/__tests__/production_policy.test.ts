/**
 * 最终生产口径单测（3AA）：N=8、T w=0.5、沪深300 MA40 入场门控。
 */
import { describe, expect, test } from 'vitest';
import {
  marketMa40Gate,
  PRODUCTION_MARKET_INDEX_CODE,
  PRODUCTION_MARKET_MA_WEEKS,
  PRODUCTION_MAX_POSITIONS,
  PRODUCTION_T_WEIGHT,
} from '../indicators';
import type { KLineItem } from '../types';

const bar = (date: string, close: number): KLineItem =>
  ({ date, open: close, high: close, low: close, close, volume: 1000 });

const weekDate = (i: number) => {
  const d = new Date(Date.UTC(2025, 0, 3 + i * 7));
  return d.toISOString().slice(0, 10);
};

describe('最终生产口径常量', () => {
  test('N=8 / T w=0.5 / 沪深300 MA40 固定', () => {
    expect(PRODUCTION_MAX_POSITIONS).toBe(8);
    expect(PRODUCTION_T_WEIGHT).toBe(0.5);
    expect(PRODUCTION_MARKET_MA_WEEKS).toBe(40);
    expect(PRODUCTION_MARKET_INDEX_CODE).toBe('sh000300');
  });
});

describe('marketMa40Gate · 沪深300 MA40 过滤', () => {
  test('周线不足 40 根时暂缓 B 计划', () => {
    const gate = marketMa40Gate(Array.from({ length: 39 }, (_, i) => bar(weekDate(i), 100)));
    expect(gate.ok).toBe(false);
    expect(gate.reason).toContain('不足 40 根');
  });

  test('收盘必须严格站上 MA40 才通过', () => {
    const weekly = [
      ...Array.from({ length: 39 }, (_, i) => bar(weekDate(i), 100)),
      bar(weekDate(39), 100),
      bar(weekDate(40), 101),
    ];
    expect(marketMa40Gate(weekly, weekDate(39)).ok).toBe(false);
    expect(marketMa40Gate(weekly, weekDate(40)).ok).toBe(true);
  });

  test('按信号日向前取指数周K，不偷看未来一周', () => {
    const weekly = [
      ...Array.from({ length: 39 }, (_, i) => bar(weekDate(i), 100)),
      bar(weekDate(39), 95),
      bar(weekDate(40), 120),
    ];
    expect(marketMa40Gate(weekly, weekDate(39)).ok).toBe(false);
    expect(marketMa40Gate(weekly).ok).toBe(true);
  });
});
