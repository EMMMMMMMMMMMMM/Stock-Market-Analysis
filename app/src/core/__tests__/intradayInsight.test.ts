import { describe, expect, it } from 'vitest';
import { calcVWAP, canPlayIntradayAfterClose, computeIntradayMetrics } from '../intradayInsight';
import type { IntradayItem } from '../types';

const points: IntradayItem[] = [
  { time: '09:30', price: 10, avg: 10, volume: 10, prevClose: 10 },
  { time: '09:35', price: 11, avg: 10.5, volume: 20, prevClose: 10 },
  { time: '14:30', price: 9, avg: 10, volume: 100, prevClose: 10 },
  { time: '15:00', price: 10, avg: 9.8, volume: 20, prevClose: 10 },
];

describe('分时摘要', () => {
  it('空数据与平盘安全', () => expect(computeIntradayMetrics([]).marks).toEqual([]));
  it('识别极值、量峰及均价线穿越', () => {
    const result = computeIntradayMetrics(points);
    expect(result.marks.map((m) => m.kind)).toContain('最高点');
    expect(result.marks.map((m) => m.kind)).toContain('收回均价线');
    expect(result.marks.find((m) => m.kind === '量能峰值')?.point.time).toBe('14:30');
    expect(calcVWAP(points)).toBeGreaterThan(9);
  });
  it('仅上海收盘后且接近收盘点完整时允许动效', () => {
    const complete = [...points.slice(0, -1), { ...points.at(-1)!, time: '14:55' }];
    expect(canPlayIntradayAfterClose(new Date('2026-09-21T06:59:00Z'), complete)).toBe(false);
    expect(canPlayIntradayAfterClose(new Date('2026-09-21T07:01:00Z'), complete)).toBe(true);
    expect(canPlayIntradayAfterClose(new Date('2026-09-21T07:01:00Z'), points.slice(0, 3))).toBe(false);
  });
});
