/**
 * 短线自动化采集与影子跟踪调度器（CommonJS · Neon PostgreSQL 云端直连版）
 * 严格按照细则 P1-01 / P1-05 与 P5 影子跟踪规范：
 * 1. 挂接生命周期 startShortTermScheduler() / stopShortTermScheduler()；
 * 2. 默认 collectionEnabled = false，防止未经授权的后台自动化采集；
 * 3. 校验 Asia/Shanghai 20:00 决策截断窗口；
 * 4. 具备基于 Neon st_jobs 的租约锁与同日防重幂等机制；
 * 5. 纯中文注释，单文件行数控制在 200 行以内。
 */

const { collectEodMarketSnapshot } = require('./collector');
const { resolvePaths } = require('./repository');
const { parseJson, pgQuery, runShortTermMigrations } = require('./migrations');

let activeTimer = null;
let schedulerState = {
  running: false,
  collectionEnabled: false,
  lastRunAt: null,
  lastResult: null,
  consecutiveSuccesses: 0,
  errorCount: 0,
};

function startShortTermScheduler(options = {}) {
  if (schedulerState.running) return { running: true, message: '调度器已在运行中' };
  const collectionEnabled = Boolean(options.collectionEnabled);
  const intervalMs = Math.max(5000, Number(options.intervalMs) || 60000);
  schedulerState = {
    running: true, collectionEnabled, intervalMs,
    lastRunAt: null, lastResult: null, consecutiveSuccesses: 0, errorCount: 0,
  };
  activeTimer = setInterval(() => {
    runSchedulerTick(options).catch((err) => {
      schedulerState.errorCount += 1;
      schedulerState.lastResult = { ok: false, error: err.message };
    });
  }, intervalMs);
  return { running: true, collectionEnabled, intervalMs };
}

function stopShortTermScheduler() {
  if (activeTimer) { clearInterval(activeTimer); activeTimer = null; }
  schedulerState.running = false;
  return { running: false, message: '调度器已成功停止' };
}

function getShanghaiTimeInfo() {
  const now = new Date();
  const shanghaiStr = now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', hour12: false });
  const sDate = new Date(shanghaiStr);
  const hour = sDate.getHours();
  const minute = sDate.getMinutes();
  const dateStr = `${sDate.getFullYear()}-${String(sDate.getMonth() + 1).padStart(2, '0')}-${String(sDate.getDate()).padStart(2, '0')}`;
  return { dateStr, hour, minute, nowIso: now.toISOString() };
}

async function runSchedulerTick(options = {}) {
  const paths = resolvePaths(options);
  await runShortTermMigrations();
  schedulerState.lastRunAt = new Date().toISOString();

  const isEnabled = options.collectionEnabled !== undefined ? Boolean(options.collectionEnabled) : schedulerState.collectionEnabled;
  if (!isEnabled) {
    schedulerState.lastResult = { ok: true, skipped: true, reason: 'collectionEnabled_is_false' };
    return schedulerState.lastResult;
  }

  const { dateStr, hour, minute, nowIso } = getShanghaiTimeInfo();
  const targetDate = options.tradeDate || dateStr;
  const isEodWindow = (hour === 20) || Boolean(options.tradeDate) || Boolean(options.forceRun);
  if (!isEodWindow) {
    schedulerState.lastResult = { ok: true, skipped: true, reason: 'outside_20_00_decision_window', hour, minute };
    return schedulerState.lastResult;
  }

  const jobKey = `job_eod_collect_${targetDate}`;
  const existingJobs = await pgQuery('SELECT * FROM st_jobs WHERE job_key = $1 ORDER BY updated_at DESC LIMIT 1;', [jobKey]);
  if (existingJobs.length > 0) {
    const j = existingJobs[0];
    if (j.state === 'succeeded' && !options.forceRun) {
      const parsed = parseJson(j.result_ref, null);
      const prevQuality = parsed?.quality || 'complete';
      const marketCloseMs = Date.parse(`${targetDate}T15:00:00+08:00`);
      const prevUpdatedMs = Date.parse(j.updated_at || j.created_at || '');
      if (Number.isFinite(prevUpdatedMs) && prevUpdatedMs >= marketCloseMs && prevQuality === 'complete') {
        schedulerState.lastResult = { ok: true, skipped: true, reason: 'idempotent_already_succeeded', jobKey, tradeDate: targetDate };
        return schedulerState.lastResult;
      }
    }
    const leaseUntilMs = j.lease_until ? Date.parse(j.lease_until) : 0;
    if (j.state === 'running' && leaseUntilMs > Date.now()) {
      schedulerState.lastResult = { ok: true, skipped: true, reason: 'lease_active_in_progress', jobKey };
      return schedulerState.lastResult;
    }
  }

  const leaseUntilIso = new Date(Date.now() + 60000).toISOString();
  const jobId = `job_${Date.now().toString(36)}`;
  await pgQuery('DELETE FROM st_jobs WHERE job_key = $1;', [jobKey]);
  await pgQuery(
    `INSERT INTO st_jobs (job_id, job_key, payload_hash, state, lease_owner, lease_until, fence, attempt, result_ref, error, created_at, updated_at)
     VALUES ($1, $2, 'eod_collect', 'running', 'scheduler', $3, 1, 1, NULL, NULL, $4, $4);`,
    [jobId, jobKey, leaseUntilIso, nowIso]
  );

  try {
    const res = await collectEodMarketSnapshot(paths.stDbPath, paths.marketDbPath, {
      collectionEnabled: true,
      tradeDate: targetDate,
      forceFetch: Boolean(options.forceFetch),
      backfillLimit: options.backfillLimit,
    });
    await pgQuery(`UPDATE st_jobs SET state = 'succeeded', result_ref = $1, updated_at = $2 WHERE job_key = $3;`, [JSON.stringify(res), new Date().toISOString(), jobKey]);
    schedulerState.consecutiveSuccesses += 1;
    schedulerState.lastResult = res;
    return res;
  } catch (err) {
    await pgQuery(`UPDATE st_jobs SET state = 'failed', error = $1, updated_at = $2 WHERE job_key = $3;`, [err.message, new Date().toISOString(), jobKey]);
    schedulerState.errorCount += 1;
    schedulerState.lastResult = { ok: false, error: err.message };
    throw err;
  }
}

function getSchedulerStatus() {
  return { ...schedulerState, currentTime: new Date().toISOString() };
}

module.exports = {
  startShortTermScheduler,
  stopShortTermScheduler,
  runSchedulerTick,
  getSchedulerStatus,
};
