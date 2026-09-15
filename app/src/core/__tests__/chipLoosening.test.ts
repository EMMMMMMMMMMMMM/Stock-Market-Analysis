import { describe, expect, test } from 'vitest';
import { buildChipLooseningEvents, chipInputQuality, chipLooseningDay, runChipStateMachine, supportsChipLooseningCode } from '../chipLoosening';
import type { ChipLooseningFactor } from '../chipLoosening';
import type { ChipLooseningState } from '../chipLoosening';
import type { KLineItem } from '../types';

type BarPatch = Partial<KLineItem>;

const DAY_MS = 86_400_000;
const START_MS = Date.parse('2024-01-01T00:00:00Z');

function dateAt(index: number): string {
  return new Date(START_MS + index * DAY_MS).toISOString().slice(0, 10);
}

function barAt(index: number, patch: BarPatch = {}): KLineItem {
  const close = 100 + index * 0.02;
  const open = close - 0.04;
  return {
    date: dateAt(index),
    open,
    high: Math.max(open, close) + 0.6,
    low: Math.min(open, close) - 0.6,
    close,
    volume: 1000,
    ...patch,
  };
}

function barsOf(count: number, patchOf: (index: number) => BarPatch = () => ({})): KLineItem[] {
  return Array.from({ length: count }, (_, index) => barAt(index, patchOf(index)));
}

function patchBars(bars: readonly KLineItem[], patches: Record<number, BarPatch>): KLineItem[] {
  return bars.map((bar, index) => ({ ...bar, ...patches[index] }));
}

function factorOf(bars: readonly KLineItem[], key: ChipLooseningFactor['key']): ChipLooseningFactor {
  const factor = chipLooseningDay(bars, bars.length - 1).factors.find((it) => it.key === key);
  if (!factor) throw new Error(`missing factor ${key}`);
  return factor;
}

function abBars(options: {
  prevVolume?: number;
  lastVolume?: number;
  lastClose?: number;
  lastHigh?: number;
  lastLow?: number;
  bearish?: number[];
} = {}): KLineItem[] {
  const {
    prevVolume = 1000,
    lastVolume = 2000,
    lastClose = 100.5,
    lastHigh = 105,
    lastLow = 95,
    bearish = [],
  } = options;
  const bearishSet = new Set(bearish);
  const patches: Record<number, BarPatch> = {};
  for (let index = 95; index <= 114; index++) {
    patches[index] = { open: 99.9, high: 101, low: 99, close: 100, volume: prevVolume };
  }
  for (let index = 115; index <= 119; index++) {
    const open = bearishSet.has(index) ? lastClose + 0.2 : Math.max(lastLow, lastClose - 0.2);
    patches[index] = { open, high: lastHigh, low: lastLow, close: lastClose, volume: lastVolume };
  }
  return patchBars(barsOf(120), patches);
}

function cBars(lastFive: BarPatch[]): KLineItem[] {
  const patches: Record<number, BarPatch> = {};
  lastFive.forEach((patch, offset) => {
    patches[115 + offset] = patch;
  });
  return patchBars(barsOf(120), patches);
}

const NORMAL_C_BAR: BarPatch = { open: 100, high: 101, low: 99, close: 100.5 };
const WEAK_CLOSE_BAR: BarPatch = { open: 94, high: 94, low: 90, close: 91.25 };
const LONG_SHADOW_BAR: BarPatch = { open: 100, high: 110, low: 100, close: 104 };
const EQUAL_BODY_SHADOW_BAR: BarPatch = { open: 100, high: 108, low: 100, close: 104 };
const ONE_PRICE_BAR: BarPatch = { open: 100, high: 100, low: 100, close: 100 };

function tpBar(index: number, tp: number, volume = 1000): KLineItem {
  return barAt(index, { open: tp, high: tp + 0.3, low: tp - 0.3, close: tp, volume });
}

