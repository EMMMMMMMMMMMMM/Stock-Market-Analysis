/**
 * 分时级预备信号 + 止损线盯守单测（设计方案 7.1，2026-09-01）：
 * - pendingDailySignal：live 注入对拍（预备 = 收盘后 realSignals 确认，零口径漂移）、
 *   末根当日快照替换而非追加、冷却继承（10 根内同向信号抑制）
 * - injectLiveWeek：本周末根现价修正（high/low 并集极值）、跨周/无效价原样返回
 * - stopWatchStep：盯守/接近/触及/跳空四级判定、棘轮只升不降、新入场重建、
 *   刺穿后回放识别（replay）、时间退出周保线盯守（止损优先）+ 次周清线
 * - sources 补记：仅 KDJ / 双源 / 三源组合标注（KDJ-only 弱化展示的判定依据）
 */
import { describe, expect, test } from 'vitest';
import { realSignals, pendingDailySignal, injectLiveWeek, stopWatchStep } from '../indicators';
import type { EngineTrade } from '../indicators';
import type { KLineItem } from '../types';

const bar = (date: string, o: number, h: number, l: number, c: number): KLineItem =>
  ({ date, open: o, high: h, low: l, close: c, volume: 1000 });
const d = (i: number) => `2025-01-${String((i % 28) + 1).padStart(2, '0')}`;

const flat = (n: number, base: number, start: number): KLineItem[] =>
  Array.from({ length: n }, (_, i) => bar(d(start + i), base, base + 0.2, base - 0.2, base));

/** 缓跌序列（第 n 根收于 base × 0.99^steps） */
const slide = (steps: number, decay: number, startDay = 0): KLineItem[] => {
  const out: KLineItem[] = [];
  let p = 100;
  for (let i = 0; i < steps; i++) {
    p *= decay;
    out.push(bar(d(startDay + i), p * 1.002, p * 1.004, p * 0.998, p));
  }
  return out;
};

/** 引擎持仓 mock（entry 10 / stop 9） */
const trade = (over: Partial<EngineTrade> = {}): EngineTrade => ({
  signalDate: '2025-01-06', entryDate: '2025-01-13', entryPrice: 10,
  exitDate: null, exitPrice: null, exitReason: '持仓中',
  stop: 9, weeksHeld: 3, netReturn: null, level: 'mid', atrRatio: 0.05,
  ...over,
});

describe('pendingDailySignal · live 注入对拍', () => {
  const hist = slide(35, 0.991);
  const p = hist[hist.length - 1].close;
  const today = '2025-02-10';
  const live = bar(today, p * 1.06, p * 1.062, p * 0.995, p * 1.055); // 当日大阳反弹

  test('预备 = 收盘后 realSignals 确认（对拍零漂移，三源 B）', () => {
    const pend = pendingDailySignal(hist, live);
    const confirm = realSignals([...hist, live]).filter((s) => s.date === today);
    expect(pend).toEqual(confirm);
    expect(pend).toHaveLength(1);
    expect(pend[0].type).toBe('B');
    expect(pend[0].sources).toEqual(['MACD', 'KDJ', 'RSI']);
  });

  test('当日延续下跌：无预备 B', () => {
    const down = bar(today, p * 0.999, p, p * 0.99, p * 0.99);
    expect(pendingDailySignal(hist, down)).toEqual([]);
  });

  test('末根已是当日快照：替换而非追加（与无快照序列等价）', () => {
    const snap = [...hist, bar(today, p, p * 1.002, p * 0.998, p)];
    expect(pendingDailySignal(snap, live)).toEqual(pendingDailySignal(hist, live));
  });

  test('冷却继承：10 根内已有同向信号 → 预备不出现', () => {
    // A 序列在 index 35 出 KDJ-only B，随后 5 根平盘 + 再反弹（间隔 5 < 冷却 10）
    const seqA = slide(35, 0.9915);
    seqA.push(bar(d(35), 73, 73.5, 72.5, 73));
    expect(realSignals(seqA).at(-1)?.date).toBe('2025-01-08'); // 前置：B 信号确在序列内
    const hist2 = [...seqA, ...flat(5, 73, 36)];
    const relive = bar('2025-02-10', 74, 74.5, 73.8, 74.2);
    expect(pendingDailySignal(hist2, relive)).toEqual([]);
  });
});

describe('injectLiveWeek · 周K live 注入', () => {
  const week = [...flat(34, 70, 0), bar('2025-02-10', 71, 71.5, 70.5, 71)];
  const today = '2025-02-10';

  test('本周末根：high/low 取并集极值、close = 现价', () => {
    const out = injectLiveWeek(week, 75, today);
    expect(out).toHaveLength(week.length);
    expect(out.at(-1)).toEqual({ date: today, open: 71, high: 75, low: 70.5, close: 75, volume: 1000 });
    expect(week.at(-1)?.close).toBe(71); // 原序列不被修改
  });

  test('末根非本周（跨周）：原样返回同一引用', () => {
    expect(injectLiveWeek(week, 75, '2025-03-03')).toBe(week);
  });

  test('现价无效：原样返回', () => {
    expect(injectLiveWeek(week, 0, today)).toBe(week);
  });
});

