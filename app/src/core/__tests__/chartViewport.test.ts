import { describe, expect, it } from 'vitest';
import { computeAnchoredZoomWindow } from '../chartViewport';

describe('鼠标锚点缩放', () => {
  it('左中右分别保持对应数据位置', () => {
    const old = { start: 100, end: 200 };
    for (const ratio of [0.1, 0.5, 0.9]) {
      const next = computeAnchoredZoomWindow(old, 300, ratio, -120);
      expect(Math.abs((old.start + ratio * 99) - (next.start + ratio * (next.end - next.start - 1)))).toBeLessThan(1.5);
    }
  });
  it('小步进与边界可用', () => {
    expect(computeAnchoredZoomWindow({ start: 0, end: 30 }, 200, 0.1, -2).start).toBe(0);
    expect(computeAnchoredZoomWindow({ start: 0, end: 20 }, 20, 0.5, -120)).toEqual({ start: 0, end: 20 });
    expect(computeAnchoredZoomWindow({ start: 180, end: 200 }, 200, 0.9, 3, 1).end).toBe(200);
  });
});
