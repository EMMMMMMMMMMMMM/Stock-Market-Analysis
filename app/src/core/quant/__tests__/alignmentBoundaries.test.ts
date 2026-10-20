/**
 * 严格四端点同窗对齐、同步天数与真实身位特征快照定向回归测试
 * 依据 §6.2 第3项与第4项：
 * 1. 严格四端点同窗：板块与基准四个端点任一缺失均返回三项不可判断；
 * 2. 同步天数：真实输出有效对齐天数，少于3日门槛时同步率置 null；
 * 3. 真实特征快照：市值分位、成交额占比、板块超额等真实特征完整写入快照且 JSON 序列化无损。
 */

import { describe, it, expect } from 'vitest';
import { computeAlignedSectorRS } from '../benchmark';
import { computeSectorSyncDetailsFromBars } from '../roleScoring';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../index';

describe('严格四端点同窗比对 (alignmentBoundaries)', () => {
  const stockDates = {
    stockT0Date: '2026-09-30',
    stockTkDate: '2026-09-23',
  };

  // 构造 8 根日K序列（充足历史，保证移除单端后依然有 7 根 >= 6，绝不被 n < period + 1 提前拦截）
  const validSectorBars = [
    { tradeDate: '2026-09-21', close: 96 },
    { tradeDate: '2026-09-22', close: 98 },
    { tradeDate: '2026-09-23', close: 100 }, // Tk
    { tradeDate: '2026-09-24', close: 102 },
    { tradeDate: '2026-09-25', close: 105 },
    { tradeDate: '2026-09-28', close: 108 },
    { tradeDate: '2026-09-29', close: 107 },
    { tradeDate: '2026-09-30', close: 110 }, // T0
  ];

  const validBenchBars = [
    { tradeDate: '2026-09-21', close: 2950 },
    { tradeDate: '2026-09-22', close: 2980 },
    { tradeDate: '2026-09-23', close: 3000 }, // Tk
    { tradeDate: '2026-09-24', close: 3020 },
    { tradeDate: '2026-09-25', close: 3050 },
    { tradeDate: '2026-09-28', close: 3080 },
    { tradeDate: '2026-09-29', close: 3070 },
    { tradeDate: '2026-09-30', close: 3150 }, // T0
  ];

  it('四端点齐全且价格有效时，正确计算板块收益、超额RS并标为已对齐', () => {
    const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, stockDates);
    expect(res.isAligned).toBe(true);
    expect(res.sectorReturn).toBe(10); // (110 - 100) / 100 * 100 = 10%
    // 基准收益: (3150 - 3000) / 3000 * 100 = 5%
    // 板块超额 RS = 10 - 5 = 5.0pp
    expect(res.sectorRs).toBe(5);
  });

  it('边界验收：恰好6根日K且四端点齐全时，正常计算', () => {
    const exact6Sector = validSectorBars.slice(2); // 09-23 至 09-30 恰好 6 根
    const exact6Bench = validBenchBars.slice(2);
    const res = computeAlignedSectorRS(exact6Sector, exact6Bench, 5, stockDates);
    expect(res.isAligned).toBe(true);
    expect(res.sectorReturn).toBe(10);
    expect(res.sectorRs).toBe(5);
  });

  it('样本不足解耦验收：日K总根数不足 6 根时，直接返回三项不可判断', () => {
    const shortSector = validSectorBars.slice(3); // 仅 5 根
    const res = computeAlignedSectorRS(shortSector, validBenchBars, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('板块 T0 端点缺失但历史充足（7根>=6）时，真正进入目标日期分支并返回三项不可判断', () => {
    const sectorMissingT0 = validSectorBars.filter((b) => b.tradeDate !== '2026-09-30');
    expect(sectorMissingT0.length).toBe(7); // 证明不是样本不足拦截
    const res = computeAlignedSectorRS(sectorMissingT0, validBenchBars, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('板块 Tk 端点缺失但历史充足（7根>=6）时，真正进入目标日期分支并返回三项不可判断', () => {
    const sectorMissingTk = validSectorBars.filter((b) => b.tradeDate !== '2026-09-23');
    expect(sectorMissingTk.length).toBe(7); // 证明不是样本不足拦截
    const res = computeAlignedSectorRS(sectorMissingTk, validBenchBars, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('基准 T0 端点缺失但历史充足（7根>=6）时，严格返回三项不可判断（绝不借板块自身收益冒充对齐）', () => {
    const benchMissingT0 = validBenchBars.filter((b) => b.tradeDate !== '2026-09-30');
    expect(benchMissingT0.length).toBe(7);
    const res = computeAlignedSectorRS(validSectorBars, benchMissingT0, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('基准 Tk 端点缺失但历史充足（7根>=6）时，严格返回三项不可判断', () => {
    const benchMissingTk = validBenchBars.filter((b) => b.tradeDate !== '2026-09-23');
    expect(benchMissingTk.length).toBe(7);
    const res = computeAlignedSectorRS(validSectorBars, benchMissingTk, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('板块日K滞后场景：权威日期完整但板块日K缺失T0，绝不回退自选窗口借用其他交易日收盘价', () => {
    // 假设板块最新交易日滞后在 09-29，个股最新交易日为 09-30
    const sectorLagging = validSectorBars.filter((b) => b.tradeDate !== '2026-09-30');
    // 若回退自选窗口，无 alignmentDates 会拿 09-29 与 09-22 算收益；但指定 stockDates 后严格判定为不可判断
    const res = computeAlignedSectorRS(sectorLagging, validBenchBars, 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  describe('权威窗口对象字段缺失与分流防回退 (R604)', () => {
    it('显式指定窗口但缺少 stockTkDate 时，严格返回不可判断，绝不回退自选窗口', () => {
      const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockT0Date: '2026-09-30',
      });
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it('显式指定窗口但缺少 stockT0Date 时，严格返回不可判断，绝不回退自选窗口', () => {
      const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockTkDate: '2026-09-23',
      });
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it('显式指定窗口但 stockTkDate 为空字符串时（如个股日K不足6根），严格返回不可判断', () => {
      // 模拟 Drawer 中个股仅 5 根日K，stockT5Date 为 ''
      const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockT0Date: '2026-09-30',
        stockTkDate: '',
      });
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it('显式指定窗口但两字段均为空字符串或空对象时，严格返回不可判断', () => {
      const res1 = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockT0Date: '   ',
        stockTkDate: '',
      });
      expect(res1).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });

      const res2 = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {});
      expect(res2).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it('生产场景：个股恰好6根生成完整权威日期 vs 5根日K生成空Tk日期对比', () => {
      // 恰好 6 根个股日K
      const stock6Bars = validSectorBars.slice(2); // 09-23 到 09-30 共 6 根
      const t0_6 = stock6Bars[5].tradeDate;
      const tk_6 = stock6Bars[0].tradeDate;
      const resExact6 = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockT0Date: t0_6,
        stockTkDate: tk_6,
      });
      expect(resExact6.isAligned).toBe(true);
      expect(resExact6.sectorReturn).toBe(10);
      expect(resExact6.sectorRs).toBe(5);

      // 仅 5 根个股日K（Drawer 生成 stockTkDate: ''）
      const stock5Bars = validSectorBars.slice(3); // 5 根
      const t0_5 = stock5Bars[4].tradeDate;
      const tk_5 = stock5Bars.length >= 6 ? stock5Bars[stock5Bars.length - 6].tradeDate : '';
      const resShort = computeAlignedSectorRS(validSectorBars, validBenchBars, 5, {
        stockT0Date: t0_5,
        stockTkDate: tk_5,
      });
      expect(resShort).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it('向后兼容场景：完全未传入 alignmentDates（undefined）时，保留按末根推算的自选窗口', () => {
      const res = computeAlignedSectorRS(validSectorBars, validBenchBars, 5);
      expect(res.isAligned).toBe(true);
      expect(res.sectorReturn).toBe(10); // 09-30(110) vs 09-23(100) -> 10%
      expect(res.sectorRs).toBe(5);
    });
  });

  describe('四端点非有限数与非法价格强校验 (R603)', () => {
    const invalidValues = [NaN, Infinity, -Infinity, 0, -10];

    it.each(invalidValues)('板块 T0 端点为非法值 %s 时，严格返回不可判断', (val) => {
      const altered = validSectorBars.map((b) =>
        b.tradeDate === '2026-09-30' ? { ...b, close: val } : b
      );
      expect(altered.length).toBe(8); // 充足历史
      const res = computeAlignedSectorRS(altered, validBenchBars, 5, stockDates);
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it.each(invalidValues)('板块 Tk 端点为非法值 %s 时，严格返回不可判断', (val) => {
      const altered = validSectorBars.map((b) =>
        b.tradeDate === '2026-09-23' ? { ...b, close: val } : b
      );
      expect(altered.length).toBe(8);
      const res = computeAlignedSectorRS(altered, validBenchBars, 5, stockDates);
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it.each(invalidValues)('基准 T0 端点为非法值 %s 时，严格返回不可判断', (val) => {
      const altered = validBenchBars.map((b) =>
        b.tradeDate === '2026-09-30' ? { ...b, close: val } : b
      );
      expect(altered.length).toBe(8);
      const res = computeAlignedSectorRS(validSectorBars, altered, 5, stockDates);
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });

    it.each(invalidValues)('基准 Tk 端点为非法值 %s 时，严格返回不可判断（杜绝伪超额漏出）', (val) => {
      const altered = validBenchBars.map((b) =>
        b.tradeDate === '2026-09-23' ? { ...b, close: val } : b
      );
      expect(altered.length).toBe(8);
      const res = computeAlignedSectorRS(validSectorBars, altered, 5, stockDates);
      expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    });
  });

  it('基准数组为空时，严格返回三项不可判断', () => {
    const res = computeAlignedSectorRS(validSectorBars, [], 5, stockDates);
    expect(res).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });
});

describe('同步天数与同步率阶梯断言 (computeSectorSyncDetailsFromBars)', () => {
  // 个股 6 根日K，覆盖 5 个连续日收益对
  const stockBars = [
    { tradeDate: '2026-09-23', close: 10.0 },
    { tradeDate: '2026-09-24', close: 10.5 }, // 涨 (Day 1)
    { tradeDate: '2026-09-25', close: 10.2 }, // 跌 (Day 2)
    { tradeDate: '2026-09-28', close: 10.8 }, // 涨 (Day 3)
    { tradeDate: '2026-09-29', close: 11.2 }, // 涨 (Day 4)
    { tradeDate: '2026-09-30', close: 11.0 }, // 跌 (Day 5)
  ];

  it('5/5日完全对齐且部分同向时，输出真实对齐天数与同步率', () => {
    const sectorBars = [
      { tradeDate: '2026-09-23', close: 100 },
      { tradeDate: '2026-09-24', close: 105 }, // 涨（同向 1）
      { tradeDate: '2026-09-25', close: 102 }, // 跌（同向 2）
      { tradeDate: '2026-09-28', close: 108 }, // 涨（同向 3）
      { tradeDate: '2026-09-29', close: 106 }, // 跌（反向）
      { tradeDate: '2026-09-30', close: 104 }, // 跌（同向 4）
    ];
    const details = computeSectorSyncDetailsFromBars(stockBars, sectorBars, 5);
    expect(details.totalDays).toBe(5);
    expect(details.alignedDays).toBe(5);
    // 5 天中有 4 天同向 -> 80%
    expect(details.syncPct).toBe(80);
  });

  it('4/5日对齐（对齐天数满足>=3门槛），如实输出4天对齐及对应同步率', () => {
    // 缺少 2026-09-23 板块日K，因此 Day 1 (09-23->09-24) 无法计算，Day 2~5（共4天）完全对齐
    const sectorBars4Days = [
      { tradeDate: '2026-09-24', close: 105 },
      { tradeDate: '2026-09-25', close: 102 }, // 跌 (同向 1)
      { tradeDate: '2026-09-28', close: 108 }, // 涨 (同向 2)
      { tradeDate: '2026-09-29', close: 112 }, // 涨 (同向 3)
      { tradeDate: '2026-09-30', close: 109 }, // 跌 (同向 4)
    ];
    const details = computeSectorSyncDetailsFromBars(stockBars, sectorBars4Days, 5);
    expect(details.totalDays).toBe(5);
    expect(details.alignedDays).toBe(4);
    expect(details.syncPct).toBe(100);
  });

  it('3/5日对齐（恰好满足>=3门槛），如实输出3天对齐及对应同步率', () => {
    // 缺少 2026-09-23 与 2026-09-24 板块日K，Day 3~5（共3天）可对齐
    const sectorBars3Days = [
      { tradeDate: '2026-09-25', close: 102 },
      { tradeDate: '2026-09-28', close: 108 }, // 涨 (同向 1)
      { tradeDate: '2026-09-29', close: 112 }, // 涨 (同向 2)
      { tradeDate: '2026-09-30', close: 109 }, // 跌 (同向 3)
    ];
    const details = computeSectorSyncDetailsFromBars(stockBars, sectorBars3Days, 5);
    expect(details.totalDays).toBe(5);
    expect(details.alignedDays).toBe(3);
    expect(details.syncPct).toBe(100);
  });

  it('2/5日对齐（少于3日门槛），同步率严格置为 null，标明真实对齐天数 2', () => {
    // 仅保留 2026-09-28、2026-09-29、2026-09-30，可比对 Day 4、Day 5（共2天）
    const sectorBars2Days = [
      { tradeDate: '2026-09-28', close: 108 },
      { tradeDate: '2026-09-29', close: 112 },
      { tradeDate: '2026-09-30', close: 109 },
    ];
    const details = computeSectorSyncDetailsFromBars(stockBars, sectorBars2Days, 5);
    expect(details.totalDays).toBe(5);
    expect(details.alignedDays).toBe(2);
    expect(details.syncPct).toBeNull();
  });

  it('1/5日对齐（少于3日门槛），同步率严格置为 null，标明真实对齐天数 1', () => {
    // 仅保留 2026-09-29 与 2026-09-30，仅可比对 Day 5（1天）
    const sectorBars1Day = [
      { tradeDate: '2026-09-29', close: 112 },
      { tradeDate: '2026-09-30', close: 109 },
    ];
    const details = computeSectorSyncDetailsFromBars(stockBars, sectorBars1Day, 5);
    expect(details.totalDays).toBe(5);
    expect(details.alignedDays).toBe(1);
    expect(details.syncPct).toBeNull();
  });

  it('个股日K根数不足 days + 1 时，直接返回 null', () => {
    const shortStock = stockBars.slice(0, 4); // 仅 4 根
    const details = computeSectorSyncDetailsFromBars(shortStock, stockBars, 5);
    expect(details.alignedDays).toBe(0);
    expect(details.syncPct).toBeNull();
  });
});

describe('真实身位特征快照写入与序列化完整性', () => {
  const dummyMetrics: QuantMetrics = {
    return1d: 1.5,
    return3d: 3.2,
    return5d: 5.5,
    return10d: 8.0,
    return20d: 12.0,
    rs1d: 1.0,
    rs3d: 2.0,
    rs5d: 3.5,
    rs10d: 5.0,
    rs20d: 7.0,
    volumeRatio5dClose: 1.35,
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 70,
    leaderScore: null,
    centerScore: null,
    roleType: 'unknown',
    roleScoreMissingFields: ['跨日横截面历史排名时序序列'],
    turnoverContributionPct: 15.6,
    marketCapPercentile: 6.8,
    sectorReturn5d: 4.2,
    sectorRs5d: 1.3,
    sectorSync: 80,
    sectorSyncAlignedDays: 4,
  };

  const dummyStage: QuantStageResult = {
    stage: 'accelerating',
    stageLabel: '加速期',
    reasons: ['超额收益加速'],
    session: 'close',
    volumeRatioSource: 'close',
  };

  it('双方不可评分时，真实特征字段（市值分位、成交额占比、5日超额等）完整保留在快照中', () => {
    const snapshot: AnalysisSnapshot = buildAnalysisSnapshot({
      targetId: '600519',
      targetType: 'stock',
      sectorCode: 'BK0477',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30 15:00:00',
      trigger: 'stock',
      triggerPrice: 1750.0,
      metrics: dummyMetrics,
      stageResult: dummyStage,
      signals: ['超额收益加速'],
    });

    expect(snapshot.metrics.marketCapPercentile).toBe(6.8);
    expect(snapshot.metrics.turnoverContributionPct).toBe(15.6);
    expect(snapshot.metrics.sectorReturn5d).toBe(4.2);
    expect(snapshot.metrics.sectorRs5d).toBe(1.3);
    expect(snapshot.metrics.sectorSync).toBe(80);
    expect(snapshot.metrics.sectorSyncAlignedDays).toBe(4);
    expect(snapshot.metrics.leaderScore).toBeNull();
    expect(snapshot.metrics.centerScore).toBeNull();
  });

  it('快照 JSON 序列化并还原后，各身位真实特征字段与缺失字段数组无损保留', () => {
    const snapshot = buildAnalysisSnapshot({
      targetId: '600519',
      targetType: 'stock',
      sectorCode: 'BK0477',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30 15:00:00',
      trigger: 'stock',
      triggerPrice: 1750.0,
      metrics: dummyMetrics,
      stageResult: dummyStage,
      signals: ['超额收益加速'],
    });

    const jsonStr = JSON.stringify(snapshot);
    const restored = JSON.parse(jsonStr) as AnalysisSnapshot;

    expect(restored.metrics.marketCapPercentile).toBe(6.8);
    expect(restored.metrics.turnoverContributionPct).toBe(15.6);
    expect(restored.metrics.sectorSyncAlignedDays).toBe(4);
    expect(restored.metrics.roleScoreMissingFields).toEqual(['跨日横截面历史排名时序序列']);
  });
});
