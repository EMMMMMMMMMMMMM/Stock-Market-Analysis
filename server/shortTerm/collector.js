/**
 * 短线盘后数据校验与 20:00 决策截断不可变采集器（CommonJS）
 * 严格按照细则 P1-01 / P1-04 / P1-05 要求：
 * 1. 盘后行情与公告校验（有效股票覆盖、缺失识别、交易状态归一）；
 * 2. 20:00 截断不可变快照生成，原子写入 st_inputs 与 st_snapshots；
 * 3. 幂等防护与断网/缺资料安全隔离，同一截断重跑不重复写入；
 * 4. 受控开关验证：默认 collectionEnabled = false，未授权不自发请求。
 */

const fs = require('fs');
const crypto = require('crypto');
const { sqlVal, execSql, queryJson, runShortTermMigrations } = require('./migrations');
const { buildAndCommitSnapshot } = require('./candidateEngine');
const { ingestEodMarketData, getShanghaiDateStr } = require('./dailyIngestService');

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

/**
 * 执行盘后数据核验与 20:00 不可变候选快照生成任务（支持按需自动增量拉取当天最新日线与公告）
 */
async function collectEodMarketSnapshot(stDbPath, marketDbPath, options = {}) {
  const collectionEnabled = Boolean(options.collectionEnabled);
  if (!collectionEnabled) {
    return {
      ok: false,
      code: 'COLLECTION_DISABLED',
      message: '短线数据采集开关处于关闭状态 (collectionEnabled: false)',
    };
  }

  if (!fs.existsSync(marketDbPath)) {
    return {
      ok: false,
      code: 'MARKET_DB_NOT_FOUND',
      message: `隔离市场库不存在: ${marketDbPath}`,
    };
  }

  runShortTermMigrations(stDbPath);

  const targetDate = options.tradeDate || getShanghaiDateStr();

  // 1. 检查当天后复权(hfq)与不复权(raw)双轨日线记录，任一不足则自动触发增量拉取与断层回补
  const countBefore = queryJson(
    marketDbPath,
    `SELECT COUNT(DISTINCT instrument_id) AS c FROM md_daily_bar WHERE trade_date = ${sqlVal(targetDate)} AND adjust_flag = 'hfq';`,
  )[0]?.c || 0;
  const countRawBefore = queryJson(
    marketDbPath,
    `SELECT COUNT(DISTINCT instrument_id) AS c FROM md_daily_bar WHERE trade_date = ${sqlVal(targetDate)} AND adjust_flag = 'raw';`,
  )[0]?.c || 0;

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

  // 2. 盘后日线与公告健康核验（以 hfq 轨为准避免双轨重复累加）
  const barStats = queryJson(
    marketDbPath,
    `SELECT COUNT(DISTINCT instrument_id) AS total_stocks,
            SUM(CASE WHEN close_u > open_u THEN 1 ELSE 0 END) AS up_stocks,
            SUM(CASE WHEN close_u < open_u THEN 1 ELSE 0 END) AS down_stocks,
            SUM(CASE WHEN trade_status = '1' THEN 1 ELSE 0 END) AS active_stocks
     FROM md_daily_bar WHERE trade_date = ${sqlVal(targetDate)} AND adjust_flag = 'hfq';`,
  )[0];

  const eventStats = queryJson(
    marketDbPath,
    `SELECT COUNT(*) AS total_events, COUNT(DISTINCT instrument_id) AS event_stocks
     FROM md_event WHERE notice_date <= ${sqlVal(targetDate)};`,
  )[0];

  const totalStocks = Number(barStats?.total_stocks || 0);
  if (totalStocks === 0) {
    return {
      ok: false,
      code: 'EMPTY_BARS_FOR_DATE',
      message: `指定交易日 ${targetDate} 日线记录为空，无法完成 20:00 截断`,
    };
  }

  // 3. 幂等登记 st_inputs 原始凭据
  const nowIso = new Date().toISOString();
  const inputPayload = {
    tradeDate: targetDate,
    totalStocks,
    activeStocks: Number(barStats?.active_stocks || 0),
    totalEvents: Number(eventStats?.total_events || 0),
  };
  const contentHash = sha256(JSON.stringify(inputPayload));
  const inputId = `inp_${targetDate.replace(/-/g, '')}_${contentHash.slice(0, 12)}`;

  const existingInput = queryJson(
    stDbPath,
    `SELECT input_id FROM st_inputs WHERE kind = 'daily_and_events' AND source = 'market_local_pilot' AND content_hash = ${sqlVal(contentHash)};`,
  );

  if (existingInput.length === 0) {
    const inputStmts = ['BEGIN IMMEDIATE;'];
    inputStmts.push(`
      INSERT OR IGNORE INTO st_inputs (input_id, kind, source, source_time, first_seen_at, available_at, content_hash, payload_ref, created_at)
      VALUES (${sqlVal(inputId)}, 'daily_and_events', 'market_local_pilot', ${sqlVal(targetDate)}, ${sqlVal(nowIso)}, ${sqlVal(nowIso)}, ${sqlVal(contentHash)}, ${sqlVal(JSON.stringify(inputPayload))}, ${sqlVal(nowIso)});
    `);
    inputStmts.push('COMMIT;');
    execSql(stDbPath, inputStmts.join('\n'));
  }

  // 4. 20:00 截断生成并落盘候选快照 (包含策略 C 与 H1 变体)
  const snapC = buildAndCommitSnapshot(stDbPath, marketDbPath, targetDate, 'STRAT_C_REBOUND', { enableMa20Filter: true });
  const snapH1 = buildAndCommitSnapshot(stDbPath, marketDbPath, targetDate, 'H1_MOMENTUM', { enableMa20Filter: true });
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
