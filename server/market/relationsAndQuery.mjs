/**
 * 隔离市场库（P1-04）日历、日线、板块成员、公告事件与公司行为适配及按时点(asOf)查询层
 * 严格遵循设计方案 §3.3：成员按 known_at 版本连接禁止倒填，事件按 first_seen_at 隔离，缺项返回 NULL/unavailable
 */

import fs from 'node:fs';
import { execSqlFile, queryJson, sqlVal } from './sqliteRunner.mjs';
import { sha256Text, writeCompactRawJsonAtomic, ensureSourceContract, parseInstrumentIdentity } from './ingestAdapter.mjs';

/**
 * 导入 2026 官方交易日历（幂等）
 */
export function importTradingCalendar(dbPath, calendarJsonPath) {
  const raw = JSON.parse(fs.readFileSync(calendarJsonPath, 'utf8'));
  const stmts = ['BEGIN IMMEDIATE;'];
  let count = 0;
  for (const row of raw.rows || []) {
    const tradeDate = Array.isArray(row) ? row[0] : row;
    if (!tradeDate) continue;
    stmts.push(`
      INSERT OR IGNORE INTO md_trading_session (market, trade_date, session_start, session_end, status, holiday_name, source)
      VALUES ('CN_A', ${sqlVal(tradeDate)}, '09:30', '15:00', 'open', NULL, 'official_2026_sse_szse');
    `);
    count++;
  }
  for (const closedDate of raw.meta?.officialClosedWeekdays || []) {
    stmts.push(`
      INSERT OR IGNORE INTO md_trading_session (market, trade_date, session_start, session_end, status, holiday_name, source)
      VALUES ('CN_A', ${sqlVal(closedDate)}, NULL, NULL, 'closed', 'official_closed_weekday', 'official_2026_sse_szse');
    `);
    count++;
  }
  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { importedDays: count };
}

/**
 * 导入既有 BaoStock 日线试点样本（不复权 raw + 前复权 qfq，保留 volume=shares 与 amount=CNY）
 */
