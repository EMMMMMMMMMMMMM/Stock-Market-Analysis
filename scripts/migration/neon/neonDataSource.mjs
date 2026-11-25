/**
 * 回测与研究脚本统一云端数据源适配器（Cloud-First + 本地按需缓存 Cache-Aside）
 * 特点：
 *   1. 透明联合查询 Project 1（主库）与 Project 2（中证 500 专库），全市场标的统一入口。
 *   2. 首次从 Neon 拉取后自动缓存在 .cache/neon_query_cache/，避免重复回测消耗 Free 5 GB 月出站流量。
 *   3. 返回格式与现有 backtest/*.mjs 所需的 OHLCV 对象数组保持一致。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { REPO_ROOT, loadNeonEnv, normalizePgUrl } from './neonClient.mjs';

const require = createRequire(import.meta.url);
const { Pool } = require('../../../server/node_modules/pg');

const CACHE_DIR = path.join(REPO_ROOT, '.cache/neon_query_cache');
const pools = { primary: null, csi500: null, outputs: null };

/** 按上海自然日判断本地热缓存是否仍在当日有效期内（避免跨交易日读旧缓存） */
function isCacheFresh(fp, ttlHours = 24) {
  if (!fs.existsSync(fp)) return false;
  try {
    const stat = fs.statSync(fp);
    return (Date.now() - stat.mtimeMs) < ttlHours * 3600 * 1000;
  } catch { return false; }
}

function getShardPool(role = 'primary') {
  if (pools[role]) return pools[role];
  const env = loadNeonEnv();
  const key = role === 'csi500' ? 'DATABASE_URL_CSI500' : role === 'outputs' ? 'DATABASE_URL_OUTPUTS' : 'DATABASE_URL';
  const cs = normalizePgUrl(process.env[key] || env[key]);
  if (!cs) return null;
  pools[role] = new Pool({ connectionString: cs, max: 3 });
  return pools[role];
}

/**
 * 从 Neon 获取指定标的日 K（自动穿透主库 + 中证 500 专库，支持本地 TTL 热缓存）
 */
export async function fetchDailyBarsFromNeon({ code, adjust = 'tr', startDate = null, endDate = null, useCache = true, ttlHours = 24 }) {
  const safeKey = `daily_${code}_${adjust}_${startDate || 'all'}_${endDate || 'all'}.json`.replace(/[^0-9A-Za-z._-]/g, '_');
  const cacheFp = path.join(CACHE_DIR, safeKey);
  if (useCache && isCacheFresh(cacheFp, ttlHours)) {
    return JSON.parse(fs.readFileSync(cacheFp, 'utf8'));
  }

  const sql = `
    SELECT trade_date::text AS date, open::double precision AS open, high::double precision AS high,
           low::double precision AS low, close::double precision AS close,
           volume_shares::double precision AS volume, amount_cny::double precision AS amount,
           source_id, adjust_flag
    FROM v_daily_bar_readable
    WHERE (stock_code = $1 OR instrument_id = $1)
      AND adjust_flag = $2
      AND ($3::date IS NULL OR trade_date >= $3::date)
      AND ($4::date IS NULL OR trade_date <= $4::date)
    ORDER BY trade_date ASC`;
  const params = [code, adjust, startDate, endDate];

  const p1 = getShardPool('primary');
  if (!p1) throw new Error('未配置 DATABASE_URL');
  let r = await p1.query(sql, params);
  let shard = 'primary';

  if (r.rowCount === 0 && adjust === 'tr') {
    const p2 = getShardPool('csi500');
    if (p2) {
      const r2 = await p2.query(sql, params);
      if (r2.rowCount > 0) { r = r2; shard = 'csi500'; }
    }
  }

  const result = { code, adjust, shard, count: r.rows.length, rows: r.rows };
  if (useCache && r.rows.length > 0) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFp, JSON.stringify(result), 'utf8');
  }
  return result;
}

/**
 * 批量从 Neon 拉取多只标的日 K（先查本地缓存，未命中部分按分库批量 SQL 拉取并写回缓存）
 */