function dBars(
  oldTp: (index: number) => number = () => 100,
  recentTp: (index: number) => number = () => 106,
  volumeOf: (index: number) => number = () => 1000,
): KLineItem[] {
  return Array.from({ length: 120 }, (_, index) => {
    const tp = index <= 99 ? oldTp(index) : recentTp(index);
    return tpBar(index, tp, volumeOf(index));
  });
}

function closeBar(index: number, close: number, patch: BarPatch = {}): KLineItem {
  return barAt(index, {
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 1000,
    ...patch,
  });
}

function eBars(options: {
  currentClose: number;
  currentPatch?: BarPatch;
  prev10Close?: number;
  high20Close?: number;
}): KLineItem[] {
  const { currentClose, currentPatch = {}, prev10Close = 100, high20Close } = options;
  return Array.from({ length: 120 }, (_, index) => {
    if (index === 119) return closeBar(index, currentClose, currentPatch);
    if (high20Close != null && index === 100) return closeBar(index, high20Close);
    if (index >= 109) return closeBar(index, prev10Close);
    return closeBar(index, 100);
  });
}

function stateVolumeBars(options: {
  lastVolume: number;
  lastClose?: number;
  currentClose?: number;
  bearishCurrent?: boolean;
}): KLineItem[] {
  const { lastVolume, lastClose = 100.5, currentClose = lastClose, bearishCurrent = false } = options;
  const patches: Record<number, BarPatch> = {};
  for (let index = 95; index <= 114; index++) {
    patches[index] = { open: 100, high: 101, low: 99, close: 100, volume: 1000 };
  }
  for (let index = 115; index <= 118; index++) {
    patches[index] = { open: lastClose - 0.2, high: 101.2, low: 99, close: lastClose, volume: lastVolume };
  }
  patches[119] = {
    open: bearishCurrent ? currentClose + 0.2 : currentClose - 0.2,
    high: 101.2,
    low: 99,
    close: currentClose,
    volume: lastVolume,
  };
  return patchBars(barsOf(120), patches);
}

function stateHighScoreBars(options: { currentClose?: number; highOutlier?: boolean } = {}): KLineItem[] {
  const { currentClose = 106, highOutlier = false } = options;
  const bars = Array.from({ length: 120 }, (_, index) => {
    if (index <= 99) return closeBar(index, 100);
    if (index < 119) return closeBar(index, 106, { open: 106.2, high: 107, low: 105, volume: index >= 115 ? 2000 : 1000 });
    return closeBar(index, currentClose, { open: currentClose + 0.2, high: 107, low: currentClose - 1, volume: 2000 });
  });
  return highOutlier ? patchBars(bars, { 0: { high: 130 } }) : bars;
}

function replayConfirmedTailBars(confirmedIndex: number): KLineItem[] {
  const bars = barsOf(320, () => ({ open: 100, high: 101, low: 99, close: 100, volume: 1000 }));
  const local = stateHighScoreBars({ currentClose: 105 });
  const start = confirmedIndex - 119;
  return patchBars(bars, Object.fromEntries(
    local.map((bar, index) => [start + index, {
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    }]),
  ));
}

function stepsOf(raw: (ChipLooseningState | null)[]) {
  return raw.map((it, index) => ({ asOf: dateAt(index), raw: it, idx: index + 100 }));
}

describe('chipLoosening · 测试夹具工厂', () => {
  test('should build reusable 120-bar legal daily fixtures', () => {
    const bars = barsOf(120);

    expect(bars).toHaveLength(120);
    expect(chipInputQuality(bars)).toStrictEqual({ quality: 'ok', volumeValid: true });
    expect(buildChipLooseningEvents(bars).firstComputableIdx).toBe(119);
  });

  test('should build reusable 320-bar replay fixtures', () => {
    const bars = barsOf(320);
    const replay = buildChipLooseningEvents(bars, 'test-fixture');

    expect(bars).toHaveLength(320);
    expect(replay.signal.dataQuality).toMatchObject({
      quality: 'ok',
      sampleBars: 320,
      priceMode: 'test-fixture',
      volumeValid: true,
    });
    expect(replay.rawLevel).toHaveLength(320);
    expect(replay.decile).toHaveLength(320);
  });

  test('should patch only targeted bars while preserving legal OHLC defaults', () => {
    const bars = patchBars(barsOf(120), {
      119: { close: 110, high: 111, low: 109, open: 110.5, volume: 5000 },
    });

    expect(bars[118].volume).toBe(1000);
    expect(bars[119]).toMatchObject({ close: 110, high: 111, low: 109, open: 110.5, volume: 5000 });
    expect(chipInputQuality(bars).quality).toBe('ok');
  });
});

