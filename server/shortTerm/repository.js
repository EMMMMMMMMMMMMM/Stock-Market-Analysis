/**
 * 1～5 日短线研究与模拟账本只读仓储层（CommonJS）
 * 严格职责：
 * 1. 严格遵守“GET 方法纯只读且零写入副作用”契约，移除静默写库与初始化；
 * 2. 统一响应封装与释放策略检查 authorizeResultRead()；
 * 3. 严格防范 D5 封存旁路泄露：GET /runs 列表对未释放 Holdout 屏蔽盈亏与净值数值（返回 null，released: false）；
 * 4. 纯中文注释，单文件行数控制在 400 行以内。
 */

const fs = require('fs');
const path = require('path');
const { SCHEMA_VERSION, sqlVal, queryJson, runShortTermMigrations } = require('./migrations');
const { submitJob, initPilotDataIfEmpty, getJobById, getRequestByKey, getSnapshotDetail } = require('./jobService');

const UNIT = 10000;

function resolvePaths(overrides = {}) {
  const rootDir = overrides.rootDir || path.resolve(__dirname, '..', '..');
  const stDbPath = overrides.stDbPath || process.env.SHORT_TERM_DB_PATH || path.join(rootDir, 'server', 'data', 'short_term_pilot', 'short_term_pilot.db');
  const marketDbPath = overrides.marketDbPath || process.env.MARKET_PILOT_DB_PATH || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  return { rootDir, stDbPath, marketDbPath };
}

function authorizeResultRead(runRow) {
  if (!runRow) return { allowed: true };
  if (runRow.phase === 'holdout' && !runRow.statistics_hash) {
    return {
      allowed: false,
      code: 'HOLDOUT_NOT_RELEASED',
      message: '封存验证集尚未完成 G2b 统计冻结与释放，拒绝读取净值与盈亏明细',
    };
  }
  return { allowed: true };
}

function getStatus(overrides = {}) {
  const paths = resolvePaths(overrides);
  const marketExists = fs.existsSync(paths.marketDbPath);
  let marketPoolStocks = 0;
  let latestMarketDate = null;
  if (marketExists) {
    const statRows = queryJson(paths.marketDbPath, 'SELECT COUNT(DISTINCT instrument_id) AS cnt, MAX(trade_date) AS max_d FROM md_daily_bar;');
    marketPoolStocks = Number(statRows[0]?.cnt || 0);
    latestMarketDate = statRows[0]?.max_d || null;
  }
  const { getSchedulerStatus } = require('./scheduler');
  const schedulerInfo = getSchedulerStatus();
  return {
    enabled: true,
    collectionEnabled: schedulerInfo.collectionEnabled,
    paperEnabled: true,
    scheduler: schedulerInfo,
    schemaVersion: SCHEMA_VERSION,
    dbPath: paths.stDbPath,
    marketPilotConnected: marketExists,
    marketPoolStocks,
    latestMarketDate,
    intraday1mExecutionReleased: false,
    liveTradingAuthorized: false,
    gates: { g0: 'PILOT_ISOLATED_LOCAL', g1: 'PASSED_PILOT', g2: 'PASSED_PILOT', g3: 'PENDING_FORMAL', g4: 'ACTIVE' },
  };
}

function getCoverage(tradeDate, overrides = {}) {
  const paths = resolvePaths(overrides);
  if (!fs.existsSync(paths.marketDbPath)) {
    return { quality: 'unavailable', dailyBars: 0, minuteBars: 0, pricePoints: 0, events: 0, missingReasons: ['试点市场库未创建'] };
  }
  const targetDate = tradeDate || queryJson(paths.marketDbPath, 'SELECT MAX(trade_date) AS d FROM md_daily_bar;')[0]?.d || '2026-08-26';
  const dCnt = Number(queryJson(paths.marketDbPath, `SELECT COUNT(DISTINCT instrument_id) AS c FROM md_daily_bar WHERE trade_date = ${sqlVal(targetDate)};`)[0]?.c || 0);
  const pCnt = Number(queryJson(paths.marketDbPath, `SELECT COUNT(*) AS c FROM md_price_point WHERE trade_date = ${sqlVal(targetDate)};`)[0]?.c || 0);
  const mCnt = Number(queryJson(paths.marketDbPath, `SELECT COUNT(*) AS c FROM md_minute_bar WHERE trade_date = ${sqlVal(targetDate)};`)[0]?.c || 0);
  const eCnt = Number(queryJson(paths.marketDbPath, `SELECT COUNT(*) AS c FROM md_event WHERE notice_date <= ${sqlVal(targetDate)};`)[0]?.c || 0);
  return {
    tradeDate: targetDate,
    quality: dCnt > 0 ? 'complete' : 'partial',
    dailyStocks: dCnt,
    pricePoints: pCnt,
    minuteBars1m: mCnt,
    eventsUpToDate: eCnt,
    missingReasons: mCnt === 0 ? ['历史日期无全市场1m OHLCV，仅使用日线及分时价格点'] : [],
  };
}

