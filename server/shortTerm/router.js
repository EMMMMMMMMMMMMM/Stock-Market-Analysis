/**
 * 1～5 日短线研究与模拟账本 Express 路由 (/api/short-term/*)
 * 全面直连 Neon PostgreSQL 异步连接池，严格遵循统一响应契约 { ok, data/error, meta }
 */

const express = require('express');
const crypto = require('crypto');
const repo = require('./repository');
const h2Service = require('./h2BacktestService');
const catalystService = require('./catalystCalendarService');

const router = express.Router();

function buildMeta(scope = {}, quality = 'complete', missingFields = [], dataAsOf = null) {
  return {
    requestId: `req_${crypto.randomBytes(6).toString('hex')}`,
    scope,
    dataAsOf: dataAsOf || new Date().toISOString(),
    quality,
    missingFields,
    nextCursor: null,
  };
}

function sendOk(res, data, scope = {}, quality = 'complete', missingFields = [], statusCode = 200) {
  return res.status(statusCode).json({
    ok: true,
    data,
    meta: buildMeta(scope, quality, missingFields),
  });
}

function sendErr(res, statusCode, code, message, retryable = false, scope = {}) {
  return res.status(statusCode).json({
    ok: false,
    error: { code, message, retryable },
    meta: buildMeta(scope, 'unavailable', []),
  });
}

router.get('/api/short-term/status', async (_req, res) => {
  try {
    const data = await repo.getStatus();
    return sendOk(res, data, { module: 'short_term' }, data.marketPilotConnected ? 'complete' : 'partial');
  } catch (err) {
    return sendErr(res, 500, 'STATUS_ERROR', err.message, true);
  }
});

router.get('/api/short-term/coverage', async (req, res) => {
  const tradeDate = req.query.tradeDate ? String(req.query.tradeDate) : null;
  try {
    const data = await repo.getCoverage(tradeDate);
    return sendOk(res, data, { tradeDate: data.tradeDate || tradeDate }, data.quality, data.missingReasons || []);
  } catch (err) {
    return sendErr(res, 500, 'COVERAGE_ERROR', err.message, true, { tradeDate });
  }
});

router.get('/api/short-term/candidates', async (req, res) => {
  const tradeDate = req.query.tradeDate ? String(req.query.tradeDate) : undefined;
  const variantId = req.query.variantId ? String(req.query.variantId) : 'STRAT_C_REBOUND';
  const limit = req.query.limit ? Number(req.query.limit) : 20;
  const enableMa20Filter =
    req.query.enableMa20Filter === undefined
      ? undefined
      : (req.query.enableMa20Filter === 'true' || req.query.enableMa20Filter === '1');
  try {
    const data = await repo.getCandidates({ tradeDate, variantId, limit, enableMa20Filter });
    return sendOk(
      res,
      data,
      { tradeDate: data.tradeDate, variantId, snapshotId: data.snapshotId, enableMa20Filter: data.enableMa20Filter },
      data.totalCount > 0 ? 'complete' : 'partial',
    );
  } catch (err) {
    return sendErr(res, 500, 'CANDIDATES_ERROR', err.message, true, { tradeDate, variantId });
  }
});

router.get('/api/short-term/runs', async (req, res) => {
  try {
    let data = await repo.getRuns();
    if (req.query.variantId) data = data.filter((r) => r.variantId === String(req.query.variantId));
    if (req.query.horizon) data = data.filter((r) => Number(r.horizon) === Number(req.query.horizon));
    if (req.query.enableMa20Filter !== undefined) {
      const wantMa20 = req.query.enableMa20Filter === 'true' || req.query.enableMa20Filter === '1';
      data = data.filter((r) => Boolean(r.enableMa20Filter) === wantMa20);
    }
    if (req.query.stopLossPct !== undefined) {
      const rawSl = String(req.query.stopLossPct);
      const wantSl = rawSl === 'null' || rawSl === '' ? null : Number(rawSl);
      data = data.filter((r) => (r.stopLossPct ?? null) === wantSl);
    }
    return sendOk(res, data, { count: data.length });
  } catch (err) {
    return sendErr(res, 500, 'RUNS_ERROR', err.message, true);
  }
});

router.post('/api/short-term/runs', async (req, res) => {
  const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotencyKey || null;
  try {
    const out = await repo.submitJob({ ...(req.body || {}), action: 'paper' }, idempotencyKey);
    if (out.conflict) return sendErr(res, 409, 'IDEMPOTENCY_CONFLICT', out.message, false);
    return sendOk(res, out, { jobId: out.jobId, runId: out.result?.runId || null }, 'complete', [], 201);
  } catch (err) {
    return sendErr(res, 500, 'RUN_CREATE_ERROR', err.message, true);
  }
});

router.get('/api/short-term/runs/:runId/account', async (req, res) => {
  const { runId } = req.params;
  try {
    const out = await repo.getAccountDetail(runId);
    if (out.notFound) return sendErr(res, 404, 'RUN_NOT_FOUND', `未找到运行 ${runId}`, false, { runId });
    if (out.forbidden) return sendErr(res, 403, out.forbidden.code, out.forbidden.message, false, { runId });
    return sendOk(res, out.data, { runId, accountId: out.data.accountId });
  } catch (err) {
    return sendErr(res, 500, 'ACCOUNT_ERROR', err.message, true, { runId });
  }
});

router.get('/api/short-term/runs/:runId/orders', async (req, res) => {
  const { runId } = req.params;
  const limit = req.query.limit ? Number(req.query.limit) : 50;
  try {
    const out = await repo.getOrders(runId, limit);
    if (out.notFound) return sendErr(res, 404, 'RUN_NOT_FOUND', `未找到运行 ${runId}`, false, { runId });
    if (out.forbidden) return sendErr(res, 403, out.forbidden.code, out.forbidden.message, false, { runId });
    return sendOk(res, out.data, { runId, count: out.data.length });
  } catch (err) {
    return sendErr(res, 500, 'ORDERS_ERROR', err.message, true, { runId });
  }
});

