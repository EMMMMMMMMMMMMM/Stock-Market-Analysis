import { describe, it, expect } from 'vitest';
import {
  computeThemeOverlap,
  evaluateCapitalCoordination,
  evaluateThemeMainline,
} from '../themeRadar';

describe('themeRadar 题材雷达与重叠度分析引擎', () => {
  describe('computeThemeOverlap 题材重叠计算与分级', () => {
    it('正常计算重叠度并按重叠率降序过滤 0 重叠', () => {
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

    it('重叠率 20%~40% 判定为局部交叉', () => {
      const targetCodes = ['600001', '600002', '600003', '600004', '600005'];
      const candidates = [
        {
          themeCode: 'BK0100',
          themeName: '概念交叉',
          codes: ['600001', '000002', '000003', '000004', '000005'], // 1 只重叠，minLen = 5, ratio = 0.20
        },
      ];
      const res = computeThemeOverlap(targetCodes, candidates);
      expect(res.length).toBe(1);
      expect(res[0].overlapRatio).toBe(0.2);
      expect(res[0].relationDesc).toContain('局部交叉');
    });

    it('重叠率 < 20% 判定为弱相关衍生概念', () => {
      const targetCodes = ['000001', '000002', '000003', '000004', '000005', '000006', '000007', '000008', '000009', '000010']; // 10只
      const candidates = [
        {
          themeCode: 'BK0200',
          themeName: '弱相关',
          codes: ['000001', '100002', '100003', '100004', '100005', '100006', '100007', '100008'], // 1/8 = 0.125 -> 0.13
        },
      ];
      const res = computeThemeOverlap(targetCodes, candidates);
      expect(res.length).toBe(1);
      expect(res[0].overlapRatio).toBeLessThan(0.20);
      expect(res[0].relationDesc).toContain('弱相关衍生概念');
    });

    it('入参为空数组时安全降级返回空', () => {
      expect(computeThemeOverlap([], [{ themeCode: 'BK001', themeName: 'A', codes: ['000001'] }])).toEqual([]);
      expect(computeThemeOverlap(['000001'], [])).toEqual([]);
    });
  });

  describe('evaluateCapitalCoordination 资金配合度多种形态', () => {
    it('放量大涨：涨幅 ≥1.5% 且成交增幅 ≥10%', () => {
      const res = evaluateCapitalCoordination(3.2, 25);
      expect(res.coord).toBe('positive_absorption');
      expect(res.desc).toContain('放量大涨');
    });

    it('平稳推升：涨幅 ≥1.5% 但成交增幅在 -10%~10% 之间', () => {
      const res = evaluateCapitalCoordination(2.0, 5);
      expect(res.coord).toBe('positive_absorption');
      expect(res.desc).toContain('平稳推升');
    });

    it('缩量上涨：涨幅 ≥1.5% 且成交降幅 ≤-10%', () => {
      const res = evaluateCapitalCoordination(2.5, -15);
      expect(res.coord).toBe('shrink_diverge');
      expect(res.desc).toContain('缩量上涨');
    });

    it('小幅收红：0 < 涨幅 < 1.5%', () => {
      const res = evaluateCapitalCoordination(0.8, 12);
      expect(res.coord).toBe('positive_absorption');
      expect(res.desc).toContain('小幅收红');
    });

    it('放量杀跌：跌幅 ≤-1.5% 且成交增幅 ≥10%', () => {
      const res = evaluateCapitalCoordination(-2.8, 30);
      expect(res.coord).toBe('heavy_selling');
      expect(res.desc).toContain('放量杀跌');
    });

    it('缩量阴跌：跌幅 ≤-1.5% 但无放量', () => {
      const res = evaluateCapitalCoordination(-2.0, -12);
      expect(res.coord).toBe('weak_shrink');
      expect(res.desc).toContain('缩量阴跌');
    });

    it('窄幅弱势整理：-1.5% < 涨幅 ≤ 0%', () => {
      const res = evaluateCapitalCoordination(-0.5, 0);
      expect(res.coord).toBe('weak_shrink');
      expect(res.desc).toContain('窄幅弱势整理');
    });

    it('冷启动量能为 null 时容错判定', () => {
      const res = evaluateCapitalCoordination(2.0, null);
      expect(res.coord).toBe('positive_absorption');
      expect(res.desc).toContain('平稳推升');
    });
  });

  describe('evaluateThemeMainline 题材主线综合评估', () => {
    it('正面场景：成交活跃且量价齐升，判定为主线候选', () => {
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
      expect(res.reasons.some((r) => r.includes('具备主线聚焦效应'))).toBe(true);
    });

    it('双重活跃口径：成交额排名虽在30名后（如35），但金额达标 (≥80亿) 仍可为主线候选', () => {
      const res = evaluateThemeMainline({
        themeCode: 'BK0700',
        themeName: '大容量板块',
        changePct: 2.2,
        amount: 95, // >= 80 亿
        turnoverRank: 35, // > 30
        upRatio: 0.65,
      });
      expect(res.isMainlineCandidate).toBe(true);
    });

    it('否定场景：成交量能不足（排名 >30 且金额 <80亿），不可视为主线候选', () => {
      const res = evaluateThemeMainline({
        themeCode: 'BK0999',
        themeName: '小微概念',
        changePct: 3.0,
        amount: 25, // < 80 亿
        turnoverRank: 55, // > 30
        upRatio: 0.80,
      });
      expect(res.isMainlineCandidate).toBe(false);
    });

    it('否定场景：板块涨幅不足 (< 1.5%)，不可视为主线候选', () => {
      const res = evaluateThemeMainline({
        themeCode: 'BK0448',
        themeName: '通信设备',
        changePct: 0.8, // < 1.5%
        amount: 150,
        turnoverRank: 2,
        upRatio: 0.70,
      });
      expect(res.isMainlineCandidate).toBe(false);
    });

    it('否定场景：内部上涨家数比过低 (< 0.55)，不可视为主线候选', () => {
      const res = evaluateThemeMainline({
        themeCode: 'BK0448',
        themeName: '通信设备',
        changePct: 2.5,
        amount: 120,
        turnoverRank: 5,
        upRatio: 0.45, // < 0.55
      });
      expect(res.isMainlineCandidate).toBe(false);
    });

    it('题材重叠联动预警：当与候选板块重叠 ≥60% 时，reasons 追加同源资金共振警示', () => {
      const currentCodes = ['300308', '300502', '600498', '000063', '601869'];
      const candidateOverlaps = [
        {
          themeCode: 'BK0901',
          themeName: '光模块',
          codes: ['300308', '300502', '600498', '000063'], // 4 只重叠，minLen = 4, 100%
        },
      ];

      const res = evaluateThemeMainline({
        themeCode: 'BK0448',
        themeName: '通信设备',
        changePct: 3.5,
        amount: 150,
        turnoverRank: 3,
        upRatio: 0.80,
        currentCodes,
        candidateOverlaps,
      });

      expect(res.isMainlineCandidate).toBe(true);
      expect(res.reasons.some((r) => r.includes('注意同源资金共振'))).toBe(true);
    });
  });
});