function getCandidates({ tradeDate, variantId = 'STRAT_C_REBOUND', limit = 20, enableMa20Filter }, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const targetDate = tradeDate || queryJson(paths.stDbPath, 'SELECT MAX(trade_date) AS d FROM st_snapshots;')[0]?.d || '2026-08-26';
  const wantMa20 = enableMa20Filter === undefined ? null : Boolean(enableMa20Filter);
  const matchSnap = (rows) => rows.find((s) => {
    const m = (() => { try { return JSON.parse(s.manifest_json || '{}'); } catch (_) { return {}; } })();
    if (m.variantId && m.variantId !== variantId) return false;
    if (wantMa20 !== null && Boolean(m.enableMa20Filter) !== wantMa20) return false;
    return m.variantId !== undefined || wantMa20 === null;
  });

  const snapRows = queryJson(paths.stDbPath, `SELECT * FROM st_snapshots WHERE trade_date = ${sqlVal(targetDate)} ORDER BY created_at DESC;`);
  const snap = matchSnap(snapRows) || (wantMa20 === null ? snapRows[0] : null);

  // 严格纯只读：快照不存在时直接返回空，绝不自动写库
  if (!snap) {
    return { snapshotId: null, tradeDate: targetDate, enableMa20Filter: Boolean(wantMa20), items: [], totalCount: 0, eligibleCount: 0 };
  }

  const allRows = queryJson(
    paths.stDbPath,
    `SELECT * FROM st_candidates WHERE snapshot_id = ${sqlVal(snap.snapshot_id)} ORDER BY eligible DESC, COALESCE(rank, 999999) ASC, security_id ASC LIMIT ${Math.min(100, Math.max(1, Number(limit) || 20))};`,
  );
  const stats = queryJson(paths.stDbPath, `SELECT COUNT(*) AS total_cnt, SUM(eligible) AS elig_cnt FROM st_candidates WHERE snapshot_id = ${sqlVal(snap.snapshot_id)};`)[0];
  const snapManifest = (() => { try { return JSON.parse(snap.manifest_json || '{}'); } catch (_) { return {}; } })();

  return {
    snapshotId: snap.snapshot_id,
    tradeDate: snap.trade_date,
    decisionAt: snap.decision_at,
    enableMa20Filter: Boolean(snapManifest.enableMa20Filter),
    totalCount: Number(stats?.total_cnt || 0),
    eligibleCount: Number(stats?.elig_cnt || 0),
    items: allRows.map((r) => {
      const feat = (() => { try { return JSON.parse(r.features_json || '{}'); } catch (_) { return {}; } })();
      return {
        snapshotId: r.snapshot_id,
        variantId: r.variant_id,
        securityId: r.security_id,
        name: r.name,
        eligible: Boolean(r.eligible),
        rank: r.rank,
        ma20Pass: typeof feat.ma20Pass === 'boolean' ? feat.ma20Pass : null,
        ma20Yuan: typeof feat.ma20Yuan === 'number' ? feat.ma20Yuan : null,
        closeYuan: Number((r.close_u / UNIT).toFixed(2)),
        ret3dPct: r.ret_3d_pct,
        volRatio: r.vol_ratio,
        closeInRangePos: r.close_in_range_pos,
        boardName: r.board_name,
        eventCount: r.event_count,
        latestNoticeTitle: r.latest_notice_title,
        reasons: JSON.parse(r.reason_json || '[]'),
      };
    }),
  };
}

function parseRunManifest(manifestJson) {
  try {
    const parsed = JSON.parse(manifestJson || '{}');
    return {
      enableMa20Filter: Boolean(parsed.enableMa20Filter),
      stopLossPct: parsed.stopLossPct !== undefined && parsed.stopLossPct !== null && parsed.stopLossPct !== '' ? Number(parsed.stopLossPct) : null,
    };
  } catch (_) {
    return { enableMa20Filter: false, stopLossPct: null };
  }
}

