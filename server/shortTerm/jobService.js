/**
 * 短线任务调度与异步请求服务（CommonJS · Neon PostgreSQL 云端直连版）
 * 严格按照细则 §三、§四设计：
 * 1. 处理 POST /api/short-term/jobs 研究模拟与快照任务提交与幂等防护；
 * 2. 处理 GET /requests/:requestKey 提交应答恢复与查询；
 * 3. 处理 GET /jobs/:jobId 任务执行状态与结果查询；
 * 4. 处理 GET /snapshots/:snapshotId 冻结候选快照与证据清单查询；
 * 5. 纯中文注释，单文件行数严格控制在 250 行以内。
 */

const path = require('path');
const crypto = require('crypto');
const { parseJson, isNeonAvailable, pgQuery, runShortTermMigrations } = require('./migrations');
const { buildAndCommitSnapshot, runPaperSimulation } = require('./paperEngine');

const UNIT = 10000;

function resolvePaths(overrides = {}) {
  const rootDir = overrides.rootDir || path.resolve(__dirname, '..', '..');
  return { rootDir, stDbPath: 'neon:primary', marketDbPath: 'neon:primary' };
}

/** 显式初始化基准演示数据（仅由脚本或显式命令触发，严禁在 GET 接口中静默写库） */
async function initPilotDataIfEmpty() {
  if (!isNeonAvailable()) return { initialized: false, reason: 'neon_not_configured' };
  await runShortTermMigrations();

  const [existingRuns, latestDateRow, existingSnaps] = await Promise.all([
    pgQuery('SELECT COUNT(*)::int AS cnt FROM st_runs;'),
    pgQuery(`SELECT MAX(trade_date)::text AS max_d FROM md_daily_bar WHERE trade_date >= '2026-01-01';`),
    pgQuery('SELECT COUNT(*)::int AS cnt FROM st_snapshots;'),
  ]);
  const latestDate = latestDateRow[0]?.max_d || '2026-08-26';

  if (Number(existingSnaps[0]?.cnt || 0) === 0) {
    await buildAndCommitSnapshot('neon:primary', 'neon:primary', '2026-08-26', 'STRAT_C_REBOUND');
    await buildAndCommitSnapshot('neon:primary', 'neon:primary', latestDate, 'STRAT_C_REBOUND');
  }
  if (Number(existingRuns[0]?.cnt || 0) === 0) {
    await runPaperSimulation('neon:primary', 'neon:primary', { variantId: 'STRAT_C_REBOUND', horizon: 5, phase: 'development' });
    await runPaperSimulation('neon:primary', 'neon:primary', { variantId: 'STRAT_C_REBOUND', horizon: 3, phase: 'development' });
  }
  return { initialized: true };
}

/** 提交短线研究/冻结/模拟作业 */
async function submitJob(body, idempotencyKey) {
  await runShortTermMigrations();
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(body || {})).digest('hex');

  if (idempotencyKey) {
    const existing = await pgQuery('SELECT * FROM st_requests WHERE request_key = $1;', [idempotencyKey]);
    if (existing.length > 0) {
      if (existing[0].payload_hash !== payloadHash) {
        return { conflict: true, message: 'Idempotency-Key 复用但请求体哈希不一致' };
      }
      return { reused: true, jobId: existing[0].job_id, result: parseJson(existing[0].result_ref, {}) };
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
    result = await buildAndCommitSnapshot('neon:primary', 'neon:primary', body?.tradeDate || '2026-08-26', body?.variantId || 'STRAT_C_REBOUND', { enableMa20Filter });
  } else {
    result = await runPaperSimulation('neon:primary', 'neon:primary', {
      variantId: body?.variantId || 'STRAT_C_REBOUND',
      horizon: body?.horizon || 5,
      phase: body?.phase || 'development',
      enableMa20Filter,
      stopLossPct,
    });
  }

  if (idempotencyKey) {
    await pgQuery(
      `INSERT INTO st_requests (request_key, action, payload_hash, job_id, result_ref, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (request_key) DO NOTHING;`,
      [idempotencyKey, action, payloadHash, jobId, JSON.stringify(result), new Date().toISOString()]
    );
  }
  return { reused: false, jobId, result };
}

/** 按 requestKey 查询已提交请求的恢复状态 */
async function getRequestByKey(requestKey) {
  const rows = await pgQuery('SELECT * FROM st_requests WHERE request_key = $1;', [requestKey]);
  if (rows.length === 0) return { notFound: true };
  const r = rows[0];
  return {
    data: {
      requestKey: r.request_key,
      action: r.action,
      payloadHash: r.payload_hash,
      jobId: r.job_id,
      result: parseJson(r.result_ref, {}),
      createdAt: r.created_at,
    },
  };
}

/** 按 jobId 查询任务状态 */
async function getJobById(jobId) {
  const jobRows = await pgQuery('SELECT * FROM st_jobs WHERE job_id = $1;', [jobId]);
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
        result: parseJson(j.result_ref, {}),
        createdAt: j.created_at,
        updatedAt: j.updated_at,
      },
    };
  }

  const reqRows = await pgQuery('SELECT * FROM st_requests WHERE job_id = $1;', [jobId]);
  if (reqRows.length > 0) {
    const r = reqRows[0];
    return {
      data: {
        jobId: r.job_id,
        action: r.action,
        state: 'succeeded',
        result: parseJson(r.result_ref, {}),
        createdAt: r.created_at,
      },
    };
  }
  return { notFound: true };
}

/** 查询指定快照元信息与候选标的清单 */
async function getSnapshotDetail(snapshotId) {
  const snapRows = await pgQuery('SELECT * FROM st_snapshots WHERE snapshot_id = $1;', [snapshotId]);
  if (snapRows.length === 0) return { notFound: true };
  const snap = snapRows[0];

  const candRows = await pgQuery(
    `SELECT * FROM st_candidates WHERE snapshot_id = $1 ORDER BY eligible DESC, COALESCE(rank, 999999) ASC, security_id ASC;`,
    [snapshotId]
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
      manifest: parseJson(snap.manifest_json, {}),
      createdAt: snap.created_at,
      candidateCount: candRows.length,
      candidatesCount: candRows.length,
      candidates: candRows.map((c) => ({
        securityId: c.security_id,
        name: c.name,
        eligible: Boolean(c.eligible),
        rank: c.rank,
        closeYuan: Number((Number(c.close_u) / UNIT).toFixed(2)),
        ret3dPct: c.ret_3d_pct,
        volRatio: c.vol_ratio,
        closeInRangePos: c.close_in_range_pos,
        boardName: c.board_name,
        eventCount: c.event_count,
        latestNoticeTitle: c.latest_notice_title,
        reasons: parseJson(c.reason_json, []),
        features: parseJson(c.features_json, {}),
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
