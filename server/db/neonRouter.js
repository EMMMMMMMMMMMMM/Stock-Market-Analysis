/**
 * Neon 三库联合数据源（Postgres + Realtime）服务端路由模块
 * 透明路由：
 *   - Project 1 (DATABASE_URL): 主行情、分时/分钟线、SQLite 镜像、分红/财务/资金流/日历 + CSI500 前 228 只
 *   - Project 2 (DATABASE_URL_CSI500): 中证 500 剩余 772 只日 K（主库未命中时自动联合查询）
 *   - Project 3 (DATABASE_URL_OUTPUTS): 28 个 backtest/output* 回测研究产物归档
 * 凭证仅在 server/ 后端持有，绝不暴露给浏览器前端。
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const WebSocket = require('ws');

const REPO_ROOT = path.resolve(__dirname, '../..');

function normalizePgUrl(url) {
  if (!url || !/^postgres(ql)?:\/\//i.test(url)) return url;
  return url.replace(/([?&])sslmode=(prefer|require|verify-ca)(?=&|$)/gi, '$1sslmode=verify-full');
}

function loadRootNeonEnv() {
  for (const name of ['.env.local', '.env']) {
    const fp = path.join(REPO_ROOT, name);
    if (!fs.existsSync(fp)) continue;
    for (const raw of fs.readFileSync(fp, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const i = line.indexOf('=');
      const k = line.slice(0, i).trim();
      let v = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      if (k.startsWith('DATABASE_URL')) v = normalizePgUrl(v);
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

loadRootNeonEnv();

const pools = { primary: null, csi500: null, outputs: null };

function getPool(role = 'primary') {
  if (pools[role]) return pools[role];
  const envKey = role === 'csi500' ? 'DATABASE_URL_CSI500' : role === 'outputs' ? 'DATABASE_URL_OUTPUTS' : 'DATABASE_URL';
  const cs = normalizePgUrl(process.env[envKey]);
  if (!cs) return null;
  pools[role] = new Pool({ connectionString: cs, max: 4, idleTimeoutMillis: 30000 });
  return pools[role];
}

function getNeonPool() {
  return getPool('primary');
}

function probeNeonRealtime(timeoutMs = 6000) {
  const url = process.env.NEON_REALTIME_URL;
  const secret = process.env.NEON_REALTIME_SECRET;
  if (!url) return Promise.resolve({ configured: false, ok: false, error: '未配置 NEON_REALTIME_URL' });
  return new Promise((resolve) => {
    let settled = false;
    const done = (res) => { if (!settled) { settled = true; clearTimeout(timer); resolve(res); } };
    const startedAt = Date.now();
    const ws = new WebSocket(url, {
      headers: secret ? { Authorization: `Bearer ${secret}` } : {},
      handshakeTimeout: timeoutMs,
    });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch (_) {}
      done({ configured: true, ok: false, error: 'WebSocket 握手超时' });
    }, timeoutMs);
    ws.on('open', () => {
      const latencyMs = Date.now() - startedAt;
      try { ws.close(); } catch (_) {}
      done({ configured: true, ok: true, latencyMs, endpointHost: new URL(url).host });
    });
    ws.on('unexpected-response', (_req, res) => {
      done({
        configured: true,
        ok: res.statusCode < 500,
        httpStatus: res.statusCode,
        latencyMs: Date.now() - startedAt,
        endpointHost: new URL(url).host,
      });
    });
    ws.on('error', (err) => {
      done({ configured: true, ok: false, error: err.message, endpointHost: new URL(url).host });
    });
  });
}

async function queryDailyBarsFederated({ code, adjust = 'tr', limit = 60, startDate = null, endDate = null }) {
  const candidates = code.includes('.')
    ? [code]
    : [code.startsWith('6') || code.startsWith('9') ? `SH.${code}` : `SZ.${code}`, `BJ.${code}`, `IDX.${code}`, `THS.${code}`, code];
  const sql = `
    SELECT i.asset_type, b.instrument_id, i.code AS stock_code, i.name AS stock_name, i.sw_l1, i.industry,
           b.trade_date::text AS trade_date, b.source_id, b.adjust_flag,
           b.open_u / 10000.0 AS open, b.high_u / 10000.0 AS high,
           b.low_u / 10000.0 AS low, b.close_u / 10000.0 AS close,
           CASE WHEN b.volume_unit = 'hand' THEN b.volume_raw * 100 ELSE b.volume_raw END AS volume_shares,
           b.amount_u / 10000.0 AS amount_cny, b.turnover, b.pct_chg
    FROM md_daily_bar b
    JOIN md_instrument i ON i.instrument_id = b.instrument_id
    WHERE b.instrument_id = ANY($1::text[])
      AND b.adjust_flag = $2
      AND ($3::date IS NULL OR b.trade_date >= $3::date)
      AND ($4::date IS NULL OR b.trade_date <= $4::date)
    ORDER BY b.trade_date DESC
    LIMIT $5`;
  const params = [candidates, adjust, startDate || null, endDate || null, limit];
  const p1 = getPool('primary');
  if (!p1) throw new Error('未配置主库 DATABASE_URL');
  const r1 = await p1.query(sql, params);
  if (r1.rowCount > 0) return { shard: 'primary', rows: r1.rows };

  // 主库未命中且为 TR 口径时，自动穿透查询中证 500 专库（Project 2）
  const p2 = getPool('csi500');
  if (p2 && adjust === 'tr') {
    const r2 = await p2.query(sql, params);
    if (r2.rowCount > 0) return { shard: 'csi500', rows: r2.rows };
  }
  return { shard: 'primary', rows: [] };
}

function createNeonRouter() {
  const router = express.Router();

  // 1. 三库 + Realtime 综合健康检查
  router.get('/api/neon/health', async (_req, res) => {
    const checkDb = async (role) => {
      const p = getPool(role);
      if (!p) return { configured: false, ok: false };
      try {
        const r = await p.query('SELECT current_database() AS db, pg_size_pretty(pg_database_size(current_database())) AS db_size');
        return { configured: true, ok: true, ...r.rows[0] };
      } catch (err) {
        return { configured: true, ok: false, error: err.message };
      }
    };
    const [primary, csi500, outputs, realtime] = await Promise.all([
      checkDb('primary'), checkDb('csi500'), checkDb('outputs'), probeNeonRealtime(6000),
    ]);
    res.json({
      ok: primary.ok,
      branch: process.env.NEON_BRANCH || 'production',
      shards: { primary, csi500, outputs },
      realtime,
    });
  });

  // 2. 统一日 K 查询（透明联合主库 + 中证 500 专库）
  router.get('/api/neon/market/daily', async (req, res) => {
    const code = String(req.query.code || '').trim();
    const adjust = String(req.query.adjust || 'tr').trim();
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit || '60', 10) || 60));
    const startDate = req.query.start ? String(req.query.start).trim() : null;
    const endDate = req.query.end ? String(req.query.end).trim() : null;
    if (!/^[0-9A-Za-z.]{4,12}$/.test(code)) return res.status(400).json({ ok: false, error: 'code 参数格式无效' });
    try {
      const result = await queryDailyBarsFederated({ code, adjust, limit, startDate, endDate });
      res.json({ ok: true, shard: result.shard, count: result.rows.length, rows: result.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 3. 统一分时/分钟线查询（整合 md_minute_bar + md_price_point）
  router.get('/api/neon/market/intraday', async (req, res) => {
    const p1 = getPool('primary');
    if (!p1) return res.status(503).json({ ok: false, error: '未配置 DATABASE_URL' });
    const code = String(req.query.code || '').trim();
    const date = req.query.date ? String(req.query.date).trim() : null;
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '50', 10) || 50));
    if (!/^[0-9A-Za-z.]{4,12}$/.test(code)) return res.status(400).json({ ok: false, error: 'code 参数格式无效' });
    try {
      const r = await p1.query(
        `SELECT bar_kind, instrument_id, stock_code, trade_date, interval_end,
                granularity_seconds, source_id, open, high, low, close, avg_price, volume_raw, amount_cny
         FROM v_intraday_unified
         WHERE (stock_code = $1 OR instrument_id = $1) AND ($2::text IS NULL OR trade_date = $2)
         ORDER BY trade_date DESC, interval_end DESC
         LIMIT $3`,
        [code, date, limit]
      );
      res.json({ ok: true, count: r.rowCount, rows: r.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 4. 分红配股与季度财务查询
  router.get('/api/neon/market/corporate-actions', async (req, res) => {
    const p1 = getPool('primary');
    if (!p1) return res.status(503).json({ ok: false, error: '未配置 DATABASE_URL' });
    const code = String(req.query.code || '').trim();
    if (!/^[0-9A-Za-z.]{4,12}$/.test(code)) return res.status(400).json({ ok: false, error: 'code 参数格式无效' });
    try {
      const r = await p1.query(
        `SELECT a.instrument_id, i.code AS stock_code, a.ex_date, a.action_type, a.source_id,
                a.cash_dividend_per_share_u / 10000.0 AS cash_per_share, a.raw_fields_json
         FROM md_corporate_action a
         JOIN md_instrument i ON i.instrument_id = a.instrument_id
         WHERE i.code = $1 OR a.instrument_id = $1
         ORDER BY a.ex_date DESC`,
        [code]
      );
      res.json({ ok: true, count: r.rowCount, rows: r.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/api/neon/market/financials', async (req, res) => {
    const p1 = getPool('primary');
    if (!p1) return res.status(503).json({ ok: false, error: '未配置 DATABASE_URL' });
    const code = String(req.query.code || '').trim();
    if (!/^[0-9A-Za-z.]{4,12}$/.test(code)) return res.status(400).json({ ok: false, error: 'code 参数格式无效' });
    try {
      const r = await p1.query(
        `SELECT f.instrument_id, i.code AS stock_code, f.qdate, f.report_date, f.notice_date,
                f.roe, f.np, f.np_yoy, f.rev_yoy
         FROM md_financial_quarterly f
         JOIN md_instrument i ON i.instrument_id = f.instrument_id
         WHERE i.code = $1 OR f.instrument_id = $1
         ORDER BY f.qdate DESC`,
        [code]
      );
      res.json({ ok: true, count: r.rowCount, rows: r.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 5. 回测研究产物检索（Project 3）
  router.get('/api/neon/artifacts', async (req, res) => {
    const p3 = getPool('outputs');
    if (!p3) return res.status(503).json({ ok: false, error: '未配置 DATABASE_URL_OUTPUTS' });
    const dir = req.query.dir ? String(req.query.dir).trim() : null;
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '30', 10) || 30));
    try {
      const r = await p3.query(
        `SELECT rel_path, content_sha256, output_dir, file_ext, file_size_bytes, source_machine, ingested_at
         FROM research_artifact_payload
         WHERE ($1::text IS NULL OR output_dir = $1)
         ORDER BY rel_path ASC
         LIMIT $2`,
        [dir, limit]
      );
      res.json({ ok: true, count: r.rowCount, rows: r.rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = { createNeonRouter, getNeonPool, getPool, probeNeonRealtime, queryDailyBarsFederated };
