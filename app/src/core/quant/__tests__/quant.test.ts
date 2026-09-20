/**
 * 轻量量化 + AI 分析闭环 v2.2 - 核心逻辑单元测试
 * 覆盖：收益/RS/量比双轨/Breadth/Role/Stage/Resonance/Snapshot冻结
 */

import { describe, it, expect } from 'vitest';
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
    });
    expect(res.state).toBe('independent');
    expect(res.diffRs5d).toBe(8.0);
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
    volumeRatio5dClose: 1.35,
    volumeRatioIntraday: 1.42,
    volumeRatioSource: 'baseline',
    upRatio: 72,
    leaderScore: 82,
    centerScore: 65,
    roleType: 'leader',
  };

  const dummyStage: QuantStageResult = {
    stage: 'accelerating',
    stageLabel: '加速期',
    reasons: ['5日超额收益连续上升', '排名前10%'],
    session: 'close',
    volumeRatioSource: 'baseline',
  };

  it('成功构建 AnalysisSnapshot 并完成不可变冻结', () => {
    const snapshot = buildAnalysisSnapshot({
      targetId: '000001',
      targetType: 'stock',
      tradeDate: '2026-09-18',
      session: 'close',
      dataAsOf: new Date().toISOString(),
      trigger: 'stock',
      triggerPrice: 12.8,
      metrics: dummyMetrics,
      stageResult: dummyStage,
    });

    expect(snapshot.snapshotId).toContain('snp_000001');
    expect(snapshot.stage).toBe('accelerating');
    expect(snapshot.conditionHash).toMatch(/^ch_[0-9a-f]{8}$/);
    expect(Object.isFrozen(snapshot)).toBe(true);

    // 验证核心字段防篡改
    expect(() => {
      (snapshot as unknown as Record<string, unknown>).triggerPrice = 999;
    }).toThrow();
  });

  it('数据质量评分准确', () => {
    const dq = evaluateDataQuality(dummyMetrics, new Date().toISOString());
    expect(dq.score).toBeGreaterThanOrEqual(85);
    expect(dq.status).toBe('complete');
    expect(dq.missingFields).toHaveLength(0);
  });

  it('确定性条件签名哈希稳定', () => {
    const p1 = { a: 1, b: 'test' };
    const p2 = { b: 'test', a: 1 };
    expect(computeConditionHash(p1)).toBe(computeConditionHash(p2));
  });
});
