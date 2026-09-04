/**
 * SideHedgePanel 聚合纯函数单元测试（设计方案「轮动分类自动归类与风格对冲参考面板」方案②）：
 * 三侧市值聚合、兜底价剔除、空持仓与全兜底边界；面板数据流三态由浏览器自动化验证覆盖
 */
import { describe, expect, test } from 'vitest';
import { aggregateSides, type SideInfo } from '../SideHedgePanel';
import type { PositionRow } from '../../stores/account';

/** 构造一行持仓（market 与 fallbackPrice 由调用方指定，其余字段不参与聚合） */
const pos = (code: string, market: number, fallbackPrice = false): PositionRow =>
  ({ code, name: code, qty: 100, avgCost: 10, price: 10, pnl: 0, market, changePct: null, real: true, fallbackPrice });

const sideMap: Record<string, SideInfo> = {
  '688981': { side: 'tech', source: 'side-map', industry: '半导体' },
  '159242': { side: 'tech', source: 'etf-map', industry: null },
  '601398': { side: 'bank', source: 'side-map', industry: '银行' },
  '601916': { side: 'bank', source: 'industry', industry: '银行' },
  '600066': { side: null, source: null, industry: '汽车整车' },
};

describe('aggregateSides · 三侧市值聚合', () => {
  test('科技/银行/未分类分侧累计，占比按总市值折算', () => {
    const agg = aggregateSides([pos('688981', 70000), pos('159242', 30000), pos('601398', 50000), pos('600066', 50000)], sideMap);
    expect(agg.tech).toBe(100000);
    expect(agg.bank).toBe(50000);
    expect(agg.unclassified).toBe(50000);
    expect(agg.total).toBe(200000);
    expect(agg.techPct).toBe(50);
    expect(agg.bankPct).toBe(25);
    expect(agg.unclassPct).toBe(25);
    expect(agg.noPrice).toBe(0);
  });

  test('兜底价标的剔除出分子分母并计数（10 元兜底价不扭曲占比）', () => {
    const agg = aggregateSides([pos('688981', 70000), pos('600066', 20000, true), pos('601916', 30000, true)], sideMap);
    expect(agg.total).toBe(70000);
    expect(agg.techPct).toBe(100);
    expect(agg.noPrice).toBe(2);
  });

  test('全部为兜底价 → total=0，占比安全回落 0（不产生 NaN/Infinity）', () => {
    const agg = aggregateSides([pos('600066', 20000, true)], sideMap);
    expect(agg.total).toBe(0);
    expect(agg.techPct).toBe(0);
    expect(agg.bankPct).toBe(0);
    expect(agg.unclassPct).toBe(0);
  });

  test('空持仓 → 全零，不抛错', () => {
    const agg = aggregateSides([], sideMap);
    expect(agg.total).toBe(0);
    expect(agg.tech).toBe(0);
    expect(agg.noPrice).toBe(0);
  });

  test('side-map 缺失的持仓股按未分类计（缓存未生成时不影响面板可用）', () => {
    const agg = aggregateSides([pos('300999', 40000)], {});
    expect(agg.unclassified).toBe(40000);
    expect(agg.unclassPct).toBe(100);
  });
});
