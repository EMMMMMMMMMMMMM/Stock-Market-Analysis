/**
 * 隔离市场库（P1-03）旧分钟文件只读保守导入器
 * 按实际全集 923 份文件导入，不修改原文件；242 点与 48 点均只写 md_price_point，绝不补造 OHLCV
 * availability_basis = 'legacy_file_capture'，available_at 保守设为 fetchedAt，重跑幂等不翻倍
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSqlFile, queryJson, sqlVal } from '../server/market/sqliteRunner.mjs';
import { ensureSourceContract, parseInstrumentIdentity } from '../server/market/ingestAdapter.mjs';
import { isValidCalendarDate, isValidHHMM, isStrictFiniteNumber } from './legacy_minutes_comparator.mjs';

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function classifyLegacySource(parsed) {
  const src = parsed.source || 'unknown';
  const gran = parsed.granularity != null ? String(parsed.granularity) : 'unknown';
  if (src === 'eastmoney-klt5' && gran === '5') {
    return { sourceId: 'legacy_eastmoney_5m_point', granSec: 300, groupKey: 'eastmoney-klt5|5|48' };
  }
  if (src === 'tencent-mkline5' && gran === '5') {
    return { sourceId: 'legacy_tencent_5m_point', granSec: 300, groupKey: 'tencent-mkline5|5|48' };
  }
  return { sourceId: 'legacy_unknown_1m_point', granSec: 60, groupKey: 'unknown|unknown|242' };
}

function toShanghaiEpochMs(tradeDate, hhmm) {
  return Date.parse(`${tradeDate}T${hhmm}:00+08:00`);
}

/**
 * 批量只读导入 data/minutes/ 下全部旧分钟文件到隔离市场库
 */