describe('chipLoosening · A/B 因子', () => {
  test.each([
    [1490, 1.49, 0],
    [1500, 1.5, 15],
    [2000, 2, 25],
  ])('should score A by 5/20-day volume ratio boundary %s', (lastVolume, expectedRatio, expectedScore) => {
    const factor = factorOf(abBars({ lastVolume }), 'A');

    expect(factor.score).toBe(expectedScore);
    expect(factor.values.volRatio5 as number).toBeCloseTo(expectedRatio, 6);
  });

  test('should give A zero when the previous 20-day volume denominator is zero', () => {
    const factor = factorOf(abBars({ prevVolume: 0, lastVolume: 2000 }), 'A');

    expect(factor.score).toBe(0);
    expect(factor.values.volRatio5).toBeNull();
  });

  test('should require A score before B can score', () => {
    const factor = factorOf(abBars({ lastVolume: 1000 }), 'B');

    expect(factor.score).toBe(0);
    expect(factor.values.ret5 as number).toBeCloseTo(0.005, 6);
    expect(factor.values.efficiency5 as number).toBeLessThanOrEqual(0.35);
  });

  test('should score B base points when A passes and price efficiency is low', () => {
    const factor = factorOf(abBars(), 'B');

    expect(factor.score).toBe(15);
    expect(factor.values.ret5 as number).toBeCloseTo(0.005, 6);
    expect(factor.values.range5 as number).toBeCloseTo(0.1, 6);
    expect(factor.values.efficiency5 as number).toBeCloseTo(0.05, 6);
    expect(factor.values.bearish5).toBe(0);
    expect(factor.values.lastBear).toBe(false);
  });

  test('should add B bearish bonus for at least two bearish days', () => {
    const factor = factorOf(abBars({ bearish: [115, 118] }), 'B');

    expect(factor.score).toBe(25);
    expect(factor.values.bearish5).toBe(2);
    expect(factor.values.lastBear).toBe(false);
  });

  test('should add B bearish bonus when the last day is bearish', () => {
    const factor = factorOf(abBars({ bearish: [119] }), 'B');

    expect(factor.score).toBe(25);
    expect(factor.values.bearish5).toBe(1);
    expect(factor.values.lastBear).toBe(true);
  });

  test('should reject B when ret5 is above 2 percent', () => {
    const factor = factorOf(abBars({ lastClose: 103, lastHigh: 106, lastLow: 94 }), 'B');

    expect(factor.score).toBe(0);
    expect(factor.values.ret5 as number).toBeCloseTo(0.03, 6);
  });

  test('should reject B when efficiency5 is above 0.35', () => {
    const factor = factorOf(abBars({ lastClose: 101, lastHigh: 101.1, lastLow: 100.9 }), 'B');

    expect(factor.score).toBe(0);
    expect(factor.values.ret5 as number).toBeCloseTo(0.01, 6);
    expect(factor.values.range5 as number).toBeCloseTo(0.002, 6);
    expect(factor.values.efficiency5 as number).toBeGreaterThan(0.35);
  });
});