export async function fetchDailyBarsBatchFromNeon({ codes = [], adjust = 'tr', startDate = null, endDate = null, useCache = true }) {
  const uniq = [...new Set(codes.map((c) => String(c).trim()).filter(Boolean))];
  const out = new Map();
  const missing = [];

  for (const code of uniq) {
    const safeKey = `daily_${code}_${adjust}_${startDate || 'all'}_${endDate || 'all'}.json`.replace(/[^0-9A-Za-z._-]/g, '_');
    const cacheFp = path.join(CACHE_DIR, safeKey);
    if (useCache && fs.existsSync(cacheFp)) {
      out.set(code, JSON.parse(fs.readFileSync(cacheFp, 'utf8')));
    } else {
      missing.push(code);
    }
  }

  if (missing.length > 0) {
    const queryShard = async (role, targetCodes) => {
      const pool = getShardPool(role);
      if (!pool || targetCodes.length === 0) return new Map();
      const grouped = new Map();
      const chunkSize = 80;
      for (let i = 0; i < targetCodes.length; i += chunkSize) {
        const chunk = targetCodes.slice(i, i + chunkSize);
        const instIds = [...new Set(chunk.flatMap((c) => [
          c.startsWith('6') || c.startsWith('9') ? `SH.${c}` : `SZ.${c}`, `BJ.${c}`, c,
        ]))];
        const r = await pool.query(`
          SELECT DISTINCT ON (COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id), b.trade_date)
                 COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id) AS stock_code,
                 b.trade_date::text AS date,
                 (b.open_u / 10000.0)::double precision AS open,
                 (b.high_u / 10000.0)::double precision AS high,
                 (b.low_u / 10000.0)::double precision AS low,
                 (b.close_u / 10000.0)::double precision AS close,
                 (CASE WHEN b.volume_unit = 'hand' THEN b.volume_raw * 100 ELSE b.volume_raw END)::double precision AS volume,
                 (b.amount_u / 10000.0)::double precision AS amount,
                 b.source_id, b.adjust_flag
          FROM md_daily_bar b
          WHERE b.instrument_id = ANY($1::text[])
            AND b.adjust_flag = $2
            AND ($3::date IS NULL OR b.trade_date >= $3::date)
            AND ($4::date IS NULL OR b.trade_date <= $4::date)
          ORDER BY COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id) ASC,
                   b.trade_date ASC`, [instIds, adjust, startDate, endDate]);
        for (const row of r.rows) {
          if (!grouped.has(row.stock_code)) grouped.set(row.stock_code, []);
          grouped.get(row.stock_code).push(row);
        }
      }
      return grouped;
    };

    const g1 = await queryShard('primary', missing);
    const stillMissing = [];
    for (const code of missing) {
      const rows = g1.get(code) || [];
      if (rows.length > 0) {
        const item = { code, adjust, shard: 'primary', count: rows.length, rows };
        out.set(code, item);
        if (useCache) {
          fs.mkdirSync(CACHE_DIR, { recursive: true });
          const safeKey = `daily_${code}_${adjust}_${startDate || 'all'}_${endDate || 'all'}.json`.replace(/[^0-9A-Za-z._-]/g, '_');
          fs.writeFileSync(path.join(CACHE_DIR, safeKey), JSON.stringify(item), 'utf8');
        }
      } else {
        stillMissing.push(code);
      }
    }

    if (stillMissing.length > 0 && adjust === 'tr') {
      const g2 = await queryShard('csi500', stillMissing);
      for (const code of stillMissing) {
        const rows = g2.get(code) || [];
        const item = { code, adjust, shard: rows.length > 0 ? 'csi500' : 'none', count: rows.length, rows };
        out.set(code, item);
        if (useCache && rows.length > 0) {
          fs.mkdirSync(CACHE_DIR, { recursive: true });
          const safeKey = `daily_${code}_${adjust}_${startDate || 'all'}_${endDate || 'all'}.json`.replace(/[^0-9A-Za-z._-]/g, '_');
          fs.writeFileSync(path.join(CACHE_DIR, safeKey), JSON.stringify(item), 'utf8');
        }
      }
    }
  }
  return out;
}

/** 关闭所有分库连接池 */
export async function closeNeonPools() {
  for (const k of Object.keys(pools)) {
    if (pools[k]) { await pools[k].end().catch(() => {}); pools[k] = null; }
  }
}
