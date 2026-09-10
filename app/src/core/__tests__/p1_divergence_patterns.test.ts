/**
 * 顶背离 + 顶部形态识别单元测试（V4.2 P1）：
 * 摆动骨架交替性、M顶（相近双顶+颈线确认）、头肩顶（五点结构+外推颈线）、
 * 钻石顶（三段宽度结构 + detectedAt 逐前缀可达性重放）、MACD/RSI/量价背离（价格新高指标未新高）
 * 合成数据说明：平台段加确定性小抖动（真实行情噪声的替代），否则高低完全相同
 * 时摆动点（要求严格高于/低于 ±3 邻域）无法产生
 */
import { describe, expect, test } from 'vitest';
import { swingPivots, detectTopPatterns, type TopPattern } from '../patterns';
import { topDivergences } from '../divergence';
import type { KLineItem } from '../types';

/** 索引 → 日期（YYYY-MM-DD，月内循环） */
const dateOf = (i: number) =>
  `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;

/** 确定性小抖动：幅度 ±0.5，逐根变化（平台段摆动点的噪声来源） */
const wig = (i: number) => (((i * 37) % 11) - 5) * 0.1;

/** 分段构造 K 线序列：每段 n 根、价格 base、量 v，全程带抖动 */
function build(...specs: { n: number; base: number; v?: number }[]): KLineItem[] {
  const out: KLineItem[] = [];
  let gi = 0;
  for (const s of specs) {
    for (let j = 0; j < s.n; j++) {
      const w = wig(gi + j);
      const d = dateOf(gi + j);
      out.push({ date: d, open: s.base + w, high: s.base + w + 0.4, low: s.base + w - 0.4, close: s.base + w, volume: s.v ?? 1000 });
    }
    gi += s.n;
  }
  return out;
}

/** 线性爬升段：n 根从 base 到 base+gain，量 v */
function ramp(n: number, base: number, gain: number, v = 1000, giStart = 0): KLineItem[] {
  return Array.from({ length: n }, (_, j) => {
    const w = wig(giStart + j);
    const p = base + (gain * j) / Math.max(1, n - 1) + w;
    return { date: dateOf(giStart + j), open: p, high: p + 0.4, low: p - 0.4, close: p, volume: v };
  });
}

/** 合法 OHLC 断言：low ≤ min(open,close) ≤ max(open,close) ≤ high */
function expectLegalOHLC(items: KLineItem[]) {
  for (const b of items) {
    expect(Math.min(b.open, b.close)).toBeGreaterThanOrEqual(b.low - 1e-9);
    expect(Math.max(b.open, b.close)).toBeLessThanOrEqual(b.high + 1e-9);
    expect(b.low).toBeLessThanOrEqual(b.high);
  }
}

/** 定幅平台段（钻石顶构造）：n 根 mid±amp 平台（高低不带抖动），量 1000 */
const mkBand = (n: number, mid: number, amp: number, gi: number): KLineItem[] =>
  Array.from({ length: n }, (_, j) => {
    const w = wig(gi + j);
    return { date: dateOf(gi + j), open: mid + w, high: mid + amp, low: mid - amp, close: mid + w, volume: 1000 };
  });

/**
 * 形状化钻石：lead 根前导 + 44 根窗口，上沿先升至 114 再回落、下沿 t=20 尖底 84 后回升。
 * 量能设计（s2 前段 2000 / 后段 100 / 末段 500）使 W=44 档强度胜出。
 * 底部 bar 位于窗口内 t=20（绝对索引 lead+20）；末段包络 ≈ 92.25（钻石底 84 之后、
 * 候选 bar 之前的最低 low）。detectedAt 由前缀重放决定（lead=20 时 P*=60，60 根入口下限绑定）。
 */
function diamondShape(
  finalBar: { open: number; high: number; low: number; close: number },
  lead = 20,
): KLineItem[] {
  const volOf = (t: number) => (t < 14 ? 1000 : t < 20 ? 2000 : t < 28 ? 100 : 500);
  const win: KLineItem[] = [];
  for (let t = 0; t < 44; t++) {
    const upper = t <= 20 ? 103 + (11 * t) / 20 : 114 - (11 * (t - 20)) / 23;
    const lower = t === 20 ? 84 : t < 20 ? 99 - (7 * t) / 19 : 92 + (10 * (t - 21)) / 22;
    if (t === 43) {
      win.push({ date: dateOf(lead + 43), open: finalBar.open, high: finalBar.high, low: finalBar.low, close: finalBar.close, volume: volOf(t) });
    } else {
      const w = wig(lead + t);
      const close = (upper + lower) / 2;
      win.push({ date: dateOf(lead + t), open: close + w, high: upper + w, low: lower + w, close: close + w, volume: volOf(t) });
    }
  }
  return [...build({ n: lead, base: 100 }), ...win];
}

describe('swingPivots · 高低交替骨架', () => {
  test('输出高低交替且保留更极端同类点', () => {
    const items = build({ n: 10, base: 100 }, { n: 8, base: 130 }, { n: 12, base: 105 });
    const pivots = swingPivots(items, 2);
    expect(pivots.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < pivots.length; i++) {
      expect(pivots[i].kind).not.toBe(pivots[i - 1].kind);
    }
    expect(pivots.some((p) => p.kind === 'H' && p.price > 128)).toBe(true);
  });
});

describe('detectTopPatterns · M顶', () => {
  test('相近双顶+跌破颈线 → 已确认', () => {
    // 前导 20 根 + 100平台15 + 顶1@120 + 回落110 + 顶2@121 + 跌破至102（总 65 根 ≥60）
    const items = build(
      { n: 20, base: 95 }, { n: 15, base: 100 }, { n: 6, base: 120 },
      { n: 10, base: 110 }, { n: 6, base: 121 }, { n: 10, base: 102 },
    );
    const m = detectTopPatterns(items).find((p) => p.type === 'M');
    expect(m).toBeDefined();
    expect(m?.status).toBe('confirmed');
    expect(m?.neckline).toBeGreaterThan(105);
    expect(m?.points.length).toBe(3);
    expect(m?.necklinePts?.length).toBe(2);
  });
  test('形成中（未跌破颈线）双顶', () => {
    const items = build(
      { n: 20, base: 95 }, { n: 15, base: 100 }, { n: 6, base: 120 },
      { n: 10, base: 110 }, { n: 6, base: 121 }, { n: 10, base: 113 },
    );
    const m = detectTopPatterns(items).find((p) => p.type === 'M');
    expect(m).toBeDefined();
    expect(m?.status).toBe('forming');
    expect(m?.declinePct).toBe(0);
  });
});

describe('detectTopPatterns · 头肩顶', () => {
  test('左肩-头-右肩 + 跌破外推颈线 → 已确认', () => {
    // 前导 20 + 左肩115 + 谷108 + 头125 + 谷110 + 右肩116 + 跌至104（总 69 ≥60）
    const items = build(
      { n: 20, base: 100 }, { n: 6, base: 115 }, { n: 6, base: 108 },
      { n: 6, base: 125 }, { n: 6, base: 110 }, { n: 6, base: 116 }, { n: 12, base: 104 },
    );
    const hs = detectTopPatterns(items).find((p) => p.type === 'HS');
    expect(hs).toBeDefined();
    expect(hs?.status).toBe('confirmed');
    expect(hs?.points.length).toBe(5);
    expect(hs?.neckline).toBeGreaterThan(100);
  });
  test('头不显著高于双肩时不识别', () => {
    const items = build(
      { n: 20, base: 100 }, { n: 6, base: 115 }, { n: 6, base: 108 },
      { n: 6, base: 117 }, { n: 6, base: 110 }, { n: 6, base: 116 }, { n: 12, base: 113 },
    );
    const hs = detectTopPatterns(items).find((p) => p.type === 'HS');
    expect(hs).toBeUndefined();
  });
});

describe('detectTopPatterns · 钻石顶', () => {
  test('中段最宽+末段收敛的菱形结构', () => {
    // 前导 20 根 + 形态 44 根（窄14 → 宽14 → 窄16），形态恰好充满 44 根检测窗口
    const items = [
      ...build({ n: 20, base: 100 }),
      ...mkBand(14, 100, 2, 20),
      ...mkBand(14, 105, 9, 34),
      ...mkBand(16, 103, 1.5, 48),
    ];
    expect(items.length).toBe(64);
    expectLegalOHLC(items);
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    expect(dia?.points.length).toBe(6);
    expect(dia?.status).toBe('forming');       // 平台式构造无破位，保持形成中
    expect(dia?.confirmedAt).toBeNull();
    // P=60~63 前缀重放均不可达（见前缀重放测试）→ detectedAt 兜底为本次调用末根
    expect(dia?.pivotDate).toBe(items[items.length - 1].date);
    expect(dia?.detectedAt).toBe(items[items.length - 1].date);
  });
});

describe('detectTopPatterns · 钻石顶确认语义（P0 修复，冻结定义见设计文档 §3.19.4）', () => {
  test('末段收敛未破位 → 形成中', () => {
    const items = diamondShape({ open: 102.1, high: 103.3, low: 101.7, close: 102.5 });
    expectLegalOHLC(items);
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    expect(dia?.status).toBe('forming');
    expect(dia?.confirmedAt).toBeNull();
    expect(dia?.declinePct).toBe(0);
    expect(dia?.detectedAt).toBe(items[59].date);   // P*=60，见前缀重放测试
  });
  test('末段收盘跌破收敛下沿 → 已确认（下沿只含确认 bar 之前的数据）', () => {
    // 合法 OHLC：low 89.8 ≤ close 90.2 ≤ high 94.6；low 89.8 仍高于钻石底 84（极值居中不被破坏），
    // close 90.2 跌破确认 bar 之前形成的包络 ≈ 92.25
    const items = diamondShape({ open: 94, high: 94.6, low: 89.8, close: 90.2 });
    expectLegalOHLC(items);
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    expect(dia?.status).toBe('confirmed');
    expect(dia?.pivotDate).toBe(items[items.length - 1].date);
    expect(dia?.detectedAt).toBe(items[59].date);                        // P*=60（60 根入口下限绑定）
    expect(dia?.detectedAt).not.toBe(items[items.length - 16].date);     // 禁止回填为 W=44 末段首根
    expect(dia?.confirmedAt).toBe(items[items.length - 1].date);         // 确认 bar 即末段末根
    expect(dia?.declinePct).toBeGreaterThan(0);
  });
  test('下影刺破包络但收盘收回 → 始终不确认', () => {
    // low 90.5 已刺破包络 ≈ 92.25 但 close 94 收回——仅收盘口径不构成确认
    const items = diamondShape({ open: 93.9, high: 104.3, low: 90.5, close: 94 });
    expectLegalOHLC(items);
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    expect(dia?.status).toBe('forming');
    expect(dia?.confirmedAt).toBeNull();
  });
});

describe('detectTopPatterns · 钻石顶前缀重放（detectedAt 逐前缀可达性，§3.19.6）', () => {
  /**
   * 前缀重放验证（全入口）：detectedAt 之前的每个 ≥60 根前缀均不得输出同一（同底部）钻石，
   * 到 detectedAt 对应前缀（长度 = detIdx+1，末根即 detectedAt）首次可输出。
   * 返回 detectedAt 的索引供路径断言。
   */
  function expectPrefixReplay(items: KLineItem[], dia: TopPattern): number {
    const detIdx = items.findIndex((b) => b.date === dia.detectedAt);
    expect(detIdx).toBeGreaterThanOrEqual(59);            // 不得早于 60 根入口下限对应前缀的末根
    const botDate = dia.points[4].date;                   // points[4] = 钻石底 bar（结构同一性锚点）
    for (let P = 60; P <= detIdx; P++) {
      const p = detectTopPatterns(items.slice(0, P)).find((x) => x.type === 'DIAMOND');
      expect(p == null || p.points[4].date !== botDate).toBe(true);
    }
    const pStar = detectTopPatterns(items.slice(0, detIdx + 1)).find((x) => x.type === 'DIAMOND');
    expect(pStar?.points[4].date).toBe(botDate);
    return detIdx;
  }
  test('重放命中早于当前 bar 且绑定 60 根入口下限（P*=60）', () => {
    const items = diamondShape({ open: 94, high: 94.6, low: 89.8, close: 90.2 });
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    const detIdx = expectPrefixReplay(items, dia!);
    const botIdx = items.findIndex((b) => b.date === dia?.points[4].date);
    expect(botIdx).toBe(40);
    expect(detIdx).toBe(59);                                        // P*=60：b+11=51<60，由入口下限绑定
    expect(detIdx).toBeLessThan(items.length - 1);                  // 早于当前 bar（非兜底）
    expect(dia?.detectedAt).not.toBe(items[items.length - 16].date);  // 阻止末段首根回填回归
  });
  test('几何下界绑定（P*=b+11>60）：60 根合法前缀不可达，b+11 起首次输出', () => {
    // lead=30 使底部 bar 移至绝对索引 50：b+11=61>60，首次可达由几何下界决定而非入口下限
    const items = diamondShape({ open: 102.1, high: 103.3, low: 101.7, close: 102.5 }, 30);
    expectLegalOHLC(items);
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    const detIdx = expectPrefixReplay(items, dia!);
    const botIdx = items.findIndex((b) => b.date === dia?.points[4].date);
    expect(botIdx).toBe(50);
    expect(detIdx).toBe(60);                                        // P*=61=b+11：几何下界绑定
    expect(dia?.detectedAt).not.toBe(items[items.length - 16].date);  // 末段首根=items[58]
    expect(dia?.detectedAt).not.toBe(items[59].date);               // 亦非入口下限前缀末根
    expect(dia?.detectedAt).not.toBe(items[items.length - 1].date); // 亦非兜底当前 bar
  });
  test('无更早可达前缀 → detectedAt 兜底为本次调用末根', () => {
    const items = [
      ...build({ n: 20, base: 100 }),
      ...mkBand(14, 100, 2, 20),
      ...mkBand(14, 105, 9, 34),
      ...mkBand(16, 103, 1.5, 48),
    ];
    const dia = detectTopPatterns(items).find((p) => p.type === 'DIAMOND');
    expect(dia).toBeDefined();
    const detIdx = expectPrefixReplay(items, dia!);
    expect(detIdx).toBe(items.length - 1);                          // P*=L=64：全部更早前缀不可达 → 兜底
    expect(dia?.detectedAt).not.toBe(items[items.length - 16].date);  // 阻止末段首根回填回归
  });
});

describe('detectTopPatterns · 时点语义（pivotDate/detectedAt/confirmedAt）', () => {
  test('M顶：detectedAt=第二顶右侧第3根，confirmedAt=首个收盘破颈线日', () => {
    const items = build(
      { n: 20, base: 95 }, { n: 15, base: 100 }, { n: 6, base: 120 },
      { n: 10, base: 110 }, { n: 6, base: 121 }, { n: 10, base: 102 },
    );
    const m = detectTopPatterns(items).find((p) => p.type === 'M');
    expect(m).toBeDefined();
    expect(m?.status).toBe('confirmed');
    expect(m?.pivotDate).toBe(m?.date);
    const pIdx = items.findIndex((b) => b.date === m?.pivotDate);
    expect(pIdx).toBeGreaterThan(0);
    // 右侧 3 根摆动确认不会被记回枢轴日
    expect(m?.detectedAt).toBe(items[pIdx + 3].date);
    expect(m?.detectedAt).not.toBe(m?.pivotDate);
    // 确认日 = 第二顶后首个收盘跌破颈线的 bar
    const ci = items.findIndex((b, i) => i > pIdx && b.close < (m?.neckline ?? Infinity));
    expect(ci).toBeGreaterThan(pIdx);
    expect(m?.confirmedAt).toBe(items[ci].date);
  });
  test('头肩顶：detectedAt=右肩右侧第3根，confirmedAt=首个收盘破外推颈线日', () => {
    const items = build(
      { n: 20, base: 100 }, { n: 6, base: 115 }, { n: 6, base: 108 },
      { n: 6, base: 125 }, { n: 6, base: 110 }, { n: 6, base: 116 }, { n: 12, base: 104 },
    );
    const hs = detectTopPatterns(items).find((p) => p.type === 'HS');
    expect(hs).toBeDefined();
    expect(hs?.status).toBe('confirmed');
    expect(hs?.pivotDate).toBe(hs?.date);
    const rsIdx = items.findIndex((b) => b.date === hs?.pivotDate);
    expect(hs?.detectedAt).toBe(items[rsIdx + 3].date);
    expect(hs?.detectedAt).not.toBe(hs?.pivotDate);
    // 外推颈线：低谷1→低谷2 连线（骨架点 points[1]/points[3]），独立复算首个破线 bar
    const t1 = hs?.points[1], t2 = hs?.points[3];
    const i1 = items.findIndex((b) => b.date === t1?.date);
    const i2 = items.findIndex((b) => b.date === t2?.date);
    const slope = ((t2?.value ?? 0) - (t1?.value ?? 0)) / Math.max(1, i2 - i1);
    const ci = items.findIndex((b, i) => i > rsIdx && b.close < (t1?.value ?? 0) + slope * (i - i1));
    expect(ci).toBeGreaterThan(rsIdx);
    expect(hs?.confirmedAt).toBe(items[ci].date);
  });
  test('未确认形态 confirmedAt 为 null', () => {
    const items = build(
      { n: 20, base: 95 }, { n: 15, base: 100 }, { n: 6, base: 120 },
      { n: 10, base: 110 }, { n: 6, base: 121 }, { n: 10, base: 113 },
    );
    const m = detectTopPatterns(items).find((p) => p.type === 'M');
    expect(m?.status).toBe('forming');
    expect(m?.confirmedAt).toBeNull();
  });
});

describe('detectTopPatterns · 边界', () => {
  test('样本 <60 根返回空', () => {
    expect(detectTopPatterns(build({ n: 59, base: 100 }))).toEqual([]);
  });
  test('单调上涨无已确认形态', () => {
    const up = ramp(80, 100, 80, 1000);
    expect(detectTopPatterns(up).filter((p) => p.status === 'confirmed')).toHaveLength(0);
  });
});

describe('topDivergences · 顶背离', () => {
  test('量价背离：价格新高量能萎缩', () => {
    const items = build(
      { n: 20, base: 100, v: 1000 }, { n: 6, base: 120, v: 5000 },
      { n: 10, base: 112, v: 1000 }, { n: 6, base: 124, v: 2000 }, { n: 10, base: 118, v: 1000 },
    );
    const vol = topDivergences(items).find((d) => d.kind === 'volume');
    expect(vol).toBeDefined();
    expect(vol?.p2.price).toBeGreaterThan(vol?.p1.price ?? 0);
    expect(vol && vol.v2 < vol.v1).toBe(true);
    expect(vol?.status).toBe('verified');       // 124 后回落 118 > 3%
  });
  test('MACD 顶背离：急涨缓涨结构（DIF 未随价格新高）', () => {
    // 快涨 100→120（DIF 大、量3000）→ 回撤 112（DIF 回落）→ 缓涨 124（量800，DIF 未恢复）
    // 两高点间必须有 ≥3% 回撤才会形成两个独立摆动高点（zigzag 阈值），否则合并为一个
    const items = [
      ...build({ n: 8, base: 100, v: 1000 }),
      ...ramp(10, 100, 20, 3000, 8),
      ...build({ n: 6, base: 120, v: 1500 }),
      ...build({ n: 8, base: 112, v: 1200 }),
      ...ramp(10, 112, 12, 800, 32),
      ...build({ n: 8, base: 124, v: 700 }),
    ];
    const dv = topDivergences(items);
    // 至少检测到一种背离（缓涨缩量同时满足 MACD 与量价背离条件）
    expect(dv.length).toBeGreaterThanOrEqual(1);
    expect(dv.every((d) => d.p2.price > d.p1.price)).toBe(true);
  });
  test('样本 <40 根返回空', () => {
    expect(topDivergences(build({ n: 39, base: 100 }))).toEqual([]);
  });
  test('单调放量上涨无已验证背离', () => {
    const up = ramp(80, 100, 80, 1000).map((b, i) => ({ ...b, volume: 1000 + i * 50 }));
    const dv = topDivergences(up);
    expect(dv.filter((d) => d.status === 'verified')).toHaveLength(0);
  });
});
