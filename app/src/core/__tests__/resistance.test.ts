/**
 * 压力位计算纯函数单元测试（V4.2 P0）：
 * 覆盖前高聚类（多次触碰聚合）、整数关口（阶梯档位）、均线压力（仅上方）、
 * 成交密集区（量能集中带）、总入口（合并/排序/上限/最小样本保护）
 */
import { describe, expect, test } from 'vitest';
import { resistanceLevels } from '../resistance';
import type { KLineItem } from '../types';

/** 构造一根 K 线（量默认 1000） */
const bar = (date: string, o: number, h: number, l: number, c: number, v = 1000): KLineItem =>
  ({ date, open: o, high: h, low: l, close: c, volume: v });

/** 生成 n 根基准 K 线（围绕 base 微幅震荡，量恒定） */
const flat = (n: number, base: number): KLineItem[] =>
  Array.from({ length: n }, (_, i) =>
    bar(`2025-01-${String((i % 28) + 1).padStart(2, '0')}`, base, base + 0.5, base - 0.5, base));

describe('resistanceLevels · 最小样本保护', () => {
  test('少于 25 根返回空数组', () => {
    expect(resistanceLevels(flat(24, 100))).toEqual([]);
  });
  test('恰好 25 根可计算', () => {
    expect(resistanceLevels(flat(25, 100)).length).toBeGreaterThanOrEqual(0);
  });
});

/** 生成 n 根指定起日的顺序日期 K 线（围绕 base 微幅震荡，量恒定） */
const seq = (n: number, base: number, ymd: string): KLineItem[] => {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) =>
    bar(new Date(t + i * 86400000).toISOString().slice(0, 10), base, base + 0.5, base - 0.5, base));
};

describe('resistanceLevels · 前高聚类', () => {
  test('历史高点在现价上方形成前高密集区压力', () => {
    // 30 根 100 元平台 → 拉到 113 回落 → 现价 105（前高距离 +7.6%，在 15% 内）
    const items = [
      ...flat(30, 100),
      ...flat(10, 113),
      ...flat(25, 105),
    ];
    const levels = resistanceLevels(items);
    const hh = levels.filter((l) => l.type === 'static' && l.value > 110 && !l.name.startsWith('整数'));
    expect(hh.length).toBeGreaterThanOrEqual(1);
    expect(hh[0].touches).toBeGreaterThan(0);
    expect(hh[0].value).toBeGreaterThan(105);
  });
  test('记录最近 3 次触及日期（倒序，最近在前）', () => {
    // 113 平台 10 根（2025-02-01~02-10）全部落入簇价 ±1% 带 → touches=10，日期取末 3 根倒序
    const items = [
      ...seq(30, 100, '2025-01-01'),
      ...seq(10, 113, '2025-02-01'),
      ...seq(25, 105, '2025-03-01'),
    ];
    const hh = resistanceLevels(items).find((l) => l.name.startsWith('前高'));
    expect(hh).toBeDefined();
    expect(hh?.touches).toBe(10);
    expect(hh?.touchDates).toEqual(['2025-02-10', '2025-02-09', '2025-02-08']);
  });
  test('相近高点聚为一簇（成交量加权）', () => {
    // 两个 120 左右的高点
    const items = [
      ...flat(30, 100),
      ...flat(10, 120),
      ...flat(10, 100),
      ...flat(10, 122),
      ...flat(10, 105),
    ];
    const levels = resistanceLevels(items).filter((l) => l.name.startsWith('前高'));
    const near120 = levels.filter((l) => l.value >= 118 && l.value <= 124);
    // 120/122 两簇容差 1.5% 应合并或不重复出现同价位多条
    const vals = near120.map((l) => l.value);
    expect(vals.length).toBeLessThanOrEqual(2);
  });
});

