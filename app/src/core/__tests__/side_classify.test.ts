/**
 * 轮动侧四级分类链单元测试（设计方案「轮动分类自动归类与风格对冲参考面板」，2026-09-04）：
 * ETF 映射 → 代表表 → 行业归类 → 未分类的优先级压倒关系与回退行为；
 * 兼容性核心不变量：36 只 SIDE_MAP 已收录股在任何 industry 三态下判定不变
 */
import { describe, expect, test } from 'vitest';
import { buildSellProtocol, sellSideOf, sideSourceOf, ETF_SIDE_MAP } from '../sellProtocol';
import type { KLineItem, SignalPoint } from '../types';

/** 构造一根日K（协议仅使用日期序列与收盘价） */
const bar = (date: string, close: number): KLineItem =>
  ({ date, open: close, high: close, low: close, close, volume: 1000 });

/** 构造 S 信号点（绕开指标计算，直接注入协议） */
const sig = (date: string): SignalPoint =>
  ({ date, type: 'S', price: 10, reason: 'MACD 死叉', sources: ['MACD'] });

/** 最小协议输入：3 根日K + 信号日在中间（保证 view 非 null 且已过窗口） */
const daily = ['2026-09-02', '2026-09-03', '2026-09-04'].map((d, i) => bar(d, 10 - i * 0.2));
const sigs = [sig('2026-09-03')];

describe('分类链 · 代表表层级（②压倒③）', () => {
  test('已收录银行股 601398 传入任何行业均返回 bank（含反侧行业「半导体」）', () => {
    expect(sellSideOf('601398')).toBe('bank');
    expect(sellSideOf('601398', '半导体')).toBe('bank');
    expect(sellSideOf('601398', undefined)).toBe('bank');
  });

  test('已收录科技股 000063 传入银行行业仍返回 tech', () => {
    expect(sellSideOf('000063', '银行')).toBe('tech');
  });

  test('已收录股传已收录行业：判定与来源均为代表表（代表表优先）', () => {
    expect(sellSideOf('600036', '银行')).toBe('bank');
    expect(sideSourceOf('600036', '银行')).toBe('side-map');
  });
});

describe('分类链 · 行业归类层（层级③）', () => {
  test('未收录银行股 601916 + 行业「银行」→ bank', () => {
    expect(sellSideOf('601916', '银行')).toBe('bank');
    expect(sideSourceOf('601916', '银行')).toBe('industry');
  });

  test('未收录科技股 + 篮子同源行业（半导体/软件开发/电池）→ tech', () => {
    expect(sellSideOf('603501', '半导体')).toBe('tech');
    expect(sellSideOf('300364', '软件开发')).toBe('tech');
    expect(sellSideOf('300014', '电池')).toBe('tech');
  });

  test('未收录行业（汽车零部件/证券/保险）→ null 落通用协议（保守起步，不做猜测）', () => {
    expect(sellSideOf('600066', '汽车零部件')).toBeNull();
    expect(sellSideOf('600030', '证券')).toBeNull();
    expect(sellSideOf('601318', '保险')).toBeNull();
  });

  test('东财实测行业名带罗马数字级别后缀：规范化后匹配（「银行Ⅱ」→ bank）', () => {
    expect(sellSideOf('000001', '银行Ⅱ')).toBe('bank');
    expect(sideSourceOf('000001', '银行Ⅱ')).toBe('industry');
  });

  test('带后缀的不收录行业规范化后仍不命中（「证券Ⅱ」「保险Ⅱ」→ null）', () => {
    expect(sellSideOf('600030', '证券Ⅱ')).toBeNull();
    expect(sellSideOf('601318', '保险Ⅱ')).toBeNull();
  });

  test('industry 缺失/空串 → null（数据缺失回退现状）', () => {
    expect(sellSideOf('601916')).toBeNull();
    expect(sellSideOf('601916', undefined)).toBeNull();
    expect(sellSideOf('601916', '')).toBeNull();
  });
});

