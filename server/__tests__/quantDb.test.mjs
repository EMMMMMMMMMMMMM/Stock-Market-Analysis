/**
 * 轻量量化 + AI 分析闭环 v2.2 - 服务端数据库与接口综合测试
 * 覆盖：SQLite 表初始化、快照不可变插入、Outcome保存更新、相似样本分桶检索与小样本降级
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { openIsolatedQuantDb } from './helpers/isolatedQuantDb.mjs';

const require = createRequire(import.meta.url);
const {
  getDb,
  insertSnapshot,
  getSnapshotById,
  querySnapshots,
  updateSnapshotEvaluation,
} = openIsolatedQuantDb();

const {
  saveOutcome,
  getOutcomeBySnapshotId,
  saveSignalLabel,
  querySimilarStats,
} = require('../quant/outcome.js');

test('server/quant: SQLite 快照持久化与不可变约束', async (t) => {
  const db = getDb();
  assert.ok(db, '数据库实例应成功创建');

  const testSnapshot = {
    snapshotId: `test_snp_${Date.now()}`,
    contextId: `test_ctx_${Date.now()}`,
    schemaVersion: 'v2.2',
    ruleVersion: 'v2.2',
    trigger: 'stock',
    targetType: 'stock',
    stockCode: '600519',
    tradeDate: '2026-09-18',
    session: 'close',
    dataAsOf: '2026-09-18T15:00:00Z',
    timezone: 'Asia/Shanghai',
    triggerPrice: 1650.0,
    triggerPriceType: 'close',
    stage: 'accelerating',
    signals: ['RS_BREAKOUT'],
    metrics: { rs5d: 4.5, return5d: 6.2, volumeRatio5dClose: 1.25 },
    keywords: ['600519', '加速期'],
    conditionHash: 'ch_test1234',
    dataQuality: { score: 95, status: 'complete' },
  };

  await t.test('正常插入全新快照', () => {
    const res = insertSnapshot(testSnapshot);
    assert.equal(res.ok, true);
    assert.equal(res.isNew, true);
    assert.equal(res.snapshotId, testSnapshot.snapshotId);
  });

  await t.test('重复插入同一快照受不可变保护 (isNew=false)', () => {
    const resDuplicate = insertSnapshot(testSnapshot);
    assert.equal(resDuplicate.ok, true);
    assert.equal(resDuplicate.isNew, false);
  });

  await t.test('按 snapshotId 准确读取快照', () => {
    const fetched = getSnapshotById(testSnapshot.snapshotId);
    assert.ok(fetched);
    assert.equal(fetched.stockCode, '600519');
    assert.equal(fetched.stage, 'accelerating');
    assert.equal(fetched.conditionHash, 'ch_test1234');
    assert.equal(fetched.metrics.rs5d, 4.5);
    assert.equal(fetched.evaluationStatus, 'pending');
  });

  await t.test('条件列表查询快照', () => {
    const list = querySnapshots({ stockCode: '600519' });
    assert.ok(Array.isArray(list));
    assert.ok(list.length >= 1);
    assert.equal(list[0].stockCode, '600519');
  });

  await t.test('更新快照评测状态', () => {
    updateSnapshotEvaluation(testSnapshot.snapshotId, 'complete', 'outcome_001');
    const updated = getSnapshotById(testSnapshot.snapshotId);
    assert.equal(updated.evaluationStatus, 'complete');
    assert.equal(updated.outcomeId, 'outcome_001');
  });
});

test('server/quant/outcome: Outcome 持久化与相似样本阶梯检索', async (t) => {
  const snapshotId = `snp_outcome_test_${Date.now()}`;
  insertSnapshot({
    snapshotId,
    contextId: `ctx_${Date.now()}`,
    schemaVersion: 'v2.2',
    ruleVersion: 'v2.2',
    trigger: 'stock',
    targetType: 'stock',
    stockCode: '000001',
    tradeDate: '2026-09-18',
    session: 'close',
    dataAsOf: '2026-09-18T15:00:00Z',
    triggerPrice: 10.5,
    stage: 'starting',
    conditionHash: 'ch_outcome_test',
    dataQuality: { score: 90, status: 'complete' },
  });

  await t.test('保存与读取 Outcome', () => {
    const saveRes = saveOutcome({
      outcomeId: `oc_${snapshotId}`,
      snapshotId,
      stockCode: '000001',
      tradeDate: '2026-09-18',
      status: 'partial',
      return1d: 1.5,
      return3d: 3.2,
      return5d: 5.0,
      mfe5d: 6.0,
      mae5d: -0.8,
      completedHorizon: 5,
      targetHorizon: 20,
    });
    assert.equal(saveRes.ok, true);

    const fetched = getOutcomeBySnapshotId(snapshotId);
    assert.ok(fetched);
    assert.equal(fetched.status, 'partial');
    assert.equal(fetched.return5d, 5.0);
    assert.equal(fetched.mfe5d, 6.0);
    assert.equal(fetched.mae5d, -0.8);
  });

  await t.test('保存 SignalLabel', () => {
    saveSignalLabel({
      snapshotId,
      trigger: 'stock',
      sectorStage: 'starting',
      tags: ['RS_POSITIVE', 'VOLUME_EXPANDING'],
      metricBuckets: {
        rs5dBucket: '3_6',
        volumeBucket: '105_130',
        upRatioBucket: '55_70',
        rankBucket: 'TOP5',
      },
      bucketHash: 'bkt_test001',
      bucketVersion: 'v2.2',
    }, '2026-09-18', '000001');
  });

  await t.test('相似样本不足10条时触发小样本保护（不捏造虚假胜率）', () => {
    // 使用隔离测试 stage，确保多次运行不产生样本累积污染
    const res = querySimilarStats({
      trigger: 'stock',
      stage: 'test_isolated_stage',
      rs5dBucket: '3_6',
      volumeBucket: '105_130',
      upRatioBucket: '55_70',
      rankBucket: 'TOP5',
      asOfDate: '2026-09-20',
      mode: 'live',
    });

    assert.ok(res);
    assert.equal(res.sampleStatus, 'insufficient');
    assert.equal(res.positiveRatio5d, null);
    assert.equal(res.avgReturn5d, null);
  });
});

test('server/quant: 产业链拓扑、新闻与LLM解释降级', async (t) => {
  const { resolveStockChain } = require('../quant/industryChainResolver.js');
  const { fetchRelatedNews } = require('../quant/newsAdapter.js');
  const { explainSnapshot } = require('../quant/llmService.js');

  await t.test('准确匹配人形机器人产业链个股', () => {
    const res = resolveStockChain('002472'); // 双环传动 (精密减速器)
    assert.equal(res.status, 'available');
    assert.equal(res.chainId, 'chain_humanoid_robot');
    assert.equal(res.nodeName, '精密减速器');
  });

  await t.test('未覆盖个股返回 unsupported 状态', () => {
    const res = resolveStockChain('999999');
    assert.equal(res.status, 'unsupported');
  });

  await t.test('新闻源离线时平滑返回 unavailable 而不抛错', async () => {
    const res = await fetchRelatedNews('600519');
    assert.equal(res.status, 'unavailable');
    assert.deepEqual(res.items, []);
  });

  await t.test('LLM 在无外部 API Key 时平滑降级为规则摘要', async () => {
    const snapshotId = `snp_llm_test_${Date.now()}`;
    insertSnapshot({
      snapshotId,
      contextId: `ctx_${Date.now()}`,
      schemaVersion: 'v2.2',
      ruleVersion: 'v2.2',
      trigger: 'stock',
      targetType: 'stock',
      stockCode: '300308',
      tradeDate: '2026-09-18',
      session: 'close',
      dataAsOf: '2026-09-18T15:00:00Z',
      triggerPrice: 85.0,
      stage: 'accelerating',
      signals: ['5日超额连续上升', '创新高突破'],
      metrics: { rs5d: 6.5, volumeRatio5dClose: 1.5 },
      conditionHash: 'ch_llm_test',
      dataQuality: { score: 95, status: 'complete' },
    });

    const res = await explainSnapshot({ snapshotId, questionText: '核心驱动逻辑是什么？' });
    assert.ok(res);
    assert.equal(res.status, 'fallback');
    assert.ok(res.summary.includes('加速期'));
    assert.ok(res.warning.includes('LLM_FALLBACK_APPLIED'));
  });
});

test('server/quant/backtest: 独立研究策略回测沙盒与保守成交模型', async (t) => {
  const { runSandboxBacktest } = require('../quant/backtest/engine.js');

  const dummyBars = [
    { tradeDate: '2026-09-01', open: 10.0, close: 10.5, high: 10.6, low: 9.9 },
    { tradeDate: '2026-09-02', open: 10.6, close: 10.8, high: 11.0, low: 10.4 }, // 买入点
    { tradeDate: '2026-09-03', open: 10.9, close: 11.2, high: 12.0, low: 9.8 },  // 同时触发止盈(+10% >= 11.66)与止损(-5% <= 10.07)
    { tradeDate: '2026-09-04', open: 11.0, close: 11.1, high: 11.3, low: 10.9 },
  ];

  await t.test('回测声明 research_quant_sandbox 且隔离生产', () => {
    const result = runSandboxBacktest({
      signals: [{ stockCode: '000001', tradeDate: '2026-09-01' }],
      barsMap: { '000001': dummyBars },
      config: { stopLossPct: 5.0, takeProfitPct: 10.0 },
    });

    assert.equal(result.engineType, 'research_quant_sandbox');
    assert.equal(result.productionCompatible, false);
    assert.equal(result.totalTrades, 1);
    assert.ok(result.warnings.some((w) => w.includes('RESEARCH_SANDBOX_ISOLATED')));

    // 验证同日双触保守止损优先
    const trade = result.trades[0];
    assert.equal(trade.exitReason, 'stop_loss');
    assert.equal(trade.executionAmbiguity, true);
  });
});
