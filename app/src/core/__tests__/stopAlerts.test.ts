/**
 * 止损盯守事件评估单测（P2-① 设计方案 4.6/7.1）：
 * - 引擎持仓线四级判定（watch 无事件 / near warn / hit critical / gap critical）+ 消息文案与 key
 * - 棘轮只升不降（state 携带触线前高值）+ 保本/追踪上移标注
 * - 静态初始线兜底（引擎线缺失才启用）：hit / near / gap + 静态标注
 * - 回放补记跳过（末笔本周止损类退出 → 服务端权威，前端零事件）
 * - 时间退出周保线盯守（冻结 lastStop 继续 hit）
 * - 跌停附注（主板/创业板/ST/ETF 分档）
 */
import { describe, expect, test } from 'vitest';
import { evaluateStopAlerts } from '../stopAlerts';
import type { EngineTrade, StopWatchState } from '../indicators';
import type { KLineItem } from '../types';

const bar = (date: string, o: number, h: number, l: number, c: number): KLineItem =>
  ({ date, open: o, high: h, low: l, close: c, volume: 1000 });

/** 平盘周K（ATR14 = 0.4，末根收盘 70 → ratio = 0.4/70） */
const flatWeek = (n = 30): KLineItem[] =>
  Array.from({ length: n }, (_, i) => bar(`2026-0${(i % 8) + 1}-${String((i % 27) + 1).padStart(2, '0')}`, 70, 70.2, 69.8, 70));

const trade = (over: Partial<EngineTrade> = {}): EngineTrade => ({
  signalDate: '2026-07-27', entryDate: '2026-08-03', entryPrice: 10,
  exitDate: null, exitPrice: null, exitReason: '持仓中',
  stop: 9, weeksHeld: 3, netReturn: null, level: 'mid', atrRatio: 0.05,
  ...over,
});

const st = (over: Partial<StopWatchState> = {}): StopWatchState =>
  ({ entryDate: '2026-08-03', lastStop: 9, ...over });

const TODAY = '2026-09-02';

/** 便捷入口：仅填关键差异字段 */
const run = (over: Partial<Parameters<typeof evaluateStopAlerts>[0]>) =>
  evaluateStopAlerts({
    code: '600000', name: '浦发银行', avgCost: 0,
    price: 9.15, open: 9.5, changePct: -1,
    eng: { openTrade: trade(), trades: [] },
    weekLive: flatWeek(), prev: null, today: TODAY,
    ...over,
  });

describe('引擎持仓线 · 四级判定', () => {
  test('watch（距止损 8%+）：零事件，棘轮状态建立', () => {
    const r = run({ price: 9.8, open: 9.9 });
    expect(r.alerts).toEqual([]);
    expect(r.state).toEqual({ entryDate: '2026-08-03', lastStop: 9 });
  });

  test('near（≤2%）：warn 事件 + key 与文案', () => {
    const r = run({ price: 9.15, open: 9.5 });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatchObject({ key: 'stop|600000|near|2026-09-02', kind: 'near', level: 'warn' });
    expect(r.alerts[0].message).toContain('现价 9.15 距止损线 9 仅 1.64%');
  });

  test('hit：critical 事件', () => {
    const r = run({ price: 8.95, open: 9.6 });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatchObject({ key: 'stop|600000|hit|2026-09-02', kind: 'hit', level: 'critical' });
    expect(r.alerts[0].message).toContain('现价 8.95 跌破止损线 9');
  });

  test('gap（开盘即破线）：critical 事件，按开盘价口径', () => {
    const r = run({ price: 9.5, open: 8.9 });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatchObject({ key: 'stop|600000|gap|2026-09-02', kind: 'gap', level: 'critical' });
    expect(r.alerts[0].message).toContain('开盘 8.90 跳空跌破止损线 9');
  });
});

describe('引擎持仓线 · 棘轮与上移标注', () => {
  test('棘轮只升不降：prev 高值参与判定', () => {
    const r = run({ price: 9.3, open: 9.6, prev: st({ lastStop: 9.5 }) });
    expect(r.alerts[0].message).toContain('止损线 9.5');
    expect(r.state).toEqual({ entryDate: '2026-08-03', lastStop: 9.5 });
  });

  test('止损线 ≥ 入场价：标注已上移至保本/追踪线', () => {
    const r = run({ eng: { openTrade: trade({ stop: 10.5 }), trades: [] }, price: 10.4, open: 10.6 });
    expect(r.alerts[0].message).toContain('已上移至保本/追踪线');
  });
});