describe('分类链 · ETF 映射层（层级①）', () => {
  test('已收录 ETF：512800 → bank；159242/159915 → tech', () => {
    expect(sellSideOf('512800')).toBe('bank');
    expect(sellSideOf('159242')).toBe('tech');
    expect(sellSideOf('159915')).toBe('tech');
  });

  test('未收录 ETF 510300 → null，且行业参数不生效（ETF 不走行业链）', () => {
    expect(sellSideOf('510300')).toBeNull();
    expect(sellSideOf('510300', '银行')).toBeNull();
    expect(sideSourceOf('510300', '银行')).toBeNull();
  });

  test('ETF_SIDE_MAP 全部条目 sideSourceOf 标注 etf-map', () => {
    for (const code of Object.keys(ETF_SIDE_MAP)) {
      expect(sideSourceOf(code)).toBe('etf-map');
      expect(sideSourceOf(code, '银行')).toBe('etf-map');
    }
  });
});

describe('sideSourceOf · 来源标注与判定一致', () => {
  test('side 非空时来源必非空，side 空时来源必为空', () => {
    const cases: Array<[string, string | undefined]> = [
      ['601398', undefined], ['601398', '半导体'], ['601916', '银行'], ['601916', '证券'],
      ['512800', undefined], ['510300', undefined], ['510300', '银行'],
    ];
    for (const [code, ind] of cases) {
      const side = sellSideOf(code, ind);
      const src = sideSourceOf(code, ind);
      if (side != null) expect(src).not.toBeNull();
      else expect(src).toBeNull();
    }
  });
});

describe('buildSellProtocol · industry 参数透出与回归', () => {
  test('不传 industry：未收录股 side/sideSource 均为 null（现状回归）', () => {
    const view = buildSellProtocol(daily, sigs, [], null, '601916');
    expect(view!.side).toBeNull();
    expect(view!.sideSource).toBeNull();
  });

  test('传 industry=银行：601916 归侧 bank、sideSource=industry，advice 切入轮动降级分支', () => {
    const rot = { date: '2026-09-04', rot: 15.5, bankMom: 7.5, techMom: -8.0, side: 'bank' } as const;
    const view = buildSellProtocol(daily, sigs, [], rot, '601916', '银行');
    expect(view!.side).toBe('bank');
    expect(view!.sideSource).toBe('industry');
    expect(view!.advice.level).toBe('watch');
    expect(view!.advice.detail).toContain('银行股 S 误报率 54%');
  });

  test('已收录股 advice 文案在传/不传 industry 下全等（兼容性回归）', () => {
    const rot = { date: '2026-09-04', rot: 15.5, bankMom: 7.5, techMom: -8.0, side: 'bank' } as const;
    const a = buildSellProtocol(daily, sigs, [], rot, '601398');
    const b = buildSellProtocol(daily, sigs, [], rot, '601398', '半导体');
    expect(b!.side).toBe('bank');
    expect(b!.sideSource).toBe('side-map');
    expect(b!.advice).toEqual(a!.advice);
  });

  test('ETF 159242 归侧后 advice 走科技侧分支（不传 industry 即生效，行业数据无关）', () => {
    const rot = { date: '2026-09-04', rot: -8.2, bankMom: -3.1, techMom: 5.1, side: 'tech' } as const;
    const view = buildSellProtocol(daily, sigs, [], rot, '159242');
    expect(view!.side).toBe('tech');
    expect(view!.sideSource).toBe('etf-map');
    expect(view!.advice.level).toBe('watch');
    expect(view!.advice.detail).toContain('科技股 S 卖后平均 +1.19%');
  });

  test('未分类股 + 轮动强侧 → 通用协议文案（现状回归）', () => {
    const rot = { date: '2026-09-04', rot: 15.5, bankMom: 7.5, techMom: -8.0, side: 'bank' } as const;
    const view = buildSellProtocol(daily, sigs, [], rot, '600066', '汽车零部件');
    expect(view!.side).toBeNull();
    expect(view!.advice.level).toBe('normal');
    expect(view!.advice.detail).toContain('本股不在轮动篮子');
  });
});
