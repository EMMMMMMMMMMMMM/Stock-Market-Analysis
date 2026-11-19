/**
 * 隔离市场库（P2-01）采集任务状态机、单写入队列、幂等键/租约与栅栏恢复模块
 * 严格防护：迟到执行者（旧 fence / 过期租约）绝不覆盖新水位、不重复落库，支持故障恢复与 missed 标记
 */

import crypto from 'node:crypto';
import { execSqlFile, queryJson, sqlVal } from './sqliteRunner.mjs';
import { ingestMarketPayload } from './ingestAdapter.mjs';

/**
 * 申请或续期采集任务租约（单写入队列栅栏保护）
 * @param {string} dbPath
 * @param {object} opts
 */
export function acquireJobLease(dbPath, { jobKey, scope, source, leaseMs = 30000, nowMs = Date.now() }) {
  const existing = queryJson(dbPath, `SELECT job_key, state, attempt, fence, lease_until FROM md_ingest_job WHERE job_key=${sqlVal(jobKey)};`)[0];

  if (existing && existing.state === 'completed') {
    return { acquired: false, reason: 'already_completed', job: existing };
  }
  if (existing && existing.state === 'running' && existing.lease_until > nowMs) {
    return { acquired: false, reason: 'lease_held_by_active_worker', job: existing };
  }

  const nextAttempt = existing ? Number(existing.attempt) + 1 : 1;
  const newFence = crypto.randomUUID();
  const leaseUntil = nowMs + leaseMs;

  execSqlFile(dbPath, `
    INSERT INTO md_ingest_job (job_key, scope, source, state, attempt, fence, lease_until, error)
    VALUES (${sqlVal(jobKey)}, ${sqlVal(scope)}, ${sqlVal(source)}, 'running', ${sqlVal(nextAttempt)}, ${sqlVal(newFence)}, ${sqlVal(leaseUntil)}, NULL)
    ON CONFLICT(job_key) DO UPDATE SET
      state = 'running',
      attempt = excluded.attempt,
      fence = excluded.fence,
      lease_until = excluded.lease_until,
      error = NULL;
  `);

  return {
    acquired: true,
    jobKey,
    attempt: nextAttempt,
    fence: newFence,
    leaseUntil,
  };
}

/**
 * 校验栅栏令牌与租约有效性后提交采集结果（迟到执行者严格拒绝）
 */
export function commitFencedIngest(dbPath, rawRootDir, { jobKey, fence, nowMs = Date.now(), payload }) {
  const job = queryJson(dbPath, `SELECT job_key, state, attempt, fence, lease_until FROM md_ingest_job WHERE job_key=${sqlVal(jobKey)};`)[0];
  if (!job) {
    return { ok: false, rejected: true, reason: 'job_not_found' };
  }
  if (job.state !== 'running') {
    return { ok: false, rejected: true, reason: `invalid_job_state_${job.state}` };
  }
  if (job.fence !== fence) {
    return { ok: false, rejected: true, reason: 'stale_fence_rejected' };
  }
  if (Number(job.lease_until) < nowMs) {
    return { ok: false, rejected: true, reason: 'lease_expired_rejected' };
  }

  const ingestRes = ingestMarketPayload(dbPath, rawRootDir, { ...payload, clockMs: nowMs });
  if (!ingestRes.ok) {
    execSqlFile(dbPath, `
      UPDATE md_ingest_job SET state = 'failed', error = ${sqlVal(ingestRes.reason)}
      WHERE job_key = ${sqlVal(jobKey)} AND fence = ${sqlVal(fence)};
    `);
    return { ok: false, rejected: true, reason: ingestRes.reason };
  }

  execSqlFile(dbPath, `
    UPDATE md_ingest_job SET state = 'completed', error = NULL
    WHERE job_key = ${sqlVal(jobKey)} AND fence = ${sqlVal(fence)};
  `);

  return { ok: true, jobKey, fence, ingestRes };
}

/**
 * 标记失败或漏扫任务（如限流、超时或应答丢失后超过恢复窗口）
 */
export function markJobFailedOrMissed(dbPath, { jobKey, fence, state = 'failed', error }) {
  if (!['failed', 'missed'].includes(state)) {
    throw new Error(`非法终态标记: ${state}`);
  }
  execSqlFile(dbPath, `
    UPDATE md_ingest_job
    SET state = ${sqlVal(state)}, error = ${sqlVal(error || state)}
    WHERE job_key = ${sqlVal(jobKey)} AND fence = ${sqlVal(fence)};
  `);
  return { jobKey, state, error };
}
