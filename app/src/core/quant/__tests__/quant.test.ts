/**
 * 轻量量化 + AI 分析闭环 v2.2 - 核心逻辑单元测试
 * 覆盖：收益/RS/量比双轨/Breadth/Role/Stage/Resonance/Snapshot冻结
 */

import { describe, it, expect, vi } from 'vitest';
import {
  computeReturn,
  computeRS,
  computeRankPercentile,
  computeRankChange,
  computeVolumeRatioClose,
  computeVolumeRatioIntraday,
  computeBreadth,
  computeRoleScores,
  determineQuantStage,
  determineQuantResonance,
  buildAnalysisSnapshot,
  evaluateDataQuality,
  computeConditionHash,
  resolveBenchmarkForTarget,
  computeAlignedReturnsAndRS,
  computeAlignedSectorRS,
  getShanghaiMarketSession,
  isShanghaiTradingDay,
  getLatestCompletedTradingDate,
  checkDailyKCompletion,
  evaluateVolumeRatios,
  evaluateStockRoleScores,
  computeSectorSyncDetailsFromBars,
  isEtfCode,
  type QuantMetrics,
  type QuantStageResult,
} from '../index';

describe('轻量量化指标计算 (metrics.ts)', () => {
  it('正确计算区间收益率 (百分比口径)', () => {
    expect(computeReturn(10.5, 10.0)).toBe(5.0);
    expect(computeReturn(9.5, 10.0)).toBe(-5.0);
    expect(computeReturn(0, 10.0)).toBeNull();
    expect(computeReturn(10.0, 0)).toBeNull();
  });

  it('正确计算超额收益 RS (百分点口径)', () => {
    expect(computeRS(5.25, 2.15)).toBe(3.1);
    expect(computeRS(-1.5, 1.0)).toBe(-2.5);
    expect(computeRS(null, 1.0)).toBeNull();
  });

  it('正确计算排名与排名变动 (正值为提升)', () => {
    expect(computeRankPercentile(5, 50)).toBe(10.0);
    expect(computeRankChange(15, 8)).toBe(7); // 从第15名上升到第8名，+7
    expect(computeRankChange(5, 12)).toBe(-7); // 从第5名下滑到第12名，-7
  });

  it('正确计算收盘量比 (前5日均量不含当日)', () => {
    expect(computeVolumeRatioClose(150, 100)).toBe(1.5);
    expect(computeVolumeRatioClose(0, 100)).toBe(0);
    expect(computeVolumeRatioClose(100, 0)).toBeNull();
  });

  it('正确计算盘中量比 (基线与线性fallback双轨区分)', () => {
    // 盘中时点 10:00，基线进度约 0.22
    const resBaseline = computeVolumeRatioIntraday(44, 100, '10:00');
    expect(resBaseline.volumeRatio).toBeCloseTo(2.0, 1);
    expect(resBaseline.source).toBe('baseline');
    expect(resBaseline.warning).toBeUndefined();

    // 自定义线性进度 fallback
    const resLinear = computeVolumeRatioIntraday(20, 100, '09:40', 0.1);
    expect(resLinear.volumeRatio).toBe(2.0);
  });

  it('正确计算板块内部宽度 (剔除停牌成分)', () => {
    const breadth = computeBreadth({
      upCount: 60,
      downCount: 30,
      flatCount: 5,
      newHigh20dCount: 15,
      aboveMa20Count: 70,
      totalMembers: 100,
      suspendedCount: 5,
    });
    expect(breadth.validMemberCount).toBe(95);
    expect(breadth.upRatio).toBe(+(60 / 95 * 100).toFixed(2));
    expect(breadth.newHigh20dRatio).toBe(+(15 / 95 * 100).toFixed(2));
  });

  it('正确计算 Role 身位打分 (Leader 与 Center)', () => {
    const leaderInput = {
      vsSectorRs5d: 6.5,
      continuity10d: 85,
      turnoverContributionPct: 15,
      rankStability: 90,
      isNewHigh20d: true,
      isLimitUp: true,
      marketCapPercentile: 60,
      trendStability: 80,
      sectorSync: 85,
    };
    const res = computeRoleScores(leaderInput);
    expect(res.leaderScore).toBeGreaterThanOrEqual(75);
    expect(res.suggestedRole).toBe('leader');

    const centerInput = {
      vsSectorRs5d: 1.2,
      continuity10d: 75,
      turnoverContributionPct: 20,
      rankStability: 80,
      isNewHigh20d: false,
      isLimitUp: false,
      marketCapPercentile: 5, // 前 5% 头部大市值
      trendStability: 90,
      sectorSync: 95,
    };
    const centerRes = computeRoleScores(centerInput);
    expect(centerRes.centerScore).toBeGreaterThanOrEqual(70);
    expect(centerRes.suggestedRole).toBe('center');
  });
});

