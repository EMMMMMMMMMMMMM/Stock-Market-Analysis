/**
 * 隔离市场库（P1-02）源适配、时间单位校验、紧凑原始JSON原子写与事务落库模块
 * 严禁 CSV、单文件 ≤ 2MB、严禁 REPLACE 抹掉历史捕获、availableAt 不早于 firstSeenAt 与提交时刻
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSqlFile, queryJson, sqlVal } from './sqliteRunner.mjs';
import { isValidCalendarDate, isStrictFiniteNumber } from '../../scripts/legacy_minutes_comparator.mjs';

export const MAX_RAW_JSON_BYTES = 2 * 1024 * 1024; // 2MB 红线
const VALID_EXCHANGES = new Set(['SH', 'SZ']);
const VALID_ASSET_TYPES = new Set(['stock', 'etf', 'index']);

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 规范化仪器主数据代码与交易所
 * @param {string} code
 * @param {string} [exchange]
 * @param {string} [assetType]
 */
export function parseInstrumentIdentity(code, exchange, assetType = 'stock') {
  const cleanCode = String(code || '').trim().replace(/^(sh|sz)\./i, '');
  if (!/^\d{6}$/.test(cleanCode)) {
    return { valid: false, reason: `非法证券代码格式: ${code}` };
  }
  let resolvedEx = exchange ? String(exchange).toUpperCase() : '';
  if (!resolvedEx) {
    if (cleanCode.startsWith('6') || cleanCode.startsWith('5')) resolvedEx = 'SH';
    else if (cleanCode.startsWith('0') || cleanCode.startsWith('3') || cleanCode.startsWith('1')) resolvedEx = 'SZ';
  }
  if (!VALID_EXCHANGES.has(resolvedEx)) {
    return { valid: false, reason: `非法或不支持的市场代码: ${resolvedEx || 'empty'}` };
  }
  if (!VALID_ASSET_TYPES.has(assetType)) {
    return { valid: false, reason: `非法资产类型: ${assetType}` };
  }
  return {
    valid: true,
    exchange: resolvedEx,
    code: cleanCode,
    assetType,
    instrumentId: `${resolvedEx}.${cleanCode}`,
  };
}

/**
 * 校验单条价格点/OHLCV 分钟线记录
 */
export function validateMarketRow(shape, row, clockMs = Date.now()) {
  if (!row || typeof row !== 'object') return { valid: false, reason: '行记录必须是对象' };
  if (!isValidCalendarDate(row.tradeDate)) return { valid: false, reason: `非法交易日: ${row.tradeDate}` };
  if (!isStrictFiniteNumber(row.intervalEnd, { allowZero: false })) return { valid: false, reason: '缺少有效 intervalEnd' };
  if (!isStrictFiniteNumber(row.firstSeenAt, { allowZero: false })) return { valid: false, reason: '缺少有效 firstSeenAt' };
  if (!isStrictFiniteNumber(row.availableAt, { allowZero: false })) return { valid: false, reason: '缺少有效 availableAt' };
  if (row.availableAt < row.firstSeenAt) return { valid: false, reason: 'availableAt 不得早于 firstSeenAt' };
  if (row.intervalEnd > clockMs + 60000 || row.firstSeenAt > clockMs + 60000) {
    return { valid: false, reason: '拒绝未来时间戳点位' };
  }
  if (!row.volumeUnit || typeof row.volumeUnit !== 'string') {
    return { valid: false, reason: '缺少显式 volumeUnit 单位契约' };
  }
  if (row.volumeRaw !== null && row.volumeRaw !== undefined) {
    if (!isStrictFiniteNumber(row.volumeRaw, { allowZero: true }) || row.volumeRaw < 0) {
      return { valid: false, reason: `非法成交量: ${row.volumeRaw}` };
    }
  }

  if (shape === 'price_point') {
    if (!isStrictFiniteNumber(row.price, { allowZero: false }) || row.price <= 0) {
      return { valid: false, reason: `非法价格点 price: ${row.price}` };
    }
    return { valid: true };
  }

  if (shape === 'minute_bar') {
    for (const k of ['open', 'high', 'low', 'close']) {
      if (!isStrictFiniteNumber(row[k], { allowZero: false }) || row[k] <= 0) {
        return { valid: false, reason: `缺少或非法 OHLCV 字段 ${k}: ${row[k]}` };
      }
    }
    if (row.high < Math.max(row.open, row.close, row.low) || row.low > Math.min(row.open, row.close, row.high)) {
      return { valid: false, reason: 'OHLCV 高低价约束矛盾' };
    }
    return { valid: true };
  }

  return { valid: false, reason: `未知行情形态: ${shape}` };
}

/**
 * 原子写入紧凑原始 JSON（meta + fields + rows），禁止 CSV，单文件严格 ≤ 2MB
 */