export function importDailyBarsSample(dbPath, rawRootDir, dailySamplePath) {
  const sample = JSON.parse(fs.readFileSync(dailySamplePath, 'utf8'));
  const fetchedAtMs = Date.parse(sample.meta.fetchedAt);
  const sourceId = 'baostock_daily_pilot';
  ensureSourceContract(dbPath, {
    sourceId,
    provider: 'baostock',
    feed: 'query_history_k_data_plus',
    granularity: '1d',
    shape: 'daily_ohlcv_bar',
    clockSemantics: 'shanghai_trade_date',
    volumeUnit: 'shares',
  });

  const rawRes = writeCompactRawJsonAtomic(rawRootDir, {
    source: 'baostock',
    tradeDate: '2026-11-06',
    scopeKey: 'daily_bars_sample',
    meta: sample.meta,
    fields: sample.meta.fields,
    rows: Object.keys(sample.series || {}),
  });

  const existing = queryJson(dbPath, `SELECT capture_id FROM md_capture WHERE source=${sqlVal(sourceId)} AND content_hash=${sqlVal(rawRes.contentHash)};`);
  if (existing.length > 0) return { idempotentHit: true, insertedBars: 0 };

  const captureId = `cap_${rawRes.contentHash.slice(0, 16)}`;
  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, ${sqlVal(sourceId)}, 'query_history_k_data_plus', 'sample_3_stocks', ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(rawRes.contentHash)}, ${sqlVal(rawRes.rawRef)}, 'daily_ohlcv_bar', 86400, 'validated');
  `);

  let insertedBars = 0;
  for (const [bsCode, item] of Object.entries(sample.series || {})) {
    const idInfo = parseInstrumentIdentity(bsCode, bsCode.startsWith('sh.') ? 'SH' : 'SZ', 'stock');
    if (!idInfo.valid) continue;
    stmts.push(`
      INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
      VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(idInfo.exchange)}, ${sqlVal(idInfo.code)}, ${sqlVal(item.name)}, 'stock', 'baostock_pilot_verified');
    `);

    const addRows = (rows, adjustFlag) => {
      for (const r of rows || []) {
        const [date, , open, high, low, close, preclose, vol, amt, , , tradeStatus, , isST] = r;
        const openU = Math.round(Number(open) * 10000);
        const highU = Math.round(Number(high) * 10000);
        const lowU = Math.round(Number(low) * 10000);
        const closeU = Math.round(Number(close) * 10000);
        const preU = preclose ? Math.round(Number(preclose) * 10000) : null;
        const volRaw = vol !== '' && vol != null ? Math.round(Number(vol)) : null;
        const amtU = amt !== '' && amt != null ? Math.round(Number(amt) * 100) : null;
        stmts.push(`
          INSERT OR IGNORE INTO md_daily_bar (instrument_id, trade_date, source_id, adjust_flag, revision, open_u, high_u, low_u, close_u, preclose_u, volume_raw, volume_unit, amount_u, amount_unit, trade_status, is_st, first_seen_at, available_at, finalized_at, capture_id)
          VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(date)}, ${sqlVal(sourceId)}, ${sqlVal(adjustFlag)}, 1, ${sqlVal(openU)}, ${sqlVal(highU)}, ${sqlVal(lowU)}, ${sqlVal(closeU)}, ${sqlVal(preU)}, ${sqlVal(volRaw)}, 'shares', ${sqlVal(amtU)}, 'CNY', ${sqlVal(tradeStatus)}, ${sqlVal(Number(isST) || 0)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(captureId)});
        `);
        insertedBars++;
      }
    };
    addRows(item.rawRows, 'raw');
    addRows(item.qfqRows, 'qfq');
  }
  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { idempotentHit: false, insertedBars };
}

/**
 * 导入板块成分前向快照（严格按 known_at 版本落库，禁止向过去回填）
 */
export function importSectorSnapshot(dbPath, rawRootDir, sectorSnapshotPath) {
  const snap = JSON.parse(fs.readFileSync(sectorSnapshotPath, 'utf8'));
  const { provider, boardCode, boardName, snapshotDate, fetchedAt, fields } = snap.meta;
  const knownAtMs = Date.parse(fetchedAt);
  const effDate = `${snapshotDate.slice(0, 4)}-${snapshotDate.slice(4, 6)}-${snapshotDate.slice(6, 8)}`;
  const boardId = `${provider}:${boardCode}`;

  const rawRes = writeCompactRawJsonAtomic(rawRootDir, {
    source: provider,
    tradeDate: effDate,
    scopeKey: boardCode,
    meta: snap.meta,
    fields,
    rows: snap.members,
  });

  const existing = queryJson(dbPath, `SELECT capture_id FROM md_capture WHERE source='eastmoney_sector' AND content_hash=${sqlVal(rawRes.contentHash)};`);
  if (existing.length > 0) return { idempotentHit: true, insertedMembers: 0, boardId };

  const captureId = `cap_${rawRes.contentHash.slice(0, 16)}`;
  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, 'eastmoney_sector', 'sector_members_snapshot', ${sqlVal(boardCode)}, ${sqlVal(knownAtMs)}, ${sqlVal(knownAtMs)}, ${sqlVal(knownAtMs)}, ${sqlVal(rawRes.contentHash)}, ${sqlVal(rawRes.rawRef)}, 'board_membership_snapshot', 86400, 'validated');
  `);
  stmts.push(`
    INSERT OR IGNORE INTO md_board (board_id, provider, board_code, board_name, board_type)
    VALUES (${sqlVal(boardId)}, ${sqlVal(provider)}, ${sqlVal(boardCode)}, ${sqlVal(boardName)}, 'industry');
  `);

  let insertedMembers = 0;
  for (const row of snap.members || []) {
    const [code, name] = row;
    const idInfo = parseInstrumentIdentity(code, undefined, 'stock');
    if (!idInfo.valid) continue;
    stmts.push(`
      INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
      VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(idInfo.exchange)}, ${sqlVal(idInfo.code)}, ${sqlVal(name)}, 'stock', 'sector_snapshot_candidate');
    `);
    stmts.push(`
      INSERT OR IGNORE INTO md_membership (board_id, instrument_id, known_at, effective_from, effective_to, revision, capture_id)
      VALUES (${sqlVal(boardId)}, ${sqlVal(idInfo.instrumentId)}, ${sqlVal(knownAtMs)}, ${sqlVal(effDate)}, NULL, 1, ${sqlVal(captureId)});
    `);
    insertedMembers++;
  }
  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { idempotentHit: false, insertedMembers, boardId };
}

/**
 * 导入公告事件样本（保留发布时间与首次收到时间分离及去重/修订语义）
 */