describe('chipLoosening · C 因子', () => {
  test('should require at least two weak-close days before scoring', () => {
    const oneWeak = factorOf(cBars([WEAK_CLOSE_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR]), 'C');
    const twoWeak = factorOf(cBars([WEAK_CLOSE_BAR, WEAK_CLOSE_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR]), 'C');

    expect(oneWeak.score).toBe(0);
    expect(oneWeak.values).toMatchObject({ weakCloseDays: 1, shadowDays: 0 });
    expect(twoWeak.score).toBe(10);
    expect(twoWeak.values).toMatchObject({ weakCloseDays: 2, shadowDays: 0 });
  });

  test('should require at least two long-upper-shadow days before scoring', () => {
    const oneShadow = factorOf(cBars([LONG_SHADOW_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR]), 'C');
    const twoShadow = factorOf(cBars([LONG_SHADOW_BAR, LONG_SHADOW_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR]), 'C');

    expect(oneShadow.score).toBe(0);
    expect(oneShadow.values).toMatchObject({ weakCloseDays: 0, shadowDays: 1 });
    expect(twoShadow.score).toBe(10);
    expect(twoShadow.values).toMatchObject({ weakCloseDays: 0, shadowDays: 2 });
  });

  test('should add weak-close and long-shadow scores independently', () => {
    const factor = factorOf(cBars([WEAK_CLOSE_BAR, WEAK_CLOSE_BAR, LONG_SHADOW_BAR, LONG_SHADOW_BAR, NORMAL_C_BAR]), 'C');

    expect(factor.score).toBe(20);
    expect(factor.values).toMatchObject({ weakCloseDays: 2, shadowDays: 2 });
  });

  test('should not count upper shadow when upper length equals body length', () => {
    const factor = factorOf(cBars([EQUAL_BODY_SHADOW_BAR, EQUAL_BODY_SHADOW_BAR, NORMAL_C_BAR, NORMAL_C_BAR, NORMAL_C_BAR]), 'C');

    expect(factor.score).toBe(0);
    expect(factor.values).toMatchObject({ weakCloseDays: 0, shadowDays: 0 });
  });

  test('should exclude one-price bars from weak-close and shadow counts', () => {
    const factor = factorOf(cBars([ONE_PRICE_BAR, ONE_PRICE_BAR, WEAK_CLOSE_BAR, LONG_SHADOW_BAR, NORMAL_C_BAR]), 'C');

    expect(factor.score).toBe(0);
    expect(factor.values).toMatchObject({ weakCloseDays: 1, shadowDays: 1 });
  });
});

describe('chipLoosening · D 因子与 costBand', () => {
  test('should score center shift and recent top-volume share independently', () => {
    const factor = factorOf(dBars(() => 100, () => 106), 'D');

    expect(factor.score).toBe(20);
    expect(factor.values.centerRecent as number).toBeCloseTo(106, 6);
    expect(factor.values.centerShift as number).toBeCloseTo(0.06, 6);
    expect(factor.values.topShare as number).toBeCloseTo(1, 6);
  });

  test('should use t-119..t-20 as old window and t-19..t as recent window', () => {
    const factor = factorOf(dBars(
      (index) => (index === 99 ? 80 : 100),
      (index) => (index === 100 ? 120 : 100),
    ), 'D');

    expect(factor.values.centerRecent as number).toBeCloseTo(101, 6);
    expect(factor.values.centerShift as number).toBeCloseTo(101 / 99.8 - 1, 6);
  });

  test('should score topShare at the 35 percent closed boundary', () => {
    const factor = factorOf(dBars(
      () => 100,
      (index) => (index < 107 ? 108 : 100),
    ), 'D');

    expect(factor.score).toBe(10);
    expect(factor.values.centerShift as number).toBeCloseTo(0.028, 6);
    expect(factor.values.topShare as number).toBeCloseTo(0.35, 6);
  });

  test('should choose the lower price band when recent band volume ties', () => {
    const day = chipLooseningDay(dBars(
      () => 100,
      (index) => (index < 110 ? 102 : 108),
    ), 119);
    const factor = day.factors.find((it) => it.key === 'D')!;

    expect(factor.values.centerRecent as number).toBeCloseTo(105, 6);
    expect(day.costBand?.low).toBeCloseTo(101.85, 6);
    expect(day.costBand?.high).toBeCloseTo(102.5666667, 6);
    expect(day.costBand?.center).toBeCloseTo(105, 6);
  });

  test('should mark D invalid when the recent volume denominator is zero', () => {
    const day = chipLooseningDay(dBars(
      () => 100,
      () => 106,
      (index) => (index <= 99 ? 1000 : 0),
    ), 119);
    const factor = day.factors.find((it) => it.key === 'D')!;

    expect(factor.score).toBe(0);
    expect(factor.values).toMatchObject({ centerShift: null, topShare: null, centerRecent: null });
    expect(day.costBand).toBeUndefined();
  });
});

