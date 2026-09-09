/**
 * 登顶概率评分单元测试（V4.2 P2）：五因子计分、加权合成、等级与建议映射、
 * 样本保护；前三因子（形态/压力位/背离）以手工构造的检测结果精确控制，
 * 动量/量能因子以合成 K 线触发
 */
import { describe, expect, test } from 'vitest';
import { topSignal } from '../top_scoring';
import type { KLineItem } from '../types';
import type { ResLevel } from '../resistance';
import type { TopPattern } from '../patterns';
import type { DivergenceSignal } from '../divergence';

/** 索引 → 日期（YYYY-MM-DD，月内循环） */
const dateOf = (i: number) =>
  `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;

/** 确定性小抖动：幅度 ±0.5，逐根变化 */
const wig = (i: number) => (((i * 37) % 11) - 5) * 0.1;

/** 分段构造 K 线序列：每段 n 根、价格 base、量 v */
function build(...specs: { n: number; base: number; v?: number }[]): KLineItem[] {
  const out: KLineItem[] = [];
  let gi = 0;
  for (const s of specs) {
    for (let j = 0; j < s.n; j++) {
      const w = wig(gi + j);
      out.push({ date: dateOf(gi + j), open: s.base + w, high: s.base + w + 0.4, low: s.base + w - 0.4, close: s.base + w, volume: s.v ?? 1000 });
    }
    gi += s.n;
  }
  return out;
}

/** 构造压力位（其余字段缺省） */
const res = (over: Partial<ResLevel>): ResLevel => ({
  key: 'test', name: '测试压力', value: 100, type: 'static', strength: 50, touches: 0, distPct: 5, ...over,
});

/** 构造顶部形态（其余字段缺省） */
const pat = (over: Partial<TopPattern>): TopPattern => ({
  key: 'test', type: 'M', name: 'M顶（双顶）', status: 'confirmed', date: '2025-06-01',
  pivotDate: '2025-06-01', detectedAt: '2025-06-22', confirmedAt: null,
  declinePct: 0, strength: 60, points: [], ...over,
});

/** 构造顶背离（其余字段缺省） */
const dv = (over: Partial<DivergenceSignal>): DivergenceSignal => ({
  key: 'test', kind: 'macd', name: 'MACD顶背离', date: '2025-06-01',
  p1: { date: '2025-05-01', price: 100 }, p2: { date: '2025-06-01', price: 103 },
  v1: 10, v2: 8, strength: 60, status: 'watching', ...over,
});

/** 指定逐根量的尾部段（起点索引 start，用于单测单项量能形态） */
const tailAt = (base: number, vols: number[], start: number): KLineItem[] =>
  vols.map((v, j) => {
    const w = wig(start + j);
    const p = base + w;
    return { date: dateOf(start + j), open: p, high: p + 0.4, low: p - 0.4, close: p, volume: v };
  });

/** 平静基准序列：横盘 60 根、量恒定（无形态/背离/动量/量能命中） */
const calm = () => build({ n: 60, base: 100 });

describe('topSignal · 样本保护', () => {
  test('不足 40 根 → 概率 0、因子空、提示样本不足', () => {
    const s = topSignal(build({ n: 30, base: 100 }), [], [], []);
    expect(s.probability).toBe(0);
    expect(s.grade).toBe('低');
    expect(s.factors).toHaveLength(0);
    expect(s.suggestion).toContain('样本不足');
  });
});

describe('topSignal · 形态因子', () => {
  test('已确认形态满分贡献、形成中按 6 折', () => {
    const s = topSignal(calm(), [], [pat({ strength: 80, status: 'confirmed' })], []);
    const f = s.factors.find((x) => x.key === 'pattern');
    expect(f?.score).toBe(80);
    const s2 = topSignal(calm(), [], [pat({ strength: 80, status: 'forming' })], []);
    expect(s2.factors.find((x) => x.key === 'pattern')?.score).toBe(48);
  });
  test('多形态累加封顶 100', () => {
    const s = topSignal(calm(), [], [
      pat({ strength: 90, status: 'confirmed' }),
      pat({ key: 't2', strength: 80, status: 'confirmed', type: 'HS', name: '头肩顶' }),
    ], []);
    expect(s.factors.find((x) => x.key === 'pattern')?.score).toBe(100);
  });
});

describe('topSignal · 压力位密集因子', () => {
  test('近 8% 内多条高强度近距离 → 高分', () => {
    const s = topSignal(calm(), [
      res({ key: 'a', distPct: 1.5, strength: 80 }),
      res({ key: 'b', distPct: 3, strength: 70 }),
      res({ key: 'c', distPct: 5, strength: 60 }),
    ], [], []);
    const f = s.factors.find((x) => x.key === 'resistance');
    // 条数 min(50,3×17)=50 + 强度 (80+70+60)/3×0.3=21 + 贴近 1.5%→20 = 91
    expect(f?.score).toBe(91);
    expect(f?.detail).toContain('近8%内3条');
  });
  test('仅远端压力位（>8%）→ 0 分', () => {
    const s = topSignal(calm(), [res({ distPct: 12 })], [], []);
    expect(s.factors.find((x) => x.key === 'resistance')?.score).toBe(0);
  });
  test('无压力位 → 0 分且详情说明', () => {
    const s = topSignal(calm(), [], [], []);
    const f = s.factors.find((x) => x.key === 'resistance');
    expect(f?.score).toBe(0);
    expect(f?.detail).toBe('上方无显著压力位');
  });
});

describe('topSignal · 背离因子', () => {
  test('已验证满分贡献、观察中按 5.5 折', () => {
    const s = topSignal(calm(), [], [], [dv({ strength: 80, status: 'verified' })]);
    expect(s.factors.find((x) => x.key === 'divergence')?.score).toBe(80);
    const s2 = topSignal(calm(), [], [], [dv({ strength: 80, status: 'watching' })]);
    expect(s2.factors.find((x) => x.key === 'divergence')?.score).toBe(44);
  });
});

describe('topSignal · 动量因子', () => {
  test('连续上涨尾部横盘 → RSI 高位回落 + 红柱收缩命中', () => {
    // 40 根爬升（RSI 冲高）+ 6 根高位横盘（RSI 回落、红柱收缩）
    const rampUp = Array.from({ length: 40 }, (_, j) => {
      const p = 80 + j * 0.8 + wig(j);
      return { date: dateOf(j), open: p, high: p + 0.4, low: p - 0.4, close: p, volume: 1000 };
    });
    const flat = build({ n: 6, base: 112 });
    const s = topSignal([...rampUp, ...flat], [], [], []);
    const f = s.factors.find((x) => x.key === 'momentum');
    expect(f && f.score).toBeGreaterThan(0);
  });
  test('横盘序列 → 动量健康 0 分', () => {
    const s = topSignal(calm(), [], [], []);
    const f = s.factors.find((x) => x.key === 'momentum');
    expect(f?.score).toBe(0);
    expect(f?.detail).toBe('动量健康');
  });
});

describe('topSignal · 量能因子', () => {
  test('缩量新高 → 命中缩量新高', () => {
    // 35 根量 1000 平台 + 5 根价格新高平台：前 4 根量放大、仅末根缩量至 500，
    // 前 4 根放量避免同时触发"连续缩量上涨"，单测缩量新高单项
    const items = [...build({ n: 35, base: 100 }), ...tailAt(103, [1500, 1500, 1500, 1500, 500], 35)];
    const s = topSignal(items, [], [], []);
    const f = s.factors.find((x) => x.key === 'volume');
    expect(f?.score).toBe(60);
    expect(f?.detail).toContain('缩量新高');
  });
  test('巨量滞涨 → 命中巨量滞涨', () => {
    const head = build({ n: 39, base: 100 });
    const last: KLineItem = {
      date: dateOf(39), open: 100.2, high: 100.6, low: 99.8, close: 100.1, volume: 3000,
    };
    const s = topSignal([...head, last], [], [], []);
    const f = s.factors.find((x) => x.key === 'volume');
    expect(f?.score).toBe(50);
    expect(f?.detail).toContain('巨量滞涨');
  });
});

describe('topSignal · 加权合成与等级', () => {
  test('概率 = Σ 因子分 × 权重（手算复核）', () => {
    // 形态 80×0.30 + 压力 0 + 背离 0 + 动量 0 + 量能 0 = 24
    const s = topSignal(calm(), [], [pat({ strength: 80 })], []);
    expect(s.probability).toBe(24);
    expect(s.grade).toBe('低');
  });
  test('概率 ≥25 → 中档建议减仓 1/3', () => {
    // 形态 80×0.30=24 + 背离 55×0.20=11 = 35 → 中（横盘基准保证动量/量能 0 分）
    const s = topSignal(calm(), [], [pat({ strength: 80 })], [dv({ strength: 55, status: 'verified' })]);
    expect(s.probability).toBe(35);
    expect(s.grade).toBe('中');
    expect(s.suggestion).toContain('减仓 1/3');
  });
  test('多因子齐命中 → 高档以上', () => {
    // 爬升 35 根 + 缩量新高尾 5 根（实测动量 77、量能 60）
    const ramp = Array.from({ length: 35 }, (_, j) => {
      const p = 80 + j * 0.7 + wig(j);
      return { date: dateOf(j), open: p, high: p + 0.4, low: p - 0.4, close: p, volume: 1000 };
    });
    const items = [...ramp, ...tailAt(105, [1500, 1500, 1500, 1500, 500], 35)];
    const s = topSignal(
      items,
      [res({ key: 'a', distPct: 1.5, strength: 80 }), res({ key: 'b', distPct: 3, strength: 70 }), res({ key: 'c', distPct: 5, strength: 60 })],
      [pat({ strength: 90 }), pat({ key: 't2', strength: 85, type: 'HS', name: '头肩顶' })],
      [dv({ strength: 70, status: 'verified' }), dv({ key: 't2', kind: 'rsi', name: 'RSI顶背离', strength: 60, status: 'verified' })],
    );
    // 形态 100×0.30=30 + 压力 91×0.20=18.2 + 背离 100×0.20=20 + 动量 77×0.15=11.55 + 量能 60×0.15=9 ≈ 89 → 极高
    expect(s.probability).toBeGreaterThanOrEqual(79);
    expect(['高', '极高']).toContain(s.grade);
    expect(s.momentum).not.toBe('');
  });
});
