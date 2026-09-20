/**
 * 轻量量化 + AI 分析闭环 v2.2 - Outcome 评测与样本分桶单元测试
 */

import { describe, it, expect } from 'vitest';
import {
  computeForwardOutcome,
  extractSignalLabel,
  bucketRs5d,
  bucketVolumeRatio,
  bucketUpRatio,
  bucketRank,
  type DailyBar,
} from '../index';

describe('Outcome 评测逻辑 (outcome.ts)', () => {
  const dummyFutureBars: DailyBar[] = Array.from({ length: 20 }).map((_, i) => ({
    tradeDate: `2026-09-${20 + i}`,
    open: 10.0 + i * 0.1,
    close: 10.2 + i * 0.15,
    high: 10.5 + i * 0.2,
    low: 9.8 + i * 0.05,
  }));

  it('成功计算完整的 T+1 至 T+20 收益与 MFE/MAE', () => {
    const outcome = computeForwardOutcome({
      snapshotId: 'snp_test_01',
      stockCode: '000001',
      tradeDate: '2026-09-18',
      basePrice: 10.0,
      basePriceType: 'close',
      futureBars: dummyFutureBars,
    });

    expect(outcome.status).toBe('complete');
    expect(outcome.completedHorizon).toBe(20);
    expect(outcome.return1d).toBe(2.0); // (10.2 / 10.0 - 1) * 100
    expect(outcome.mfe5d).toBeGreaterThan(0);
    expect(outcome.mae5d).toBeLessThanOrEqual(0);
  });

  it('部分数据时状态正确标记为 partial，且未到期指标保持为 null', () => {
    const partialBars = dummyFutureBars.slice(0, 3); // 仅有 T+1, T+2, T+3
    const outcome = computeForwardOutcome({
      snapshotId: 'snp_test_02',
      tradeDate: '2026-09-18',
      basePrice: 10.0,
      futureBars: partialBars,
    });

    expect(outcome.status).toBe('partial');
    expect(outcome.completedHorizon).toBe(3);
    expect(outcome.return3d).not.toBeNull();
    expect(outcome.return5d).toBeNull();
    expect(outcome.return20d).toBeNull();
  });

  it('基准价格无效时返回 invalid', () => {
    const outcome = computeForwardOutcome({
      snapshotId: 'snp_test_03',
      tradeDate: '2026-09-18',
      basePrice: 0,
      futureBars: dummyFutureBars,
    });

    expect(outcome.status).toBe('invalid');
  });
});

describe('特征分桶与 SignalLabel 提取 (outcome.ts)', () => {
  it('分桶规则正确划分边界', () => {
    expect(bucketRs5d(-1)).toBe('NEGATIVE');
    expect(bucketRs5d(2.5)).toBe('0_3');
    expect(bucketRs5d(5.0)).toBe('3_6');
    expect(bucketRs5d(8.0)).toBe('6_10');
    expect(bucketRs5d(12.0)).toBe('GT_10');

    expect(bucketVolumeRatio(0.5)).toBe('LT_085');
    expect(bucketVolumeRatio(1.2)).toBe('105_130');
    expect(bucketVolumeRatio(2.0)).toBe('GT_160');

    expect(bucketUpRatio(35)).toBe('LT_40');
    expect(bucketUpRatio(65)).toBe('55_70');

    expect(bucketRank(2)).toBe('TOP3');
    expect(bucketRank(5)).toBe('TOP5');
    expect(bucketRank(15)).toBe('TOP20');
    expect(bucketRank(50)).toBe('OTHER');
  });

  it('成功从快照生成 SignalLabel 与稳定分桶哈希', () => {
    const dummySnapshot = {
      snapshotId: 'snp_label_test',
      contextId: 'ctx_001',
      schemaVersion: 'v2.2',
      ruleVersion: 'v2.2',
      trigger: 'stock',
      targetType: 'stock' as const,
      tradeDate: '2026-09-18',
      session: 'close' as const,
      generatedAt: '2026-09-18T15:00:00Z',
      dataAsOf: '2026-09-18T15:00:00Z',
      timezone: 'Asia/Shanghai',
      stage: 'accelerating' as const,
      signals: [],
      metrics: {
        rs5d: 4.5,
        volumeRatio5dClose: 1.4,
        upRatio: 75,
        rank: 3,
        roleType: 'leader',
      },
      keywords: [],
      conditionHash: 'ch_test',
      dataQuality: { score: 95, status: 'complete' as const, missingFields: [], warnings: [], sources: [], dataAsOf: '' },
    };

    const label = extractSignalLabel(dummySnapshot);
    expect(label.snapshotId).toBe('snp_label_test');
    expect(label.metricBuckets.rs5dBucket).toBe('3_6');
    expect(label.metricBuckets.volumeBucket).toBe('130_160');
    expect(label.metricBuckets.upRatioBucket).toBe('70_85');
    expect(label.metricBuckets.rankBucket).toBe('TOP3');
    expect(label.tags).toContain('LEADER_STRONG');
    expect(label.tags).toContain('RANK_TOP5');
    expect(label.bucketHash).toMatch(/^bkt_[0-9a-f]{8}$/);
  });
});