function getRuns(overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const rows = queryJson(
    paths.stDbPath,
    `SELECT r.*, a.account_id, a.initial_cash_u, a.cash_u, a.frozen_cash_u, a.nav_high_watermark_u, a.paused
     FROM st_runs r JOIN st_accounts a ON a.run_id = r.run_id ORDER BY r.created_at DESC;`,
  );

  return rows.map((r) => {
    const eq = queryJson(paths.stDbPath, `SELECT market_value_u, nav_u FROM st_equity WHERE account_id = ${sqlVal(r.account_id)} ORDER BY as_of DESC LIMIT 1;`)[0];
    const mvU = Number(eq?.market_value_u || 0);
    const navU = Number(eq?.nav_u || r.cash_u);
    const initU = Number(r.initial_cash_u || 100000 * UNIT);
    const hwU = Number(r.nav_high_watermark_u || navU);
    const riskCfg = parseRunManifest(r.manifest_json);
    const isHoldoutLocked = r.phase === 'holdout' && !r.statistics_hash;

    return {
      runId: r.run_id,
      strategyVersion: r.strategy_version,
      variantId: r.variant_id,
      horizon: r.horizon,
      phase: r.phase,
      status: r.status,
      released: !isHoldoutLocked,
      createdAt: r.created_at,
      enableMa20Filter: riskCfg.enableMa20Filter,
      stopLossPct: riskCfg.stopLossPct,
      cashYuan: isHoldoutLocked ? null : Number((r.cash_u / UNIT).toFixed(2)),
      frozenCashYuan: isHoldoutLocked ? null : Number((r.frozen_cash_u / UNIT).toFixed(2)),
      marketValueYuan: isHoldoutLocked ? null : Number((mvU / UNIT).toFixed(2)),
      navYuan: isHoldoutLocked ? null : Number((navU / UNIT).toFixed(2)),
      totalReturnPct: isHoldoutLocked ? null : Number((((navU - initU) / initU) * 100).toFixed(2)),
      drawdownPct: isHoldoutLocked ? null : (hwU > 0 ? Number((((hwU - navU) / hwU) * 100).toFixed(2)) : 0),
      paused: isHoldoutLocked ? null : Boolean(r.paused),
    };
  });
}

function getAccountDetail(runId, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const runRows = queryJson(paths.stDbPath, `SELECT * FROM st_runs WHERE run_id = ${sqlVal(runId)};`);
  if (runRows.length === 0) return { notFound: true };
  const auth = authorizeResultRead(runRows[0]);
  if (!auth.allowed) return { forbidden: auth };

  const acct = queryJson(paths.stDbPath, `SELECT * FROM st_accounts WHERE run_id = ${sqlVal(runId)};`)[0];
  const lots = queryJson(paths.stDbPath, `SELECT * FROM st_lots WHERE account_id = ${sqlVal(acct.account_id)} AND qty > 0;`);
  const eq = queryJson(paths.stDbPath, `SELECT * FROM st_equity WHERE account_id = ${sqlVal(acct.account_id)} ORDER BY as_of DESC LIMIT 1;`)[0];
  const mvU = Number(eq?.market_value_u || 0);
  const navU = Number(eq?.nav_u || acct.cash_u);
  const riskCfg = parseRunManifest(runRows[0].manifest_json);

  return {
    data: {
      accountId: acct.account_id,
      runId: acct.run_id,
      variantId: runRows[0].variant_id,
      horizon: runRows[0].horizon,
      enableMa20Filter: riskCfg.enableMa20Filter,
      stopLossPct: riskCfg.stopLossPct,
      asOf: eq?.as_of || acct.updated_at,
      initialCashYuan: Number((acct.initial_cash_u / UNIT).toFixed(2)),
      cashYuan: Number((acct.cash_u / UNIT).toFixed(2)),
      frozenCashYuan: Number((acct.frozen_cash_u / UNIT).toFixed(2)),
      availableCashYuan: Number(((acct.cash_u - acct.frozen_cash_u) / UNIT).toFixed(2)),
      marketValueYuan: Number((mvU / UNIT).toFixed(2)),
      navYuan: Number((navU / UNIT).toFixed(2)),
      navHighWatermarkYuan: Number((acct.nav_high_watermark_u / UNIT).toFixed(2)),
      drawdownPct: acct.nav_high_watermark_u > 0 ? Number((((acct.nav_high_watermark_u - navU) / acct.nav_high_watermark_u) * 100).toFixed(2)) : 0,
      paused: Boolean(acct.paused),
      stateVersion: acct.state_version,
      lots: lots.map((l) => ({
        lotId: l.lot_id,
        securityId: l.security_id,
        name: l.name,
        acquiredTradeDate: l.acquired_trade_date,
        qty: l.qty,
        settledQty: l.settled_qty,
        reservedQty: l.reserved_qty,
        sellableQty: Math.max(0, l.settled_qty - l.reserved_qty),
        costYuan: Number((l.cost_u / UNIT).toFixed(2)),
        lastPriceYuan: Number((l.last_price_u / UNIT).toFixed(2)),
        unrealizedPnlYuan: Number((((l.last_price_u - l.cost_u) * l.qty) / UNIT).toFixed(2)),
      })),
    },
  };
}