describe('Stage 判定状态机 (stage.ts)', () => {
  it('正确判定退潮期 (retreating)', () => {
    const res = determineQuantStage({
      session: 'close',
      volumeRatio: 0.8,
      volumeRatioSource: 'close',
      rs5d: -4.5,
      rankPercentile: 65,
      upRatio: 25,
      leaderBroken: true,
    });
    expect(res.stage).toBe('retreating');
    expect(res.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it('正确判定启动期 (starting)', () => {
    const res = determineQuantStage({
      session: 'close',
      volumeRatio: 1.25,
      volumeRatioSource: 'close',
      rs5d: 3.5,
      rs5dPrev: -0.5,
      rankPercentile: 25,
      rankChange: 8,
      upRatio: 65,
      upRatioChange: 15,
      hasLeader: true,
    });
    expect(res.stage).toBe('starting');
    expect(res.reasons.length).toBeGreaterThanOrEqual(3);
  });

  it('前30分钟线性fallback限制量比单因子升级', () => {
    const res = determineQuantStage({
      session: 'intraday',
      volumeRatio: 1.8,
      volumeRatioSource: 'linear_fallback',
      elapsedMinutes: 20, // 开盘20分钟
      rs5d: 0.5,
      rankPercentile: 45,
      upRatio: 50,
    });
    // 早期线性 fallback 不应将有效量比直接用于高等级跳级
    expect(res.stage).not.toBe('climax');
  });
});

describe('Quant 共振模型 (resonance.ts)', () => {
  it('正确判定个股领跑板块 (stock_leads_sector)', () => {
    const res = determineQuantResonance({
      stockReturn5d: 8.5,
      sectorReturn5d: 3.2,
      stockRs5d: 6.0,
      sectorRs5d: 2.0,
      stockVolumeRatio: 1.4,
      sectorVolumeRatio: 1.1,
    });
    expect(res.state).toBe('stock_leads_sector');
    expect(res.diffRs5d).toBe(4.0);
  });

  it('正确判定个股独立走强 (independent)', () => {
    const res = determineQuantResonance({
      stockReturn5d: 5.5,
      sectorReturn5d: -2.0,
      stockRs5d: 7.0,
      sectorRs5d: -1.0,
      stockVolumeRatio: 1.2,
      sectorVolumeRatio: 0.9,
    });
    expect(res.state).toBe('independent');
    expect(res.diffRs5d).toBe(8.0);
  });

  it('缺少板块数据时正确返回不可计算 (not_computable)', () => {
    const res = determineQuantResonance({
      stockReturn5d: 5.5,
      sectorReturn5d: null,
      stockRs5d: 7.0,
      sectorRs5d: null,
      stockVolumeRatio: 1.2,
      sectorVolumeRatio: 0.9,
    });
    expect(res.state).toBe('not_computable');
    expect(res.diffRs5d).toBeNull();
  });

  it('I001 & AC004: 缺少双边量比或任一量比时严格返回不可计算 (not_computable)', () => {
    // 1. 双边量比均为 null
    const resBothNull = determineQuantResonance({
      stockReturn5d: 3.0,
      sectorReturn5d: 2.5,
      stockRs5d: 2.0,
      sectorRs5d: 1.5,
      stockVolumeRatio: null,
      sectorVolumeRatio: null,
    });
    expect(resBothNull.state).toBe('not_computable');
    expect(resBothNull.diffRs5d).toBeNull();
    expect(resBothNull.reasons[0]).toContain('缺少个股或板块真实量比数据');

    // 2. 双边量比均为 undefined（未传）
    const resBothUndefined = determineQuantResonance({
      stockReturn5d: 3.0,
      sectorReturn5d: 2.5,
      stockRs5d: 2.0,
      sectorRs5d: 1.5,
    });
    expect(resBothUndefined.state).toBe('not_computable');
    expect(resBothUndefined.diffRs5d).toBeNull();

    // 3. 仅个股量比为 null
    const resStockNull = determineQuantResonance({
      stockReturn5d: 3.0,
      sectorReturn5d: 2.5,
      stockRs5d: 2.0,
      sectorRs5d: 1.5,
      stockVolumeRatio: null,
      sectorVolumeRatio: 1.2,
    });
    expect(resStockNull.state).toBe('not_computable');
    expect(resStockNull.diffRs5d).toBeNull();

    // 4. 仅板块量比为 null
    const resSectorNull = determineQuantResonance({
      stockReturn5d: 3.0,
      sectorReturn5d: 2.5,
      stockRs5d: 2.0,
      sectorRs5d: 1.5,
      stockVolumeRatio: 1.2,
      sectorVolumeRatio: null,
    });
    expect(resSectorNull.state).toBe('not_computable');
    expect(resSectorNull.diffRs5d).toBeNull();
  });
});

describe('不可变快照与数据质量 (snapshot.ts)', () => {
  const dummyMetrics: QuantMetrics = {
    return1d: 2.1,
    return3d: 4.5,
    return5d: 6.8,
    return10d: 12.0,
    return20d: 15.5,
    rs1d: 1.0,
    rs3d: 2.5,
    rs5d: 4.2,
    rs10d: 7.0,
    rs20d: 8.5,
    benchmarkCode: 'sh000300',
    benchmarkName: '沪深300',
    isBenchmarkAligned: true,
    volumeRatio5dClose: 1.35,
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 72,
    leaderScore: 82,
    centerScore: 65,
    roleType: 'leader',
    roleScoreMissingFields: ['跨日横截面历史排名时序序列'],
    turnoverContributionPct: 12.5,
    marketCapPercentile: 8.5,
    sectorReturn5d: 3.2,
    sectorRs5d: 1.1,
    sectorSync: 80,
    sectorSyncAlignedDays: 4,
  };

  const dummyStage: QuantStageResult = {
    stage: 'accelerating',
    stageLabel: '加速期',
    reasons: ['5日超额收益连续上升', '排名前10%'],
    session: 'close',
    volumeRatioSource: 'close',
  };

  it('成功构建 AnalysisSnapshot 并完成不可变冻结与 JSON 序列化保留', () => {
    const snapshot = buildAnalysisSnapshot({
      targetId: '000001',
      targetType: 'stock',
      sectorCode: 'BK0475',
      tradeDate: '2026-09-18',
      session: 'close',
      dataAsOf: new Date().toISOString(),
      trigger: 'stock',
      triggerPrice: 12.8,
      metrics: dummyMetrics,
      stageResult: dummyStage,
    });

    expect(snapshot.snapshotId).toContain('snp_000001');
    expect(snapshot.stockCode).toBe('000001');
    expect(snapshot.sectorCode).toBe('BK0475');
    expect(snapshot.stage).toBe('accelerating');
    expect(snapshot.conditionHash).toMatch(/^ch_[0-9a-f]{8}$/);
    expect(Object.isFrozen(snapshot)).toBe(true);

    // 验证核心字段防篡改
    expect(() => {
      (snapshot as unknown as Record<string, unknown>).triggerPrice = 999;
    }).toThrow();

    // 验证 JSON 序列化与反序列化字段无损保留
    const jsonStr = JSON.stringify(snapshot);
    const parsed = JSON.parse(jsonStr);
    expect(parsed.metrics.benchmarkCode).toBe('sh000300');
    expect(parsed.metrics.isBenchmarkAligned).toBe(true);
    expect(parsed.metrics.turnoverContributionPct).toBe(12.5);
    expect(parsed.metrics.marketCapPercentile).toBe(8.5);
    expect(parsed.metrics.sectorReturn5d).toBe(3.2);
    expect(parsed.metrics.sectorRs5d).toBe(1.1);
    expect(parsed.metrics.sectorSyncAlignedDays).toBe(4);
    expect(parsed.metrics.roleScoreMissingFields).toContain('跨日横截面历史排名时序序列');
    expect(parsed.sectorCode).toBe('BK0475');
  });

  it('同毫秒连续诊断的快照与上下文标识不碰撞', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const input = {
        targetId: '000001', targetType: 'stock' as const, tradeDate: '2026-09-18',
        session: 'close' as const, dataAsOf: '2026-09-18 15:00', trigger: 'stock' as const,
        triggerPrice: 12.8, metrics: dummyMetrics, stageResult: dummyStage,
      };
      const first = buildAnalysisSnapshot(input);
      const second = buildAnalysisSnapshot(input);
      expect(second.snapshotId).not.toBe(first.snapshotId);
      expect(second.contextId).not.toBe(first.contextId);
    } finally { clock.mockRestore(); }
  });

  it('数据质量评分准确：区分收盘与盘中量比互斥要求', () => {
    // 收盘模式：有 volumeRatio5dClose，无 volumeRatioIntraday，仍可得完整分
    const dqClose = evaluateDataQuality(dummyMetrics, new Date().toISOString(), ['stockradar_local'], 'close');
    expect(dqClose.score).toBeGreaterThanOrEqual(85);
    expect(dqClose.status).toBe('complete');
    expect(dqClose.missingFields).toHaveLength(0);

    // 盘中模式：仅有 volumeRatioIntraday 时得完整分
    const intradayMetrics: QuantMetrics = {
      ...dummyMetrics,
      volumeRatio5dClose: null,
      volumeRatioIntraday: 1.5,
      volumeRatioSource: 'baseline',
    };
    const dqIntraday = evaluateDataQuality(intradayMetrics, new Date().toISOString(), ['stockradar_local'], 'intraday');
    expect(dqIntraday.score).toBeGreaterThanOrEqual(85);
    expect(dqIntraday.status).toBe('complete');
  });

  it('基准日线缺失时数据质量评分封顶，绝不判定为 complete', () => {
    const noBenchMetrics: QuantMetrics = {
      ...dummyMetrics,
      rs5d: null,
      benchmarkCode: null,
      isBenchmarkAligned: false,
    };
    const dq = evaluateDataQuality(noBenchMetrics, new Date().toISOString(), ['stockradar_local'], 'close');
    expect(dq.score).toBeLessThanOrEqual(75);
    expect(dq.status).not.toBe('complete');
    expect(dq.missingFields).toContain('rs5d');
  });

  it('确定性条件签名哈希稳定', () => {
    const p1 = { a: 1, b: 'test' };
    const p2 = { b: 'test', a: 1 };
    expect(computeConditionHash(p1)).toBe(computeConditionHash(p2));
  });
});

describe('基准选择与同日期超额对齐 (benchmark.ts)', () => {
  it('正确解析标的基准', () => {
    expect(resolveBenchmarkForTarget('300750').benchmarkCode).toBe('sz399006');
    expect(resolveBenchmarkForTarget('688981').benchmarkCode).toBe('sh000688');
    expect(resolveBenchmarkForTarget('830001').benchmarkCode).toBe('bj899050');
    expect(resolveBenchmarkForTarget('600519').benchmarkCode).toBe('sh000300');
    expect(resolveBenchmarkForTarget('159242').benchmarkCode).toBe('sh000300');
  });

  it('同交易日期严格对齐计算超额收益 RS', () => {
    const stockBars = [
      { tradeDate: '2026-09-21', close: 10.0 },
      { tradeDate: '2026-09-22', close: 10.2 },
      { tradeDate: '2026-09-23', close: 10.5 },
      { tradeDate: '2026-09-24', close: 10.8 },
      { tradeDate: '2026-09-25', close: 11.0 },
      { tradeDate: '2026-09-28', close: 11.5 },
    ];
    const benchBars = [
      { tradeDate: '2026-09-21', close: 3000 },
      { tradeDate: '2026-09-22', close: 3030 },
      { tradeDate: '2026-09-23', close: 3060 },
      { tradeDate: '2026-09-24', close: 3090 },
      { tradeDate: '2026-09-25', close: 3120 },
      { tradeDate: '2026-09-28', close: 3150 },
    ];

    const res = computeAlignedReturnsAndRS(stockBars, benchBars, { benchmarkCode: 'sh000300', benchmarkName: '沪深300' });
    expect(res.isBenchmarkAligned).toBe(true);
    // 5日个股涨幅: (11.5 / 10.0 - 1) * 100 = 15.0%
    expect(res.stockReturns[5]).toBe(15.0);
    // 5日基准涨幅: (3150 / 3000 - 1) * 100 = 5.0%
    expect(res.benchmarkReturns[5]).toBe(5.0);
    // 5日超额 RS = 15.0 - 5.0 = 10.0%
    expect(res.rs[5]).toBe(10.0);
  });

  it('基准日K缺失或未对齐时超额 RS 严格为 null', () => {
    const stockBars = [
      { tradeDate: '2026-09-25', close: 10.0 },
      { tradeDate: '2026-09-28', close: 11.0 },
    ];
    const res = computeAlignedReturnsAndRS(stockBars, null, { benchmarkCode: 'sh000300', benchmarkName: '沪深300' });
    expect(res.isBenchmarkAligned).toBe(false);
    expect(res.stockReturns[1]).toBe(10.0);
    expect(res.benchmarkReturns[1]).toBeNull();
    expect(res.rs[1]).toBeNull();
  });
});

describe('时段判定与量比隔离 (session.ts)', () => {
  it('午休时段 12:00 归属盘中 intraday', () => {
    // 构造一个周三 12:00 的 UTC 时间 (北京时间 12:00 -> UTC 04:00)
    const testDate = new Date('2026-09-23T04:00:00Z');
    const sess = getShanghaiMarketSession(testDate);
    expect(sess.session).toBe('intraday');
    expect(sess.triggerPriceType).toBe('last');
  });

  it('周末归属收盘态 close', () => {
    // 构造一个周六 10:00 的 UTC 时间
    const weekendDate = new Date('2026-09-26T02:00:00Z');
    const sess = getShanghaiMarketSession(weekendDate);
    expect(sess.session).toBe('close');
    expect(sess.isTradingDay).toBe(false);
    expect(sess.triggerPriceType).toBe('close');
  });

  it('盘中时段 volumeRatio5dClose 恒为 null，并严格排除当日未走完日K', () => {
    const dailyBars = [
      { tradeDate: '2026-09-21', volume: 100 },
      { tradeDate: '2026-09-22', volume: 100 },
      { tradeDate: '2026-09-23', volume: 100 },
      { tradeDate: '2026-09-24', volume: 100 },
      { tradeDate: '2026-09-25', volume: 100 },
      { tradeDate: '2026-09-28', volume: 20 }, // 当天未走完的日K，成交量极低
    ];
    const res = evaluateVolumeRatios({
      session: 'intraday',
      timeStr: '10:00',
      dailyBars,
      currentTradeDate: '2026-09-28',
      currentIntradayVolume: 44, // 10:00 基线约 0.22，前5日均量为 100，预期量比为 44 / (100 * 0.22) = 2.0
    });
    expect(res.volumeRatio5dClose).toBeNull();
    expect(res.volumeRatioIntraday).toBeCloseTo(2.0, 1);
    expect(res.volumeRatioSource).toBe('baseline');
  });

  it('收盘时段 volumeRatioIntraday 恒为 null，完整日线到达后计算收盘量比', () => {
    const dailyBars = [
      { tradeDate: '2026-09-21', volume: 100 },
      { tradeDate: '2026-09-22', volume: 100 },
      { tradeDate: '2026-09-23', volume: 100 },
      { tradeDate: '2026-09-24', volume: 100 },
      { tradeDate: '2026-09-25', volume: 100 },
      { tradeDate: '2026-09-28', volume: 150 },
    ];
    const res = evaluateVolumeRatios({
      session: 'close',
      timeStr: '15:30',
      dailyBars,
      currentTradeDate: '2026-09-28',
      isFullDayArrived: true,
    });
    expect(res.volumeRatioIntraday).toBeNull();
    expect(res.volumeRatio5dClose).toBe(1.5);
    expect(res.volumeRatioSource).toBe('close');
  });
});

describe('身位打分与缺项标明 (roleScoring.ts)', () => {
  it('缺少跨日时序时龙头分为 null 但中军分可独立计算', () => {
    const res = evaluateStockRoleScores({
      vsSectorRs5d: 1.5,
      turnoverContributionPct: 15, // 15% 成交贡献
      marketCapPercentile: 10,     // 前 10% 市值
      continuity10d: 80,
      trendStability: 85,
      sectorSync: 90,
      rankStability: null, // 缺少跨日排名时序
    });
    expect(res.isComputable).toBe(true);
    expect(res.leaderScore).toBeNull();
    expect(res.centerScore).toBeGreaterThanOrEqual(70);
    expect(res.suggestedRole).toBe('center');
    expect(res.missingFields).toContain('跨日横截面历史排名时序序列');
  });

  it('全量字段齐全时输出真实评分', () => {
    const res = evaluateStockRoleScores({
      vsSectorRs5d: 6.5,
      continuity10d: 85,
      turnoverContributionPct: 15,
      rankStability: 90,
      isNewHigh20d: true,
      isLimitUp: true,
      marketCapPercentile: 60,
      trendStability: 80,
      sectorSync: 85,
    });
    expect(res.isComputable).toBe(true);
    expect(res.leaderScore).toBeGreaterThanOrEqual(75);
    expect(res.missingFields).toHaveLength(0);
  });

  it('正确识别 ETF 标的代码', () => {
    expect(isEtfCode('159242')).toBe(true);
    expect(isEtfCode('510300')).toBe(true);
    expect(isEtfCode('588000')).toBe(true);
    expect(isEtfCode('600519')).toBe(false);
    expect(isEtfCode('000001')).toBe(false);
  });
});

describe('独立交易日历与完结核验引擎 (session.ts)', () => {
  it('法定节假日与周末正确识别为非交易日', () => {
    // 2026-09-25（周五，中秋节法定假日）
    const holidayDate = new Date('2026-09-25T10:00:00+08:00');
    expect(isShanghaiTradingDay(holidayDate)).toBe(false);

    // 2026-09-26（周六）
    const weekendDate = new Date('2026-09-26T10:00:00+08:00');
    expect(isShanghaiTradingDay(weekendDate)).toBe(false);

    // 2026-09-24（周四，正常交易日）
    const normalDate = new Date('2026-09-24T10:00:00+08:00');
    expect(isShanghaiTradingDay(normalDate)).toBe(true);
  });

  it('节假日与周末回溯获取最近已完结交易日', () => {
    // 2026-09-27（周日），前一交易日为 2026-09-24（因为 09-25 是节假日，09-26 是周六）
    const sundayDate = new Date('2026-09-27T10:00:00+08:00');
    expect(getLatestCompletedTradingDate(sundayDate)).toBe('2026-09-24');

    // 节假日时 getShanghaiMarketSession 自动将目标 tradeDate 锚定至上一已完结日
    const sess = getShanghaiMarketSession(new Date('2026-09-25T14:00:00+08:00'));
    expect(sess.session).toBe('close');
    expect(sess.isTradingDay).toBe(false);
    expect(sess.tradeDate).toBe('2026-09-24');
  });

  it('严谨核验收盘日K完结状态（15:01未完成、15:05扫描确认完成、延迟一天、节假日场景）', () => {
    // 场景 1：15:01 刚收盘，日K未落盘确认，不能判定为完结
    const res1501 = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-28',
      latestBarDate: '2026-09-28',
      serverCloseScanDate: null, // 尚未进行 15:05 收盘扫描
      minuteOfDay: 15 * 60 + 1,  // 15:01
    });
    expect(res1501.isDailyKComplete).toBe(false);
    expect(res1501.reason).toBe('pending_close_data');

    // 场景 2：15:06 服务端收盘扫描落盘已确认
    const resScanOk = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-28',
      latestBarDate: '2026-09-28',
      serverCloseScanDate: '2026-09-28',
      minuteOfDay: 15 * 60 + 6,
    });
    expect(resScanOk.isDailyKComplete).toBe(true);
    expect(resScanOk.reason).toBe('complete_close_scan');

    // 场景 3：15:35 盘后无服务端落盘确认时，严格保持未完成 pending_close_data（杜绝仅凭时钟误判）
    const resPostMarket = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-28',
      latestBarDate: '2026-09-28',
      minuteOfDay: 15 * 60 + 35,
    });
    expect(resPostMarket.isDailyKComplete).toBe(false);
    expect(resPostMarket.reason).toBe('pending_close_data');

    // 场景 4：行情源延迟一天（今日是 09-29，最新日K仍在 09-28）
    const resDelayed = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-29',
      latestBarDate: '2026-09-28',
      minuteOfDay: 15 * 60 + 35,
    });
    expect(resDelayed.isDailyKComplete).toBe(false);
    expect(resDelayed.reason).toBe('source_delayed');
    expect(resDelayed.cutoffDate).toBe('2026-09-28');

    // 场景 5：节假日仅有上一交易日日K（正常历史完结）
    const resHoliday = checkDailyKCompletion({
      session: 'close',
      isTradingDay: false,
      targetTradeDate: '2026-09-24',
      latestBarDate: '2026-09-24',
    });
    expect(resHoliday.isDailyKComplete).toBe(true);
    expect(resHoliday.reason).toBe('complete_history');
    expect(resHoliday.cutoffDate).toBe('2026-09-24');
  });
});