router.get('/api/short-term/runs/:runId/outcomes', async (req, res) => {
  const { runId } = req.params;
  const limit = req.query.limit ? Number(req.query.limit) : 100;
  try {
    const out = await repo.getOutcomes(runId, limit);
    if (out.notFound) return sendErr(res, 404, 'RUN_NOT_FOUND', `未找到运行 ${runId}`, false, { runId });
    if (out.forbidden) return sendErr(res, 403, out.forbidden.code, out.forbidden.message, false, { runId });
    return sendOk(res, out.data, { runId, count: out.data.length });
  } catch (err) {
    return sendErr(res, 500, 'OUTCOMES_ERROR', err.message, true, { runId });
  }
});

router.get('/api/short-term/runs/:runId/reports/latest', async (req, res) => {
  const { runId } = req.params;
  try {
    const out = await repo.getLatestReport(runId);
    if (out.notFound) return sendErr(res, 404, 'RUN_NOT_FOUND', `未找到运行 ${runId}`, false, { runId });
    if (out.forbidden) return sendErr(res, 403, out.forbidden.code, out.forbidden.message, false, { runId });
    return sendOk(res, out.data, { runId }, out.data ? 'complete' : 'partial');
  } catch (err) {
    return sendErr(res, 500, 'REPORT_ERROR', err.message, true, { runId });
  }
});

router.post('/api/short-term/jobs', async (req, res) => {
  const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotencyKey || null;
  try {
    const out = await repo.submitJob(req.body || {}, idempotencyKey);
    if (out.conflict) return sendErr(res, 409, 'IDEMPOTENCY_CONFLICT', out.message, false);
    return sendOk(res, out, { jobId: out.jobId }, 'complete', [], 202);
  } catch (err) {
    return sendErr(res, 500, 'JOB_ERROR', err.message, true);
  }
});

router.get('/api/short-term/snapshots/:snapshotId', async (req, res) => {
  const { snapshotId } = req.params;
  try {
    const out = await repo.getSnapshotDetail(snapshotId);
    if (out.notFound) return sendErr(res, 404, 'SNAPSHOT_NOT_FOUND', `未找到候选快照 ${snapshotId}`, false, { snapshotId });
    return sendOk(res, out.data, { snapshotId });
  } catch (err) {
    return sendErr(res, 500, 'SNAPSHOT_ERROR', err.message, true, { snapshotId });
  }
});

router.get('/api/short-term/requests/:requestKey', async (req, res) => {
  const { requestKey } = req.params;
  try {
    const out = await repo.getRequestByKey(requestKey);
    if (out.notFound) return sendErr(res, 404, 'REQUEST_NOT_FOUND', `未找到请求幂等记录 ${requestKey}`, false, { requestKey });
    return sendOk(res, out.data, { requestKey });
  } catch (err) {
    return sendErr(res, 500, 'REQUEST_ERROR', err.message, true, { requestKey });
  }
});

router.get('/api/short-term/jobs/:jobId', async (req, res) => {
  const { jobId } = req.params;
  try {
    const out = await repo.getJobById(jobId);
    if (out.notFound) return sendErr(res, 404, 'JOB_NOT_FOUND', `未找到作业 ${jobId}`, false, { jobId });
    return sendOk(res, out.data, { jobId });
  } catch (err) {
    return sendErr(res, 500, 'JOB_QUERY_ERROR', err.message, true, { jobId });
  }
});

// ==================== H2 三行业趋势+埋伏回测与个股买点接口 ====================

router.get('/api/short-term/h2/overview', (req, res) => {
  const sector = req.query.sector ? String(req.query.sector) : 'tech';
  const variantKey = req.query.variantKey ? String(req.query.variantKey) : null;
  try {
    const data = h2Service.getH2Overview({ sector, variantKey });
    return sendOk(res, data, { sector, variantKey });
  } catch (err) {
    return sendErr(res, 500, 'H2_OVERVIEW_ERROR', err.message, true, { sector, variantKey });
  }
});

router.get('/api/short-term/h2/stock-chart', async (req, res) => {
  const { sector, code, entryDate, exitDate } = req.query;
  try {
    const data = await h2Service.getH2StockChart({
      sector: sector ? String(sector) : 'tech',
      code: String(code || ''),
      entryDate: entryDate ? String(entryDate) : undefined,
      exitDate: exitDate ? String(exitDate) : undefined,
    });
    return sendOk(res, data, { code, entryDate, exitDate });
  } catch (err) {
    return sendErr(res, 500, 'H2_CHART_ERROR', err.message, true, { code });
  }
});

router.get('/api/short-term/h2/catalyst-calendar', async (req, res) => {
  const sector = req.query.sector ? String(req.query.sector) : 'tech';
  try {
    const data = await catalystService.getH2CatalystCalendar({ sector });
    return sendOk(res, data, { sector }, data.available ? 'complete' : 'partial');
  } catch (err) {
    return sendErr(res, 500, 'H2_CALENDAR_ERROR', err.message, true, { sector });
  }
});

router.post('/api/short-term/h2/refresh', async (_req, res) => {
  try {
    const data = await h2Service.refreshH2WithOnlineData();
    return sendOk(res, data, { action: 'h2_refresh' }, 'complete', [], 200);
  } catch (err) {
    const status = err.statusCode || 500;
    const code = err.code || 'H2_REFRESH_ERROR';
    return sendErr(res, status, code, err.message, false);
  }
});

module.exports = router;