describe('chipLoosening · E 因子', () => {
  test('should score when close breaks the previous 10-day lowest close', () => {
    const factor = factorOf(eBars({ currentClose: 99.9 }), 'E');

    expect(factor.score).toBe(10);
    expect(factor.values).toMatchObject({ breakClose10: true, dropFromHigh20: false });
  });

  test('should score when close drops at least 3 percent from the 20-day close high', () => {
    const factor = factorOf(eBars({ currentClose: 106.7, high20Close: 110 }), 'E');

    expect(factor.score).toBe(10);
    expect(factor.values).toMatchObject({ breakClose10: false, dropFromHigh20: true });
  });

  test('should ignore intraday low when close recovers above confirmation levels', () => {
    const factor = factorOf(eBars({ currentClose: 100.5, currentPatch: { low: 50 } }), 'E');

    expect(factor.score).toBe(0);
    expect(factor.values).toMatchObject({ breakClose10: false, dropFromHigh20: false });
  });

  test('should not stack score when both E paths are true', () => {
    const factor = factorOf(eBars({ currentClose: 99.9, high20Close: 110 }), 'E');

    expect(factor.score).toBe(10);
    expect(factor.values).toMatchObject({ breakClose10: true, dropFromHigh20: true });
  });
});

describe('chipLoosening · 原始状态', () => {
  test('should suppress rawState when highZone is false even with high score', () => {
    const day = chipLooseningDay(stateHighScoreBars({ currentClose: 105, highOutlier: true }), 119);

    expect(day.highZone).toBe(false);
    expect(day.score).toBeGreaterThanOrEqual(80);
    expect(day.rawState).toBe('none');
  });

  test('should enter watch at the 40-point closed boundary', () => {
    const day = chipLooseningDay(stateVolumeBars({ lastVolume: 1500, bearishCurrent: true }), 119);

    expect(day.highZone).toBe(true);
    expect(day.score).toBe(40);
    expect(day.rawState).toBe('watch');
  });

  test('should enter warning at the 60-point closed boundary', () => {
    const day = chipLooseningDay(stateVolumeBars({
      lastVolume: 2000,
      currentClose: 99.9,
      bearishCurrent: true,
    }), 119);

    expect(day.highZone).toBe(true);
    expect(day.score).toBe(60);
    expect(day.rawState).toBe('warning');
  });

  test('should keep 80-point score as warning when E is not hit', () => {
    const day = chipLooseningDay(stateHighScoreBars(), 119);

    expect(day.highZone).toBe(true);
    expect(day.score).toBe(80);
    expect(day.factors.find((it) => it.key === 'E')?.score).toBe(0);
    expect(day.rawState).toBe('warning');
  });

  test('should confirm only when score is at least 80 and E is hit', () => {
    const day = chipLooseningDay(stateHighScoreBars({ currentClose: 105 }), 119);

    expect(day.highZone).toBe(true);
    expect(day.score).toBeGreaterThanOrEqual(80);
    expect(day.factors.find((it) => it.key === 'E')?.score).toBe(10);
    expect(day.rawState).toBe('confirmed');
  });
});