describe('静态初始线 · 兜底', () => {
  // ratio = 0.4/70 ≈ 0.005714：avgCost 100 / price 80 → stop = 100 − 2.5×ratio×80 ≈ 98.86
  test('引擎无持仓且用户持有 → 静态 hit（含静态标注）', () => {
    const r = run({ eng: { openTrade: null, trades: [] }, avgCost: 100, price: 80, open: 99.5 });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatchObject({ key: 'stop|600000|hit|2026-09-02', kind: 'hit', level: 'critical' });
    expect(r.alerts[0].message).toContain('跌破静态止损线 98.86');
    expect(r.alerts[0].message).toContain('静态初始线');
  });

  test('静态 near：warn + 距离文案', () => {
    const r = run({ eng: { openTrade: null, trades: [] }, avgCost: 100, price: 99.3, open: 99.4 });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0].kind).toBe('near');
    expect(r.alerts[0].level).toBe('warn');
    expect(r.alerts[0].message).toMatch(/距静态止损线 [\d.]+ 仅 [\d.]+%/);
  });

  test('静态 gap：开盘 ≤ 静态线', () => {
    const r = run({ eng: { openTrade: null, trades: [] }, avgCost: 100, price: 99, open: 90 });
    expect(r.alerts[0]).toMatchObject({ kind: 'gap', level: 'critical' });
    expect(r.alerts[0].message).toContain('跳空跌破静态止损线');
  });

  test('引擎持仓线存在时静态线不启用（价格远离无事件）', () => {
    const r = run({ avgCost: 100, price: 9.8, open: 9.9 });
    expect(r.alerts).toEqual([]);
  });
});

describe('回放补记 · 前端跳过（服务端权威）', () => {
  test('末笔本周止损退出：hit 补记跳过 + 状态清除 + 静态不叠加', () => {
    const r = run({
      eng: { openTrade: null, trades: [trade({ exitDate: '2026-09-01', exitPrice: 8.9, exitReason: '止损', netReturn: -10 })] },
      prev: st(), price: 8.5, open: 9.4,
    });
    expect(r.alerts).toEqual([]);
    expect(r.state).toBeNull();
  });

  test('末笔本周跳空止损：gap 补记跳过（avgCost 0 时静态线也不触发）', () => {
    const r = run({
      eng: { openTrade: null, trades: [trade({ exitDate: '2026-09-01', exitPrice: 8.8, exitReason: '跳空止损', netReturn: -11 })] },
      prev: st(), price: 8.9, open: 9.4,
    });
    expect(r.alerts).toEqual([]);
    expect(r.state).toBeNull();
  });

  test('末笔为上周止损退出（非本周）：清状态零事件', () => {
    const r = run({
      eng: { openTrade: null, trades: [trade({ exitDate: '2026-08-21', exitPrice: 8.9, exitReason: '止损', netReturn: -10 })] },
      prev: st(), price: 8.5, open: 9.4,
    });
    expect(r.alerts).toEqual([]);
    expect(r.state).toBeNull();
  });
});

describe('时间退出周 · 保线盯守', () => {
  test('冻结 lastStop 继续判定 hit（止损优先于时间退出记账）', () => {
    const r = run({
      eng: { openTrade: null, trades: [trade({ exitDate: '2026-09-01', exitPrice: 9.2, exitReason: '时间退出', netReturn: -8 })] },
      prev: st(), price: 8.5, open: 9.4,
    });
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatchObject({ kind: 'hit', level: 'critical' });
    expect(r.alerts[0].message).toContain('止损线 9');
    expect(r.state).toEqual(st());
  });
});

describe('跌停附注', () => {
  test('主板跌破 −10% 附注排队卖出', () => {
    const r = run({ price: 8.95, open: 9.6, changePct: -10.05 });
    expect(r.alerts[0].message).toContain('已跌停，止损单或无法成交');
  });

  test('创业板阈值 20：−10% 不附注', () => {
    const r = run({ code: '300750', name: '宁德时代', price: 8.95, open: 9.6, changePct: -10.05 });
    expect(r.alerts[0].message).not.toContain('已跌停');
  });

  test('ETF 无附注（品种繁杂返回 null）', () => {
    const r = run({ code: '510300', name: '沪深300ETF', price: 8.95, open: 9.6, changePct: -10.05 });
    expect(r.alerts[0].message).not.toContain('已跌停');
  });
});