export function importLegacyMinutesToMarketDb(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath;
  if (!dbPath) throw new Error('importLegacyMinutesToMarketDb 必须指定 dbPath');
  const minutesDir = options.minutesDir || path.join(rootDir, 'data', 'minutes');
  if (!fs.existsSync(minutesDir)) throw new Error(`旧分钟目录不存在: ${minutesDir}`);

  // 注册 3 个旧文件数据源契约（均标注 unknown 单位与价格点形态）
  const legacySources = [
    { sourceId: 'legacy_eastmoney_5m_point', provider: 'eastmoney', feed: 'klt5_legacy_cache', granularity: '5m', shape: 'price_point', clockSemantics: 'shanghai_interval_end', volumeUnit: 'unknown' },
    { sourceId: 'legacy_tencent_5m_point', provider: 'tencent', feed: 'mkline5_legacy_cache', granularity: '5m', shape: 'price_point', clockSemantics: 'shanghai_interval_end', volumeUnit: 'unknown' },
    { sourceId: 'legacy_unknown_1m_point', provider: 'unknown', feed: 'legacy_1m_price_point', granularity: '1m_point', shape: 'price_point', clockSemantics: 'shanghai_hhmm', volumeUnit: 'unknown' },
  ];
  for (const s of legacySources) ensureSourceContract(dbPath, s);

  const existingCaptures = new Map(
    queryJson(dbPath, "SELECT content_hash, capture_id FROM md_capture WHERE source LIKE 'legacy_%';")
      .map((r) => [r.content_hash, r.capture_id]),
  );

  const stockDirs = fs.readdirSync(minutesDir).filter((d) => fs.statSync(path.join(minutesDir, d)).isDirectory()).sort();
  const groupStats = {
    'eastmoney-klt5|5|48': { files: 0, points: 0, importedFiles: 0, idempotentSkipped: 0 },
    'tencent-mkline5|5|48': { files: 0, points: 0, importedFiles: 0, idempotentSkipped: 0 },
    'unknown|unknown|242': { files: 0, points: 0, importedFiles: 0, idempotentSkipped: 0 },
  };
  const rejectedFiles = [];
  const fileReceipts = [];
  const registeredInstruments = new Set();

  let totalFiles = 0;
  let importedFiles = 0;
  let idempotentSkippedFiles = 0;
  let insertedPoints = 0;
  let batchStmts = ['BEGIN IMMEDIATE;'];

  const flushBatch = () => {
    if (batchStmts.length <= 1) return;
    batchStmts.push('COMMIT;');
    execSqlFile(dbPath, batchStmts.join('\n'));
    batchStmts = ['BEGIN IMMEDIATE;'];
  };

  for (const stockDir of stockDirs) {
    const absStockDir = path.join(minutesDir, stockDir);
    const jsonFiles = fs.readdirSync(absStockDir).filter((f) => f.endsWith('.json')).sort();
    for (const fileName of jsonFiles) {
      totalFiles++;
      const absFile = path.join(absStockDir, fileName);
      const relFile = path.relative(rootDir, absFile).replace(/\\/g, '/');
      const sha256 = fileSha256(absFile);

      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(absFile, 'utf8'));
      } catch (err) {
        rejectedFiles.push({ file: relFile, sha256, reason: `JSON解析失败: ${err.message}` });
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
        rejectedFiles.push({ file: relFile, sha256, reason: 'JSON根结构或items无效' });
        continue;
      }

      const tradeDate = parsed.date;
      const fetchedAtMs = Date.parse(parsed.fetchedAt);
      if (!isValidCalendarDate(tradeDate) || !Number.isFinite(fetchedAtMs)) {
        rejectedFiles.push({ file: relFile, sha256, reason: '非法交易日或fetchedAt' });
        continue;
      }

      const assetType = (stockDir.startsWith('5') || stockDir.startsWith('1')) ? 'etf' : 'stock';
      const idInfo = parseInstrumentIdentity(parsed.code || stockDir, undefined, assetType);
      if (!idInfo.valid) {
        rejectedFiles.push({ file: relFile, sha256, reason: idInfo.reason });
        continue;
      }

      const { sourceId, granSec, groupKey } = classifyLegacySource(parsed);
      groupStats[groupKey].files++;
      groupStats[groupKey].points += parsed.items.length;

      if (existingCaptures.has(sha256)) {
        idempotentSkippedFiles++;
        groupStats[groupKey].idempotentSkipped++;
        fileReceipts.push({ file: relFile, sha256, status: 'idempotent_skipped', points: parsed.items.length, sourceId });
        continue;
      }

      if (!registeredInstruments.has(idInfo.instrumentId)) {
        batchStmts.push(`
          INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
          VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(idInfo.exchange)}, ${sqlVal(idInfo.code)}, ${sqlVal(parsed.name || null)}, ${sqlVal(idInfo.assetType)}, 'unknown_candidate_heuristic_only');
        `);
        registeredInstruments.add(idInfo.instrumentId);
      }

      const captureId = `cap_leg_${sha256.slice(0, 16)}`;
      batchStmts.push(`
        INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
        VALUES (${sqlVal(captureId)}, ${sqlVal(sourceId)}, 'legacy_minutes_file', ${sqlVal(sha256.slice(0, 16))}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(sha256)}, ${sqlVal(relFile)}, 'price_point', ${sqlVal(granSec)}, 'validated');
      `);

      let validPointsInFile = 0;
      for (const item of parsed.items) {
        if (!item || !isValidHHMM(item.time) || !isStrictFiniteNumber(item.price, { allowZero: false }) || item.price <= 0) {
          continue;
        }
        const intervalEnd = toShanghaiEpochMs(tradeDate, item.time);
        const priceU = Math.round(item.price * 10000);
        const avgU = isStrictFiniteNumber(item.avg, { allowZero: true }) ? Math.round(item.avg * 10000) : null;
        const volRaw = isStrictFiniteNumber(item.volume, { allowZero: true }) && item.volume >= 0 ? Math.round(item.volume) : null;
        batchStmts.push(`
          INSERT OR IGNORE INTO md_price_point (instrument_id, trade_date, interval_end, source_id, revision, granularity_seconds, price_u, avg_u, volume_raw, volume_unit, first_seen_at, available_at, availability_basis, capture_id)
          VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(tradeDate)}, ${sqlVal(intervalEnd)}, ${sqlVal(sourceId)}, 1, ${sqlVal(granSec)}, ${sqlVal(priceU)}, ${sqlVal(avgU)}, ${sqlVal(volRaw)}, 'unknown', ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, 'legacy_file_capture', ${sqlVal(captureId)});
        `);
        validPointsInFile++;
      }

      importedFiles++;
      insertedPoints += validPointsInFile;
      groupStats[groupKey].importedFiles++;
      fileReceipts.push({ file: relFile, sha256, status: 'imported', points: validPointsInFile, sourceId });

      if (batchStmts.length >= 2500) {
        flushBatch();
      }
    }
  }

  flushBatch();

  const dbTotals = queryJson(dbPath, 'SELECT source_id, COUNT(*) AS rows FROM md_price_point GROUP BY source_id ORDER BY source_id;');
  return {
    minutesDir,
    totalFilesScanned: totalFiles,
    importedFiles,
    idempotentSkippedFiles,
    rejectedCount: rejectedFiles.length,
    rejectedFiles,
    insertedPointsThisRun: insertedPoints,
    groupStats,
    dbPricePointTotalsBySource: dbTotals,
    fileReceipts,
  };
}
