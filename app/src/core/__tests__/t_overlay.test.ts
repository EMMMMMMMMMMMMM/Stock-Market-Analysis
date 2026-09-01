/**
 * 做T 状态回放纯函数单元测试（k3/j5 方案，2026-09-01）：
 * 覆盖默认参数（k=0.03/j=0.05）、锚定口径（入场日开盘）、买卖状态机、
 * 多轮计数、窗口截断（truncated）、边界保护；
 * 与回测引擎的同构性由 scripts/verify_t_overlay.mjs 端到端验证（354 笔逐笔对比）
 */
import { describe, expect, test } from 'vitest';
import { tOverlay } from '../indicators';
import type { KLineItem } from '../types';

/** 构造一根 K 线（量默认 1000） */
const bar = (date: string, o: number, h: number, l: number, c: number, v = 1000): KLineItem =>
  ({ date, open: o, high: h, low: l, close: c, volume: v });

/** 生成 n 根基准 K 线（围绕 base 微幅震荡） */
const flat = (n: number, base: number, startDay = 1): KLineItem[] =>
  Array.from({ length: n }, (_, i) =>
    bar(`2025-01-${String(((startDay + i - 1) % 28) + 1).padStart(2, '0')}`, base, base + 0.5, base - 0.5, base));

describe('tOverlay · 默认参数与锚定口径', () => {
  test('k3/j5 默认：触发价 = 锚 × 0.97（保留两位）', () => {
    const daily = flat(5, 100);
    const t = tOverlay(daily, daily[0].date);
    expect(t).not.toBeNull();
    expect(t!.triggerPrice).toBe(97);
    expect(t!.anchor).toBe(100);
    expect(t!.state).toBe('idle');
  });

  test('锚初始 = 入场日开盘（阴线入场日锚保持开盘价，与回测引擎同构）', () => {
    const daily = [
      bar('2025-01-01', 110, 112, 104, 105), // 入场日大阴线：开盘 110 高于收盘 105
      ...flat(4, 105, 2),                     // 之后四天收盘均低于开盘 110
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.anchor).toBe(110); // 锚 = 入场日开盘，而非收盘 105
    expect(t!.triggerPrice).toBe(106.7);
  });

  test('持仓期新高收盘上移锚（锚B 语义）', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      bar('2025-01-02', 100, 106, 100, 105),
      bar('2025-01-03', 105, 111, 105, 110), // 新高收盘 110
      ...flat(2, 110, 4),
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.anchor).toBe(110);
  });
});

describe('tOverlay · 买卖状态机', () => {
  test('收盘 ≤ 锚 × 97% 出买入信号，次日开盘成交进入 holding', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      bar('2025-01-02', 100, 101, 99, 95),  // 收盘 95 ≤ 97 → 买入信号
      bar('2025-01-03', 94, 96, 93, 94.8),  // 次日开盘 94 成交；收盘 94.8 < 94×1.05
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.state).toBe('holding');
    expect(t!.buyPrice).toBe(94);
    expect(t!.targetPrice).toBe(98.7); // 94 × 1.05
  });

  test('持有后收盘 ≥ 买价 × 105% 出卖出信号', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      bar('2025-01-02', 100, 101, 99, 95),
      bar('2025-01-03', 94, 96, 93, 94),
      bar('2025-01-04', 95, 100, 95, 99.5), // 收盘 99.5 ≥ 94×1.05=98.7 → 卖出信号
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.state).toBe('sell-signal');
    expect(t!.doneCount).toBe(0); // 次日开盘才成交，当日仅挂单
  });

  test('完整往返：买入 → 卖出 → doneCount +1 → 回到 idle', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      bar('2025-01-02', 100, 101, 99, 95),   // 买入信号
      bar('2025-01-03', 94, 96, 93, 94),     // 开盘 94 买入
      bar('2025-01-04', 95, 100, 95, 99.5),  // 卖出信号
      bar('2025-01-05', 99, 101, 98, 100),   // 开盘 99 卖出，完成 1 轮
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.doneCount).toBe(1);
    expect(t!.state).toBe('idle');
    expect(t!.buyPrice).toBeNull();
  });

  test('多轮循环：两轮完整往返 doneCount = 2', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      // 第 1 轮
      bar('2025-01-02', 100, 101, 99, 95),
      bar('2025-01-03', 94, 96, 93, 94),
      bar('2025-01-04', 95, 100, 95, 99.5),
      bar('2025-01-05', 99, 101, 98, 100),
      // 第 2 轮：收盘 95 再次触发（锚 100 × 0.97 = 97）
      bar('2025-01-06', 100, 101, 94, 95),
      bar('2025-01-07', 94, 96, 93, 94),
      bar('2025-01-08', 95, 100, 95, 99.5),
      bar('2025-01-09', 99, 101, 98, 100),
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.doneCount).toBe(2);
  });

  test('每笔主仓同时至多 1 个 T 单位（持有期间不再触发买入）', () => {
    const daily = [
      bar('2025-01-01', 100, 101, 99, 100),
      bar('2025-01-02', 100, 101, 99, 95),
      bar('2025-01-03', 94, 96, 93, 94),   // 买入 94
      bar('2025-01-04', 94, 95, 90, 91),   // 深跌但已持有 → 不再买入
      bar('2025-01-05', 91, 92, 90, 90),   // 仍持有
    ];
    const t = tOverlay(daily, '2025-01-01');
    expect(t!.state).toBe('holding');
    expect(t!.buyPrice).toBe(94);
    expect(t!.doneCount).toBe(0);
  });
});

describe('tOverlay · 边界与截断', () => {
  test('数据不足 2 根或无入场日返回 null', () => {
    expect(tOverlay([], '2025-01-01')).toBeNull();
    expect(tOverlay([bar('2025-01-01', 100, 101, 99, 100)], '2025-01-01')).toBeNull();
    expect(tOverlay(flat(5, 100), '')).toBeNull();
  });

  test('入场日不在数据范围内返回 null', () => {
    const daily = flat(5, 100);
    expect(tOverlay(daily, '2025-06-01')).toBeNull();
  });

  test('入场日早于日线窗口：truncated 标记 + 锚按可见数据近似', () => {
    const daily = flat(5, 100);
    const t = tOverlay(daily, '2024-12-01');
    expect(t).not.toBeNull();
    expect(t!.truncated).toBe(true);
  });

  test('自定义参数：k=0.08/j=0.05 旧口径仍可显式调用', () => {
    const daily = flat(5, 100);
    const t = tOverlay(daily, daily[0].date, 0.08, 0.05);
    expect(t!.triggerPrice).toBe(92); // 100 × 0.92
  });
});
