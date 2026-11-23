/**
 * data3ForwardIngestAndReconcile.test.mjs · DATA-3-02 / DATA-3-03 定向单测
 * 覆盖：
 * 1. 盘前名单冻结（时点判定、排序幂等、分母锁定）；
 * 2. 240 分钟全天网格完整性、午休及收盘后边界过滤；
 * 3. 断流不伪造 first_seen_at 与反例拦截；
 * 4. 收盘原始响应与 SQLite 行数全量对拍及缺口告警。
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMarketMigrations } from '../../server/market/migrations.mjs';
import { execSqlFile, queryJson, checkDbIntegrity, sqlVal } from '../../server/market/sqliteRunner.mjs';
import {
  freezeMarketPilotPool,
  isLockedBeforeOpen,
  loadFrozenPoolManifest,
} from '../../scripts/freeze_market_pilot_pool.mjs';
import {
  buildStandard240MinuteGrid,
  filterTradingSessionBars,
  calculateLatencyStats,
  runForwardIntradayCollection,
} from '../../scripts/collect_intraday_forward_pilot.mjs';
import { reconcileMarketPilotClose } from '../../scripts/reconcile_market_pilot_close.mjs';

describe('DATA-3-02 / DATA-3-03 前向采集与收盘对拍闭环测试', () => {
  it('1. 盘前名单冻结：开盘前时间判定、确定性排序、清单哈希幂等与覆盖分母固化', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-freeze-pool-'));
    const dbPath = path.join(tempDir, 'market.db');
    const manifestPath = path.join(tempDir, 'frozen_pool_manifest.json');
    runMarketMigrations({ dbPath });

    try {
      // 插入 3 只测试股票
      execSqlFile(dbPath, `
        INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type) VALUES
        ('SZ.000001', 'SZ', '000001', '平安银行', 'stock'),
        ('SH.601398', 'SH', '601398', '工商银行', 'stock'),
        ('SH.600000', 'SH', '600000', '浦发银行', 'stock');
      `);

      // 验证开盘前锁定逻辑
      expect(isLockedBeforeOpen('2026-11-23T09:15:00+08:00', '2026-11-23')).toBe(true);
      expect(isLockedBeforeOpen('2026-11-23T09:25:00+08:00', '2026-11-23')).toBe(true);
      expect(isLockedBeforeOpen('2026-11-23T09:26:00+08:00', '2026-11-23')).toBe(false);

      // 生成清单
      const m1 = freezeMarketPilotPool({
        rootDir: tempDir,
        dbPath,
        outPath: manifestPath,
        targetTradeDate: '2026-11-23',
        frozenAt: '2026-11-23T09:00:00+08:00',
      });

      expect(m1.totalCount).toBe(3);
      expect(m1.coverageDenominator).toBe(3);
      expect(m1.lockedBeforeOpen).toBe(true);
      // 验证排序：SH.600000, SH.601398, SZ.000001
      expect(m1.instruments[0].instrumentId).toBe('SH.600000');
      expect(m1.instruments[1].instrumentId).toBe('SH.601398');
      expect(m1.instruments[2].instrumentId).toBe('SZ.000001');

      // 重复执行哈希完全一致
      const m2 = freezeMarketPilotPool({
        rootDir: tempDir,
        dbPath,
        outPath: manifestPath,
        targetTradeDate: '2026-11-23',
        frozenAt: '2026-11-23T09:00:00+08:00',
      });
      expect(m2.manifestSha256).toBe(m1.manifestSha256);

      const loaded = loadFrozenPoolManifest(manifestPath);
      expect(loaded.totalCount).toBe(3);
      expect(loaded.manifestSha256).toBe(m1.manifestSha256);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('2. 240 分钟标准网格生成、午休点/收盘后点过滤与时延统计', () => {
    const tradeDate = '2026-11-23';
    const grid = buildStandard240MinuteGrid(tradeDate);
    expect(grid.length).toBe(240);

    // 上午 120 根：09:31 ~ 11:30
    expect(grid[0].hhmm).toBe('09:31');
    expect(grid[119].hhmm).toBe('11:30');
    // 下午 120 根：13:01 ~ 15:00
    expect(grid[120].hhmm).toBe('13:01');
    expect(grid[239].hhmm).toBe('15:00');

    // 注入非法点与形态异常测试
    const candidateBars = [
      { tradeDate, intervalEnd: Date.parse(`${tradeDate}T09:35:00+08:00`), open: 10, high: 10.2, low: 9.8, close: 10.1 },
      { tradeDate, intervalEnd: Date.parse(`${tradeDate}T11:45:00+08:00`), open: 10, high: 10.1, low: 9.9, close: 10.0 }, // 午休点
      { tradeDate, intervalEnd: Date.parse(`${tradeDate}T15:05:00+08:00`), open: 10, high: 10.1, low: 9.9, close: 10.0 }, // 盘后点
      { tradeDate, intervalEnd: Date.parse(`${tradeDate}T14:00:00+08:00`), open: 10, high: 9.0, low: 10.5, close: 9.5 }, // 形态矛盾
    ];

    const res = filterTradingSessionBars(candidateBars, tradeDate);
    expect(res.validBars.length).toBe(1);
    expect(res.filteredLunch.length).toBe(1);
    expect(res.filteredPostClose.length).toBe(1);
    expect(res.invalidShape.length).toBe(1);

    // 时延分布统计
    const stats = calculateLatencyStats([50, 70, 80, 100, 150]);
    expect(stats.count).toBe(5);
    expect(stats.p50).toBe(80);
    expect(stats.min).toBe(50);
    expect(stats.max).toBe(150);
  });

  it('3. 断流不伪造 first_seen_at 与反例篡改精准拦截', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-data3-fault-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    const manifestPath = path.join(tempDir, 'manifest.json');
    runMarketMigrations({ dbPath });

    const tradeDate = '2026-11-23';
    execSqlFile(dbPath, `
      INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type) VALUES
      ('SH.601398', 'SH', '601398', '工商银行', 'stock');
    `);

    try {
      freezeMarketPilotPool({ rootDir: tempDir, dbPath, outPath: manifestPath, targetTradeDate: tradeDate });

      // 运行包含断流注入的前向采集
      const colRes = await runForwardIntradayCollection({
        rootDir: tempDir,
        dbPath,
        rawRootDir: rawDir,
        manifestPath,
        tradeDate,
        mode: 'simulation',
        faultInject: true,
        targetCodes: ['601398'],
        skipWriteReport: true,
      });

      expect(colRes.meta.faultInjection).toBe(true);

      // 验证入库行：断流恢复的数据在 md_minute_bar 中 first_seen_at >= 15:10 (盘后恢复时刻)
      const postRecoveryMs = Date.parse(`${tradeDate}T15:10:00+08:00`);
      const recoveredRows = queryJson(dbPath, `
        SELECT interval_end, first_seen_at, available_at
        FROM md_minute_bar
        WHERE trade_date = ${sqlVal(tradeDate)} AND first_seen_at >= ${postRecoveryMs};
      `);
      // 10:00~10:05 共有 6 根缺口恢复线
      expect(recoveredRows.length).toBe(6);
      for (const r of recoveredRows) {
        // 关键断言：绝对不伪造为盘中 10:05 到达，而是盘后 15:10 真实恢复到达
        expect(Number(r.first_seen_at)).toBeGreaterThanOrEqual(postRecoveryMs);
        expect(Number(r.available_at)).toBeGreaterThanOrEqual(Number(r.first_seen_at));
      }

      // 反例测试：若攻击者伪造恢复批次的接收时间早于收盘，对拍必须拉响 CRITICAL 警报
      const fakeRawDir = path.join(rawDir, 'eastmoney', tradeDate, 'SH.601398');
      const rawFile = path.join(fakeRawDir, 'SH.601398.json');
      const rawObj = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
      rawObj.meta.availabilityBasis = 'historical_recovery';
      rawObj.meta.receivedAt = `${tradeDate}T10:05:00+08:00`; // 恶意篡改为盘中时刻
      fs.writeFileSync(rawFile, JSON.stringify(rawObj));

      const recon = reconcileMarketPilotClose({
        rootDir: tempDir,
        dbPath,
        rawRootDir: rawDir,
        manifestPath,
        tradeDate,
        skipWriteReport: true,
      });

      expect(recon.alerts.some((a) => a.code === 'SYNTHETIC_FIRST_SEEN_TAMPERING')).toBe(true);
      expect(recon.meta.reconciliationPassed).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('4. 收盘全量对拍闭环：原始响应与 SQLite 行数 100% 对拍及缺口告警识别', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-data3-reconcile-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    const manifestPath = path.join(tempDir, 'manifest.json');
    runMarketMigrations({ dbPath });

    const tradeDate = '2026-11-23';
    execSqlFile(dbPath, `
      INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type) VALUES
      ('SH.601398', 'SH', '601398', '工商银行', 'stock'),
      ('SZ.000001', 'SZ', '000001', '平安银行', 'stock');
    `);

    try {
      freezeMarketPilotPool({ rootDir: tempDir, dbPath, outPath: manifestPath, targetTradeDate: tradeDate });

      // 仅采集工行 1 只标的，故意留出平安银行缺口
      await runForwardIntradayCollection({
        rootDir: tempDir,
        dbPath,
        rawRootDir: rawDir,
        manifestPath,
        tradeDate,
        mode: 'simulation',
        targetCodes: ['601398'],
        skipWriteReport: true,
      });

      const recon = reconcileMarketPilotClose({
        rootDir: tempDir,
        dbPath,
        rawRootDir: rawDir,
        manifestPath,
        tradeDate,
        skipWriteReport: true,
      });

      // 1. 原始文件与 md_capture 哈希 100% 对拍
      expect(recon.rawAndDbReconciliation.rawFilesCount).toBe(1);
      expect(recon.rawAndDbReconciliation.hashMatchedCaptures).toBe(1);
      expect(recon.rawAndDbReconciliation.rawHashMismatchesCount).toBe(0);

      // 2. 原始行数与 SQLite 行数 100% 吻合
      expect(recon.rawAndDbReconciliation.minuteBars.rawRows).toBe(240);
      expect(recon.rawAndDbReconciliation.minuteBars.dbRows).toBe(240);
      expect(recon.rawAndDbReconciliation.minuteBars.matched).toBe(true);

      // 3. 边界零违规
      expect(recon.boundaryAndIntegrity.lunchBoundaryViolationsCount).toBe(0);
      expect(recon.boundaryAndIntegrity.postCloseBoundaryViolationsCount).toBe(0);
      expect(recon.boundaryAndIntegrity.timeInversionViolationsCount).toBe(0);
      expect(recon.boundaryAndIntegrity.dbIntegrityOk).toBe(true);

      // 4. 覆盖缺口如实告警（分母为 2，实采 1，缺口 1）
      expect(recon.coverageAndGaps.expectedDenominator).toBe(2);
      expect(recon.coverageAndGaps.gapInstrumentsCount).toBe(1);
      expect(recon.coverageAndGaps.gapSample[0].code).toBe('000001');
      expect(recon.alerts.some((a) => a.code === 'INCOMPLETE_MINUTE_GRID_GAP')).toBe(true);

      // 5. 整体通过（告警为 warn 级别，无 error/critical）
      expect(recon.meta.reconciliationPassed).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('5. 真实多源解析器、东财失败自动降级腾讯及盘后不伪造 live_capture', async () => {
    const {
      parseEastmoney1mKlines,
      parseTencent1mKlines,
      resolveAvailabilityBasis,
      fetchLive1mBarsForInstrument,
    } = await import('../../server/market/liveMinuteFetcher.mjs');

    const tradeDate = '2026-11-23';
    const intradayRecv = Date.parse('2026-11-23T10:15:00+08:00');
    const postCloseRecv = Date.parse('2026-11-23T17:30:00+08:00');
    expect(resolveAvailabilityBasis(tradeDate, intradayRecv)).toBe('live_capture');
    expect(resolveAvailabilityBasis(tradeDate, postCloseRecv)).toBe('historical_recovery');

    const emRows = parseEastmoney1mKlines(
      ['2026-11-20 15:00,6.10,6.12,6.13,6.09,1200,733200,0.32', '2026-11-23 09:35,6.15,6.18,6.19,6.14,2500,1542500,0.49'],
      tradeDate, postCloseRecv,
    );
    expect(emRows.length).toBe(1);
    expect(emRows[0].open).toBe(6.15);
    expect(emRows[0].firstSeenAt).toBe(postCloseRecv);
    expect(emRows[0].availabilityBasis).toBe('historical_recovery');

    const txRows = parseTencent1mKlines(
      [['202611201500', '6.10', '6.12', '6.13', '6.09', '1200.00'], ['202611230935', '6.15', '6.18', '6.19', '6.14', '2500.00']],
      tradeDate, intradayRecv,
    );
    expect(txRows.length).toBe(1);
    expect(txRows[0].volumeRaw).toBe(2500);
    expect(txRows[0].availabilityBasis).toBe('live_capture');

    const mockFetch = async (url) => (String(url).includes('eastmoney.com')
      ? { ok: false, status: 502, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ data: { sh601398: { m1: [['202611230935', '6.15', '6.18', '6.19', '6.14', '2500.00']] } } }) });

    const res = await fetchLive1mBarsForInstrument({ code: '601398', exchange: 'SH' }, tradeDate, { fetchImpl: mockFetch, retries: 0 });
    expect(res.ok).toBe(true);
    expect(res.fallbackUsed).toBe(true);
    expect(res.sourceContract.sourceId).toBe('tencent_1m_ohlcv');
  });

  it('6. live 模式通过真实 fetcher 落库并在收盘对拍中校验 historical_recovery 与行数一致', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-data3-live-mode-'));
    const dbPath = path.join(tempDir, 'market.db');
    const rawDir = path.join(tempDir, 'raw');
    const manifestPath = path.join(tempDir, 'manifest.json');
    runMarketMigrations({ dbPath });

    const tradeDate = '2026-11-23';
    const postCloseRecv = Date.parse(`${tradeDate}T17:30:00+08:00`);
    execSqlFile(dbPath, `INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type) VALUES ('SH.601398', 'SH', '601398', '工商银行', 'stock');`);

    try {
      freezeMarketPilotPool({ rootDir: tempDir, dbPath, outPath: manifestPath, targetTradeDate: tradeDate });
      const { EASTMONEY_1M_CONTRACT } = await import('../../server/market/liveMinuteFetcher.mjs');
      const fakeLiveFetcher = async (inst) => ({
        ok: true, sourceContract: EASTMONEY_1M_CONTRACT, endpoint: 'eastmoney_klt1_live',
        paramsHash: `eastmoney_${inst.code}_${tradeDate}_1m_live`, requestAt: postCloseRecv - 80,
        receivedAt: postCloseRecv, latencyMs: 80, availabilityBasis: 'historical_recovery',
        rows: [{
          tradeDate, intervalStart: Date.parse(`${tradeDate}T09:34:00+08:00`), intervalEnd: Date.parse(`${tradeDate}T09:35:00+08:00`),
          open: 6.15, high: 6.19, low: 6.14, close: 6.18, volumeRaw: 2500, volumeUnit: 'lots', amount: 1542500,
          firstSeenAt: postCloseRecv, availableAt: postCloseRecv, availabilityBasis: 'historical_recovery',
        }],
      });

      const colRes = await runForwardIntradayCollection({
        rootDir: tempDir, dbPath, rawRootDir: rawDir, manifestPath, tradeDate,
        mode: 'live', liveFetcher: fakeLiveFetcher, skipWriteReport: true,
      });
      expect(colRes.meta.mode).toBe('live');
      expect(colRes.meta.availabilityBasisCounts.historical_recovery).toBe(1);

      const recon = reconcileMarketPilotClose({ rootDir: tempDir, dbPath, rawRootDir: rawDir, manifestPath, tradeDate, skipWriteReport: true });
      expect(recon.meta.reconciliationPassed).toBe(true);
      expect(recon.rawAndDbReconciliation.minuteBars.rawRows).toBe(1);
      expect(recon.rawAndDbReconciliation.minuteBars.dbRows).toBe(1);
      expect(recon.alerts.some((a) => a.code === 'SYNTHETIC_FIRST_SEEN_TAMPERING')).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
