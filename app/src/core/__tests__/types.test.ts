/**
 * aggregateKLine 周期聚合单元测试（BS 胜率审计二次修复 阶段A）：
 * 周 K 聚合改纯 UTC 日期方法后，验证 ISO 自然周边界与后端 isoWeekKey 同规则，
 * 并回归月/年聚合与 OHLCV 合并语义（周 K 保留首交易日日期）。
 */
import { describe, expect, test } from 'vitest';
import { aggregateKLine } from '../types';
import type { KLineItem } from '../types';

/** 构造一根 K 线（量默认 100） */
const bar = (date: string, o: number, h: number, l: number, c: number, v = 100): KLineItem =>
  ({ date, open: o, high: h, low: l, close: c, volume: v });

describe('aggregateKLine · 周聚合边界（ISO 自然周，纯 UTC）', () => {
  test('周一到周五合并为一根，date 保留首个交易日', () => {
    const items = [
      bar('2026-09-07', 10, 11, 9, 10.5, 100),
      bar('2026-09-08', 10.5, 13, 10, 12, 200),
      bar('2026-09-09', 12, 15, 11, 14, 150),
      bar('2026-09-10', 14, 14.5, 13, 13.5, 120),
      bar('2026-09-11', 13.5, 14, 12, 13, 130),
    ];
    const w = aggregateKLine(items, 'week');
    expect(w.length).toBe(1);
    expect(w[0].date).toBe('2026-09-07');
    expect(w[0].open).toBe(10);
    expect(w[0].close).toBe(13);
    expect(w[0].high).toBe(15);
    expect(w[0].low).toBe(9);
    expect(w[0].volume).toBe(700);
  });

  test('周五到下周一分属两周', () => {
    const w = aggregateKLine([bar('2026-09-04', 10, 11, 9, 10.5), bar('2026-09-07', 10.5, 12, 10, 11)], 'week');
    expect(w.length).toBe(2);
    expect(w[0].date).toBe('2026-09-04');
    expect(w[1].date).toBe('2026-09-07');
  });

  test('国庆长假跨周不合并（2010-09-30 周四 → 2010-10-08 周五）', () => {
    const w = aggregateKLine([bar('2010-09-30', 10, 11, 9, 10.5), bar('2010-10-08', 10.5, 12, 10, 11)], 'week');
    expect(w.length).toBe(2);
  });

  test('春节长假跨周不合并（2024-02-08 周四 → 2024-02-19 周一）', () => {
    const w = aggregateKLine([bar('2024-02-08', 10, 11, 9, 10), bar('2024-02-19', 10, 12, 10, 11)], 'week');
    expect(w.length).toBe(2);
  });

  test('跨年同 ISO 周合并为一根（2024-12-30 ~ 2025-01-03）', () => {
    const items = [
      bar('2024-12-30', 10, 11, 9, 10.5),
      bar('2024-12-31', 10.5, 12, 10, 11),
      bar('2025-01-02', 11, 13, 10.5, 12),
      bar('2025-01-03', 12, 14, 11, 13),
    ];
    const w = aggregateKLine(items, 'week');
    expect(w.length).toBe(1);
    expect(w[0].date).toBe('2024-12-30');
    expect(w[0].open).toBe(10);
    expect(w[0].close).toBe(13);
    expect(w[0].volume).toBe(400);
  });

  test('周内缺少交易日仍合并（周二 + 周四）', () => {
    const w = aggregateKLine([bar('2026-09-08', 10, 11, 9, 10.5), bar('2026-09-10', 10.5, 12, 10, 11)], 'week');
    expect(w.length).toBe(1);
  });

  test('与后端 isoWeekKey 样例逐项一致（同周日期互合并、异周日期分开）', () => {
    // 后端 verify_week_iso.mjs 断言：2026-09-07/09/13 同属 2026-09-07 周；2026-09-04 属上一周
    const sameWeek = aggregateKLine(
      [bar('2026-09-07', 10, 11, 9, 10), bar('2026-09-09', 10, 11, 9, 10), bar('2026-09-13', 10, 11, 9, 10)],
      'week',
    );
    expect(sameWeek.length).toBe(1);
    const crossWeek = aggregateKLine([bar('2026-09-04', 10, 11, 9, 10), bar('2026-09-13', 10, 11, 9, 10)], 'week');
    expect(crossWeek.length).toBe(2);
  });

  test('乱序输入按周键聚合不丢失', () => {
    const w = aggregateKLine([bar('2026-09-08', 10, 11, 9, 10), bar('2026-09-07', 9, 9.5, 8.5, 9.2)], 'week');
    expect(w.length).toBe(1);
    // Map 聚合以先出现的 2026-09-08 为首根
    expect(w[0].date).toBe('2026-09-08');
    expect(w[0].open).toBe(10);
  });
});

describe('aggregateKLine · 月/年聚合回归', () => {
  test('月聚合：同月合并、跨月分开', () => {
    const w = aggregateKLine(
      [bar('2026-08-31', 10, 11, 9, 10), bar('2026-09-01', 10, 12, 10, 11), bar('2026-09-30', 11, 13, 10.5, 12)],
      'month',
    );
    expect(w.length).toBe(2);
    expect(w[0].date).toBe('2026-08-31');
    expect(w[1].date).toBe('2026-09-01');
  });

  test('年聚合：同年合并', () => {
    const w = aggregateKLine([bar('2025-06-30', 10, 11, 9, 10), bar('2025-12-31', 10, 12, 10, 11)], 'year');
    expect(w.length).toBe(1);
    expect(w[0].close).toBe(11);
    expect(w[0].volume).toBe(200);
  });

  test('day 周期原样返回', () => {
    const items = [bar('2026-09-07', 10, 11, 9, 10), bar('2026-09-08', 10, 11, 9, 10)];
    expect(aggregateKLine(items, 'day')).toBe(items);
  });
});
