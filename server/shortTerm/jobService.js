/**
 * 短线任务调度与异步请求服务（CommonJS）
 * 严格按照细则 §三、§四设计：
 * 1. 处理 POST /api/short-term/jobs 研究模拟与快照任务提交与幂等防护；
 * 2. 处理 GET /requests/:requestKey 提交应答恢复与查询；
 * 3. 处理 GET /jobs/:jobId 任务执行状态与结果查询；
 * 4. 处理 GET /snapshots/:snapshotId 冻结候选快照与证据清单查询；
 * 5. 纯中文注释，单文件行数严格控制在 400 行以内。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sqlVal, execSql, queryJson, runShortTermMigrations } = require('./migrations');
const { buildAndCommitSnapshot, runPaperSimulation } = require('./paperEngine');

const UNIT = 10000;

function resolvePaths(overrides = {}) {
  const rootDir = overrides.rootDir || path.resolve(__dirname, '..', '..');
  const stDbPath = overrides.stDbPath || process.env.SHORT_TERM_DB_PATH || path.join(rootDir, 'server', 'data', 'short_term_pilot', 'short_term_pilot.db');
  const marketDbPath = overrides.marketDbPath || process.env.MARKET_PILOT_DB_PATH || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  return { rootDir, stDbPath, marketDbPath };
}

/**
 * 显式初始化隔离试点库基准演示数据（仅由脚本或显式命令触发，严禁在 GET 接口中静默写库）
 */
function initPilotDataIfEmpty(overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  if (!fs.existsSync(paths.marketDbPath)) return { initialized: false, reason: 'market_db_not_found' };

  const existingRuns = queryJson(paths.stDbPath, 'SELECT COUNT(*) AS cnt FROM st_runs;');
  const latestDateRow = queryJson(paths.marketDbPath, 'SELECT MAX(trade_date) AS max_d FROM md_daily_bar;');
  const latestDate = latestDateRow[0]?.max_d || '2026-08-26';

  const existingSnaps = queryJson(paths.stDbPath, 'SELECT COUNT(*) AS cnt FROM st_snapshots;');
  if (Number(existingSnaps[0]?.cnt || 0) === 0) {
    buildAndCommitSnapshot(paths.stDbPath, paths.marketDbPath, '2026-08-26', 'STRAT_C_REBOUND');
    buildAndCommitSnapshot(paths.stDbPath, paths.marketDbPath, latestDate, 'STRAT_C_REBOUND');
  }

  if (Number(existingRuns[0]?.cnt || 0) === 0) {
    runPaperSimulation(paths.stDbPath, paths.marketDbPath, { variantId: 'STRAT_C_REBOUND', horizon: 5, phase: 'development' });
    runPaperSimulation(paths.stDbPath, paths.marketDbPath, { variantId: 'STRAT_C_REBOUND', horizon: 3, phase: 'development' });
  }

  return { initialized: true };
}

/**
 * 提交短线研究/冻结/模拟作业
 */
function submitJob(body, idempotencyKey, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex');

  if (idempotencyKey) {
    const existing = queryJson(paths.stDbPath, `SELECT * FROM st_requests WHERE request_key = ${sqlVal(idempotencyKey)};`);
    if (existing.length > 0) {
      if (existing[0].payload_hash !== payloadHash) {
        return { conflict: true, message: 'Idempotency-Key 复用但请求体哈希不一致' };
      }
      return { reused: true, jobId: existing[0].job_id, result: JSON.parse(existing[0].result_ref || '{}') };
    }
  }

  const action = body?.action || 'paper';
  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  let result = {};
  const enableMa20Filter = Boolean(body?.enableMa20Filter);
  const stopLossPct =
    body?.stopLossPct !== undefined && body?.stopLossPct !== null && body?.stopLossPct !== ''
      ? Number(body.stopLossPct)
      : null;

  if (action === 'freeze') {
    result = buildAndCommitSnapshot(paths.stDbPath, paths.marketDbPath, body?.tradeDate || '2026-08-26', body?.variantId || 'STRAT_C_REBOUND', { enableMa20Filter });
  } else {
    result = runPaperSimulation(paths.stDbPath, paths.marketDbPath, {
      variantId: body?.variantId || 'STRAT_C_REBOUND',
      horizon: body?.horizon || 5,
      phase: body?.phase || 'development',
      enableMa20Filter,
      stopLossPct,
    });
  }

  if (idempotencyKey) {
    execSql(paths.stDbPath, `INSERT INTO st_requests (request_key, action, payload_hash, job_id, result_ref, created_at) VALUES (${sqlVal(idempotencyKey)}, ${sqlVal(action)}, ${sqlVal(payloadHash)}, ${sqlVal(jobId)}, ${sqlVal(JSON.stringify(result))}, ${sqlVal(new Date().toISOString())});`);
  }
  return { reused: false, jobId, result };
}

