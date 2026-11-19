/**
 * 量化行情数据底座 P2（查询/特征/压测）与 P3（验证/数据字典/交接）执行脚本
 * 在隔离本地试点库 server/data/market_pilot/market_local_pilot.db 上执行实测压测、执行计划与完整性检查
 * 严格保留精度与能力边界：intraday1mExecutionReleased=false，liveTradingAuthorized=false，不修改 quant.db 与生产 B/S
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { queryJson, queryText, checkDbIntegrity } from '../server/market/sqliteRunner.mjs';
import { buildAndSaveFeatureSnapshot, replayFeatureSnapshot } from '../server/market/featureSnapshots.mjs';
import { evaluateMarketSessionPhase, buildDailyCoverageAlertReport, isMarketPilotSchedulerEnabled } from '../server/market/schedulerCycle.mjs';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

function writeExclusiveJson(filePath, data) {
  if (fs.existsSync(filePath)) {
    throw new Error(`拒绝覆盖: 独占新报告已存在 -> ${filePath}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
}

export function runFoundationP2P3Pilot(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const outDir = options.outDir || path.join(rootDir, 'backtest', 'output_foundation_p2_p3');
  const snapshotDir = options.snapshotDir || path.join(outDir, 'feature_snapshots');
  const baselinePath = options.baselinePath || path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`本地试点市场库不存在，请先运行 scripts/run_foundation_p1.mjs: ${dbPath}`);
  }

  // 1. P2-02: 调度开关与阶段状态核对（默认关闭，零污染 engine.mjs）
  const schedulerFlagDefault = isMarketPilotSchedulerEnabled({});
  const phaseCheckTrading = evaluateMarketSessionPhase(dbPath, '2026-10-13', '09:35', true);
  const phaseCheckLunch = evaluateMarketSessionPhase(dbPath, '2026-10-13', '12:00', true);
  const phaseCheckHoliday = evaluateMarketSessionPhase(dbPath, '2026-10-01', '10:00', true);
  const phaseCheckDisconnect = evaluateMarketSessionPhase(dbPath, '2026-10-13', '10:00', false);
  const coverageReport = buildDailyCoverageAlertReport(dbPath, { tradeDate: '2026-07-29', expectedInstrumentCount: 25 });

  // 2. P2-03: 按时点特征快照生成与逐位一致重放
  const decisionAtMs = Date.parse('2026-11-10T00:00:00Z');
  const snap = buildAndSaveFeatureSnapshot(dbPath, snapshotDir, {
    decisionAtMs,
    definitionVersion: 'pilot_v1',
    instrumentIds: ['SZ.000063', 'SH.601398'],
    fromDate: '2026-07-21',
    toDate: '2026-10-13',
    granularity: '5m',
    boardId: 'eastmoney:BK1283',
  });
  const replay = replayFeatureSnapshot(dbPath, snap.snapshotId);

  // 3. P2-04: 实测查询延迟 P50/P95/P99 与索引执行计划检查（不扫描原文 JSON）
  const queryPlanSeries = queryText(
    dbPath,
    "EXPLAIN QUERY PLAN SELECT * FROM md_price_point WHERE trade_date='2026-07-29' AND available_at<=1800000000000 AND instrument_id='SZ.000063';",
  );
  const queryPlanMembership = queryText(
    dbPath,
    "EXPLAIN QUERY PLAN SELECT * FROM md_membership WHERE board_id='eastmoney:BK1283' AND known_at<=1800000000000;",
  );

  const latenciesMs = [];
  const sampleStocks = ['SZ.000063', 'SH.601398', 'SZ.000001', 'SH.600519', 'SH.600036'];
  for (let i = 0; i < 20; i++) {
    const code = sampleStocks[i % sampleStocks.length];
    const t0 = performance.now();
    queryJson(
      dbPath,
      `SELECT interval_end, price_u FROM md_price_point WHERE trade_date='2026-07-29' AND available_at<=${decisionAtMs} AND instrument_id='${code}' ORDER BY interval_end ASC;`,
    );
    latenciesMs.push(Number((performance.now() - t0).toFixed(3)));
  }
  const sortedLat = [...latenciesMs].sort((a, b) => a - b);
  const pct = (p) => sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * p))] ?? 0;

  const dbBytes = fs.statSync(dbPath).size;
  const walBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;

  // 4. P3-01: 数据库完整性、外键与受保护基线零篡改核验
  const integrity = checkDbIntegrity(dbPath);
  const protectedAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!integrity.integrityOk || !integrity.foreignKeyOk || !protectedAudit.noOriginalDataMutation) {
    throw new Error('P3-01 完整性或受保护基线校验失败');
  }

  const benchmarkReport = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: 'P2 组合查询、特征快照与本机实测压测报告（本地既有数据试点）',
      dbPath,
      sqlSpeedProvesMarketTimeliness: false,
    },
    schedulerAndAlerts: {
      schedulerFlagDefault,
      phaseCheckTrading,
      phaseCheckLunch,
      phaseCheckHoliday,
      phaseCheckDisconnect,
      coverageReport,
    },
    featureSnapshot: {
      snapshotId: snap.snapshotId,
      inputHash: snap.inputHash,
      quality: snap.quality,
      bitExactMatched: replay.bitExactMatched,
    },
    benchmark: {
      machineSpec: { platform: process.platform, arch: process.arch, nodeVersion: process.version, cpuCount: os.cpus()?.length || 0 },
      sampleIterations: latenciesMs.length,
      pointQueryP50Ms: pct(0.5),
      pointQueryP95Ms: pct(0.95),
      pointQueryP99Ms: pct(0.99),
      dbBytes,
      walBytes,
      queryPlanSeries,
      queryPlanMembership,
    },
    integrity,
    protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
  };

  const handoverReport = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: 'P3-03 本地既有数据试点数据字典、可用能力边界与交接说明',
      conditionalLocalPilot: true,
      intraday1mExecutionReleased: false,
      liveTradingAuthorized: false,
    },
    usablePilotCapabilities: {
      legacyPricePoints: { table: 'md_price_point', dateRange: '2026-07-21 ~ 2026-10-13', files: 923, rows: 63510, availabilityBasis: 'legacy_file_capture', caveat: '无逐点首见时间，仅在 fetchedAt 之后可见；无 OHLCV 四价' },
      tradingCalendar2026: { table: 'md_trading_session', market: 'CN_A', rows: 261, status: 'verified_official_2026_sse_szse' },
      dailyBarsPilot: { table: 'md_daily_bar', stocks: 3, rows: 240, adjustFlags: ['raw', 'qfq'], volumeUnit: 'shares', amountUnit: 'CNY' },
      sectorSnapshotForward: { table: 'md_membership', boardId: 'eastmoney:BK1283', rows: 42, knownAt: '2026-11-09T02:47:03.748Z', caveat: '严格前向快照，不回填历史' },
      announcementsMetadata: { table: 'md_event', stocks: 2, rows: 200, caveat: '仅元数据，正文 body_available=0' },
    },
    unverifiedCapabilitiesRemainingUnknown: [
      '全市场 3195 只主板股票 1 分钟完整 OHLCV 盘中 09:35 实时到达与本地留存许可',
      '全市场历史板块成员 PIT 变更序列与公司行为送转拆分全覆盖',
      '真实券商账户实盘滑点标定与自动下单授权',
    ],
    operationsAndBackup: {
      isolationRule: '试点库位于 server/data/market_pilot/market_local_pilot.db，与 server/data/quant/quant.db 物理隔离',
      backupRule: '备份时须先执行 WAL checkpoint 或同步复制主库与 -wal/-shm 一致快照',
    },
  };

  if (!options.skipWriteReports) {
    writeExclusiveJson(path.join(outDir, 'p2_query_and_benchmark_report.json'), benchmarkReport);
    writeExclusiveJson(path.join(outDir, 'p3_data_dictionary_and_handover.json'), handoverReport);
  }

  return { benchmarkReport, handoverReport };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const rootDir = process.cwd();
    const defaultReport = path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'p2_query_and_benchmark_report.json');
    const skipWrite = fs.existsSync(defaultReport) || process.argv.includes('--rebuild-db') || process.argv.includes('--skip-write-reports');
    const res = runFoundationP2P3Pilot({ skipWriteReports: skipWrite });
    console.log('[P2/P3 本地既有数据试点验证与交接完成]', {
      snapshotId: res.benchmarkReport.featureSnapshot.snapshotId,
      bitExactMatched: res.benchmarkReport.featureSnapshot.bitExactMatched,
      p50Ms: res.benchmarkReport.benchmark.pointQueryP50Ms,
      p95Ms: res.benchmarkReport.benchmark.pointQueryP95Ms,
      dbBytes: res.benchmarkReport.benchmark.dbBytes,
      integrityOk: res.benchmarkReport.integrity.integrityOk,
      protectedDataZeroMutation: res.benchmarkReport.protectedDataZeroMutation,
    });
  } catch (err) {
    console.error(`[P2/P3 执行异常] ${err.message}`);
    process.exit(1);
  }
}