export function writeCompactRawJsonAtomic(rawRootDir, descriptor) {
  const { source, tradeDate, scopeKey, meta, fields, rows, fileName } = descriptor;
  const targetName = fileName || `${scopeKey}.json`;
  if (targetName.toLowerCase().endsWith('.csv')) {
    throw new Error(`禁止写入 CSV 格式文件: ${targetName}`);
  }
  const dir = path.join(rawRootDir, source, tradeDate, scopeKey);
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(dir, targetName);

  const compactPayload = JSON.stringify({ meta, fields, rows });
  const bytes = Buffer.byteLength(compactPayload, 'utf8');
  if (bytes > MAX_RAW_JSON_BYTES) {
    throw new Error(`原始 JSON 超过 2MB 入 Git 红线 (${bytes} > ${MAX_RAW_JSON_BYTES}): ${finalPath}`);
  }

  const contentHash = sha256Text(compactPayload);
  if (fs.existsSync(finalPath)) {
    const existingBytes = fs.readFileSync(finalPath, 'utf8');
    if (sha256Text(existingBytes) === contentHash) {
      return { rawRef: finalPath, contentHash, fileBytes: bytes, reused: true };
    }
    const revPath = path.join(dir, `${scopeKey}.${contentHash.slice(0, 8)}.json`);
    const tmpPath = path.join(dir, `.tmp.${process.pid}.${Date.now()}.json`);
    fs.writeFileSync(tmpPath, compactPayload, { flag: 'wx', encoding: 'utf8' });
    fs.renameSync(tmpPath, revPath);
    return { rawRef: revPath, contentHash, fileBytes: bytes, reused: false };
  }

  const tmpPath = path.join(dir, `.tmp.${process.pid}.${Date.now()}.json`);
  fs.writeFileSync(tmpPath, compactPayload, { flag: 'wx', encoding: 'utf8' });
  fs.renameSync(tmpPath, finalPath);
  return { rawRef: finalPath, contentHash, fileBytes: bytes, reused: false };
}

/**
 * 在隔离市场库注册数据源契约（幂等）
 */
export function ensureSourceContract(dbPath, src) {
  execSqlFile(dbPath, `
    INSERT OR IGNORE INTO md_source (source_id, provider, feed, granularity, shape, clock_semantics, volume_unit)
    VALUES (${sqlVal(src.sourceId)}, ${sqlVal(src.provider)}, ${sqlVal(src.feed)}, ${sqlVal(src.granularity)}, ${sqlVal(src.shape)}, ${sqlVal(src.clockSemantics)}, ${sqlVal(src.volumeUnit)});
  `);
}

/**
 * 源适配事务落库主入口：先原子写原文 JSON，再在单事务内插入 md_capture、事实行与 md_watermark
 */
