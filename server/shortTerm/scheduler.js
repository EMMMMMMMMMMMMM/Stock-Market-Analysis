/**
 * 短线自动化采集与影子跟踪调度器（CommonJS）
 * 严格按照细则 P1-01 / P1-05 与 P5 影子跟踪规范：
 * 1. 挂接生命周期 startShortTermScheduler() / stopShortTermScheduler()；
 * 2. 默认 collectionEnabled = false，防止未经授权的后台自动化采集；
 * 3. 校验 Asia/Shanghai 20:00 决策截断窗口；
 * 4. 具备基于 st_jobs 的租约锁与同日防重幂等机制；
 * 5. 纯中文注释，单文件行数控制在 400 行以内。
 */

const { collectEodMarketSnapshot } = require('./collector');
const { resolvePaths } = require('./repository');
const { sqlVal, execSql, queryJson, runShortTermMigrations } = require('./migrations');

let activeTimer = null;
let schedulerState = {
  running: false,
  collectionEnabled: false,
  lastRunAt: null,
  lastResult: null,
  consecutiveSuccesses: 0,
  errorCount: 0,
};

/**
 * 启动短线定时调度服务
 */
function startShortTermScheduler(options = {}) {
  if (schedulerState.running) {
    return { running: true, message: '调度器已在运行中' };
  }

  const collectionEnabled = Boolean(options.collectionEnabled);
  const intervalMs = Math.max(5000, Number(options.intervalMs) || 60000);

  schedulerState = {
    running: true,
    collectionEnabled,
    intervalMs,
    lastRunAt: null,
    lastResult: null,
    consecutiveSuccesses: 0,
    errorCount: 0,
  };

  activeTimer = setInterval(() => {
    runSchedulerTick(options).catch((err) => {
      schedulerState.errorCount += 1;
      schedulerState.lastResult = { ok: false, error: err.message };
    });
  }, intervalMs);

  return { running: true, collectionEnabled, intervalMs };
}

/**
 * 停止短线定时调度服务
 */
function stopShortTermScheduler() {
  if (activeTimer) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  schedulerState.running = false;
  return { running: false, message: '调度器已成功停止' };
}

/**
 * 获取上海时区当前时间对象与格式化文本
 */
function getShanghaiTimeInfo() {
  const now = new Date();
  const shanghaiStr = now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', hour12: false });
  const sDate = new Date(shanghaiStr);
  const hour = sDate.getHours();
  const minute = sDate.getMinutes();
  const dateStr = `${sDate.getFullYear()}-${String(sDate.getMonth() + 1).padStart(2, '0')}-${String(sDate.getDate()).padStart(2, '0')}`;
  return { dateStr, hour, minute, nowIso: now.toISOString() };
}

/**
 * 调度时钟单步检查与任务执行（带 20:00 截断时间判定与 st_jobs 幂等/租约锁）
 */
async function runSchedulerTick(options = {}) {
  const paths = resolvePaths(options);
  runShortTermMigrations(paths.stDbPath);
  schedulerState.lastRunAt = new Date().toISOString();

  const isEnabled = options.collectionEnabled !== undefined ? Boolean(options.collectionEnabled) : schedulerState.collectionEnabled;
  if (!isEnabled) {
    schedulerState.lastResult = { ok: true, skipped: true, reason: 'collectionEnabled_is_false' };
    return schedulerState.lastResult;
  }

  const { dateStr, hour, minute, nowIso } = getShanghaiTimeInfo();
  const targetDate = options.tradeDate || dateStr;

  // 1. 若非强制指定日期，且未在 20:00 截断时间窗口（20:00~20:59），则跳过
  const isEodWindow = (hour === 20) || Boolean(options.tradeDate) || Boolean(options.forceRun);
  if (!isEodWindow) {
    schedulerState.lastResult = { ok: true, skipped: true, reason: 'outside_20_00_decision_window', hour, minute };
    return schedulerState.lastResult;
  }

  // 2. 基于 st_jobs 的幂等防护与租约锁（盘中 15:00 前或空快照不可锁死盘后正式截断）
  const jobKey = `job_eod_collect_${targetDate}`;
  const existingJobs = queryJson(paths.stDbPath, `SELECT * FROM st_jobs WHERE job_key = ${sqlVal(jobKey)};`);
  if (existingJobs.length > 0) {
    const j = existingJobs[0];
    if (j.state === 'succeeded' && !options.forceRun) {
      let prevQuality = 'complete';
      try {
        const parsed = j.result_ref ? JSON.parse(j.result_ref) : null;
        if (parsed && parsed.quality) prevQuality = parsed.quality;
      } catch {
        // 忽略旧格式解析失败，按默认口径处理
      }
      const marketCloseMs = Date.parse(`${targetDate}T15:00:00+08:00`);
      const prevUpdatedMs = Date.parse(j.updated_at || j.created_at || '');
      const isValidPostClose = Number.isFinite(prevUpdatedMs) && prevUpdatedMs >= marketCloseMs && prevQuality === 'complete';
      if (isValidPostClose) {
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
  execSql(paths.stDbPath, `
    INSERT OR REPLACE INTO st_jobs (job_id, job_key, payload_hash, state, lease_owner, lease_until, fence, attempt, result_ref, error, created_at, updated_at)
    VALUES (${sqlVal(jobId)}, ${sqlVal(jobKey)}, 'eod_collect', 'running', 'scheduler', ${sqlVal(leaseUntilIso)}, 1, 1, NULL, NULL, ${sqlVal(nowIso)}, ${sqlVal(nowIso)});
  `);

  try {
    const res = await collectEodMarketSnapshot(paths.stDbPath, paths.marketDbPath, {
      collectionEnabled: true,
      tradeDate: targetDate,
      forceFetch: Boolean(options.forceFetch),
      backfillLimit: options.backfillLimit,
    });

    execSql(paths.stDbPath, `
      UPDATE st_jobs SET state = 'succeeded', result_ref = ${sqlVal(JSON.stringify(res))}, updated_at = ${sqlVal(new Date().toISOString())}
      WHERE job_key = ${sqlVal(jobKey)};
    `);

    schedulerState.consecutiveSuccesses += 1;
    schedulerState.lastResult = res;
    return res;
  } catch (err) {
    execSql(paths.stDbPath, `
      UPDATE st_jobs SET state = 'failed', error = ${sqlVal(err.message)}, updated_at = ${sqlVal(new Date().toISOString())}
      WHERE job_key = ${sqlVal(jobKey)};
    `);
    schedulerState.errorCount += 1;
    schedulerState.lastResult = { ok: false, error: err.message };
    throw err;
  }
}

/**
 * 获取调度器当前状态与健康指标
 */
function getSchedulerStatus() {
  return {
    ...schedulerState,
    currentTime: new Date().toISOString(),
  };
}

module.exports = {
  startShortTermScheduler,
  stopShortTermScheduler,
  runSchedulerTick,
  getSchedulerStatus,
};