describe('runChipStateMachine · 事件创建与升级', () => {
  test('should create an event on the first non-none raw state', () => {
    const result = runChipStateMachine(stepsOf(['none', 'watch', 'watch']));

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      detectedAt: dateAt(1),
      detectedIdx: 101,
      confirmedAt: null,
      maxRawState: 'watch',
      endedAt: null,
      open: true,
    });
    expect(result.states).toStrictEqual(['none', 'watch', 'watch']);
  });

  test('should upgrade maxRawState without downgrading the event level', () => {
    const result = runChipStateMachine(stepsOf(['none', 'watch', 'warning', 'watch']));

    expect(result.events).toHaveLength(1);
    expect(result.events[0].detectedAt).toBe(dateAt(1));
    expect(result.events[0].maxRawState).toBe('warning');
    expect(result.states).toStrictEqual(['none', 'watch', 'warning', 'watch']);
  });

  test('should keep first confirmedAt when confirmed appears again later', () => {
    const result = runChipStateMachine(stepsOf(['watch', 'confirmed', 'warning', 'confirmed']));

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      detectedAt: dateAt(0),
      detectedIdx: 100,
      confirmedAt: dateAt(1),
      maxRawState: 'confirmed',
      endedAt: null,
      open: true,
    });
  });
});

describe('runChipStateMachine · none 消失去抖', () => {
  test('should keep the previous shown state and mark pendingRelease on the first two none days', () => {
    const result = runChipStateMachine(stepsOf(['watch', 'none', 'none']));

    expect(result.states).toStrictEqual(['watch', 'watch', 'watch']);
    expect(result.pendingRelease).toStrictEqual([false, true, true]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ open: true, endedAt: null });
  });

  test('should end the event and return to none on the third consecutive none day', () => {
    const result = runChipStateMachine(stepsOf(['warning', 'none', 'none', 'none']));

    expect(result.states).toStrictEqual(['warning', 'warning', 'warning', 'none']);
    expect(result.pendingRelease).toStrictEqual([false, true, true, false]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      detectedAt: dateAt(0),
      endedAt: dateAt(3),
      open: false,
      maxRawState: 'warning',
    });
  });
});

describe('runChipStateMachine · confirmed 确认保留', () => {
  test('should count the confirmed day as day 1 and hold for 10 effective days', () => {
    const result = runChipStateMachine(stepsOf(['confirmed', ...new Array(10).fill('none')]));

    expect(result.states.slice(0, 10)).toStrictEqual(new Array(10).fill('confirmed'));
    expect(result.confirmationHeld.slice(0, 10)).toStrictEqual([false, ...new Array(9).fill(true)]);
    expect(result.pendingRelease.slice(0, 10)).toStrictEqual(new Array(10).fill(false));
    expect(result.states[10]).toBe('confirmed');
    expect(result.confirmationHeld[10]).toBe(false);
    expect(result.pendingRelease[10]).toBe(true);
  });

  test('should not reset the 10-day clock when confirmed appears again during retention', () => {
    const result = runChipStateMachine(stepsOf([
      'confirmed',
      'none',
      'none',
      'none',
      'none',
      'confirmed',
      'none',
      'none',
      'none',
      'none',
      'none',
    ]));

    expect(result.events).toHaveLength(1);
    expect(result.events[0].confirmedAt).toBe(dateAt(0));
    expect(result.states).toStrictEqual(new Array(11).fill('confirmed'));
    expect(result.confirmationHeld).toStrictEqual([false, true, true, true, true, false, true, true, true, true, false]);
    expect(result.pendingRelease[10]).toBe(true);
  });
});

