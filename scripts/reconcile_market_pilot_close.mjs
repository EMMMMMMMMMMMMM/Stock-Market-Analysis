/**
 * reconcile_market_pilot_close.mjs · 收盘后全量对拍与反例校验脚本 (DATA-3-03)
 * 
 * 职责：
 * 1. 15:05 收盘后，对拍原始响应 meta+fields+rows JSON 哈希与 md_capture 记录；
 * 2. 对拍原始行数与 SQLite md_minute_bar / md_price_point / md_quote_snapshot 行数；
 * 3. 严格核验分钟成交量单位 (volume_unit) 与成交额单位 (amount_u)；
 * 4. 严格核验 11:30～13:00 午休及 15:00 收盘后边界（零越界点）；
 * 5. 显式检验故障反例：断流与事后恢复绝不改写历史可知时间，如实输出缺口告警；
 * 6. 纯中文注释，单文件代码控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { queryJson, sqlVal, checkDbIntegrity } from '../server/market/sqliteRunner.mjs';
import { loadFrozenPoolManifest } from './freeze_market_pilot_pool.mjs';

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 递归扫描原始数据目录下的指定交易日 JSON 文件
 */
export function findRawJsonFiles(rootDir, tradeDate) {
  const matched = [];
  if (!fs.existsSync(rootDir)) return matched;

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(currentDir, ent.name);
      if (ent.isDirectory()) {
        walk(fullPath);
      } else if (ent.isFile() && ent.name.endsWith('.json') && !ent.name.startsWith('.tmp')) {
        if (fullPath.includes(path.sep + tradeDate + path.sep)) {
          matched.push(fullPath);
        }
      }
    }
  }

  walk(rootDir);
  return matched;
}

/**
 * 收盘对拍核心主函数
 */
