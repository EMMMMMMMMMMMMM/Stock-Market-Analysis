import { describe, it, expect } from 'vitest';
import { computeSectorScore, computePersistenceScore } from '../sectorRadar';

describe('sectorRadar 强势板块雷达单测', () => {
  describe('computePersistenceScore 持续性评分', () => {
    it('连续强势天数多且近期排名靠前', () => {
      const score = computePersistenceScore([2, 3, 1, 4], 4, 100);
      expect(score).toBeGreaterThanOrEqual(75);
    });

    it('历史无记录基准分', () => {
      const score = computePersistenceScore([], 0, 100);
      expect(score).toBe(40);
    });

    it('过去排名靠后受惩罚', () => {
      const score = computePersistenceScore([80, 90, 85], 0, 100);
      expect(score).toBeLessThanOrEqual(30);
    });
  });

  describe('computeSectorScore 综合评分与主线识别', () => {
    it('健康主线候选：高涨幅、放量、宽广扩散、有连板梯队、持续性强', () => {
      const res = computeSectorScore({
        boardCode: 'BK0448',
        boardName: '通信设备',
        changePct: 4.5,
        rankToday: 1,
        amountGrowthPct: 65,
        turnoverRatio: 5.2,
        upCount: 52,
        downCount: 6,
        limitUpCount: 6,
        maxLadder: 4,
        leaderPct: 10.0,
        rankHistory: [3, 2, 4],
        persistenceDays: 4,
      });

      expect(res.totalScore).toBeGreaterThanOrEqual(80);
      expect(res.mainlineType).toBe('mainline');
      expect(res.isFakeBoom).toBe(false);
      expect(res.reasons[0]).toContain('持续性');
    });

    it('新启动方向：今日大涨但过去持续性低', () => {
      const res = computeSectorScore({
        boardCode: 'BK0480',
        boardName: '造纸印刷',
        changePct: 3.8,
        rankToday: 3,
        amountGrowthPct: 90,
        turnoverRatio: 4.0,
        upCount: 30,
        downCount: 5,
        limitUpCount: 3,
        leaderPct: 9.9,
        rankHistory: [65, 70, 80],
        persistenceDays: 0,
      });

      expect(res.totalScore).toBeGreaterThanOrEqual(70);
      expect(res.mainlineType).toBe('new_starter');
      expect(res.reasons[0]).toContain('新启动');
    });

    it('虚胖脉冲防穿透：单票涨停拉抬，板块多数股票下跌且成交高度集中', () => {
      const res = computeSectorScore({
        boardCode: 'BK0500',
        boardName: '某冷门行业',
        changePct: 2.2, // 板块表观涨幅
        upCount: 3,
        downCount: 15,  // 下跌占多数
        limitUpCount: 1,
        leaderPct: 10.0,
        leaderAmountRatio: 0.85, // 龙头占85%成交
        persistenceDays: 0,
      });

      expect(res.isFakeBoom).toBe(true);
      expect(res.mainlineType).toBe('pulse');
      expect(res.scores.widthScore).toBeLessThanOrEqual(30);
      expect(res.reasons[0]).toContain('虚胖');
    });

    it('普通轮动板块', () => {
      const res = computeSectorScore({
        boardCode: 'BK0420',
        boardName: '食品饮料',
        changePct: 0.8,
        upCount: 40,
        downCount: 30,
        persistenceDays: 1,
        amountGrowthPct: 10,
      });

      expect(res.mainlineType).toBe('rotation');
      expect(res.isFakeBoom).toBe(false);
    });
  });
});