describe('buildChipLooseningEvents · 重放入口', () => {
  test('should expose terminal replay state from the state machine on 320 bars', () => {
    const replay = buildChipLooseningEvents(replayConfirmedTailBars(310), 'unit-test');

    expect(replay.rawLevel).toHaveLength(320);
    expect(replay.decile).toHaveLength(320);
    expect(replay.firstComputableIdx).toBe(119);
    expect(replay.rawLevel[308]).toBe(2);
    expect(replay.rawLevel[310]).toBe(3);
    expect(replay.rawLevel[319]).toBe(0);
    expect(replay.decile[319]).not.toBe(255);
    expect(replay.signal).toMatchObject({
      asOf: dateAt(319),
      rawState: 'none',
      state: 'confirmed',
      confirmed: false,
      confirmationHeld: true,
      pendingRelease: false,
      detectedAt: dateAt(308),
      confirmedAt: dateAt(310),
      historyTruncated: false,
      dataQuality: {
        quality: 'ok',
        sampleBars: 320,
        priceMode: 'unit-test',
        volumeValid: true,
      },
    });
    expect(replay.events).toHaveLength(1);
    expect(replay.events[0]).toMatchObject({
      detectedAt: dateAt(308),
      detectedIdx: 308,
      confirmedAt: dateAt(310),
      maxRawState: 'confirmed',
      endedAt: null,
      open: true,
    });
  });

  test('should expose pending release after confirmation retention ends', () => {
    const replay = buildChipLooseningEvents(replayConfirmedTailBars(309));

    expect(replay.signal).toMatchObject({
      asOf: dateAt(319),
      rawState: 'none',
      state: 'confirmed',
      confirmed: false,
      confirmationHeld: false,
      pendingRelease: true,
      detectedAt: dateAt(307),
      confirmedAt: dateAt(309),
      historyTruncated: false,
    });
  });

  test('should mark historyTruncated when the open event starts at the first computable day', () => {
    const replay = buildChipLooseningEvents(stateVolumeBars({ lastVolume: 1500, bearishCurrent: true }));

    expect(replay.firstComputableIdx).toBe(119);
    expect(replay.rawLevel[118]).toBe(255);
    expect(replay.rawLevel[119]).toBe(1);
    expect(replay.decile[119]).not.toBe(255);
    expect(replay.signal).toMatchObject({
      asOf: dateAt(119),
      rawState: 'watch',
      state: 'watch',
      detectedAt: dateAt(119),
      historyTruncated: true,
    });
    expect(replay.events[0]).toMatchObject({
      detectedAt: dateAt(119),
      detectedIdx: 119,
      maxRawState: 'watch',
      open: true,
    });
  });
});

describe('supportsChipLooseningCode · 适用代码分类', () => {
  test.each([
    ['sz000001'],
    ['sz001696'],
    ['sz002475'],
    ['sz003816'],
    ['sz300750'],
    ['sz301269'],
    ['sh600519'],
    ['sh601318'],
    ['sh603259'],
    ['sh605499'],
    ['sh688981'],
    ['sh689009'],
    ['bj430047'],
    ['bj830799'],
    ['bj870199'],
    ['bj883171'],
    ['bj920065'],
    ['000001'],
    ['600519'],
    ['920065'],
  ])('should support A-share stock code %s', (code) => {
    expect(supportsChipLooseningCode(code)).toBe(true);
  });

  test.each([
    [''],
    ['T000001'],
    ['105.AAPL'],
    ['116.00700'],
    ['100.NDX'],
    ['sh000001'],
    ['sh000300'],
    ['sz399001'],
    ['sh880001'],
    ['sh881157'],
    ['510300'],
    ['560050'],
    ['588000'],
    ['159915'],
    ['161725'],
    ['508000'],
    ['180101'],
    ['113050'],
    ['127012'],
    ['900901'],
    ['200058'],
  ])('should reject unsupported code %s', (code) => {
    expect(supportsChipLooseningCode(code)).toBe(false);
  });
});