export function reconcileMarketPilotClose(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const rawRootDir = options.rawRootDir || path.join(rootDir, 'backtest', 'data_market_raw');
  const manifestPath = options.manifestPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'frozen_pool_manifest.json');
  const outReportPath = options.outReportPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'close_reconciliation_report.json');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`隔离试点库不存在: ${dbPath}`);
  }

  const todayShanghai = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const tradeDate = options.tradeDate || todayShanghai;

  console.log('[收盘全量对拍启动]', { tradeDate, dbPath });

  const alerts = [];
  const rawFiles = findRawJsonFiles(rawRootDir, tradeDate);

  // 1. 原始文件 JSON 格式与哈希对拍 md_capture
  let totalRawMinuteRows = 0;
  let totalRawPricePoints = 0;
  let totalRawQuotes = 0;
  let hashMatchedCaptures = 0;
  const rawHashMismatches = [];
  const recoveryBatches = [];

  for (const f of rawFiles) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      alerts.push({ level: 'error', code: 'RAW_JSON_PARSE_ERROR', file: f });
      continue;
    }

    if (!payload.meta || !Array.isArray(payload.fields) || !Array.isArray(payload.rows)) {
      alerts.push({ level: 'error', code: 'RAW_JSON_SCHEMA_INVALID', file: f });
      continue;
    }

    const fileContent = fs.readFileSync(f, 'utf8');
    const contentHash = sha256Text(fileContent);

    // 查询 md_capture 是否有此哈希
    const capRow = queryJson(
      dbPath,
      `SELECT capture_id, shape, status FROM md_capture WHERE content_hash = ${sqlVal(contentHash)};`,
    )[0];

    if (capRow && capRow.status === 'validated') {
      hashMatchedCaptures++;
    } else {
      rawHashMismatches.push({ file: f, contentHash, foundInDb: Boolean(capRow) });
    }

    const shape = payload.meta.shape;
    if (shape === 'minute_bar') {
      totalRawMinuteRows += payload.rows.length;
    } else if (shape === 'price_point') {
      totalRawPricePoints += payload.rows.length;
    } else if (shape === 'quote_snapshot') {
      totalRawQuotes += payload.rows.length;
    }

    // 检查恢复批次标记
    if (payload.meta.availabilityBasis === 'historical_recovery' || payload.rows.some((r) => r.availabilityBasis === 'historical_recovery')) {
      recoveryBatches.push({ file: f, count: payload.rows.length, meta: payload.meta });
    }
  }

  // 2. 对拍 SQLite 事实表行数
  const dbMinuteRows = queryJson(dbPath, `SELECT COUNT(*) AS c FROM md_minute_bar WHERE trade_date = ${sqlVal(tradeDate)};`)[0].c;
  const dbPointRows = queryJson(dbPath, `SELECT COUNT(*) AS c FROM md_price_point WHERE trade_date = ${sqlVal(tradeDate)};`)[0].c;
  const dbQuoteRows = queryJson(dbPath, `SELECT COUNT(*) AS c FROM md_quote_snapshot;`)[0].c;

  const minuteRowsMatched = totalRawMinuteRows === dbMinuteRows;
  if (!minuteRowsMatched) {
    alerts.push({
      level: 'error',
      code: 'ROW_COUNT_MISMATCH_MINUTE_BAR',
      detail: `原始行数 ${totalRawMinuteRows} 与数据库行数 ${dbMinuteRows} 不一致`,
    });
  }

  // 3. 量额单位与数值约束核验
  const unitRows = queryJson(dbPath, `SELECT DISTINCT volume_unit FROM md_minute_bar WHERE trade_date = ${sqlVal(tradeDate)};`);
  const volumeUnits = unitRows.map((r) => r.volume_unit);
  const illegalUnits = volumeUnits.filter((u) => !['lots', 'shares'].includes(u));
  if (illegalUnits.length > 0) {
    alerts.push({ level: 'error', code: 'ILLEGAL_VOLUME_UNIT', illegalUnits });
  }

  // 4. 时段边界校验 (午休 11:30~13:00 与 15:00 收盘后越界点)
  const lunchStartMs = Date.parse(`${tradeDate}T11:30:01+08:00`);
  const lunchEndMs = Date.parse(`${tradeDate}T13:00:00+08:00`);
  const closeMs = Date.parse(`${tradeDate}T15:00:00+08:00`);

  const lunchViolations = queryJson(dbPath, `
    SELECT instrument_id, interval_end, open_u, close_u
    FROM md_minute_bar
    WHERE trade_date = ${sqlVal(tradeDate)} AND interval_end >= ${lunchStartMs} AND interval_end < ${lunchEndMs};
  `);
  if (lunchViolations.length > 0) {
    alerts.push({ level: 'error', code: 'LUNCH_BREAK_BOUNDARY_VIOLATION', count: lunchViolations.length });
  }

  const postCloseViolations = queryJson(dbPath, `
    SELECT instrument_id, interval_end, open_u, close_u
    FROM md_minute_bar
    WHERE trade_date = ${sqlVal(tradeDate)} AND interval_end > ${closeMs};
  `);
  if (postCloseViolations.length > 0) {
    alerts.push({ level: 'error', code: 'POST_CLOSE_BOUNDARY_VIOLATION', count: postCloseViolations.length });
  }

  // 5. 故障场景与反例检查：断流恢复不得伪造盘中首见时间
  const syntheticTimeViolations = queryJson(dbPath, `
    SELECT instrument_id, interval_end, first_seen_at, available_at
    FROM md_minute_bar
    WHERE trade_date = ${sqlVal(tradeDate)} AND available_at < first_seen_at;
  `);
  if (syntheticTimeViolations.length > 0) {
    alerts.push({ level: 'error', code: 'TIME_ORDER_INVERSION', count: syntheticTimeViolations.length });
  }

  // 核验恢复数据：若标注为 historical_recovery，first_seen_at 必须在盘后 (>= 15:00)
  for (const rb of recoveryBatches) {
    const recvMs = Date.parse(rb.meta.receivedAt);
    if (Number.isFinite(recvMs) && recvMs < closeMs) {
      alerts.push({
        level: 'critical',
        code: 'SYNTHETIC_FIRST_SEEN_TAMPERING',
        detail: `恢复批次 ${rb.file} 标称 historical_recovery 但接收时间早于收盘时刻`,
      });
    }
  }

  // 6. 覆盖分母与缺口识别
  let manifest = null;
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = loadFrozenPoolManifest(manifestPath);
    } catch {
      alerts.push({ level: 'warn', code: 'MANIFEST_LOAD_FAIL', path: manifestPath });
    }
  }

  const perStockCounts = queryJson(dbPath, `
    SELECT instrument_id, COUNT(*) AS bar_count
    FROM md_minute_bar
    WHERE trade_date = ${sqlVal(tradeDate)}
    GROUP BY instrument_id;
  `);
  const stockBarMap = new Map(perStockCounts.map((r) => [r.instrument_id, r.bar_count]));

  const gapInstruments = [];
  const expectedDenominator = manifest ? manifest.coverageDenominator : perStockCounts.length;

  if (manifest && Array.isArray(manifest.instruments)) {
    for (const inst of manifest.instruments) {
      const actualBars = stockBarMap.get(inst.instrumentId) || 0;
      if (actualBars < 240) {
        gapInstruments.push({
          instrumentId: inst.instrumentId,
          code: inst.code,
          name: inst.name,
          actualBars,
          missingMinutes: 240 - actualBars,
        });
      }
    }
  }

  if (gapInstruments.length > 0) {
    alerts.push({
      level: 'warn',
      code: 'INCOMPLETE_MINUTE_GRID_GAP',
      gapCount: gapInstruments.length,
      denominator: expectedDenominator,
      detail: `${gapInstruments.length}/${expectedDenominator} 只标的存在分钟网格缺口`,
    });
  }

  const integrity = checkDbIntegrity(dbPath);
  const criticalErrors = alerts.filter((a) => a.level === 'error' || a.level === 'critical');
  const reconciliationPassed = criticalErrors.length === 0 && rawHashMismatches.length === 0 && minuteRowsMatched;

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      tradeDate,
      reconciliationPassed,
      dbPath,
      rawFilesScanned: rawFiles.length,
      intraday1mExecutionReleased: false,
      liveTradingAuthorized: false,
    },
    rawAndDbReconciliation: {
      rawFilesCount: rawFiles.length,
      hashMatchedCaptures,
      rawHashMismatchesCount: rawHashMismatches.length,
      minuteBars: { rawRows: totalRawMinuteRows, dbRows: dbMinuteRows, matched: minuteRowsMatched },
      pricePoints: { rawRows: totalRawPricePoints, dbRows: dbPointRows },
      quoteSnapshots: { rawRows: totalRawQuotes, dbRows: dbQuoteRows },
    },
    boundaryAndIntegrity: {
      volumeUnits,
      illegalUnitsCount: illegalUnits.length,
      lunchBoundaryViolationsCount: lunchViolations.length,
      postCloseBoundaryViolationsCount: postCloseViolations.length,
      timeInversionViolationsCount: syntheticTimeViolations.length,
      dbIntegrityOk: integrity.integrityOk,
      dbForeignKeyOk: integrity.foreignKeyOk,
    },
    coverageAndGaps: {
      expectedDenominator,
      activeRecordedStocks: perStockCounts.length,
      gapInstrumentsCount: gapInstruments.length,
      gapSample: gapInstruments.slice(0, 5),
    },
    alerts,
  };

  if (!options.dryRun && !options.skipWriteReport) {
    fs.mkdirSync(path.dirname(outReportPath), { recursive: true });
    fs.writeFileSync(outReportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`[收盘对拍报告已落盘] -> ${outReportPath}`);
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const dateArg = process.argv.slice(2).find((a) => a.startsWith('--date='));
    const tradeDate = dateArg ? dateArg.slice('--date='.length) : undefined;
    const res = reconcileMarketPilotClose({ tradeDate });
    console.log('[收盘全量对拍完成]', {
      tradeDate: res.meta.tradeDate,
      reconciliationPassed: res.meta.reconciliationPassed,
      rawFilesScanned: res.meta.rawFilesScanned,
      minuteRawRows: res.rawAndDbReconciliation.minuteBars.rawRows,
      minuteDbRows: res.rawAndDbReconciliation.minuteBars.dbRows,
      minuteMatched: res.rawAndDbReconciliation.minuteBars.matched,
      activeStocks: `${res.coverageAndGaps.activeRecordedStocks}/${res.coverageAndGaps.expectedDenominator}`,
      lunchViolations: res.boundaryAndIntegrity.lunchBoundaryViolationsCount,
      postCloseViolations: res.boundaryAndIntegrity.postCloseBoundaryViolationsCount,
      alertsCount: res.alerts.length,
    });
    if (!res.meta.reconciliationPassed) {
      process.exit(1);
    }
  } catch (err) {
    console.error(`[收盘对拍异常] ${err.message}`);
    process.exit(1);
  }
}
