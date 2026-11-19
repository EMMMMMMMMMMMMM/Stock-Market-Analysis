/**
 * 1～5 日短线模拟账本与接口端到端自检脚本（Node 原生运行，支持临时隔离库验证）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

const require = createRequire(import.meta.url);
const { runShortTermMigrations, queryJson } = require('../server/shortTerm/migrations.js');
const { buildAndCommitSnapshot, runPaperSimulation } = require('../server/shortTerm/paperEngine.js');
const { runSchedulerTick } = require('../server/shortTerm/scheduler.js');
const repo = require('../server/shortTerm/repository.js');

async function main() {
  const rootDir = process.cwd();
  const marketDbPath = path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st_pilot_test_'));
  const tmpStDb = path.join(tmpDir, 'short_term_test.db');

  try {
    // 1. GET 纯只读零写入断言校验
    const emptyTmpDb = path.join(tmpDir, 'empty_pure_read.db');
    const emptyRuns = repo.getRuns({ stDbPath: emptyTmpDb, marketDbPath });
    assert.deepStrictEqual(emptyRuns, [], '空库调用 getRuns 应返回空数组');
    const emptyCands = repo.getCandidates({ tradeDate: '2026-08-26', variantId: 'STRAT_C_REBOUND' }, { stDbPath: emptyTmpDb, marketDbPath });
    assert.strictEqual(emptyCands.items.length, 0, '空库调用 getCandidates 应返回空 items');
    const cntSnaps = queryJson(emptyTmpDb, 'SELECT COUNT(*) AS c FROM st_snapshots;')[0]?.c || 0;
    const cntRuns = queryJson(emptyTmpDb, 'SELECT COUNT(*) AS c FROM st_runs;')[0]?.c || 0;
    assert.strictEqual(cntSnaps, 0, 'GET 接口严禁自动写入快照数据');
    assert.strictEqual(cntRuns, 0, 'GET 接口严禁自动写入运行数据');

    // 2. 隔离迁移与幂等重跑校验
    const m1 = runShortTermMigrations(tmpStDb);
    assert.strictEqual(m1.migrated, true, '首次迁移应成功');
    const m2 = runShortTermMigrations(tmpStDb);
    assert.strictEqual(m2.migrated, false, '重复迁移应幂等跳过');

    // 3. 候选快照生成与幂等复用
    const snap1 = buildAndCommitSnapshot(tmpStDb, marketDbPath, '2026-08-26', 'STRAT_C_REBOUND');
    assert.ok(snap1.snapshotId && snap1.total >= 40, '候选池应覆盖 40+ 只股票');
    const snap2 = buildAndCommitSnapshot(tmpStDb, marketDbPath, '2026-08-26', 'STRAT_C_REBOUND');
    assert.strictEqual(snap2.reused, true, '同日同输入哈希快照应幂等复用');

    // 4. 模拟账本运行（策略C T+5 与 T+3）
    const sim5 = runPaperSimulation(tmpStDb, marketDbPath, { variantId: 'STRAT_C_REBOUND', horizon: 5, phase: 'development' });
    assert.ok(sim5.totalTrades > 0, '策略C T+5 应产出真实模拟成交');

    // 5. 封存集未冻结统计哈希拦截 (403) 与 getRuns() 屏蔽防旁路
    const holdoutSim = runPaperSimulation(tmpStDb, marketDbPath, { variantId: 'STRAT_C_REBOUND', horizon: 3, phase: 'holdout' });
    const holdoutAcct = repo.getAccountDetail(holdoutSim.runId, { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(holdoutAcct.forbidden?.code, 'HOLDOUT_NOT_RELEASED', '未过G2b的holdout应拒绝读取净值');

    const runsAfterHoldout = repo.getRuns({ stDbPath: tmpStDb, marketDbPath });
    const lockedRun = runsAfterHoldout.find((r) => r.runId === holdoutSim.runId);
    assert.ok(lockedRun, '应查得 holdout 运行记录');
    assert.strictEqual(lockedRun.released, false, '未绑定哈希的 holdout 应标记 released: false');
    assert.strictEqual(lockedRun.navYuan, null, '未绑定哈希的 holdout 净值必须屏蔽为 null');
    assert.strictEqual(lockedRun.totalReturnPct, null, '未绑定哈希的 holdout 收益率必须屏蔽为 null');
    assert.strictEqual(lockedRun.paused, null, '未绑定哈希的 holdout 熔断状态必须屏蔽为 null');

    // 6. 幂等键提交与异体冲突拦截 (409)
    const j1 = repo.submitJob({ action: 'freeze', tradeDate: '2026-08-25', variantId: 'STRAT_C_REBOUND' }, 'idem_test_001', { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(j1.reused, false);
    const j2 = repo.submitJob({ action: 'freeze', tradeDate: '2026-08-25', variantId: 'STRAT_C_REBOUND' }, 'idem_test_001', { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(j2.reused, true, '同键同体应复用');
    const j3 = repo.submitJob({ action: 'freeze', tradeDate: '2026-08-20', variantId: 'STRAT_C_REBOUND' }, 'idem_test_001', { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(j3.conflict, true, '同键异体应返回冲突');

    // 7. 新增查询接口校验（快照详情、请求详情与任务详情）
    const snapDetail = repo.getSnapshotDetail(snap1.snapshotId, { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(snapDetail.notFound, undefined, 'getSnapshotDetail 不应返回 notFound');
    assert.strictEqual(snapDetail.data?.snapshotId, snap1.snapshotId, 'snapshotId 必须匹配');
    assert.ok(snapDetail.data?.candidateCount >= 40, '候选标的数应达标');

    const reqDetail = repo.getRequestByKey('idem_test_001', { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(reqDetail.notFound, undefined, 'getRequestByKey 不应返回 notFound');
    assert.strictEqual(reqDetail.data?.requestKey, 'idem_test_001', 'requestKey 必须匹配');

    const jobDetail = repo.getJobById(j1.jobId, { stDbPath: tmpStDb, marketDbPath });
    assert.strictEqual(jobDetail.notFound, undefined, 'getJobById 不应返回 notFound');
    assert.strictEqual(jobDetail.data?.jobId, j1.jobId, 'jobId 必须匹配');

    // 8. 调度器 20:00 截断与 st_jobs 幂等锁校验
    const tick1 = await runSchedulerTick({ stDbPath: tmpStDb, marketDbPath, collectionEnabled: true, tradeDate: '2026-08-26' });
    assert.strictEqual(tick1.ok, true, '指定交易日的首轮调度应执行成功');
    const tick2 = await runSchedulerTick({ stDbPath: tmpStDb, marketDbPath, collectionEnabled: true, tradeDate: '2026-08-26' });
    assert.strictEqual(tick2.skipped, true, '同交易日重跑调度应触发幂等跳过');
    assert.strictEqual(tick2.reason, 'idempotent_already_succeeded', '跳过原因必须为 idempotent_already_succeeded');

    // 9. 触发正式试点库初始化与接口契约校验
    const status = repo.getStatus();
    const runs = repo.getRuns();
    assert.ok(status.marketPilotConnected && runs.length >= 2, '试点库应已初始化至少 2 条运行记录');

    // 10. 991 份受保护基线零篡改核验
    const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
    const audit = verifyProtectedHashes(baselinePath, rootDir);
    assert.strictEqual(audit.noOriginalDataMutation, true, '受保护基线必须零篡改');

    console.log('[短线模拟账本与接口E2E验证通过]', {
      pureReadOnlyZeroMutation: true,
      holdoutSideChannelBlocked: lockedRun.paused === null && lockedRun.navYuan === null,
      queryEndpointsVerified: Boolean(snapDetail.data && reqDetail.data && jobDetail.data),
      schedulerIdempotentLockPassed: tick2.reason === 'idempotent_already_succeeded',
      tmpSnapshots: snap1.total,
      sim5Trades: sim5.totalTrades,
      sim5NetPnlYuan: sim5.totalNetPnlYuan,
      holdoutBlocked: holdoutAcct.forbidden?.code,
      idemConflictBlocked: j3.conflict,
      pilotRunsCount: runs.length,
      protectedDataZeroMutation: audit.noOriginalDataMutation,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[短线E2E验证失败]', err);
  process.exit(1);
});