export function ingestMarketPayload(dbPath, rawRootDir, payload) {
  const clockMs = payload.clockMs ?? Date.now();
  const identity = parseInstrumentIdentity(payload.code, payload.exchange, payload.assetType || 'stock');
  if (!identity.valid) {
    return { ok: false, rejected: true, reason: identity.reason };
  }
  if (!Array.isArray(payload.rows) || payload.rows.length === 0) {
    return { ok: false, rejected: true, reason: '行情 rows 为空' };
  }

  for (const row of payload.rows) {
    const check = validateMarketRow(payload.shape, row, clockMs);
    if (!check.valid) {
      return { ok: false, rejected: true, reason: check.reason };
    }
  }

  ensureSourceContract(dbPath, payload.sourceContract);
  const rawResult = writeCompactRawJsonAtomic(rawRootDir, {
    source: payload.sourceContract.provider,
    tradeDate: payload.tradeDate,
    scopeKey: identity.instrumentId,
    meta: {
      sourceId: payload.sourceContract.sourceId,
      endpoint: payload.endpoint,
      paramsHash: payload.paramsHash,
      requestAt: payload.requestAt,
      receivedAt: payload.receivedAt,
      shape: payload.shape,
      granularitySeconds: payload.granularitySeconds,
      ...(payload.availabilityBasis ? { availabilityBasis: payload.availabilityBasis } : {}),
    },
    fields: payload.fields,
    rows: payload.rows,
  });

  const existingCaptures = queryJson(
    dbPath,
    `SELECT capture_id, content_hash FROM md_capture WHERE source=${sqlVal(payload.sourceContract.sourceId)} AND endpoint=${sqlVal(payload.endpoint)} AND params_hash=${sqlVal(payload.paramsHash)} ORDER BY received_at ASC;`,
  );
  const sameCapture = existingCaptures.find((c) => c.content_hash === rawResult.contentHash);
  if (sameCapture) {
    return {
      ok: true,
      idempotentHit: true,
      captureId: sameCapture.capture_id,
      revision: 1,
      rawRef: rawResult.rawRef,
      insertedRows: 0,
    };
  }

  const revision = existingCaptures.length + 1;
  const captureId = `cap_${sha256Text(`${payload.sourceContract.sourceId}|${payload.paramsHash}|${rawResult.contentHash}|${revision}`).slice(0, 16)}`;
  const committedAt = Math.max(clockMs, payload.receivedAt);

  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
    VALUES (${sqlVal(identity.instrumentId)}, ${sqlVal(identity.exchange)}, ${sqlVal(identity.code)}, ${sqlVal(payload.name || null)}, ${sqlVal(identity.assetType)}, ${sqlVal(payload.identityBasis || 'unknown_candidate_heuristic_only')});
  `);
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, ${sqlVal(payload.sourceContract.sourceId)}, ${sqlVal(payload.endpoint)}, ${sqlVal(payload.paramsHash)}, ${sqlVal(payload.sourceTime ?? null)}, ${sqlVal(payload.requestAt)}, ${sqlVal(payload.receivedAt)}, ${sqlVal(rawResult.contentHash)}, ${sqlVal(rawResult.rawRef)}, ${sqlVal(payload.shape)}, ${sqlVal(payload.granularitySeconds)}, 'validated');
  `);

  let lastSourceTime = 0;
  let lastSeenAt = 0;
  for (const r of payload.rows) {
    const availAt = Math.max(r.availableAt, committedAt);
    lastSourceTime = Math.max(lastSourceTime, r.intervalEnd);
    lastSeenAt = Math.max(lastSeenAt, r.firstSeenAt);
    if (payload.shape === 'price_point') {
      const priceU = Math.round(r.price * 10000);
      const avgU = r.avg != null ? Math.round(r.avg * 10000) : null;
      const volRaw = r.volumeRaw != null ? Math.round(r.volumeRaw) : null;
      stmts.push(`
        INSERT INTO md_price_point (instrument_id, trade_date, interval_end, source_id, revision, granularity_seconds, price_u, avg_u, volume_raw, volume_unit, first_seen_at, available_at, availability_basis, capture_id)
        VALUES (${sqlVal(identity.instrumentId)}, ${sqlVal(r.tradeDate)}, ${sqlVal(r.intervalEnd)}, ${sqlVal(payload.sourceContract.sourceId)}, ${sqlVal(revision)}, ${sqlVal(payload.granularitySeconds)}, ${sqlVal(priceU)}, ${sqlVal(avgU)}, ${sqlVal(volRaw)}, ${sqlVal(r.volumeUnit)}, ${sqlVal(r.firstSeenAt)}, ${sqlVal(availAt)}, ${sqlVal(r.availabilityBasis || 'live_capture')}, ${sqlVal(captureId)});
      `);
    } else {
      const openU = Math.round(r.open * 10000);
      const highU = Math.round(r.high * 10000);
      const lowU = Math.round(r.low * 10000);
      const closeU = Math.round(r.close * 10000);
      const volRaw = r.volumeRaw != null ? Math.round(r.volumeRaw) : null;
      const amtU = r.amount != null ? Math.round(r.amount * 100) : null;
      stmts.push(`
        INSERT INTO md_minute_bar (instrument_id, trade_date, interval_end, source_id, revision, granularity_seconds, open_u, high_u, low_u, close_u, volume_raw, volume_unit, amount_u, first_seen_at, available_at, capture_id)
        VALUES (${sqlVal(identity.instrumentId)}, ${sqlVal(r.tradeDate)}, ${sqlVal(r.intervalEnd)}, ${sqlVal(payload.sourceContract.sourceId)}, ${sqlVal(revision)}, ${sqlVal(payload.granularitySeconds)}, ${sqlVal(openU)}, ${sqlVal(highU)}, ${sqlVal(lowU)}, ${sqlVal(closeU)}, ${sqlVal(volRaw)}, ${sqlVal(r.volumeUnit)}, ${sqlVal(amtU)}, ${sqlVal(r.firstSeenAt)}, ${sqlVal(availAt)}, ${sqlVal(captureId)});
      `);
    }
  }

  stmts.push(`
    INSERT INTO md_watermark (source_id, scope, trade_date, last_source_time, last_seen_at, last_committed_at, state)
    VALUES (${sqlVal(payload.sourceContract.sourceId)}, ${sqlVal(identity.instrumentId)}, ${sqlVal(payload.tradeDate)}, ${sqlVal(lastSourceTime)}, ${sqlVal(lastSeenAt)}, ${sqlVal(committedAt)}, 'published')
    ON CONFLICT(source_id, scope, trade_date) DO UPDATE SET
      last_source_time = MAX(md_watermark.last_source_time, excluded.last_source_time),
      last_seen_at = MAX(md_watermark.last_seen_at, excluded.last_seen_at),
      last_committed_at = excluded.last_committed_at,
      state = 'published';
  `);
  stmts.push('COMMIT;');

  execSqlFile(dbPath, stmts.join('\n'));
  return {
    ok: true,
    idempotentHit: false,
    captureId,
    revision,
    rawRef: rawResult.rawRef,
    insertedRows: payload.rows.length,
  };
}
