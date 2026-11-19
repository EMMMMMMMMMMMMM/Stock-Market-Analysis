/**
 * 量化行情数据底座 P1（P1-01 ~ P1-04）条件性本地试点执行入口
 * 依据用户 2026-11-17 明确决定：使用现有本地数据先行建库跑通（保留准确性边界与风险提示）
 * 严格隔离：仅操作 MARKET_DB_PATH（默认 server/data/market/market.db），绝不修改 quant.db 与 991 份受保护文件
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveMarketDbPath, queryJson, checkDbIntegrity } from '../server/market/sqliteRunner.mjs';
import { runMarketMigrations } from '../server/market/migrations.mjs';
import { importLegacyMinutesToMarketDb } from './import_legacy_minutes_p1.mjs';
import {
  importTradingCalendar,
  importDailyBarsSample,
  importSectorSnapshot,
  importAnnouncementsSample,
  importCorporateActionsSample,
  getSeries,
  getMembership,
  getEvents,
} from '../server/market/relationsAndQuery.mjs';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

function writeExclusiveJson(filePath, data) {
  if (fs.existsSync(filePath)) {
    throw new Error(`拒绝覆盖: 独占新报告已存在 -> ${filePath}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
}

export function runFoundationP1Pilot(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || (process.env.MARKET_DB_PATH
    ? (process.env.MARKET_DB_PATH ? resolveMarketDbPath(process.env, rootDir) : path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db'))
    : path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db'));
  const rawRootDir = options.rawRootDir || path.join(rootDir, 'backtest', 'data_market_raw');
  const outDir = options.outDir || path.join(rootDir, 'backtest', 'output_foundation_p1');
  const baselinePath = options.baselinePath || path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  // 1. P1-01: 隔离市场库迁移
  const migrationRes = runMarketMigrations({ dbPath });
  const schemaManifest = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: 'P1-01 隔离市场库版本化迁移清单',
      authorizationBasis: '2026-11-17 用户明确要求使用现有本地数据先行跑通（条件性本地试点，保留精度限制）',
      dbPath,
    },
    appliedMigrations: migrationRes.appliedMigrations,
    tables: migrationRes.tables,
    integrity: migrationRes.integrity,
  };

  // 2. P1-03: 旧分钟 923 份文件只读导入
  const legacyRes = importLegacyMinutesToMarketDb({ rootDir, dbPath });

  // 3. P1-04: 日历、日线样本、板块快照、公告与分红适配导入
  const calRes = importTradingCalendar(dbPath, path.join(rootDir, 'backtest', 'output_data0', 'trading_calendar_2026.json'));
  const dailyRes = importDailyBarsSample(dbPath, rawRootDir, path.join(rootDir, 'backtest', 'output_data1', 'daily_bars_sample.json'));
  const sectorRes = importSectorSnapshot(dbPath, rawRootDir, path.join(rootDir, 'backtest', 'output_data2', 'sector_membership_snapshot.json'));
  const noticeRes = importAnnouncementsSample(dbPath, rawRootDir, path.join(rootDir, 'backtest', 'output_data4', 'announcements_sample.json'));
  const actionRes = importCorporateActionsSample(dbPath, rawRootDir, path.join(rootDir, 'backtest', 'output_data1', 'dividend_sample.json'));

  // 4. §3.3 按时点(asOf)查询防穿越验真
  const legacyFutureLeakCheck = getSeries(dbPath, {
    instrumentIds: ['SZ.000063'],
    fromDate: '2026-07-29',
    toDate: '2026-07-29',
    granularity: '5m',
    asOfMs: Date.parse('2026-07-29T09:35:00+08:00'), // 远早于 fetchedAt 2026-09-10
  });
  const legacyAfterFetchCheck = getSeries(dbPath, {
    instrumentIds: ['SZ.000063'],
    fromDate: '2026-07-29',
    toDate: '2026-07-29',
    granularity: '5m',
    asOfMs: Date.parse('2026-10-14T00:00:00Z'),
  });
  const sectorBeforeKnown = getMembership(dbPath, {
    boardId: 'eastmoney:BK1283',
    asOfMs: Date.parse('2026-11-08T15:00:00+08:00'),
  });
  const sectorAfterKnown = getMembership(dbPath, {
    boardId: 'eastmoney:BK1283',
    asOfMs: Date.parse('2026-11-10T00:00:00Z'),
  });
  const eventsCheck = getEvents(dbPath, {
    instrumentIds: ['SH.601398'],
    asOfMs: Date.parse('2026-11-10T00:00:00Z'),
  });

  const finalIntegrity = checkDbIntegrity(dbPath);
  const protectedAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!protectedAudit.noOriginalDataMutation) {
    throw new Error(`受保护基线发生篡改: ${JSON.stringify(protectedAudit.discrepancies)}`);
  }

  const rowCounts = {
    md_source: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_source;')[0].c,
    md_instrument: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_instrument;')[0].c,
    md_trading_session: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_trading_session;')[0].c,
    md_capture: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_capture;')[0].c,
    md_price_point: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_price_point;')[0].c,
    md_daily_bar: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_daily_bar;')[0].c,
    md_board: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_board;')[0].c,
    md_membership: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_membership;')[0].c,
    md_event: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_event;')[0].c,
    md_corporate_action: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_corporate_action;')[0].c,
  };

  const g1Report = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: 'P1 隔离市场库本地既有数据试点汇总与 G1 核验报告',
      conditionalLocalPilot: true,
      intraday1mExecutionReleased: false,
      liveTradingAuthorized: false,
      limitations: [
        '本次按用户 2026-11-17 指示仅使用既有本地数据建库验证，不代表全市场 1 分钟真实盘中到达或实盘成交已通过',
        '923 份旧分钟文件仅存 md_price_point，availability_basis=legacy_file_capture，fetchedAt 之前不可查询为已知',
        '板块成分仅含 BK1283 单板块前向快照（known_at=2026-11-09），不向过去回填',
        '公司公告仅含元数据样本无正文，公司行为仅含 4 只样本股',
      ],
    },
    dbPath,
    rowCounts,
    imports: { calRes, dailyRes, sectorRes, noticeRes, actionRes },
    pitAsOfChecks: {
      legacyBeforeFetchedAtRows: legacyFutureLeakCheck.rows.length,
      legacyAfterFetchedAtRows: legacyAfterFetchCheck.rows.length,
      sectorBeforeKnownRows: sectorBeforeKnown.rows.length,
      sectorAfterKnownRows: sectorAfterKnown.rows.length,
      eventsRows: eventsCheck.rows.length,
    },
    finalIntegrity,
    protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
  };

  if (!options.skipWriteReports) {
    writeExclusiveJson(path.join(outDir, 'schema_manifest.json'), schemaManifest);
    writeExclusiveJson(path.join(outDir, 'legacy_import_report.json'), legacyRes);
    writeExclusiveJson(path.join(outDir, 'p1_coverage_and_g1_report.json'), g1Report);
  }

  return { schemaManifest, legacyRes, g1Report };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const rootDir = process.cwd();
    const defaultReport = path.join(rootDir, 'backtest', 'output_foundation_p1', 'schema_manifest.json');
    const skipWrite = fs.existsSync(defaultReport) || process.argv.includes('--rebuild-db') || process.argv.includes('--skip-write-reports');
    const res = runFoundationP1Pilot({ skipWriteReports: skipWrite });
    console.log('[P1 本地既有数据隔离建库与导入完成]', {
      dbPath: res.g1Report.dbPath,
      rowCounts: res.g1Report.rowCounts,
      pitAsOfChecks: res.g1Report.pitAsOfChecks,
      integrityOk: res.g1Report.finalIntegrity.integrityOk,
      foreignKeyOk: res.g1Report.finalIntegrity.foreignKeyOk,
      protectedDataZeroMutation: res.g1Report.protectedDataZeroMutation,
    });
  } catch (err) {
    console.error(`[P1 执行异常] ${err.message}`);
    process.exit(1);
  }
}
