/**
 * 量化行情数据底座 P2（状态机/租约/调度/特征快照/压测）与 P3（完整性与零篡改）定向单测
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMarketMigrations } from '../../server/market/migrations.mjs';
import { queryJson, checkDbIntegrity } from '../../server/market/sqliteRunner.mjs';
import { acquireJobLease, commitFencedIngest, markJobFailedOrMissed } from '../../server/market/ingestQueue.mjs';
import { evaluateMarketSessionPhase, buildDailyCoverageAlertReport, isMarketPilotSchedulerEnabled } from '../../server/market/schedulerCycle.mjs';
import { buildAndSaveFeatureSnapshot, replayFeatureSnapshot } from '../../server/market/featureSnapshots.mjs';
import { ingestMarketPayload } from '../../server/market/ingestAdapter.mjs';
import { importTradingCalendar } from '../../server/market/relationsAndQuery.mjs';
import { runLiveMultiSourceIngest } from '../../scripts/fetch_live_market_pilot.mjs';

describe('量化行情数据底座 P2 & P3 测试', () => {
  const rootDir = process.cwd();

  it('P2-01: 采集任务单写入队列、栅栏令牌防迟到覆盖与故障恢复/missed 标记', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p2-queue-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    runMarketMigrations({ dbPath });

    const baseClock = Date.parse('2026-11-06T10:00:00+08:00');
    const barTime = Date.parse('2026-11-06T09:35:00+08:00');
    const contract = {
      sourceId: 'tencent_1m_point',
      provider: 'tencent',
      feed: 'minute_query',
      granularity: '1m_point',
      shape: 'price_point',
      clockSemantics: 'shanghai_hhmm',
      volumeUnit: 'unknown',
    };
    const payload = {
      sourceContract: contract, code: '601398', tradeDate: '2026-11-06',
      endpoint: 'minute_query', paramsHash: 'q_01', requestAt: baseClock, receivedAt: baseClock,
      shape: 'price_point', granularitySeconds: 60, fields: ['price'],
      rows: [{ tradeDate: '2026-11-06', intervalEnd: barTime, price: 8.45, volumeRaw: 100, volumeUnit: 'unknown', firstSeenAt: baseClock, availableAt: baseClock }],
    };

    try {
      // 1. 执行者 A 获取租约
      const leaseA = acquireJobLease(dbPath, { jobKey: 'job_601398_20261106', scope: 'SH.601398', source: 'tencent', leaseMs: 5000, nowMs: baseClock });
      expect(leaseA.acquired).toBe(true);

      // 2. 租约未过期时，执行者 B 被阻止抢占
      const leaseBBlocked = acquireJobLease(dbPath, { jobKey: 'job_601398_20261106', scope: 'SH.601398', source: 'tencent', leaseMs: 5000, nowMs: baseClock + 1000 });
      expect(leaseBBlocked.acquired).toBe(false);
      expect(leaseBBlocked.reason).toBe('lease_held_by_active_worker');

      // 3. 租约过期后，执行者 B 成功接管并递增 attempt 与更新 fence
      const leaseB = acquireJobLease(dbPath, { jobKey: 'job_601398_20261106', scope: 'SH.601398', source: 'tencent', leaseMs: 10000, nowMs: baseClock + 6000 });
      expect(leaseB.acquired).toBe(true);
      expect(leaseB.attempt).toBe(2);
      expect(leaseB.fence).not.toBe(leaseA.fence);

      // 4. 迟到的执行者 A 用旧 fence 提交，被严格拒绝
      const staleCommit = commitFencedIngest(dbPath, rawDir, { jobKey: 'job_601398_20261106', fence: leaseA.fence, nowMs: baseClock + 7000, payload });
      expect(staleCommit.rejected).toBe(true);
      expect(staleCommit.reason).toBe('stale_fence_rejected');

      // 5. 合法执行者 B 提交成功，且完成后不可重复提交
      const validCommit = commitFencedIngest(dbPath, rawDir, { jobKey: 'job_601398_20261106', fence: leaseB.fence, nowMs: baseClock + 7000, payload });
      expect(validCommit.ok).toBe(true);
      expect(queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_price_point;')[0].c).toBe(1);

      // 6. 故障注入：标记 missed 任务用于告警跟踪
      const leaseC = acquireJobLease(dbPath, { jobKey: 'job_000001_missed', scope: 'SZ.000001', source: 'tencent', leaseMs: 5000, nowMs: baseClock });
      markJobFailedOrMissed(dbPath, { jobKey: 'job_000001_missed', fence: leaseC.fence, state: 'missed', error: 'rate_limit_429' });
      const cov = buildDailyCoverageAlertReport(dbPath, { tradeDate: '2026-11-06', expectedInstrumentCount: 25 });
      expect(cov.missedJobsCount).toBe(1);
      expect(cov.alerts.some((a) => a.code === 'JOB_FAILED_OR_MISSED')).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('P2-02: 独立调度开关默认关闭，正确区分盘中/午休/节假日/断流状态', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p2-sched-'));
    const dbPath = path.join(tempDir, 'market.db');
    runMarketMigrations({ dbPath });
    importTradingCalendar(dbPath, path.join(rootDir, 'backtest', 'output_data0', 'trading_calendar_2026.json'));

    try {
      expect(isMarketPilotSchedulerEnabled({})).toBe(false);
      expect(isMarketPilotSchedulerEnabled({ MARKET_PILOT_SCHEDULER_ENABLED: 'true' })).toBe(true);

      expect(evaluateMarketSessionPhase(dbPath, '2026-10-13', '09:35', true).phase).toBe('intraday_morning');
      expect(evaluateMarketSessionPhase(dbPath, '2026-10-13', '12:00', true).phase).toBe('lunch_break');
      expect(evaluateMarketSessionPhase(dbPath, '2026-10-01', '10:00', true).phase).toBe('holiday_closed');
      expect(evaluateMarketSessionPhase(dbPath, '2026-10-13', '10:00', false).phase).toBe('source_disconnected');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('P2-03 & P3-01: 特征快照在后续新点到达后重放仍逐位一致，且数据库完整性与外键全部通过', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p2-snap-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    const snapDir = path.join(tempDir, 'snaps');
    runMarketMigrations({ dbPath });

    const contract = {
      sourceId: 'legacy_eastmoney_5m_point',
      provider: 'eastmoney',
      feed: 'klt5',
      granularity: '5m',
      shape: 'price_point',
      clockSemantics: 'shanghai_interval_end',
      volumeUnit: 'unknown',
    };
    const t1 = Date.parse('2026-10-13T09:35:00+08:00');
    const t2 = Date.parse('2026-10-13T09:40:00+08:00');

    try {
      ingestMarketPayload(dbPath, rawDir, {
        sourceContract: contract, code: '000063', tradeDate: '2026-10-13',
        endpoint: 'klt5', paramsHash: 's1', requestAt: t1, receivedAt: t1,
        shape: 'price_point', granularitySeconds: 300, fields: ['price'], clockMs: t1,
        rows: [{ tradeDate: '2026-10-13', intervalEnd: t1, price: 30.5, volumeRaw: 100, volumeUnit: 'unknown', firstSeenAt: t1, availableAt: t1 }],
      });

      const snap = buildAndSaveFeatureSnapshot(dbPath, snapDir, {
        decisionAtMs: t1 + 1000,
        definitionVersion: 'v1',
        instrumentIds: ['SZ.000063'],
        fromDate: '2026-10-13',
        toDate: '2026-10-13',
        granularity: '5m',
      });
      expect(snap.payload.featuresByInstrument['SZ.000063'].pointCount).toBe(1);
      expect(snap.payload.featuresByInstrument['SZ.000063'].latestPriceU).toBe(305000);

      // 新点在决策时刻之后到达
      ingestMarketPayload(dbPath, rawDir, {
        sourceContract: contract, code: '000063', tradeDate: '2026-10-13',
        endpoint: 'klt5', paramsHash: 's2', requestAt: t2, receivedAt: t2,
        shape: 'price_point', granularitySeconds: 300, fields: ['price'], clockMs: t2,
        rows: [{ tradeDate: '2026-10-13', intervalEnd: t2, price: 31.2, volumeRaw: 200, volumeUnit: 'unknown', firstSeenAt: t2, availableAt: t2 }],
      });

      // 重放历史快照，结果必须逐位一致且不受新点影响
      const replayed = replayFeatureSnapshot(dbPath, snap.snapshotId);
      expect(replayed.bitExactMatched).toBe(true);
      expect(replayed.saved.featuresByInstrument['SZ.000063'].pointCount).toBe(1);
      expect(replayed.saved.featuresByInstrument['SZ.000063'].latestPriceU).toBe(305000);

      const integrity = checkDbIntegrity(dbPath);
      expect(integrity.integrityOk).toBe(true);
      expect(integrity.foreignKeyOk).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('多源行情适配（东财+腾讯 1m OHLCV、五档报价与同花顺状态探测）入库、幂等及 09:35 按时点查询', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p2-multisrc-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');

    try {
      const r1 = await runLiveMultiSourceIngest({
        rootDir,
        dbPath,
        rawRootDir: rawDir,
        skipWriteReport: true,
        enableLiveFetch: true,
      });

      expect(r1.tableCounts.md_quote_snapshot).toBe(3);
      expect(r1.tableCounts.md_minute_bar).toBe(258);
      expect(r1.verification0935.leakCheckBeforeRecvRows).toBe(0);
      expect(r1.verification0935.bar0935DualSourceRows.length).toBe(6);
      expect(r1.liveMultiSourceFetch.tonghuashunProbe.provider).toBe('tonghuashun_10jqka');
      expect(r1.integrity.integrityOk).toBe(true);
      expect(r1.protectedDataZeroMutation).toBe(true);

      // 重复运行完全幂等，不翻倍行数
      const r2 = await runLiveMultiSourceIngest({
        rootDir,
        dbPath,
        rawRootDir: rawDir,
        skipWriteReport: true,
        enableLiveFetch: true,
      });
      expect(r2.data3SampleIngest.minuteBarsInserted).toBe(0);
      expect(r2.tableCounts.md_minute_bar).toBe(258);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
