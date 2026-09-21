import { describe, expect, it } from 'vitest';
import { alignNormalizedSeries, computeRelativeStrength, diagnoseContrastMetrics } from '../contrastAnalyzer';
import type { KLineItem } from '../types';

const bars = (multiple = 1): KLineItem[] => Array.from({ length: 30 }, (_, i) => ({
  date: `2026-08-${String(i + 1).padStart(2, '0')}`, open: 10 * multiple, high: (11 + i * 0.1) * multiple,
  low: 9 * multiple, close: (10 + i * 0.1) * multiple, volume: 100 + i,
}));

describe('强弱对比', () => {
  it('对共同日期归一化，价格尺度不影响相对强度', () => {
    const a = bars(); const b = bars(10);
    const points = alignNormalizedSeries(a, b, a[15].date);
    expect(points[0].a).toBe(100);
    expect(points[0].b).toBe(100);
    expect(computeRelativeStrength(points)).toBeCloseTo(1);
    expect(diagnoseContrastMetrics(a, a[15].date)).not.toBeNull();
  });
  it('基准日缺失和样本不足失败', () => {
    expect(alignNormalizedSeries(bars(), bars().slice(20), bars()[15].date)).toEqual([]);
    expect(alignNormalizedSeries(bars().slice(0, 3), bars(), bars()[0].date)).toEqual([]);
  });
});
