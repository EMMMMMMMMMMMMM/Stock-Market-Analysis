import { describe, it, expect } from 'vitest';
import {
  computeThemeOverlap,
  evaluateCapitalCoordination,
  evaluateThemeMainline,
} from '../themeRadar';

describe('themeRadar 题材雷达与重叠度分析引擎', () => {
  it('computeThemeOverlap：计算两个题材间成分重叠度与关系判定', () => {
    const targetCodes = ['300308', '300502', '600498', '000063', '601869']; // 5 只
    const candidates = [
      {
        themeCode: 'BK0901',
        themeName: '光模块',
        codes: ['300308', '300502', '600498', '300394'], // 3 只重叠，minLen = 4，ratio = 3/4 = 0.75
      },
      {
        themeCode: 'BK0902',
        themeName: '半导体',
        codes: ['688981', '600584', '002049'], // 0 只重叠
      },
      {
        themeCode: 'BK0903',
        themeName: '算力硬件',
        codes: ['300308', '000063', '000977', '601138'], // 2 只重叠，minLen = 4, ratio = 2/4 = 0.50
      },
    ];

    const res = computeThemeOverlap(targetCodes, candidates);
    expect(res.length).toBe(2); // 排除 0 重叠
    expect(res[0].targetThemeName).toBe('光模块');
    expect(res[0].overlapRatio).toBe(0.75);
    expect(res[0].relationDesc).toContain('极高重叠');
    expect(res[1].targetThemeName).toBe('算力硬件');
    expect(res[1].overlapRatio).toBe(0.5);
    expect(res[1].relationDesc).toContain('产业链强协同');
  });

  it('evaluateCapitalCoordination：放量上涨判定为正向承接', () => {
    const res = evaluateCapitalCoordination(3.2, 25);
    expect(res.coord).toBe('positive_absorption');
    expect(res.desc).toContain('正向承接');
  });

  it('evaluateCapitalCoordination：缩量上涨判定为动能减弱', () => {
    const res = evaluateCapitalCoordination(2.5, -15);
    expect(res.coord).toBe('shrink_diverge');
    expect(res.desc).toContain('动能减弱');
  });

  it('evaluateCapitalCoordination：放量下跌判定为抛压分歧', () => {
    const res = evaluateCapitalCoordination(-2.8, 30);
    expect(res.coord).toBe('heavy_selling');
    expect(res.desc).toContain('抛压明显增大');
  });

  it('evaluateThemeMainline：综合评估成交活跃且价格强势题材为主线候选', () => {
    const res = evaluateThemeMainline({
      themeCode: 'BK0448',
      themeName: '通信设备',
      changePct: 3.5,
      amount: 150,
      turnoverRank: 3,
      upRatio: 0.82,
      amountGrowthPct: 15,
      lifecycleStage: 'accelerating',
    });
    expect(res.isMainlineCandidate).toBe(true);
    expect(res.capitalCoordination).toBe('positive_absorption');
    expect(res.reasons.length).toBeGreaterThan(0);
  });
});