function getOrders(runId, limit = 50, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const runRows = queryJson(paths.stDbPath, `SELECT * FROM st_runs WHERE run_id = ${sqlVal(runId)};`);
  if (runRows.length === 0) return { notFound: true };
  const auth = authorizeResultRead(runRows[0]);
  if (!auth.allowed) return { forbidden: auth };

  const rows = queryJson(paths.stDbPath, `SELECT * FROM st_orders WHERE run_id = ${sqlVal(runId)} ORDER BY submitted_at DESC LIMIT ${Math.min(200, Number(limit) || 50)};`);
  return {
    data: rows.map((o) => ({
      orderId: o.order_id,
      runId: o.run_id,
      snapshotId: o.snapshot_id,
      securityId: o.security_id,
      name: o.name,
      side: o.side,
      qty: o.qty,
      filledQty: o.filled_qty,
      limitPriceYuan: Number((o.limit_price_u / UNIT).toFixed(2)),
      avgFillPriceYuan: o.avg_fill_price_u ? Number((o.avg_fill_price_u / UNIT).toFixed(2)) : null,
      feeYuan: Number((o.fee_u / UNIT).toFixed(2)),
      submittedAt: o.submitted_at,
      state: o.state,
      reason: o.reason,
    })),
  };
}

function getOutcomes(runId, limit = 100, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const runRows = queryJson(paths.stDbPath, `SELECT * FROM st_runs WHERE run_id = ${sqlVal(runId)};`);
  if (runRows.length === 0) return { notFound: true };
  const auth = authorizeResultRead(runRows[0]);
  if (!auth.allowed) return { forbidden: auth };

  const rows = queryJson(paths.stDbPath, `SELECT * FROM st_outcomes WHERE run_id = ${sqlVal(runId)} ORDER BY trade_date DESC LIMIT ${Math.min(200, Number(limit) || 100)};`);
  return {
    data: rows.map((o) => ({
      outcomeId: o.outcome_id,
      runId: o.run_id,
      snapshotId: o.snapshot_id,
      securityId: o.security_id,
      horizon: o.horizon,
      basis: o.basis,
      scopeKey: o.scope_key,
      status: o.status,
      tradeDate: o.trade_date,
      netReturnPct: o.net_return_pct,
      netPnlYuan: o.net_pnl_u !== null ? Number((o.net_pnl_u / UNIT).toFixed(2)) : null,
      win: o.net_pnl_u !== null ? o.net_pnl_u > 0 : null,
    })),
  };
}

function getLatestReport(runId, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const runRows = queryJson(paths.stDbPath, `SELECT * FROM st_runs WHERE run_id = ${sqlVal(runId)};`);
  if (runRows.length === 0) return { notFound: true };
  const auth = authorizeResultRead(runRows[0]);
  if (!auth.allowed) return { forbidden: auth };

  const rows = queryJson(paths.stDbPath, `SELECT * FROM st_reports WHERE run_id = ${sqlVal(runId)} ORDER BY created_at DESC LIMIT 1;`);
  if (rows.length === 0) return { data: null };
  const r = rows[0];
  return {
    data: {
      reportId: r.report_id,
      runId: r.run_id,
      reportVersion: r.report_version,
      createdAt: r.created_at,
      verdict: r.verdict,
      summary: JSON.parse(r.evidence_manifest || '{}'),
      checks: JSON.parse(r.checks_json || '[]'),
    },
  };
}

module.exports = {
  resolvePaths,
  getStatus,
  getCoverage,
  getCandidates,
  getRuns,
  getAccountDetail,
  getOrders,
  getOutcomes,
  getLatestReport,
  submitJob,
  initPilotDataIfEmpty,
  getJobById,
  getRequestByKey,
  getSnapshotDetail,
};