/**
 * 按 requestKey 查询已提交请求的恢复状态
 */
function getRequestByKey(requestKey, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const rows = queryJson(paths.stDbPath, `SELECT * FROM st_requests WHERE request_key = ${sqlVal(requestKey)};`);
  if (rows.length === 0) return { notFound: true };
  const r = rows[0];
  return {
    data: {
      requestKey: r.request_key,
      action: r.action,
      payloadHash: r.payload_hash,
      jobId: r.job_id,
      result: JSON.parse(r.result_ref || '{}'),
      createdAt: r.created_at,
    },
  };
}

/**
 * 按 jobId 查询任务状态
 */
function getJobById(jobId, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  // 先查 st_jobs 表
  const jobRows = queryJson(paths.stDbPath, `SELECT * FROM st_jobs WHERE job_id = ${sqlVal(jobId)};`);
  if (jobRows.length > 0) {
    const j = jobRows[0];
    return {
      data: {
        jobId: j.job_id,
        jobKey: j.job_key,
        state: j.state,
        attempt: j.attempt,
        fence: j.fence,
        error: j.error,
        result: JSON.parse(j.result_ref || '{}'),
        createdAt: j.created_at,
        updatedAt: j.updated_at,
      },
    };
  }

  // 兜底查 st_requests
  const reqRows = queryJson(paths.stDbPath, `SELECT * FROM st_requests WHERE job_id = ${sqlVal(jobId)};`);
  if (reqRows.length > 0) {
    const r = reqRows[0];
    return {
      data: {
        jobId: r.job_id,
        action: r.action,
        state: 'succeeded',
        result: JSON.parse(r.result_ref || '{}'),
        createdAt: r.created_at,
      },
    };
  }

  return { notFound: true };
}

/**
 * 查询指定快照快照元信息与候选标的清单
 */
function getSnapshotDetail(snapshotId, overrides = {}) {
  const paths = resolvePaths(overrides);
  runShortTermMigrations(paths.stDbPath);
  const snapRows = queryJson(paths.stDbPath, `SELECT * FROM st_snapshots WHERE snapshot_id = ${sqlVal(snapshotId)};`);
  if (snapRows.length === 0) return { notFound: true };
  const snap = snapRows[0];

  const candRows = queryJson(
    paths.stDbPath,
    `SELECT * FROM st_candidates WHERE snapshot_id = ${sqlVal(snapshotId)} ORDER BY eligible DESC, COALESCE(rank, 999999) ASC, security_id ASC;`,
  );

  return {
    data: {
      snapshotId: snap.snapshot_id,
      strategyVersion: snap.strategy_version,
      tradeDate: snap.trade_date,
      decisionAt: snap.decision_at,
      inputHash: snap.input_hash,
      executionHash: snap.execution_hash,
      quality: snap.quality,
      manifest: JSON.parse(snap.manifest_json || '{}'),
      createdAt: snap.created_at,
      candidateCount: candRows.length,
      candidatesCount: candRows.length,
      candidates: candRows.map((c) => ({
        securityId: c.security_id,
        name: c.name,
        eligible: Boolean(c.eligible),
        rank: c.rank,
        closeYuan: Number((c.close_u / UNIT).toFixed(2)),
        ret3dPct: c.ret_3d_pct,
        volRatio: c.vol_ratio,
        closeInRangePos: c.close_in_range_pos,
        boardName: c.board_name,
        eventCount: c.event_count,
        latestNoticeTitle: c.latest_notice_title,
        reasons: JSON.parse(c.reason_json || '[]'),
        features: JSON.parse(c.features_json || '{}'),
      })),
    },
  };
}

module.exports = {
  resolvePaths,
  initPilotDataIfEmpty,
  submitJob,
  getRequestByKey,
  getJobById,
  getSnapshotDetail,
};
