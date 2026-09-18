import { describe, it, expect } from 'vitest';
import { identifyStockRole } from '../stockRole';

describe('stockRole 板块内部身位识别单测', () => {
  const baseCtx = {
    sectorAvgChangePct: 3.5,
    totalMembers: 30,
    maxLadderInSector: 4,
    memberAmounts: [1000, 800, 500, 300, 200, 100, 50],
    memberMarketCaps: [5000, 3000, 2000, 1000, 500],
  };

  it('连板核心：板块最高连板', () => {
    const res = identifyStockRole(
      {
        code: '002000',
        name: '连板先锋',
        changePct: 10.0,
        amount: 300,
        ladder: 4,
        isLimitUp: true,
      },
      baseCtx
    );
    expect(res.role).toBe('limit_core');
    expect(res.label).toBe('连板核心');
  });

  it('情绪核心：大涨领跑且带动性强', () => {
    const res = identifyStockRole(
      {
        code: '300100',
        name: '弹性标的',
        changePct: 12.5,
        amount: 250,
        marketCap: 600,
        ladder: 1,
        isLimitUp: true,
      },
      baseCtx
    );
    expect(res.role).toBe('emotion_core');
    expect(res.label).toBe('情绪核心');
  });

  it('容量核心：大成交大市值中军', () => {
    const res = identifyStockRole(
      {
        code: '600519',
        name: '行业中军',
        changePct: 2.8,
        amount: 1000, // 第一成交额
        marketCap: 5000, // 第一市值
        ladder: 0,
      },
      baseCtx
    );
    expect(res.role).toBe('capacity_core');
    expect(res.label).toBe('容量核心');
  });

  it('低位启动：前期滞涨今日首次放量', () => {
    const res = identifyStockRole(
      {
        code: '000888',
        name: '低位补涨',
        changePct: 4.8,
        amount: 150,
        past20dChangePct: 5.0,
        amountGrowthPct: 75,
      },
      baseCtx
    );
    expect(res.role).toBe('starter');
    expect(res.label).toBe('低位启动');
  });

  it('趋势核心：20日稳健走强', () => {
    const res = identifyStockRole(
      {
        code: '601000',
        name: '趋势牛股',
        changePct: 3.2,
        amount: 200,
        past20dChangePct: 35.0,
      },
      baseCtx
    );
    expect(res.role).toBe('trend_core');
    expect(res.label).toBe('趋势核心');
  });

  it('跟风：涨幅明显落后板块', () => {
    const res = identifyStockRole(
      {
        code: '000002',
        name: '落后跟风',
        changePct: 0.5, // 板块 +3.5%
        amount: 50,
      },
      baseCtx
    );
    expect(res.role).toBe('follower');
    expect(res.label).toBe('跟风');
  });
});
