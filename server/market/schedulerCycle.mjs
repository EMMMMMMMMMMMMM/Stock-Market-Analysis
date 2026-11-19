/**
 * 隔离市场库（P2-02）独立开关调度周期判定与日覆盖/滞后/告警报告模块
 * 严格与 server/engine.mjs 15:10 旧调度及 B/S 扫描解耦，默认关闭，不回写生产引擎文件
 */

import { queryJson, sqlVal } from './sqliteRunner.mjs';

export function isMarketPilotSchedulerEnabled(env = process.env) {
  return String(env.MARKET_PILOT_SCHEDULER_ENABLED || 'false').toLowerCase() === 'true';
}

/**
 * 根据交易日历与东八区时间判定当前市场作业阶段
 */
export function evaluateMarketSessionPhase(dbPath, tradeDate, shanghaiHHMM, sourceHealthy = true) {
  const sessionRows = queryJson(
    dbPath,
    `SELECT status, holiday_name FROM md_trading_session WHERE market='CN_A' AND trade_date=${sqlVal(tradeDate)};`,
  );
  const session = sessionRows[0];
  if (!session) {
    return { phase: 'unknown_calendar_missing', shouldCollect: false, alert: 'missing_trading_calendar_entry' };
  }
  if (session.status === 'closed') {
    return { phase: 'holiday_closed', shouldCollect: false, holidayName: session.holiday_name, alert: null };
  }
  if (!sourceHealthy) {
    return { phase: 'source_disconnected', shouldCollect: false, alert: 'source_disconnect_no_synthetic_first_seen' };
  }

  if (shanghaiHHMM < '09:30') return { phase: 'pre_open', shouldCollect: false, alert: null };
  if (shanghaiHHMM >= '09:30' && shanghaiHHMM <= '11:30') return { phase: 'intraday_morning', shouldCollect: true, alert: null };
  if (shanghaiHHMM > '11:30' && shanghaiHHMM < '13:00') return { phase: 'lunch_break', shouldCollect: false, alert: null };
  if (shanghaiHHMM >= '13:00' && shanghaiHHMM <= '15:00') return { phase: 'intraday_afternoon', shouldCollect: true, alert: null };
  if (shanghaiHHMM > '15:00' && shanghaiHHMM <= '15:25') return { phase: 'post_close_reconcile', shouldCollect: false, alert: null };
  return { phase: 'night_batch', shouldCollect: false, alert: null };
}

/**
 * 生成指定交易日覆盖、滞后与告警诊断报告（绝不把漏扫伪装为准时）
 */
export function buildDailyCoverageAlertReport(dbPath, { tradeDate, expectedInstrumentCount = 25, maxAllowedLagMs = 120000 }) {
  const pointStats = queryJson(dbPath, `
    SELECT source_id,
           COUNT(DISTINCT instrument_id) AS covered_stocks,
           COUNT(*) AS total_points,
           MIN(first_seen_at) AS min_first_seen_at,
           MAX(available_at) AS max_available_at,
           MAX(available_at - interval_end) AS max_lag_ms
    FROM md_price_point
    WHERE trade_date = ${sqlVal(tradeDate)}
    GROUP BY source_id;
  `);

  const missedJobs = queryJson(dbPath, `
    SELECT job_key, scope, source, state, error
    FROM md_ingest_job
    WHERE state IN ('failed', 'missed');
  `);

  const alerts = [];
  if (pointStats.length === 0) {
    alerts.push({ level: 'warn', code: 'NO_DATA_FOR_TRADE_DATE', detail: `交易日 ${tradeDate} 无价格点落库` });
  }
  for (const row of pointStats) {
    if (Number(row.covered_stocks) < expectedInstrumentCount) {
      alerts.push({
        level: 'warn',
        code: 'PARTIAL_UNIVERSE_COVERAGE',
        sourceId: row.source_id,
        detail: `${row.source_id} 仅覆盖 ${row.covered_stocks}/${expectedInstrumentCount} 只标的`,
      });
    }
    if (Number(row.max_lag_ms) > maxAllowedLagMs) {
      alerts.push({
        level: 'warn',
        code: 'INGEST_LAG_EXCEEDED',
        sourceId: row.source_id,
        maxLagMs: Number(row.max_lag_ms),
      });
    }
  }
  for (const j of missedJobs) {
    alerts.push({ level: 'error', code: 'JOB_FAILED_OR_MISSED', jobKey: j.job_key, scope: j.scope, error: j.error });
  }

  return {
    tradeDate,
    expectedInstrumentCount,
    pointStats,
    missedJobsCount: missedJobs.length,
    alerts,
  };
}