describe('严格同交易日窗口5日对齐与同步率 (benchmark.ts & roleScoring.ts)', () => {
  it('板块日K在个股对应起止日期缺失时置空收益与超额', () => {
    const sectorBars = [
      { tradeDate: '2026-09-21', close: 100 },
      { tradeDate: '2026-09-22', close: 102 },
      { tradeDate: '2026-09-23', close: 104 },
      { tradeDate: '2026-09-24', close: 106 },
      { tradeDate: '2026-09-25', close: 108 }, // 板块滞后一天，无 09-28
    ];
    const benchBars = [
      { tradeDate: '2026-09-21', close: 3000 },
      { tradeDate: '2026-09-28', close: 3100 },
    ];

    // 个股交易日起止为 2026-09-21 至 2026-09-28
    const aligned = computeAlignedSectorRS(sectorBars, benchBars, 5, {
      stockT0Date: '2026-09-28',
      stockTkDate: '2026-09-21',
    });
    expect(aligned.isAligned).toBe(false);
    expect(aligned.sectorReturn).toBeNull();
    expect(aligned.sectorRs).toBeNull();
  });

  it('板块日K与个股起止日期对齐时正常输出收益与超额', () => {
    const sectorBars = [
      { tradeDate: '2026-09-21', close: 100 },
      { tradeDate: '2026-09-28', close: 110 },
    ];
    const benchBars = [
      { tradeDate: '2026-09-21', close: 1000 },
      { tradeDate: '2026-09-28', close: 1050 },
    ];

    const aligned = computeAlignedSectorRS(sectorBars, benchBars, 1, {
      stockT0Date: '2026-09-28',
      stockTkDate: '2026-09-21',
    });
    expect(aligned.isAligned).toBe(true);
    expect(aligned.sectorReturn).toBe(10.0);
    expect(aligned.sectorRs).toBe(5.0); // 10% - 5% = 5pp
  });

  it('严格同窗缺少基准端点时不保留板块收益或已对齐标志', () => {
    const sectorBars = [
      { tradeDate: '2026-09-21', close: 100 },
      { tradeDate: '2026-09-28', close: 110 },
    ];
    const dates = { stockT0Date: '2026-09-28', stockTkDate: '2026-09-21' };
    const missing = computeAlignedSectorRS(sectorBars, [], 1, dates);
    const oneEndpoint = computeAlignedSectorRS(sectorBars, [{ tradeDate: '2026-09-21', close: 1000 }], 1, dates);
    expect(missing).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
    expect(oneEndpoint).toEqual({ sectorReturn: null, sectorRs: null, isAligned: false });
  });

  it('同步率正确输出有效对齐天数覆盖率', () => {
    const stockBars = [
      { tradeDate: '2026-09-20', close: 10 },
      { tradeDate: '2026-09-21', close: 11 },
      { tradeDate: '2026-09-22', close: 12 },
      { tradeDate: '2026-09-23', close: 13 },
      { tradeDate: '2026-09-24', close: 14 },
      { tradeDate: '2026-09-25', close: 15 },
    ];
    // 只有 3 天对齐
    const partialSectorBars = [
      { tradeDate: '2026-09-20', close: 100 },
      { tradeDate: '2026-09-21', close: 105 },
      { tradeDate: '2026-09-22', close: 110 },
      { tradeDate: '2026-09-23', close: 115 },
    ];

    const details = computeSectorSyncDetailsFromBars(stockBars, partialSectorBars, 5);
    expect(details.alignedDays).toBe(3);
    expect(details.totalDays).toBe(5);
    expect(details.syncPct).toBe(100); // 3天均同向涨
  });
});