describe('resistanceLevels · 整数关口', () => {
  test('现价 96 → 上方 100 整数关口', () => {
    const items = [...flat(40, 96), bar('2025-03-01', 96, 96.5, 95.5, 96)];
    const levels = resistanceLevels(items);
    const int = levels.filter((l) => l.name === '整数关口');
    expect(int.length).toBeGreaterThanOrEqual(1);
    expect(int.some((l) => l.value === 100)).toBe(true);
  });
  test('强度固定 20（心理价位无触及概念）', () => {
    const items = [...flat(40, 96), bar('2025-03-01', 96, 96.5, 95.5, 96)];
    const int = resistanceLevels(items).find((l) => l.name === '整数关口');
    expect(int?.strength).toBe(20);
    expect(int?.touches).toBe(0);
  });
});

describe('resistanceLevels · 均线压力', () => {
  test('价格跌破均线后 MA 在上方形成压力', () => {
    // 长期 120 高位 → 回落到 100：MA5/10/20 都在上方
    const items = [...flat(40, 120), ...flat(30, 100)];
    const levels = resistanceLevels(items);
    const ma = levels.filter((l) => l.type === 'dynamic');
    expect(ma.length).toBeGreaterThanOrEqual(1);
    expect(ma.every((l) => l.value > 100)).toBe(true);
  });
  test('价格强势在均线上方时无均线压力', () => {
    // 单边上行：收盘一直创新高，所有 MA 都在价格下方
    const items = Array.from({ length: 60 }, (_, i) =>
      bar(`2025-${String((Math.floor(i / 28) % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
        100 + i, 100 + i + 0.5, 99 + i, 100 + i));
    const levels = resistanceLevels(items);
    expect(levels.filter((l) => l.type === 'dynamic').length).toBe(0);
  });
});

describe('resistanceLevels · 成交密集区', () => {
  test('上方巨量平台识别为量价压力', () => {
    // 40 根 110 平台（量为 5000）→ 回落到 100 常规量；110 平台典型价集中、量能占比远超 12%
    const items = [
      ...flat(20, 100),
      ...Array.from({ length: 40 }, (_, i) => bar(`2025-02-${String((i % 28) + 1).padStart(2, '0')}`, 110, 110.5, 109.5, 110, 5000)),
      ...flat(30, 100),
      ...flat(30, 90),
    ];
    const levels = resistanceLevels(items, 90);
    const vp = levels.filter((l) => l.type === 'volume');
    expect(vp.length).toBeGreaterThanOrEqual(1);
    expect(vp[0].value).toBeGreaterThan(95);
  });
});

describe('resistanceLevels · 总入口', () => {
  test('仅返回现价上方压力位（普通 15% / 量价 25%）', () => {
    const items = [...flat(30, 100), ...flat(10, 130), ...flat(25, 100)];
    const levels = resistanceLevels(items, 100);
    expect(levels.every((l) => l.value > 100)).toBe(true);
    expect(levels.every((l) => l.distPct <= (l.type === 'volume' ? 25 : 15))).toBe(true);
  });
  test('livePrice 覆盖最后一根收盘', () => {
    const items = [...flat(30, 100), ...flat(10, 130), ...flat(25, 100)];
    const byLive = resistanceLevels(items, 128);
    // 实时价 128 时 130 前高就在眼前（距离 < 2%）
    expect(byLive.some((l) => l.value > 128 && l.value < 132)).toBe(true);
  });
  test('按距离升序排列且最多 8 条', () => {
    const items = [...flat(30, 100), ...flat(10, 130), ...flat(25, 100)];
    const levels = resistanceLevels(items, 100);
    const vals = levels.map((l) => l.value);
    for (let i = 1; i < vals.length; i++) expect(vals[i]).toBeGreaterThanOrEqual(vals[i - 1]);
    expect(levels.length).toBeLessThanOrEqual(8);
  });
  test('同价位 1% 内合并保留强度高者', () => {
    // 均线 20 与整数关口 100 靠近时合并
    const items = [...flat(40, 120), ...flat(30, 99)];
    const levels = resistanceLevels(items, 99);
    const near100 = levels.filter((l) => l.value >= 98 && l.value <= 102);
    if (near100.length > 1) {
      const vals = near100.map((l) => l.value);
      expect(Math.abs(vals[0] - vals[1]) / vals[0]).toBeGreaterThanOrEqual(0.01);
    }
  });
});
