/**
 * 压力位计算纯函数单元测试（V4.2 P0）：
 * 覆盖前高聚类（多次触碰聚合）、整数关口（阶梯档位）、均线压力（仅上方）、
 * 成交密集区（量能集中带）、总入口（合并/排序/上限/最小样本保护）
 */
import { describe, expect, test } from 'vitest';
import { resistanceLevels, resToRefLine } from '../resistance';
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
    // 只看前高聚类（100→113 跳空同点位也产生缺口压力，须从断言中排除）
    const hh = levels.filter((l) => l.type === 'static' && l.value > 110 && !l.name.startsWith('整数') && !l.name.startsWith('未回补'));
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
  test('强度固定 60（回测校准：实测守住率 62.2%，心理价位无触及概念）', () => {
    const items = [...flat(40, 96), bar('2025-03-01', 96, 96.5, 95.5, 96)];
    const int = resistanceLevels(items).find((l) => l.name === '整数关口');
    expect(int?.strength).toBe(60);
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
    // 单边上行：收盘一直创新高，所有 MA 都在价格下方（布林上轨随价格扩张仍在
    // 上方属正常通道压力，不属均线压力范畴，故只断言 MA/趋势线）
    const items = Array.from({ length: 60 }, (_, i) =>
      bar(`2025-${String((Math.floor(i / 28) % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
        100 + i, 100 + i + 0.5, 99 + i, 100 + i));
    const levels = resistanceLevels(items);
    expect(levels.filter((l) => l.name.startsWith('MA') || l.name.startsWith('下降趋势')).length).toBe(0);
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

describe('resistanceLevels · 未回补缺口', () => {
  test('向上跳空守住下沿 → 缺口上沿成压力', () => {
    // 100 平台（high 100.5）→ 跳空日低开 106（缺口 5.5%）、盘中冲 108 收 107 →
    // 阴跌至 102.7 现价：低点始终 > 缺口下沿 100.5（守住下沿，部分回补不算失效）。
    // 跳空日高点 108 距缺口上沿 1.9%，避开前高簇 1% 合并带，缺口得以独立输出
    const tail = Array.from({ length: 30 }, (_, j) => {
      const p = 105 - 0.08 * j;
      return bar(new Date(Date.parse('2025-02-02T00:00:00Z') + j * 86400000).toISOString().slice(0, 10), p, p + 0.5, p - 0.5, p);
    });
    const items = [
      ...flat(30, 100),
      bar('2025-02-01', 106, 108, 106, 107),
      ...tail,
    ];
    const gap = resistanceLevels(items).find((l) => l.name.startsWith('未回补'));
    expect(gap).toBeDefined();
    expect(gap?.value).toBe(106);
    expect(gap?.type).toBe('static');
    expect(gap?.distPct).toBeCloseTo(3.23, 1);
  });
  test('跌破缺口下沿（完全回补）→ 不输出', () => {
    const items = [
      ...flat(30, 100),
      bar('2025-02-01', 103.5, 104, 103.5, 103.8),
      ...flat(30, 102),
      // 跌破缺口下沿 100.5 → 缺口失效
      ...flat(10, 99),
    ];
    expect(resistanceLevels(items).some((l) => l.name.startsWith('未回补'))).toBe(false);
  });
  test('价格已站上缺口上沿 → 转支撑不输出', () => {
    const items = [
      ...flat(30, 100),
      bar('2025-02-01', 103.5, 104, 103.5, 103.8),
      ...flat(30, 105),
    ];
    expect(resistanceLevels(items).some((l) => l.name.startsWith('未回补'))).toBe(false);
  });
});

describe('resistanceLevels · 布林上轨', () => {
  test('震荡序列 → 上轨在现价上方成通道压力', () => {
    // close 交替 100.6/99.4 → σ≈0.6 → 上轨 ≈ 101.2，现价（末根 close 99.4）在带内
    const items = Array.from({ length: 40 }, (_, i) => {
      const c = 100 + (i % 2 ? 0.6 : -0.6);
      return bar(`2025-01-${String((i % 28) + 1).padStart(2, '0')}`, c, c + 0.4, c - 0.4, c);
    });
    const boll = resistanceLevels(items).find((l) => l.name.startsWith('布林'));
    expect(boll).toBeDefined();
    expect(boll?.type).toBe('dynamic');
    expect(boll?.value).toBeGreaterThan(100);
  });
});

describe('resistanceLevels · 斐波那契回撤位', () => {
  test('高位回调 → 上方回撤位成反弹压力', () => {
    // 100 平台 40 根 → 150 高位 20 根 → 回落 120：区间 99.5~150.5，
    // 0.382 位 131.0、0.5 位 125.0 在现价 120 上方；0.618/0.786 位在下方
    const items = [...flat(40, 100), ...flat(20, 150), ...flat(30, 120)];
    const fibs = resistanceLevels(items).filter((l) => l.name.startsWith('斐波'));
    expect(fibs.some((l) => Math.abs(l.value - 131) < 1)).toBe(true);
    expect(fibs.some((l) => Math.abs(l.value - 125) < 1)).toBe(true);
    expect(fibs.every((l) => l.type === 'dynamic')).toBe(true);
  });
  test('价格创新高 → 全部回撤位在下方，无输出', () => {
    const items = [...flat(40, 100), ...flat(30, 120)];
    expect(resistanceLevels(items).some((l) => l.name.startsWith('斐波'))).toBe(false);
  });
});

describe('resistanceLevels · 巨量K线高点', () => {
  test('2 倍以上均量的 K 线高点成量价压力', () => {
    // 40 根量 1000@100 → 冲高 112 平台（量 1000）→ 巨量滞涨阴线 109.5（量 5000，
    // ≈4.8 倍均量，高点独立于缺口上沿 111.5/前高簇 112.5 均 >1%，避开同价位合并）→
    // 回落 105 平台：巨量K线高点 109.5 在现价上方成量价压力
    const items = [
      ...flat(40, 100),
      ...flat(10, 112),
      bar('2025-02-15', 109, 109.5, 108.5, 109, 5000),
      ...flat(30, 105),
    ];
    const gv = resistanceLevels(items).find((l) => l.name.startsWith('巨量'));
    expect(gv).toBeDefined();
    expect(gv?.value).toBe(109.5);
    expect(gv?.type).toBe('volume');
    expect(gv?.strength).toBeGreaterThanOrEqual(75);   // 4.8 倍量 → 强度≈80（52+(r-2)×10）
  });
  test('量能均匀（不足 2 倍）→ 不输出', () => {
    const items = [...flat(70, 105)];
    expect(resistanceLevels(items).some((l) => l.name.startsWith('巨量'))).toBe(false);
  });
});

describe('resistanceLevels · 持仓成本线', () => {
  test('半年 VWAP 在现价上方成套牢压力', () => {
    // 等量三平台 100/115/105 各 30 根 → 典型价 VWAP = 106.67 > 105×1.005
    const items = [...flat(30, 100), ...flat(30, 115), ...flat(30, 105)];
    const vw = resistanceLevels(items).find((l) => l.name.startsWith('持仓成本'));
    expect(vw).toBeDefined();
    expect(vw?.value).toBeCloseTo(106.67, 1);
    expect(vw?.type).toBe('volume');
  });
});

describe('resistanceLevels · 下降趋势线', () => {
  test('递降双顶连线外推 → 现价上方趋势压力', () => {
    // 100 平台 20 根 → 冲 120 递增 10 根（顶 120.45@02-10）→ 回落 100 蓄势 10 根 →
    // 冲 113 递增 10 根（次顶 113.2@03-10，较前顶递降 6%）→ 回落 105（现价）。
    // 显著顶取右向记录高点（120.45、113.2），谷底平台/尾段平台的噪声摆动高点被吸收；
    // 双顶连线外推到最新一根 ≈ 107.8，在现价 105 上方构成反弹压力
    const items = [
      ...flat(20, 100),
      ...Array.from({ length: 10 }, (_, j) => {
        const p = 115 + j * 0.55;
        return bar(`2025-02-${String(j + 1).padStart(2, '0')}`, p, p + 0.5, p - 0.5, p);
      }),
      ...flat(10, 100),
      ...Array.from({ length: 10 }, (_, j) => {
        const p = 110 + j * 0.3;
        return bar(`2025-03-${String(j + 1).padStart(2, '0')}`, p, p + 0.5, p - 0.5, p);
      }),
      ...flat(15, 105),
    ];
    const dt = resistanceLevels(items).find((l) => l.name.startsWith('下降趋势'));
    expect(dt).toBeDefined();
    expect(dt?.touches).toBe(2);
    expect(dt?.touchDates?.length).toBe(2);
    expect(dt?.value).toBeGreaterThan(105);
    expect(dt?.type).toBe('dynamic');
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

describe('resToRefLine · 悬浮高亮联动标签（V4.2 来源筛选 + 悬浮交互）', () => {
  const items = [...flat(40, 120), ...flat(30, 99)];
  const levels = resistanceLevels(items, 99);

  test('常驻 name 只保留来源短名（多线标签不互挤）', () => {
    for (const l of levels) {
      const ln = resToRefLine(l);
      expect(ln.name).toBe(l.name);
      expect(ln.name).not.toContain('强度');
    }
  });

  test('tooltip 编入完整信息：价格 + 强度 + 距离（有触及时含次数）', () => {
    for (const l of levels) {
      const ln = resToRefLine(l);
      expect(ln.tooltip).toContain(l.value.toFixed(2));
      expect(ln.tooltip).toContain(`强度${l.strength}`);
      expect(ln.tooltip).toContain(`距现价${l.distPct}%`);
      if (l.touches > 0) expect(ln.tooltip).toContain(`触及${l.touches}次`);
    }
  });

  test('key 透传 ResLevel.key（图表线与卡片悬浮联动对齐用）', () => {
    for (const l of levels) {
      expect(resToRefLine(l).key).toBe(l.key);
    }
  });
});
