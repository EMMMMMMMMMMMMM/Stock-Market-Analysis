import { describe, it, expect } from 'vitest';
import { runTraderProfilerAnalysis, type StockProfilerSnapshot } from '../traderProfiler';

describe('traderProfiler 交易者操作反推速查器单测', () => {
  it('空输入兜底', () => {
    const res = runTraderProfilerAnalysis([], '2026-09-18');
    expect(res.stockCount).toBe(0);
    expect(res.q9_commonStructure.insightSummary).toBe('无标的输入');
  });

  it('多只股票反推成功提取共同特征与 10 问', () => {
    const snapshots: StockProfilerSnapshot[] = [
      {
        code: '300308',
        name: '中际旭创',
        baseDate: '2026-09-15',
        price: 150,
        changePct: 8.5,
        amount: 85,
        sectorCode: 'BK0448',
        sectorName: '通信设备',
        themes: ['CPO', '算力', '光模块'],
        sectorRank: 1,
        sectorRank3dAvg: 2.0,
        sectorAmountGrowthPct: 75,
        sectorUpRatio: 0.85,
        marketSentiment: '情绪活跃',
        maxMarketLadder: 4,
        stockRole: 'capacity_core',
        priceLocation: 'platform_break',
        capitalDirection: '主线延续',
        lifecycle: 'accelerating',
        nextDayChangePct: 3.2,
        nextDaySectorChangePct: 2.1,
      },
      {
        code: '300502',
        name: '新易盛',
        baseDate: '2026-09-15',
        price: 120,
        changePct: 7.2,
        amount: 60,
        sectorCode: 'BK0448',
        sectorName: '通信设备',
        themes: ['CPO', '算力', '光通信'],
        sectorRank: 1,
        sectorRank3dAvg: 2.0,
        sectorAmountGrowthPct: 75,
        sectorUpRatio: 0.85,
        marketSentiment: '情绪活跃',
        maxMarketLadder: 4,
        stockRole: 'capacity_core',
        priceLocation: 'platform_break',
        capitalDirection: '主线延续',
        lifecycle: 'accelerating',
        nextDayChangePct: 1.5,
        nextDaySectorChangePct: 2.1,
      },
    ];

    const report = runTraderProfilerAnalysis(snapshots, '2026-09-15');

    expect(report.stockCount).toBe(2);
    expect(report.profiles.length).toBe(2);
    // 验证单股第 1 问到第 8 问和第 10 问
    expect(report.profiles[0].q1_themes).toContain('通信设备');
    expect(report.profiles[0].q5_stockRole).toContain('容量核心');
    expect(report.profiles[0].q10_validation).toContain('次日 +3.20%');

    // 验证第 9 问共同结构提炼
    expect(report.q9_commonStructure.commonSectors).toContain('通信设备');
    expect(report.q9_commonStructure.commonThemes).toContain('CPO');
    expect(report.q9_commonStructure.commonThemes).toContain('算力');
    expect(report.q9_commonStructure.commonRoles).toContain('容量核心');
    expect(report.q9_commonStructure.insightSummary).toContain('通信设备');

    // 验证总体次日表现
    expect(report.overallValidationText).toContain('次日平均涨跌幅');
  });
});