describe('chipLoosening · 数据质量分支', () => {
  test('should mark fewer than 120 bars as insufficient', () => {
    const bars = barsOf(119);
    const replay = buildChipLooseningEvents(bars, 'quality-test');

    expect(chipInputQuality(bars)).toStrictEqual({
      quality: 'insufficient',
      reason: '至少需要 120 根日K（当前 119 根）',
      volumeValid: false,
    });
    expect(replay.signal.dataQuality).toMatchObject({
      quality: 'insufficient',
      sampleBars: 119,
      priceMode: 'quality-test',
      volumeValid: false,
    });
    expect(replay.events).toHaveLength(0);
    expect([...replay.rawLevel]).toStrictEqual(new Array(119).fill(255));
    expect([...replay.decile]).toStrictEqual(new Array(119).fill(255));
    expect(replay.firstComputableIdx).toBe(-1);
  });

  test.each([
    ['duplicate date', { 80: { date: dateAt(79) } }],
    ['non-finite price', { 50: { close: Number.NaN } }],
    ['illegal OHLC order', { 50: { open: 100, high: 99, low: 98, close: 100 } }],
    ['negative volume', { 50: { volume: -1 } }],
  ])('should mark %s as invalid', (_name, patches) => {
    const bars = patchBars(barsOf(120), patches);
    const replay = buildChipLooseningEvents(bars);

    expect(chipInputQuality(bars).quality).toBe('invalid');
    expect(replay.signal.dataQuality.quality).toBe('invalid');
    expect(replay.signal.score).toBe(0);
    expect(replay.events).toHaveLength(0);
    expect([...replay.rawLevel]).toStrictEqual(new Array(120).fill(255));
    expect([...replay.decile]).toStrictEqual(new Array(120).fill(255));
    expect(replay.firstComputableIdx).toBe(-1);
  });

  test('should mark long trading gaps in the latest 120 bars as limited', () => {
    const bars = patchBars(barsOf(120), { 119: { date: dateAt(140) } });
    const replay = buildChipLooseningEvents(bars);

    expect(chipInputQuality(bars).quality).toBe('ok');
    expect(replay.signal.dataQuality).toMatchObject({
      quality: 'limited',
      sampleBars: 120,
      volumeValid: true,
    });
    expect(replay.signal.dataQuality.reason).toBe('近 120 根内相邻交易日间隔超过 20 个自然日');
    expect(replay.signal.score).toBe(0);
    expect(replay.events).toHaveLength(0);
    expect([...replay.rawLevel]).toStrictEqual(new Array(120).fill(255));
    expect([...replay.decile]).toStrictEqual(new Array(120).fill(255));
    expect(replay.firstComputableIdx).toBe(-1);
  });

  test('should mark fewer than 100 positive-volume days as limited', () => {
    const bars = barsOf(120, (index) => ({ volume: index < 99 ? 1000 : 0 }));
    const replay = buildChipLooseningEvents(bars);

    expect(chipInputQuality(bars)).toStrictEqual({ quality: 'ok', volumeValid: true });
    expect(replay.signal.dataQuality).toMatchObject({
      quality: 'limited',
      sampleBars: 120,
      volumeValid: true,
    });
    expect(replay.signal.dataQuality.reason).toBe('正成交量交易日不足 100 根（当前 99）');
    expect(replay.events).toHaveLength(0);
    expect([...replay.rawLevel]).toStrictEqual(new Array(120).fill(255));
    expect([...replay.decile]).toStrictEqual(new Array(120).fill(255));
    expect(replay.firstComputableIdx).toBe(-1);
  });

  test('should keep zero-volume input valid but volumeValid false when no positive volume exists', () => {
    const bars = barsOf(120, () => ({ volume: 0 }));
    const replay = buildChipLooseningEvents(bars);

    expect(chipInputQuality(bars)).toStrictEqual({ quality: 'ok', volumeValid: false });
    expect(replay.signal.dataQuality).toMatchObject({
      quality: 'limited',
      volumeValid: false,
    });
    expect(replay.signal.dataQuality.reason).toBe('正成交量交易日不足 100 根（当前 0）');
    expect(replay.events).toHaveLength(0);
  });

  test('should mark legal 120-bar input as ok', () => {
    const bars = barsOf(120);
    const replay = buildChipLooseningEvents(bars, 'ok-quality');

    expect(chipInputQuality(bars)).toStrictEqual({ quality: 'ok', volumeValid: true });
    expect(replay.signal.dataQuality).toStrictEqual({
      quality: 'ok',
      sampleBars: 120,
      priceMode: 'ok-quality',
      volumeValid: true,
    });
    expect(replay.firstComputableIdx).toBe(119);
    expect(replay.rawLevel[119]).toBeLessThanOrEqual(3);
    expect(replay.decile[119]).toBeLessThanOrEqual(9);
  });

  test('should not mutate input bars during quality checks or replay', () => {
    const bars = patchBars(barsOf(120), { 119: { volume: 5000 } });
    const before = JSON.stringify(bars);

    chipInputQuality(bars);
    buildChipLooseningEvents(bars);

    expect(JSON.stringify(bars)).toBe(before);
  });
});