export function importAnnouncementsSample(dbPath, rawRootDir, announcementsPath) {
  const sample = JSON.parse(fs.readFileSync(announcementsPath, 'utf8'));
  const fetchedAtMs = Date.parse(sample.meta.fetchedAt);
  const rawRes = writeCompactRawJsonAtomic(rawRootDir, {
    source: 'eastmoney',
    tradeDate: '2026-11-09',
    scopeKey: 'announcements_sample',
    meta: sample.meta,
    fields: ['eventId', 'stockCode', 'publishedAt', 'noticeDate', 'firstSeenAt', 'metadataHash'],
    rows: sample.events.map((e) => [e.eventId, e.stockCode, e.publishedAt, e.noticeDate, e.firstSeenAt, e.metadataHash]),
  });

  const existing = queryJson(dbPath, `SELECT capture_id FROM md_capture WHERE source='eastmoney_notice' AND content_hash=${sqlVal(rawRes.contentHash)};`);
  if (existing.length > 0) return { idempotentHit: true, insertedEvents: 0 };

  const captureId = `cap_${rawRes.contentHash.slice(0, 16)}`;
  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, 'eastmoney_notice', 'np-anotice-stock', '601398_000001', ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(rawRes.contentHash)}, ${sqlVal(rawRes.rawRef)}, 'announcement_metadata', NULL, 'validated');
  `);

  let insertedEvents = 0;
  for (const ev of sample.events || []) {
    const idInfo = parseInstrumentIdentity(ev.stockCode, undefined, 'stock');
    if (!idInfo.valid) continue;
    const pubMs = Date.parse(`${ev.publishedAt.replace(' ', 'T')}:00+08:00`);
    const seenMs = Date.parse(ev.firstSeenAt);
    stmts.push(`
      INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, asset_type, identity_basis)
      VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(idInfo.exchange)}, ${sqlVal(idInfo.code)}, 'stock', 'announcement_candidate');
    `);
    stmts.push(`
      INSERT OR IGNORE INTO md_event (event_id, event_cluster_id, instrument_id, title, published_at, notice_date, time_precision, first_seen_at, revision, body_available, metadata_hash, raw_ref, capture_id)
      VALUES (${sqlVal(ev.eventId)}, ${sqlVal(ev.eventId)}, ${sqlVal(idInfo.instrumentId)}, ${sqlVal(ev.title)}, ${sqlVal(pubMs)}, ${sqlVal(ev.noticeDate)}, ${sqlVal(ev.timePrecision || 'minute')}, ${sqlVal(seenMs)}, ${sqlVal(ev.version || 1)}, ${ev.bodyAvailable ? 1 : 0}, ${sqlVal(ev.metadataHash)}, ${sqlVal(ev.url || rawRes.rawRef)}, ${sqlVal(captureId)});
    `);
    insertedEvents++;
  }
  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { idempotentHit: false, insertedEvents };
}

/**
 * 导入公司行为除权分红小样本（显式标明全市场覆盖不足）
 */
export function importCorporateActionsSample(dbPath, rawRootDir, dividendPath) {
  const sample = JSON.parse(fs.readFileSync(dividendPath, 'utf8'));
  const fetchedAtMs = Date.parse(sample.meta.fetchedAt);
  const rawRes = writeCompactRawJsonAtomic(rawRootDir, {
    source: 'baostock',
    tradeDate: '2026-11-09',
    scopeKey: 'dividend_sample',
    meta: sample.meta,
    fields: sample.meta.fields,
    rows: Object.values(sample.records || {}).flat(),
  });

  const existing = queryJson(dbPath, `SELECT capture_id FROM md_capture WHERE source='baostock_dividend' AND content_hash=${sqlVal(rawRes.contentHash)};`);
  if (existing.length > 0) return { idempotentHit: true, insertedActions: 0 };

  const captureId = `cap_${rawRes.contentHash.slice(0, 16)}`;
  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, 'baostock_dividend', 'query_dividend_data', 'sample_4_stocks', ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs)}, ${sqlVal(rawRes.contentHash)}, ${sqlVal(rawRes.rawRef)}, 'corporate_action_event', NULL, 'validated');
  `);

  let insertedActions = 0;
  for (const [bsCode, rows] of Object.entries(sample.records || {})) {
    const idInfo = parseInstrumentIdentity(bsCode, bsCode.startsWith('sh.') ? 'SH' : 'SZ', 'stock');
    if (!idInfo.valid) continue;
    for (const r of rows || []) {
      const exDate = r[6];
      if (!exDate) continue;
      const cashU = r[9] ? Math.round(Number(r[9]) * 10000) : null;
      stmts.push(`
        INSERT OR IGNORE INTO md_corporate_action (instrument_id, ex_date, action_type, cash_dividend_per_share_u, raw_fields_json, pit_coverage_status, capture_id)
        VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(exDate)}, 'cash_dividend', ${sqlVal(cashU)}, ${sqlVal(JSON.stringify(r))}, 'partial_single_stock_sample_only', ${sqlVal(captureId)});
      `);
      insertedActions++;
    }
  }
  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { idempotentHit: false, insertedActions };
}

