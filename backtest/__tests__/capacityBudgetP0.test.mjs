/**
 * 量化行情数据底座 P0-04 研究池、容量预算、隔离SQLite压测、G0准入裁定与P1门禁守卫定向单测
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  runIsolatedSqliteBenchmark,
  buildCapacityBudgetAndG0Report,
  checkP1G0GateGuard,
  runCapacityBudgetP0,
  compareCapacityBudgetReports,
} from '../../scripts/verify_capacity_budget_p0.mjs';

describe('P0-04 研究池、容量预算与 G0 准入裁定及 P1 门禁阻断定向单测', () => {
  const rootDir = process.cwd();

  it('A1: 候选H1与B0/B1对照同池分母、0元订阅预算、采样/延迟/保留期/停止条件完整冻结，未确认个人参数标unknown且不授权实盘', () => {
    const report = buildCapacityBudgetAndG0Report(rootDir);

    expect(report.meta.monthlySubscriptionBudgetCny).toBe(0);
    expect(report.meta.purchaseAllowed).toBe(false);
    expect(report.meta.liveTradingAuthorized).toBe(false);
    expect(report.meta.personalRiskAuthorized).toBe(false);
    expect(report.meta.proposalTreatedAsMeasured).toBe(false);

    expect(report.universeAndScope.confirmedUniverse).toBe('沪深主板普通A股');
    expect(report.universeAndScope.decisionCutoffShanghai).toBe('D日20:00');
    expect(report.universeAndScope.liveRiskAuthorizationGranted).toBe(false);
    expect(report.universeAndScope.unconfirmedUserParameters.capitalRange).toBe('unknown');

    expect(report.operationalParameters.samplingFrequency.status).toBe('proposal_only_not_measured_in_full_pool');
    expect(report.operationalParameters.acceptableLatency.fullPoolIngestionLatencyStatus).toBe('unknown_unverified');
    expect(report.operationalParameters.retentionPolicy.csvAllowed).toBe(false);
    expect(report.operationalParameters.retentionPolicy.singleGitRawJsonLimitBytes).toBe(2 * 1024 * 1024);
    expect(report.operationalParameters.stopConditions.length).toBeGreaterThanOrEqual(4);
  });

  it('A2: 本机 SQLite 容量与延迟压测在临时目录完全隔离，零生产写入，且明确不将快速 SQL 冒充行情高时效', () => {
    const bench = runIsolatedSqliteBenchmark({ stocks: 5, pointsPerStock: 242, queryIterations: 10 });

    expect(bench.isolatedInTempDir).toBe(true);
    expect(bench.tempDirCleanedUp).toBe(true);
    expect(bench.productionWriteCount).toBe(0);
    expect(bench.sqlSpeedProvesMarketTimeliness).toBe(false);
    expect(bench.journalMode).toBe('wal');
    expect(bench.samplePricePointRows).toBe(5 * 242);
    expect(bench.integrityCheck).toBe('ok');
    expect(bench.foreignKeyCheck).toBe('ok');
    expect(bench.insertBatchMs).toBeGreaterThan(0);
    expect(bench.dbFileBytes).toBeGreaterThan(0);

    // 确认拟议生产市场库未被创建
    const proposedMarketDb = path.join(rootDir, 'server', 'data', 'market', 'market.db');
    expect(fs.existsSync(proposedMarketDb)).toBe(false);
  });

  it('G0 & P1门禁: 核对来源/许可/容量/运行路径缺口后明确裁定 G0 未通过 (BLOCKED_AT_G0)，阻止进入 T005~T008 建库或批量导入', () => {
    const report = buildCapacityBudgetAndG0Report(rootDir);
    const g0 = report.g0GateDecision;

    expect(g0.g0Passed).toBe(false);
    expect(g0.status).toBe('BLOCKED_AT_G0');
    expect(g0.allowEnterP1BulkIngest).toBe(false);
    expect(g0.canSubmitP0PassToEnterP1).toBe(false);
    expect(g0.executionChainAction).toBe('STOP_AT_T004_G0_BLOCKER');
    expect(g0.blockedDownstreamNodes).toEqual(['T005', 'T006', 'T007', 'T008']);
    expect(g0.blockingGaps.length).toBe(4);

    // 逐一验证 T005 ~ T008 的前置 G0 门禁守卫返回 BLOCKED 缺口清单且绝不建库
    for (const taskId of ['T005', 'T006', 'T007', 'T008']) {
      const guardRes = checkP1G0GateGuard(taskId, report, rootDir);
      expect(guardRes.allowed).toBe(false);
      expect(guardRes.status).toBe('BLOCKED');
      expect(guardRes.gateReason).toBe('G0_NOT_PASSED');
      expect(guardRes.marketDbExists).toBe(false);
      expect(guardRes.marketDbCreatedByThisTask).toBe(false);
      expect(guardRes.bulkImportExecuted).toBe(false);
      expect(guardRes.blockingGaps.length).toBe(4);
    }
  });

  it('比对器应当精准拦截伪造 G0 通过、将建议值冒充实测或篡改上游报告哈希的行为', () => {
    const original = buildCapacityBudgetAndG0Report(rootDir);
    expect(compareCapacityBudgetReports(original, original).matched).toBe(true);

    // 反例 1: 伪造 G0 准入通过以试图放行 P1
    const fakeG0 = structuredClone(original);
    fakeG0.g0GateDecision.g0Passed = true;
    fakeG0.g0GateDecision.allowEnterP1BulkIngest = true;
    expect(compareCapacityBudgetReports(fakeG0, original).matched).toBe(false);

    // 反例 2: 将快速 SQL 伪造为证明盘中行情高时效
    const fakeSql = structuredClone(original);
    fakeSql.sqliteBenchmark.sqlSpeedProvesMarketTimeliness = true;
    expect(compareCapacityBudgetReports(fakeSql, original).matched).toBe(false);

    // 反例 3: 将 60 秒采样提案伪造为已实测通过
    const fakeSampling = structuredClone(original);
    fakeSampling.operationalParameters.samplingFrequency.status = 'measured_passed';
    expect(compareCapacityBudgetReports(fakeSampling, original).matched).toBe(false);

    // 反例 4: 篡改上游 P0-02/P0-03 报告哈希
    const fakeUpstream = structuredClone(original);
    fakeUpstream.upstreamDigests.p0_02_legacy_mapping.sha256 = '0'.repeat(64);
    expect(compareCapacityBudgetReports(fakeUpstream, original).matched).toBe(false);
  });

  it('排他写入保护与 --verify 模式校验通过且拒绝篡改', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p004-exclusive-'));
    const outPath = path.join(tempDir, 'capacity_budget_foundation_p0.json');

    try {
      const writeRes = runCapacityBudgetP0({ rootDir, outputFile: outPath });
      expect(writeRes.written).toBe(true);
      expect(fs.existsSync(outPath)).toBe(true);

      // 重复写入相同目标必须抛错拒绝覆盖
      expect(() => {
        runCapacityBudgetP0({ rootDir, outputFile: outPath });
      }).toThrowError(/拒绝覆盖: 独占新文件已存在/);

      // 正常报告 --verify 通过
      const verifyRes = runCapacityBudgetP0({ rootDir, verifyOnly: true, outputFile: outPath });
      expect(verifyRes.verified).toBe(true);

      // 篡改后 --verify 必须拒绝
      const tampered = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      tampered.g0GateDecision.g0Passed = true;
      const tamperedPath = path.join(tempDir, 'tampered.json');
      fs.writeFileSync(tamperedPath, JSON.stringify(tampered));
      expect(() => {
        runCapacityBudgetP0({ rootDir, verifyOnly: true, outputFile: tamperedPath });
      }).toThrowError(/--verify 失败/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
