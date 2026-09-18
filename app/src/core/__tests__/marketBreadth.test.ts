import { describe, it, expect } from 'vitest';
import {
  computeMarketBreadth,
  computeVolumeRatio,
  computeSentimentState,
  computeEnvironmentState,
  getStockLimitPct,
  computeDistanceToLimit,
} from '../marketBreadth';

describe('marketBreadth 市场水温模型单测', () => {
  describe('computeMarketBreadth 市场宽度', () => {
    it('正常样本计算正确', () => {
      const res = computeMarketBreadth({
        upCount: 3000,
        downCount: 1500,
        flatCount: 500,
        strongCount: 250,
        weakCount: 50,
      });
      expect(res.totalCount).toBe(5000);
      expect(res.breadthRatio).toBe(0.65); // (3000 + 250) / 5000
      expect(res.upRatio).toBe(0.6);
      expect(res.downRatio).toBe(0.3);
      expect(res.strongRatio).toBe(0.05);
      expect(res.weakRatio).toBe(0.01);
    });

    it('极端空数据兜底', () => {
      const res = computeMarketBreadth({ upCount: 0, downCount: 0, flatCount: 0 });
      expect(res.totalCount).toBe(0);
      expect(res.breadthRatio).toBe(0.5);
    });

    it('全普涨行情', () => {
      const res = computeMarketBreadth({ upCount: 5000, downCount: 0, flatCount: 0, strongCount: 1000 });
      expect(res.breadthRatio).toBe(1.0);
      expect(res.strongRatio).toBe(0.2);
    });

    it('全普跌行情', () => {
      const res = computeMarketBreadth({ upCount: 0, downCount: 5000, flatCount: 0, weakCount: 1500 });
      expect(res.breadthRatio).toBe(0.0);
      expect(res.weakRatio).toBe(0.3);
    });
  });

  describe('getStockLimitPct 与 computeDistanceToLimit 涨跌幅限制口径', () => {
    it('主板普通股 10% 涨停', () => {
      expect(getStockLimitPct('600519', '贵州茅台')).toBe(0.10);
      expect(getStockLimitPct('000001', '平安银行')).toBe(0.10);
      const res = computeDistanceToLimit('600519', 9.85, '贵州茅台');
      expect(res.limitPct).toBe(0.10);
      expect(res.distanceToLimit).toBe(0.15);
      expect(res.isLimitUp).toBe(true);
    });

    it('创业板与科创板 20% 涨停', () => {
      expect(getStockLimitPct('300750', '宁德时代')).toBe(0.20);
      expect(getStockLimitPct('688981', '中芯国际')).toBe(0.20);
      const res = computeDistanceToLimit('300750', 19.90, '宁德时代');
      expect(res.limitPct).toBe(0.20);
      expect(res.distanceToLimit).toBe(0.10);
      expect(res.isLimitUp).toBe(true);
    });

    it('北交所 30% 涨停', () => {
      expect(getStockLimitPct('832000', '某北交所')).toBe(0.30);
      expect(getStockLimitPct('920001', '某北交所')).toBe(0.30);
      const res = computeDistanceToLimit('920001', 29.80, '某北交所');
      expect(res.isLimitUp).toBe(true);
    });

    it('ST 与 *ST 股票 5% 涨停', () => {
      expect(getStockLimitPct('600000', '*ST某某')).toBe(0.05);
      expect(getStockLimitPct('000002', 'ST某某')).toBe(0.05);
      const res = computeDistanceToLimit('600000', 4.90, '*ST某某');
      expect(res.limitPct).toBe(0.05);
      expect(res.isLimitUp).toBe(true);
    });
  });

  describe('computeVolumeRatio 相对量能', () => {
    it('盘中放量', () => {
      const res = computeVolumeRatio(3500, '10:30', 2500);
      expect(res.vr).toBe(1.4);
      expect(res.isClose).toBe(false);
      expect(res.desc).toContain('显著放量');
    });

    it('收盘温和放量', () => {
      const res = computeVolumeRatio(11000, '15:00', 10000);
      expect(res.vr).toBe(1.1);
      expect(res.isClose).toBe(true);
      expect(res.desc).toContain('温和放量');
    });

    it('显著缩量', () => {
      const res = computeVolumeRatio(6000, '14:30', 9000);
      expect(res.vr).toBe(0.67);
      expect(res.desc).toContain('显著缩量');
    });

    it('缺少历史同期量能基准时返回 null', () => {
      const res = computeVolumeRatio(1000, '10:00', null);
      expect(res.vr).toBeNull();
      expect(res.desc).toContain('缺少历史同期量能基准');
    });
  });

  describe('computeSentimentState 短线情绪状态机', () => {
    it('情绪增强：涨停多且梯队高度健康', () => {
      const res = computeSentimentState({
        limitUpCount: 65,
        limitDownCount: 1,
        brokenBoardCount: 8,
        maxLadder: 5,
        ladderCount3Plus: 4,
      });
      expect(res.state).toBe('strengthening');
      expect(res.brokenBoardRate).toBeLessThan(0.18);
    });

    it('高位分歧：炸板率偏高', () => {
      const res = computeSentimentState({
        limitUpCount: 40,
        limitDownCount: 3,
        brokenBoardCount: 20,
        maxLadder: 4,
      });
      expect(res.state).toBe('divergent');
      expect(res.brokenBoardRate).toBeGreaterThan(0.28);
    });

    it('情绪弱化：跌停增多且炸板偏高', () => {
      const res = computeSentimentState({
        limitUpCount: 25,
        limitDownCount: 8,
        brokenBoardCount: 15,
        maxLadder: 2,
      });
      expect(res.state).toBe('weakening');
    });

    it('情绪退潮：跌停大量出现', () => {
      const res = computeSentimentState({
        limitUpCount: 15,
        limitDownCount: 20,
        brokenBoardCount: 18,
        maxLadder: 2,
      });
      expect(res.state).toBe('retreating');
    });

    it('普通情绪活跃', () => {
      const res = computeSentimentState({
        limitUpCount: 45,
        limitDownCount: 2,
        brokenBoardCount: 10,
        maxLadder: 3,
      });
      expect(res.state).toBe('active');
    });
  });

  describe('computeEnvironmentState 市场宏观环境状态机', () => {
    it('极端风险：大跌个股集中或跌停激增', () => {
      const res = computeEnvironmentState({
        vr: 1.2,
        breadth: { totalCount: 5000, breadthRatio: 0.15, upRatio: 0.1, downRatio: 0.85, strongRatio: 0.01, weakRatio: 0.35 },
        sentiment: 'retreating',
        limitUpCount: 5,
        limitDownCount: 35,
      });
      expect(res.state).toBe('extreme_risk');
    });

    it('放量普涨：量能充足且宽度极佳', () => {
      const res = computeEnvironmentState({
        vr: 1.25,
        breadth: { totalCount: 5000, breadthRatio: 0.8, upRatio: 0.78, downRatio: 0.15, strongRatio: 0.12, weakRatio: 0.01 },
        sentiment: 'strengthening',
        limitUpCount: 60,
        limitDownCount: 0,
      });
      expect(res.state).toBe('bull_surge');
    });

    it('权重分化：指数涨但个股多数下跌', () => {
      const res = computeEnvironmentState({
        vr: 1.18,
        breadth: { totalCount: 5000, breadthRatio: 0.38, upRatio: 0.35, downRatio: 0.6, strongRatio: 0.03, weakRatio: 0.04 },
        sentiment: 'active',
        limitUpCount: 30,
        limitDownCount: 2,
        indexChangePct: 0.65,
      });
      expect(res.state).toBe('weight_diverge');
    });

    it('放量结构活跃：量能健康局部主线聚焦', () => {
      const res = computeEnvironmentState({
        vr: 1.08,
        breadth: { totalCount: 5000, breadthRatio: 0.58, upRatio: 0.55, downRatio: 0.4, strongRatio: 0.06, weakRatio: 0.02 },
        sentiment: 'active',
        limitUpCount: 42,
        limitDownCount: 1,
      });
      expect(res.state).toBe('struct_active');
    });

    it('缩量震荡：量能萎缩观望', () => {
      const res = computeEnvironmentState({
        vr: 0.82,
        breadth: { totalCount: 5000, breadthRatio: 0.48, upRatio: 0.45, downRatio: 0.48, strongRatio: 0.02, weakRatio: 0.02 },
        sentiment: 'active',
        limitUpCount: 25,
        limitDownCount: 2,
      });
      expect(res.state).toBe('volume_shrink');
      expect(res.label).toBe('缩量震荡');
    });

    it('vr == null 时的量能口径脱敏：广度普涨（不虚报放量）', () => {
      const res = computeEnvironmentState({
        vr: null,
        breadth: { totalCount: 5000, breadthRatio: 0.75, upRatio: 0.7, downRatio: 0.2, strongRatio: 0.08, weakRatio: 0.01 },
        sentiment: 'active',
        limitUpCount: 50,
        limitDownCount: 1,
      });
      expect(res.state).toBe('bull_surge');
      expect(res.label).toBe('广度普涨');
      expect(res.desc).not.toContain('成交显著放量');
      expect(res.reasons[0]).toContain('量能基准暂缺');
    });

    it('vr == null 时的量能口径脱敏：结构活跃（不虚报放量）', () => {
      const res = computeEnvironmentState({
        vr: null,
        breadth: { totalCount: 5000, breadthRatio: 0.52, upRatio: 0.5, downRatio: 0.45, strongRatio: 0.04, weakRatio: 0.02 },
        sentiment: 'active',
        limitUpCount: 35,
        limitDownCount: 2,
      });
      expect(res.state).toBe('struct_active');
      expect(res.label).toBe('结构活跃');
      expect(res.desc).not.toContain('量能充沛');
    });

    it('vr == null 时的量能口径脱敏：多空震荡（不臆断缩量）', () => {
      const res = computeEnvironmentState({
        vr: null,
        breadth: { totalCount: 5000, breadthRatio: 0.42, upRatio: 0.4, downRatio: 0.55, strongRatio: 0.02, weakRatio: 0.03 },
        sentiment: 'active',
        limitUpCount: 20,
        limitDownCount: 3,
        indexChangePct: -0.1,
      });
      expect(res.state).toBe('volume_shrink');
      expect(res.label).toBe('多空震荡');
      expect(res.desc).not.toContain('缩量');
      expect(res.reasons[0]).toContain('量能基准暂缺');
    });
  });
});
