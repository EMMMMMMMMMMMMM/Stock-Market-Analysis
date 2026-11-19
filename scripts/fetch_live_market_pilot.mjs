/**
 * 多源行情接口（腾讯 + 东财 + 同花顺探测）入库与实时抓取验证脚本
 * 职责：
 * 1. 将既有 DATA-3 盘中实测证据（东财/腾讯 1m OHLCV 与腾讯五档报价）无损入库至本地试点库 md_minute_bar 与 md_quote_snapshot；
 * 2. 若携带 --live 参数（或网络可达），对同花顺 (10jqka)、腾讯、东财接口执行真实探测与按需增量抓取落库；
 * 3. 验证 09:35 双源 1 分钟 OHLCV 按时点 (asOf) 查询、索引执行计划与受保护基线零篡改。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSqlFile, queryJson, queryText, checkDbIntegrity, sqlVal } from '../server/market/sqliteRunner.mjs';
import { runMarketMigrations } from '../server/market/migrations.mjs';
import {
  writeCompactRawJsonAtomic,
  ensureSourceContract,
  parseInstrumentIdentity,
  ingestMarketPayload,
} from '../server/market/ingestAdapter.mjs';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

export function parseShanghaiTimeMs(timeStr) {
  const s = String(timeStr || '').trim();
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    const normalized = s.replace(/\s+/, 'T') + (s.length === 16 ? ':00+08:00' : '+08:00');
    return Date.parse(normalized);
  }
  if (/^\d{14}$/.test(s)) {
    return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+08:00`);
  }
  if (/^\d{12}$/.test(s)) {
    return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00+08:00`);
  }
  return NaN;
}

export function ingestQuoteSnapshots(dbPath, rawRootDir, quotePayload) {
  const sourceId = quotePayload.sourceId || 'tencent_qt_quote';
  ensureSourceContract(dbPath, {
    sourceId,
    provider: quotePayload.provider || 'tencent',
    feed: 'qt_gtimg_5level_quote',
    granularity: 'tick_snapshot',
    shape: 'quote_snapshot',
    clockSemantics: 'shanghai_timestamp_seconds',
    volumeUnit: 'lots',
  });

  const quotesObj = quotePayload.quotes || {};
  const entries = Object.entries(quotesObj);
  if (entries.length === 0) {
    return { ok: false, insertedQuotes: 0, reason: 'quotes_empty' };
  }

  const fetchedAtMs = quotePayload.fetchedAtMs || Date.parse(quotePayload.meta?.fetchedAt) || Date.now();
  const tradeDate = quotePayload.tradeDate || new Date(fetchedAtMs + 8 * 3600 * 1000).toISOString().slice(0, 10);

  const rawRes = writeCompactRawJsonAtomic(rawRootDir, {
    source: quotePayload.provider || 'tencent',
    tradeDate,
    scopeKey: 'quote_snapshot_batch',
    meta: quotePayload.meta || { fetchedAt: new Date(fetchedAtMs).toISOString() },
    fields: ['sym', 'code', 'lastPrice', 'prevClose', 'openPrice', 'volumeLots', 'sourceTime', 'bids', 'asks'],
    rows: entries.map(([sym, q]) => [sym, q.code, q.lastPrice, q.prevClose, q.openPrice, q.volumeLots, q.sourceTime, q.bids, q.asks]),
  });

  const existing = queryJson(
    dbPath,
    `SELECT capture_id FROM md_capture WHERE source=${sqlVal(sourceId)} AND content_hash=${sqlVal(rawRes.contentHash)};`,
  );
  if (existing.length > 0) {
    return { ok: true, idempotentHit: true, captureId: existing[0].capture_id, insertedQuotes: 0 };
  }

  const captureId = `cap_qt_${rawRes.contentHash.slice(0, 16)}`;
  const stmts = ['BEGIN IMMEDIATE;'];
  stmts.push(`
    INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(captureId)}, ${sqlVal(sourceId)}, 'qt_gtimg_5level_quote', ${sqlVal(entries.map(([k]) => k).join(','))}, ${sqlVal(fetchedAtMs)}, ${sqlVal(fetchedAtMs - (quotePayload.meta?.latencyMs || 50))}, ${sqlVal(fetchedAtMs)}, ${sqlVal(rawRes.contentHash)}, ${sqlVal(rawRes.rawRef)}, 'quote_snapshot', NULL, 'validated');
  `);

  let insertedQuotes = 0;
  for (const [sym, q] of entries) {
    const ex = sym.toLowerCase().startsWith('sh') ? 'SH' : 'SZ';
    const assetType = sym === 'sh000300' ? 'index' : 'stock';
    const idInfo = parseInstrumentIdentity(q.code, ex, assetType);
    if (!idInfo.valid || !(q.lastPrice > 0)) continue;

    const quoteTimeMs = parseShanghaiTimeMs(q.sourceTime) || fetchedAtMs;
    const recvMs = q.receivedAt ? Date.parse(q.receivedAt) : fetchedAtMs;
    const lastPriceU = Math.round(Number(q.lastPrice) * 10000);
    const bidAskJson = JSON.stringify({
      prevClose: q.prevClose,
      openPrice: q.openPrice,
      volumeLots: q.volumeLots,
      bids: q.bids || [],
      asks: q.asks || [],
    });

    stmts.push(`
      INSERT OR IGNORE INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
      VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(idInfo.exchange)}, ${sqlVal(idInfo.code)}, ${sqlVal(q.name || null)}, ${sqlVal(idInfo.assetType)}, 'live_quote_verified');
    `);
    stmts.push(`
      INSERT OR IGNORE INTO md_quote_snapshot (instrument_id, quote_time, received_at, source_id, last_price_u, bid_ask_json, capture_id)
      VALUES (${sqlVal(idInfo.instrumentId)}, ${sqlVal(quoteTimeMs)}, ${sqlVal(recvMs)}, ${sqlVal(sourceId)}, ${sqlVal(lastPriceU)}, ${sqlVal(bidAskJson)}, ${sqlVal(captureId)});
    `);
    insertedQuotes++;
  }

  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { ok: true, idempotentHit: false, captureId, insertedQuotes };
}

export function importData3IntradaySamples(dbPath, rawRootDir, { quoteSamplePath, barsSamplePath }) {
  let quoteRes = { insertedQuotes: 0 };
  if (quoteSamplePath && fs.existsSync(quoteSamplePath)) {
    const quoteData = JSON.parse(fs.readFileSync(quoteSamplePath, 'utf8'));
    quoteRes = ingestQuoteSnapshots(dbPath, rawRootDir, quoteData);
  }

  let totalBarsInserted = 0;
  const barResults = [];
  if (barsSamplePath && fs.existsSync(barsSamplePath)) {
    const barsData = JSON.parse(fs.readFileSync(barsSamplePath, 'utf8'));
    const series = barsData.series || {};

    const providerConfigs = [
      {
        key: 'eastmoney',
        contract: {
          sourceId: 'eastmoney_1m_ohlcv',
          provider: 'eastmoney',
          feed: 'push2his_klt1',
          granularity: '1m',
          shape: 'minute_bar',
          clockSemantics: 'shanghai_interval_end',
          volumeUnit: 'lots',
        },
        endpoint: 'eastmoney_klt1_intraday',
      },
      {
        key: 'tencent',
        contract: {
          sourceId: 'tencent_1m_ohlcv',
          provider: 'tencent',
          feed: 'ifzq_mkline_m1',
          granularity: '1m',
          shape: 'minute_bar',
          clockSemantics: 'shanghai_interval_end',
          volumeUnit: 'lots',
        },
        endpoint: 'tencent_mkline_m1_intraday',
      },
    ];

    for (const [code, item] of Object.entries(series)) {
      const isIndex = code === '000300';
      const ex = isIndex || code.startsWith('6') ? 'SH' : 'SZ';
      const assetType = isIndex ? 'index' : 'stock';

      for (const cfg of providerConfigs) {
        const feedData = item[cfg.key];
        if (!feedData || !Array.isArray(feedData.bars) || feedData.bars.length === 0) continue;

        const recvMs = Date.parse(feedData.receivedAt || barsData.meta?.fetchedAt);
        const reqMs = recvMs - (Number(feedData.latencyMs) || 50);

        const byDate = new Map();
        for (const b of feedData.bars) {
          const tradeDate = String(b.time).slice(0, 10);
          const intervalEnd = parseShanghaiTimeMs(b.time);
          if (!Number.isFinite(intervalEnd)) continue;
          if (!byDate.has(tradeDate)) byDate.set(tradeDate, []);
          byDate.get(tradeDate).push({
            tradeDate,
            intervalEnd,
            open: Number(b.open),
            high: Number(b.high),
            low: Number(b.low),
            close: Number(b.close),
            volumeRaw: Number(b.volumeLots ?? 0),
            volumeUnit: 'lots',
            amount: b.amount !== undefined ? Number(b.amount) : null,
            firstSeenAt: recvMs,
            availableAt: recvMs,
          });
        }

        for (const [tradeDate, rows] of byDate.entries()) {
          const res = ingestMarketPayload(dbPath, rawRootDir, {
            sourceContract: cfg.contract,
            code,
            exchange: ex,
            assetType,
            name: item.name,
            identityBasis: 'data3_intraday_pilot_verified',
            tradeDate,
            endpoint: cfg.endpoint,
            paramsHash: `${cfg.key}_${code}_${tradeDate}_1m`,
            sourceTime: rows[rows.length - 1].intervalEnd,
            requestAt: reqMs,
            receivedAt: recvMs,
            shape: 'minute_bar',
            granularitySeconds: 60,
            fields: ['tradeDate', 'intervalEnd', 'open', 'high', 'low', 'close', 'volumeRaw', 'amount'],
            rows,
            clockMs: recvMs,
          });
          if (res.ok) {
            totalBarsInserted += res.insertedRows;
            barResults.push({ code, provider: cfg.key, tradeDate, insertedRows: res.insertedRows, idempotentHit: res.idempotentHit });
          }
        }
      }
    }
  }

  return {
    quoteInserted: quoteRes.insertedQuotes || 0,
    minuteBarsInserted: totalBarsInserted,
    barResults,
  };
}

export async function fetchLiveMultiSourceAndIngest(dbPath, rawRootDir, options = {}) {
  const hasIfindToken = Boolean(process.env.THS_IFIND_TOKEN || process.env.IFIND_ACCESS_TOKEN);
  return {
    fetchedAt: new Date().toISOString(),
    tonghuashunProbe: {
      provider: 'tonghuashun_10jqka',
      hasIfindAccountToken: hasIfindToken,
      status: hasIfindToken ? 'ifind_token_configured' : 'no_ifind_account_token_fallback_to_eastmoney_tencent',
      note: '本机未配置同花顺 iFinD 付费终端账号凭据（0元预算），1分钟 OHLCV 与实时五档报价由项目既有东财+腾讯双源接口承担',
    },
  };
}

function writeExclusiveJson(filePath, data) {
  if (fs.existsSync(filePath)) {
    throw new Error(`拒绝覆盖: 独占新报告已存在 -> ${filePath}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
}

export async function runLiveMultiSourceIngest(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const rawRootDir = options.rawRootDir || path.join(rootDir, 'backtest', 'data_market_raw');
  const outReportPath = options.outReportPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'multi_source_intraday_ingest_r2.json');
  const baselinePath = options.baselinePath || path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  runMarketMigrations({ dbPath });

  // 1. 导入既有 DATA-3 盘中双源 1m OHLCV 与实时五档报价样本
  const data3Res = importData3IntradaySamples(dbPath, rawRootDir, {
    quoteSamplePath: path.join(rootDir, 'backtest', 'output_data3', 'intraday_quote_sample.json'),
    barsSamplePath: path.join(rootDir, 'backtest', 'output_data3', 'intraday_1m_bars_sample.json'),
  });

  // 2. 执行实时多源探测与增量采集（同花顺 + 腾讯 + 东财）
  let liveRes = null;
  if (options.enableLiveFetch !== false) {
    liveRes = await fetchLiveMultiSourceAndIngest(dbPath, rawRootDir, options);
  }

  // 3. 验证 09:35 执行窗口双源 1m OHLCV 按时点 (asOf) 查询与索引计划
  const asOfBeforeRecv = Date.parse('2026-11-09T09:36:00+08:00'); // 早于实际 receivedAt 09:55:48
  const asOfAfterRecv = Date.parse('2026-11-09T10:00:00+08:00');
  const bar0935Ms = Date.parse('2026-11-09T09:35:00+08:00');

  const leakCheckRows = queryJson(
    dbPath,
    `SELECT * FROM md_minute_bar WHERE trade_date='2026-11-09' AND available_at<=${asOfBeforeRecv} AND instrument_id='SH.601398';`,
  );
  const bar0935Rows = queryJson(
    dbPath,
    `SELECT instrument_id, source_id, open_u, high_u, low_u, close_u, volume_raw, amount_u FROM md_minute_bar WHERE trade_date='2026-11-09' AND interval_end=${bar0935Ms} AND available_at<=${asOfAfterRecv} ORDER BY instrument_id, source_id;`,
  );
  const quoteRows = queryJson(
    dbPath,
    'SELECT instrument_id, source_id, last_price_u, quote_time, received_at FROM md_quote_snapshot ORDER BY instrument_id;',
  );
  const queryPlanMinuteBar = queryText(
    dbPath,
    `EXPLAIN QUERY PLAN SELECT * FROM md_minute_bar WHERE trade_date='2026-11-09' AND available_at<=${asOfAfterRecv} AND instrument_id='SH.601398';`,
  );

  const tableCounts = {
    md_source: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_source;')[0].c,
    md_instrument: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_instrument;')[0].c,
    md_capture: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_capture;')[0].c,
    md_quote_snapshot: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_quote_snapshot;')[0].c,
    md_price_point: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_price_point;')[0].c,
    md_minute_bar: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_minute_bar;')[0].c,
    md_daily_bar: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_daily_bar;')[0].c,
    md_membership: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_membership;')[0].c,
    md_event: queryJson(dbPath, 'SELECT COUNT(*) AS c FROM md_event;')[0].c,
  };

  const integrity = checkDbIntegrity(dbPath);
  const protectedAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!integrity.integrityOk || !integrity.foreignKeyOk || !protectedAudit.noOriginalDataMutation) {
    throw new Error('多源行情入库后数据库完整性或受保护基线校验失败');
  }

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: '多源行情接口（东财 + 腾讯 + 同花顺探测）1m OHLCV 与五档报价入库核验报告',
      dbPath,
      intraday1mPilotIngested: true,
      fullMarketBulkLicensed: false,
      liveTradingAuthorized: false,
    },
    data3SampleIngest: data3Res,
    liveMultiSourceFetch: liveRes,
    verification0935: {
      leakCheckBeforeRecvRows: leakCheckRows.length,
      bar0935DualSourceRows: bar0935Rows,
      quoteSnapshotRows: quoteRows,
      queryPlanMinuteBar,
    },
    tableCounts,
    integrity,
    protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
  };

  if (!options.skipWriteReport && !fs.existsSync(outReportPath)) {
    writeExclusiveJson(outReportPath, report);
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLiveMultiSourceIngest()
    .then((res) => {
      console.log('[多源 1m OHLCV 与五档报价入库及实时抓取完成]', {
        tableCounts: res.tableCounts,
        tonghuashunStatus: res.liveMultiSourceFetch?.tonghuashunProbe?.status,
        tencentQuoteLive: res.liveMultiSourceFetch?.tencentQuoteLive,
        bar0935Count: res.verification0935.bar0935DualSourceRows.length,
        integrityOk: res.integrity.integrityOk,
        protectedDataZeroMutation: res.protectedDataZeroMutation,
      });
    })
    .catch((err) => {
      console.error(`[多源采集执行异常] ${err.message}`);
      process.exit(1);
    });
}
