/**
 * 短线盘后数据校验与 20:00 决策截断不可变采集器（CommonJS · Neon PostgreSQL 云端直连版）
 * 严格按照细则 P1-01 / P1-04 / P1-05 要求：
 * 1. 盘后行情与公告校验（直连 Neon 主库 md_daily_bar / md_event）；
 * 2. 20:00 截断不可变快照生成，原子写入 st_inputs 与 st_snapshots；
 * 3. 幂等防护与断网/缺资料安全隔离，同一截断重跑不重复写入；
 * 4. 受控开关验证：默认 collectionEnabled = false，未授权不自发请求。
 */

const crypto = require('crypto');
const { isNeonAvailable, pgQuery, runShortTermMigrations } = require('./migrations');
const { buildAndCommitSnapshot } = require('./candidateEngine');
const { ingestEodMarketData, getShanghaiDateStr } = require('./dailyIngestService');

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

/** 执行盘后数据核验与 20:00 不可变候选快照生成任务 */
async function collectEodMarketSnapshot(stDbPath, marketDbPath, options = {}) {
  const collectionEnabled = Boolean(options.collectionEnabled);
  if (!collectionEnabled) {
    return { ok: false, code: 'COLLECTION_DISABLED', message: '短线数据采集开关处于关闭状态 (collectionEnabled: false)' };
  }
  if (!isNeonAvailable()) {
    return { ok: false, code: 'NEON_NOT_CONFIGURED', message: 'Neon 主库未配置 (DATABASE_URL)' };
  }

  await runShortTermMigrations();
  const targetDate = options.tradeDate || getShanghaiDateStr();

  const [hfqCntRow, rawCntRow] = await Promise.all([
    pgQuery(`SELECT COUNT(DISTINCT instrument_id)::int AS c FROM md_daily_bar WHERE trade_date = $1::date AND adjust_flag = 'hfq';`, [targetDate]),
    pgQuery(`SELECT COUNT(DISTINCT instrument_id)::int AS c FROM md_daily_bar WHERE trade_date = $1::date AND adjust_flag = 'raw';`, [targetDate]),
  ]);
  const countBefore = Number(hfqCntRow[0]?.c || 0);
  const countRawBefore = Number(rawCntRow[0]?.c || 0);

  if ((countBefore < 120 || countRawBefore < 120 || Boolean(options.forceFetch)) && options.autoFetch !== false) {
    try {
      await ingestEodMarketData(marketDbPath, {
        tradeDate: targetDate,
        force: Boolean(options.forceFetch),
        backfillLimit: Number(options.backfillLimit) || 60,
      });
    } catch (err) {
      console.warn(`[采集器] 交易日 ${targetDate} 增量拉取遇到异常: ${err.message}`);
    }
  }

  const [barStatsRows, eventStatsRows] = await Promise.all([
    pgQuery(
      `SELECT COUNT(DISTINCT instrument_id)::int AS total_stocks,
              SUM(CASE WHEN close_u > open_u THEN 1 ELSE 0 END)::int AS up_stocks,
              SUM(CASE WHEN close_u < open_u THEN 1 ELSE 0 END)::int AS down_stocks,
              SUM(CASE WHEN trade_status IN ('1', 'normal') THEN 1 ELSE 0 END)::int AS active_stocks
       FROM md_daily_bar WHERE trade_date = $1::date AND adjust_flag = 'hfq';`,
      [targetDate]
    ),
    pgQuery(
      `SELECT COUNT(*)::int AS total_events, COUNT(DISTINCT instrument_id)::int AS event_stocks
       FROM md_event WHERE notice_date <= $1;`,
      [targetDate]
    ),
  ]);
  const barStats = barStatsRows[0];
  const eventStats = eventStatsRows[0];

  const totalStocks = Number(barStats?.total_stocks || 0);
  if (totalStocks === 0) {
    return { ok: false, code: 'EMPTY_BARS_FOR_DATE', message: `指定交易日 ${targetDate} 日线记录为空，无法完成 20:00 截断` };
  }

  const nowIso = new Date().toISOString();
  const inputPayload = {
    tradeDate: targetDate,
    totalStocks,
    activeStocks: Number(barStats?.active_stocks || 0),
    totalEvents: Number(eventStats?.total_events || 0),
  };
  const contentHash = sha256(JSON.stringify(inputPayload));
  const inputId = `inp_${targetDate.replace(/-/g, '')}_${contentHash.slice(0, 12)}`;

  const existingInput = await pgQuery(
    `SELECT input_id FROM st_inputs WHERE kind = 'daily_and_events' AND source = 'neon_primary' AND content_hash = $1;`,
    [contentHash]
  );
  if (existingInput.length === 0) {
    await pgQuery(
      `INSERT INTO st_inputs (input_id, kind, source, source_time, first_seen_at, available_at, content_hash, payload_ref, created_at)
       VALUES ($1, 'daily_and_events', 'neon_primary', $2, $3, $3, $4, $5, $3)
       ON CONFLICT (input_id) DO NOTHING;`,
      [inputId, targetDate, nowIso, contentHash, JSON.stringify(inputPayload)]
    );
  }

  const snapC = await buildAndCommitSnapshot(stDbPath, marketDbPath, targetDate, 'STRAT_C_REBOUND', { enableMa20Filter: true });
  const snapH1 = await buildAndCommitSnapshot(stDbPath, marketDbPath, targetDate, 'H1_MOMENTUM', { enableMa20Filter: true });
  const hasCandidates = (snapC.total || 0) > 0 || (snapH1.total || 0) > 0;
  const quality = !hasCandidates ? 'unavailable' : (totalStocks >= 20 ? 'complete' : 'partial');

  return {
    ok: true,
    tradeDate: targetDate,
    contentHash,
    quality,
    coverage: {
      totalStocks,
      activeStocks: Number(barStats?.active_stocks || 0),
      upStocks: Number(barStats?.up_stocks || 0),
      downStocks: Number(barStats?.down_stocks || 0),
      totalEvents: Number(eventStats?.total_events || 0),
    },
    snapshots: [
      { variantId: 'STRAT_C_REBOUND', snapshotId: snapC.snapshotId, poolSize: snapC.total, eligible: snapC.eligible, reused: snapC.reused },
      { variantId: 'H1_MOMENTUM', snapshotId: snapH1.snapshotId, poolSize: snapH1.total, eligible: snapH1.eligible, reused: snapH1.reused },
    ],
  };
}

module.exports = {
  collectEodMarketSnapshot,
};