/**
 * 参数化按时点(asOf)查询接口 (§3.3)：返回来源、时效、粒度、质量与缺失原因
 */
export function getSeries(dbPath, { instrumentIds, fromDate, toDate, granularity = '5m', asOfMs }) {
  if (!Array.isArray(instrumentIds) || instrumentIds.length === 0) {
    return { quality: 'unavailable', missingReasons: ['instrumentIds_empty'], rows: [] };
  }
  const granSec = granularity === '1m' ? 60 : granularity === '5m' ? 300 : null;
  if (!granSec) {
    return { quality: 'unavailable', missingReasons: [`unsupported_granularity_${granularity}`], rows: [] };
  }
  const inClause = instrumentIds.map((id) => sqlVal(id)).join(',');
  const rows = queryJson(dbPath, `
    SELECT instrument_id, trade_date, interval_end, source_id, revision, granularity_seconds,
           price_u, avg_u, volume_raw, volume_unit, first_seen_at, available_at, availability_basis, capture_id
    FROM md_price_point
    WHERE instrument_id IN (${inClause})
      AND trade_date >= ${sqlVal(fromDate)}
      AND trade_date <= ${sqlVal(toDate)}
      AND granularity_seconds = ${sqlVal(granSec)}
      AND available_at <= ${sqlVal(asOfMs)}
    ORDER BY instrument_id ASC, interval_end ASC, revision DESC;
  `);

  return {
    granularity,
    asOfMs,
    quality: rows.length > 0 ? 'partial' : 'unavailable',
    missingReasons: rows.length > 0 ? ['legacy_price_point_only_no_ohlcv'] : ['no_data_available_before_asOf'],
    rows,
  };
}

export function getMembership(dbPath, { boardId, asOfMs }) {
  const rows = queryJson(dbPath, `
    SELECT m.board_id, m.instrument_id, i.name, m.known_at, m.effective_from, m.revision, m.capture_id
    FROM md_membership m
    JOIN md_instrument i ON i.instrument_id = m.instrument_id
    WHERE m.board_id = ${sqlVal(boardId)} AND m.known_at <= ${sqlVal(asOfMs)}
    ORDER BY m.instrument_id ASC;
  `);
  return {
    boardId,
    asOfMs,
    quality: rows.length > 0 ? 'complete' : 'unavailable',
    missingReasons: rows.length > 0 ? [] : ['membership_not_known_at_asOf_no_historical_backfill'],
    rows,
  };
}

export function getEvents(dbPath, { instrumentIds, asOfMs }) {
  const inClause = instrumentIds.map((id) => sqlVal(id)).join(',');
  const rows = queryJson(dbPath, `
    SELECT event_id, instrument_id, title, published_at, notice_date, time_precision, first_seen_at, revision, body_available, metadata_hash
    FROM md_event
    WHERE instrument_id IN (${inClause}) AND first_seen_at <= ${sqlVal(asOfMs)}
    ORDER BY published_at DESC;
  `);
  return {
    asOfMs,
    quality: rows.length > 0 ? 'partial' : 'unavailable',
    missingReasons: rows.length > 0 ? ['metadata_only_body_unavailable'] : ['no_events_seen_before_asOf'],
    rows,
  };
}

export function getCoverage(dbPath, { tradeDate }) {
  const rows = queryJson(dbPath, `
    SELECT source_id, COUNT(DISTINCT instrument_id) AS stock_count, COUNT(*) AS point_count
    FROM md_price_point
    WHERE trade_date = ${sqlVal(tradeDate)}
    GROUP BY source_id;
  `);
  const barCoverage = queryJson(dbPath, `
    SELECT source_id, COUNT(DISTINCT instrument_id) AS stock_count, COUNT(*) AS bar_count
    FROM md_minute_bar
    WHERE trade_date = ${sqlVal(tradeDate)}
    GROUP BY source_id;
  `);
  return { tradeDate, pricePointCoverage: rows, minuteBarCoverage: barCoverage };
}