describe('stopWatchStep · 止损盯守状态机', () => {
  const open = trade();
  const today = '2026-09-01'; // 周二，本周一 2026-08-31

  test('距止损尚远 → watch（含距离 %）', () => {
    const { state, action } = stopWatchStep(null, { open, trades: [], price: 10.5, today });
    expect(state).toEqual({ entryDate: open.entryDate, lastStop: 9 });
    expect(action).toEqual({ kind: 'watch', stop: 9, distPct: 14.29 });
  });

  test('距止损 ≤2% → near', () => {
    const { action } = stopWatchStep(null, { open, trades: [], price: 9.1, today });
    expect(action).toEqual({ kind: 'near', stop: 9, distPct: 1.1 });
  });

  test('现价 ≤ 止损线 → hit（state 保留触线前值）', () => {
    const { state, action } = stopWatchStep(null, { open, trades: [], price: 8.95, today });
    expect(action).toEqual({ kind: 'hit', stop: 9 });
    expect(state?.lastStop).toBe(9);
  });

  test('开盘即破线 → gap（跳空优先于触及，同引擎回放顺序）', () => {
    const { action } = stopWatchStep(null, { open, trades: [], price: 8.95, today, todayOpen: 8.9 });
    expect(action).toEqual({ kind: 'gap', stop: 9, open: 8.9 });
  });

  test('棘轮：live 重算回落不降线（lastStop 只升不降）', () => {
    const prev = { entryDate: open.entryDate, lastStop: 9.5 };
    const { state, action } = stopWatchStep(prev, { open: trade({ stop: 9.2 }), trades: [], price: 10, today });
    expect(state?.lastStop).toBe(9.5);
    expect(action).toEqual({ kind: 'watch', stop: 9.5, distPct: 5 });
  });

  test('新入场（entryDate 变化）：以新 open 重建状态', () => {
    const prev = { entryDate: '2024-12-30', lastStop: 8 };
    const { state } = stopWatchStep(prev, { open, trades: [], price: 10.5, today });
    expect(state).toEqual({ entryDate: open.entryDate, lastStop: 9 });
  });

  test('刺穿后（open 消失 + trades 末笔本周止损退出）→ hit replay 供停机补记', () => {
    const trades = [trade({ exitDate: today, exitPrice: 9, exitReason: '止损' })];
    const { state, action } = stopWatchStep({ entryDate: open.entryDate, lastStop: 9 }, { open: null, trades, price: 8.9, today });
    expect(state).toBeNull();
    expect(action).toEqual({ kind: 'hit', stop: 9, replay: true });
  });

  test('时间退出周（第 20 周）保线盯守：现价距线远 → watch（引擎止损检查优先于时间退出）', () => {
    const trades = [trade({ exitDate: today, exitPrice: 10.5, exitReason: '时间退出' })];
    const prev = { entryDate: open.entryDate, lastStop: 9 };
    const { state, action } = stopWatchStep(prev, { open: null, trades, price: 10.5, today });
    expect(state).toBe(prev); // 冻结原状态（lastStop 不随 live 重算）
    expect(action).toEqual({ kind: 'watch', stop: 9, distPct: 14.29 });
  });

  test('时间退出周破线 → hit（止损先于时间退出出场）', () => {
    const trades = [trade({ exitDate: today, exitPrice: 10.5, exitReason: '时间退出' })];
    const { state, action } = stopWatchStep({ entryDate: open.entryDate, lastStop: 9 }, { open: null, trades, price: 8.9, today });
    expect(state?.lastStop).toBe(9);
    expect(action).toEqual({ kind: 'hit', stop: 9 });
  });

  test('时间退出周末后（次周）→ clear 清线停止监控', () => {
    const trades = [trade({ exitDate: today, exitPrice: 10.5, exitReason: '时间退出' })];
    const { state, action } = stopWatchStep({ entryDate: open.entryDate, lastStop: 9 }, { open: null, trades, price: 10.5, today: '2026-09-08' });
    expect(state).toBeNull();
    expect(action).toEqual({ kind: 'clear' });
  });

  test('无持仓无状态 → none', () => {
    expect(stopWatchStep(null, { open: null, trades: [], price: 10, today }).action).toEqual({ kind: 'none' });
  });

  test('todayOpen 缺省：按触及处理（不误判跳空）', () => {
    const { action } = stopWatchStep(null, { open, trades: [], price: 8.95, today, todayOpen: null });
    expect(action.kind).toBe('hit');
  });
});

describe('sources 补记 · 触发源标注', () => {
  test('仅 KDJ 触发：sources = ["KDJ"]（弱化展示判定口径）', () => {
    const seq = slide(35, 0.9915);
    seq.push(bar(d(35), 73, 73.5, 72.5, 73));
    const pts = realSignals(seq);
    expect(pts.at(-1)?.reason).toBe('KDJ 低位金叉');
    expect(pts.at(-1)?.sources).toEqual(['KDJ']);
  });

  test('双源组合：sources 与 reason 顺序一致且不含未触发源', () => {
    const seq = [...slide(40, 0.988)];
    let p = seq[seq.length - 1].close;
    for (let i = 0; i < 12; i++) { p *= 1.012; seq.push(bar(d(40 + i), p * 0.998, p * 1.003, p * 0.996, p)); }
    const pts = realSignals(seq);
    expect(pts.at(-1)?.reason).toBe('MACD 金叉 + KDJ 低位金叉');
    expect(pts.at(-1)?.sources).toEqual(['MACD', 'KDJ']);
  });

  test('三源组合：MACD + KDJ + RSI 全标注', () => {
    const hist = slide(35, 0.991);
    const p = hist[hist.length - 1].close;
    const live = bar('2025-02-10', p * 1.06, p * 1.062, p * 0.995, p * 1.055);
    const pts = realSignals([...hist, live]);
    expect(pts.at(-1)?.sources).toEqual(['MACD', 'KDJ', 'RSI']);
  });
});
