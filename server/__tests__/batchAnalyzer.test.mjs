/**
 * 轻量量化 + AI 分析闭环 v2.2 - 收盘 AI 批量分析流水线定向测试
 * 依据 阶段 2 Checklist：断言异常降级为 unknown 且不可变快照正确写入 SQLite
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { openIsolatedQuantDb } from './helpers/isolatedQuantDb.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { getSnapshotById } = openIsolatedQuantDb();

const {
  runBatchAnalysis,
  buildStockSnapshot,
  evaluateReviewStatus,
  atomicMergeWorkbenchPlans,
} = require('../quant/batchAnalyzer.js');

test('server/quant/batchAnalyzer: 批量分析与安全隔离测试', async (t) => {
  const tmpWbFile = path.join(__dirname, `tmp_wb_${Date.now()}.json`);

  // 初始化测试用临时 workbench.json
  const initialWb = {
    plans: [
      {
        id: 'plan_test_001',
        text: '【引擎·B信号】贵州茅台(600519) 周K 金叉',
        code: '600519',
        codeName: '贵州茅台',
        done: true,               // 用户手改字段，严禁被覆盖
        execStatus: 'filled',     // 用户手改字段，严禁被覆盖
        planPrice: 1680.5,        // 用户手改字段，严禁被覆盖
        planQty: 200,             // 用户手改字段，严禁被覆盖
        missReason: null,
        date: '2026-09-21',
      },
      {
        id: 'plan_test_002',
        text: '【引擎·B信号】宁德时代(300750) 周K 金叉',
        code: '300750',
        codeName: '宁德时代',
        done: false,
        execStatus: 'pending',
        date: '2026-09-21',
      },
    ],
  };
  fs.writeFileSync(tmpWbFile, JSON.stringify(initialWb, null, 2), 'utf-8');

  t.after(() => {
    if (fs.existsSync(tmpWbFile)) fs.unlinkSync(tmpWbFile);
  });

  await t.test('语义判定规则：精准区分 red / yellow / green / unknown', () => {
    assert.equal(evaluateReviewStatus('公司被证监会立案调查，涉嫌信息披露违法违规'), 'red');
    assert.equal(evaluateReviewStatus('大股东计划清仓减持全部股份'), 'red');
    assert.equal(evaluateReviewStatus('公司面临行业下行周期，估值偏高'), 'yellow');
    assert.equal(evaluateReviewStatus('量价健康，主线延续，指标未见明确异常'), 'green');
    // 异常时绝不返回 green
    assert.equal(evaluateReviewStatus('任意文本', true), 'unknown');
    assert.equal(evaluateReviewStatus('', false), 'unknown');
    assert.equal(evaluateReviewStatus(null, false), 'unknown');
  });

  await t.test('正常批处理运行：写入不可变快照并原子合并 AI 字段', async () => {
    const targets = [
      { id: 'plan_test_001', code: '600519', name: '贵州茅台', sigClose: 1650.0 },
    ];

    const res = await runBatchAnalysis(targets, {
      tradeDate: '2026-09-21',
      wbFilePath: tmpWbFile,
    });

    assert.equal(res.ok, true);
    assert.equal(res.analyzedCount, 1);
    const item = res.results[0];
    assert.ok(item.aiSnapshotId, '应生成 snapshotId');
    assert.ok(['green', 'yellow', 'red', 'unknown'].includes(item.aiReviewStatus));

    // 检查 SQLite 快照是否真实存在
    const snap = getSnapshotById(item.aiSnapshotId);
    assert.ok(snap, 'SQLite 中应能按 snapshotId 读取到快照');
    assert.equal(snap.stockCode, '600519');
    assert.equal(snap.tradeDate, '2026-09-21');

    // 检查 workbench.json 中的原子合并：4 个 AI 字段已补充，用户原有字段未被篡改
    const updatedWb = JSON.parse(fs.readFileSync(tmpWbFile, 'utf-8'));
    const p1 = updatedWb.plans.find((p) => p.id === 'plan_test_001');
    assert.ok(p1);
    assert.equal(p1.done, true, '用户原有 done 字段必须保持 true');
    assert.equal(p1.execStatus, 'filled', '用户原有 execStatus 字段必须保持 filled');
    assert.equal(p1.planPrice, 1680.5, '用户原有 planPrice 必须完好');
    assert.equal(p1.planQty, 200, '用户原有 planQty 必须完好');
    assert.equal(p1.aiSnapshotId, item.aiSnapshotId);
    assert.equal(p1.aiReviewStatus, item.aiReviewStatus);
  });

  await t.test('大模型异常时安全兜底：强制标记为 unknown 与 unavailable，绝不误判为 green', async () => {
    const targets = [
      { id: 'plan_test_002', code: '300750', name: '宁德时代', sigClose: 240.0 },
    ];

    const res = await runBatchAnalysis(targets, {
      tradeDate: '2026-09-21',
      wbFilePath: tmpWbFile,
      mockLlmError: true, // 强制模拟大模型超时/报错
    });

    assert.equal(res.ok, true);
    assert.equal(res.analyzedCount, 1);
    const item = res.results[0];
    assert.equal(item.aiReviewStatus, 'unknown', '大模型异常时必须强制标记为 unknown');
    assert.equal(item.aiDataQuality, 'unavailable', '大模型异常时数据完整度必须为 unavailable');

    // 检查 workbench.json
    const updatedWb = JSON.parse(fs.readFileSync(tmpWbFile, 'utf-8'));
    const p2 = updatedWb.plans.find((p) => p.id === 'plan_test_002');
    assert.equal(p2.aiReviewStatus, 'unknown');
    assert.equal(p2.aiDataQuality, 'unavailable');
  });
});