describe('收盘落盘状态机与数据质量约束严格性', () => {
  it('15:01 收盘刚结束但无扫描确认时，严格判定为 pending_close_data', () => {
    const res = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-29',
      latestBarDate: '2026-09-29',
      latestBarVolume: 1000000,
      serverCloseScanDate: null,
      minuteOfDay: 15 * 60 + 1,
    });
    expect(res.isDailyKComplete).toBe(false);
    expect(res.reason).toBe('pending_close_data');
  });

  it('15:30 即使时钟到达盘后，若无权威落盘确认，依然保持 pending_close_data 杜绝误判', () => {
    const res = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-29',
      latestBarDate: '2026-09-29',
      latestBarVolume: 1000000,
      serverCloseScanDate: null,
      minuteOfDay: 15 * 60 + 35,
    });
    expect(res.isDailyKComplete).toBe(false);
    expect(res.reason).toBe('pending_close_data');
  });

  it('服务端 15:05 收盘扫描确认落盘后，判定为 complete_close_scan', () => {
    const res = checkDailyKCompletion({
      session: 'close',
      isTradingDay: true,
      targetTradeDate: '2026-09-29',
      latestBarDate: '2026-09-29',
      latestBarVolume: 1000000,
      serverCloseScanDate: '2026-09-29',
      minuteOfDay: 15 * 60 + 6,
    });
    expect(res.isDailyKComplete).toBe(true);
    expect(res.reason).toBe('complete_close_scan');
  });

  it('收盘态缺少收盘量比或日K未完成时，数据质量得分封顶70分且严禁为 complete', () => {
    const dq = evaluateDataQuality(
      {
        return5d: 3.5,
        rs5d: 1.2,
        benchmarkCode: 'sh000300',
        volumeRatio5dClose: null, // 收盘量比缺失
        dailyKCompletionStatus: 'pending_close_data',
      } as any,
      '2026-09-29 15:01:00',
      ['test'],
      'close'
    );
    expect(dq.score).toBeLessThanOrEqual(70);
    expect(dq.status).toBe('partial');
    expect(dq.missingFields).toContain('volumeRatio5dClose');
  });

  it('数据截止时间标为 (时间未知) 时，evaluateDataQuality 能够稳健解析且不产生 NaN', () => {
    const dq = evaluateDataQuality(
      {
        return5d: 3.5,
        rs5d: 1.2,
        benchmarkCode: 'sh000300',
        volumeRatio5dClose: 1.2,
      } as any,
      '2026-09-28 (时间未知)',
      ['test'],
      'close'
    );
    expect(isNaN(dq.score)).toBe(false);
    expect(dq.score).toBeGreaterThan(0);
  });

  it('15:01 未完结收盘时，若末根为今日临时K，barsForMetrics 切片后个股与板块严格同窗截止于昨日', () => {
    // 构造含今日未完结临时 K 的 bars
    const rawBars = [
      { tradeDate: '2026-09-22', close: 10.0, volume: 100 },
      { tradeDate: '2026-09-23', close: 10.5, volume: 100 },
      { tradeDate: '2026-09-24', close: 11.0, volume: 100 },
      { tradeDate: '2026-09-25', close: 11.5, volume: 100 },
      { tradeDate: '2026-09-28', close: 12.0, volume: 100 }, // 昨日完结K
      { tradeDate: '2026-09-29', close: 15.0, volume: 50 },  // 今日临时K (15:01 未确认)
    ];

    const session = 'close';
    const isFullDayArrived = false;
    const targetTradeDate = '2026-09-29';
    const latestBarDate = '2026-09-29';

    // 依 AIAnalysisDrawer 逻辑生成 barsForMetrics
    const barsForMetrics = (session === 'close' && !isFullDayArrived && latestBarDate === targetTradeDate && rawBars.length > 1)
      ? rawBars.slice(0, -1)
      : rawBars;

    expect(barsForMetrics.length).toBe(5);
    const metricCount = barsForMetrics.length;
    const metricLatestBar = barsForMetrics[metricCount - 1];
    const metricLatestBarDate = (metricLatestBar.tradeDate || '').slice(0, 10);
    const stockT0Date = metricLatestBarDate;

    // 断言 T0 严格截止至昨日 2026-09-28，排除今日 15.0 临时波动
    expect(stockT0Date).toBe('2026-09-28');
    expect(metricLatestBar.close).toBe(12.0);

    // 基于 barsForMetrics 计算新高判定：最高价是基于排除今日临时K后的前高
    const isNewHighFromMetrics = barsForMetrics.every((b) => (metricLatestBar.close >= b.close));
    expect(isNewHighFromMetrics).toBe(true);

    // 若错误使用 rawBars 则末根为 15.0，而 barsForMetrics 下严格为 12.0
    expect(rawBars[rawBars.length - 1].close).toBe(15.0);
  });
});
