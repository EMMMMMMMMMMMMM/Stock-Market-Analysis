/**
 * 从已迁移的 Neon 主库 + 中证 500 专库只读拉取 62 只零重叠 PIT 标的 TR 日线快照（PK 索引直扫优化版）。
 * 优化点：
 * 1. 移除 SQL 中的 DISTINCT ON + split_part 排序表达式，改为等值命中主键前导列 instrument_id = $1，
 *    把排序去重放到本地 Node 内存执行，避免 0.25 vCPU 跨 20 分区排序超时；
 * 2. 复用持久连接池（不再每批重建 TCP/TLS），单股粒度写入 .cache/neon_query_cache 断点续传。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { REPO_ROOT, loadNeonEnv, normalizePgUrl, normalizeInstrument } from './migration/neon/neonClient.mjs';

const require = createRequire(import.meta.url);
const { Pool } = require('../server/node_modules/pg');

const CACHE_DIR = path.join(REPO_ROOT, '.cache/neon_query_cache');
const TARGET_INDS = new Set(['电力', '煤炭开采', '焦炭', '一般零售', '专业连锁', '旅游及景区', '酒店餐饮']);
const inputRoot = process.argv[2] || '/tmp/seasonality_delivery_clean';
const outFile = process.argv[3] || '/tmp/seasonality_oop_csi500_tr.json';

const PK_FAST_SQL = `
  SELECT trade_date::text AS date,
         (open_u / 10000.0)::double precision AS open,
         (high_u / 10000.0)::double precision AS high,
         (low_u / 10000.0)::double precision AS low,
         (close_u / 10000.0)::double precision AS close,
         (CASE WHEN volume_unit = 'hand' THEN volume_raw * 100 ELSE volume_raw END)::double precision AS volume
  FROM md_daily_bar
  WHERE instrument_id = $1
    AND adjust_flag = 'tr'
    AND trade_date >= '2009-01-01'::date
    AND trade_date <= '2025-12-31'::date`;

function readOrig22Codes(rootDir) {
  const csvPath = path.join(rootDir, 'full', '09_交易约束与上市信息.csv');
  const lines = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const idx = lines[0].split(',').indexOf('code');
  return new Set(lines.slice(1).map((line) => line.split(',')[idx]?.trim()).filter(Boolean));
}

function cachePathOf(code) {
  return path.join(CACHE_DIR, `daily_${code}_tr_2009-01-01_2025-12-31.json`);
}

function makePool(connStr) {
  if (!connStr) return null;
  const p = new Pool({
    connectionString: connStr,
    max: 3,
    keepAlive: true,
    connectionTimeoutMillis: 20000,
    query_timeout: 20000,
    idleTimeoutMillis: 30000,
  });
  p.on('error', () => {});
  return p;
}

function dedupAndSort(rawRows) {
  const byDate = new Map();
  for (const r of rawRows) {
    if (!byDate.has(r.date)) {
      byDate.set(r.date, {
        date: r.date, open: Number(r.open), high: Number(r.high),
        low: Number(r.low), close: Number(r.close), volume: Number(r.volume || 0),
      });
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

async function queryOneStock(pool, role, instId) {
  if (!pool) return [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await pool.query(PK_FAST_SQL, [instId]);
      return r.rows;
    } catch (err) {
      console.warn(`  [WARN][${role}] ${instId} 第 ${attempt}/2 次失败: ${err.code || err.message}`);
      if (attempt < 2) await new Promise((res) => setTimeout(res, 1500));
    }
  }
  return [];
}

async function main() {
  const env = loadNeonEnv();
  const urlPrimary = normalizePgUrl(process.env.DATABASE_URL || env.DATABASE_URL);
  const urlCsi500 = normalizePgUrl(process.env.DATABASE_URL_CSI500 || env.DATABASE_URL_CSI500);
  if (!urlPrimary) throw new Error('未配置 DATABASE_URL');

  const poolPri = makePool(urlPrimary);
  const poolCsi = makePool(urlCsi500);

  try {
    const orig22 = readOrig22Codes(inputRoot);
    const imap = JSON.parse(fs.readFileSync(path.resolve('backtest/data500pit/industry_map.json'), 'utf8'));
    const codes = [...new Set(
      imap.rows
        .filter((r) => r.code && !orig22.has(r.code) && TARGET_INDS.has((r.industry || '').trim()))
        .map((r) => r.code.trim()),
    )].sort();

    const stocks = {};
    const missing = [];
    for (const c of codes) {
      const fp = cachePathOf(c);
      if (fs.existsSync(fp)) {
        const cached = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (Array.isArray(cached.rows) && cached.rows.length > 0) {
          stocks[c] = dedupAndSort(cached.rows);
          continue;
        }
      }
      missing.push(c);
    }
    console.log(`[CACHE] 已秒跳缓存 ${Object.keys(stocks).length}/${codes.length} 只，待 PK 索引直扫 ${missing.length} 只`);

    fs.mkdirSync(CACHE_DIR, { recursive: true });
    let done = 0;
    const CONCURRENCY = 3;
    let cursor = 0;

    async function worker() {
      while (cursor < missing.length) {
        const code = missing[cursor++];
        const { instrumentId } = normalizeInstrument(code, 'stock');
        const t0 = Date.now();
        // 先查中证 500 专库（772 只在专库），未命中再查主库（前 228 只）
        let raw = await queryOneStock(poolCsi, 'csi500', instrumentId);
        let shard = 'csi500';
        if (raw.length === 0) {
          raw = await queryOneStock(poolPri, 'primary', instrumentId);
          shard = raw.length > 0 ? 'primary' : 'none';
        }
        const rows = dedupAndSort(raw);
        done++;
        if (rows.length > 0) {
          stocks[code] = rows;
          fs.writeFileSync(cachePathOf(code), JSON.stringify({ code, adjust: 'tr', shard, count: rows.length, rows }), 'utf8');
        }
        console.log(`[${done}/${missing.length}] ${instrumentId} shard=${shard} rows=${rows.length} (${((Date.now() - t0) / 1000).toFixed(2)}s)`);
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker()));

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({
      source: 'neon_csi500_pit_tr_readonly_snapshot',
      target_codes_count: codes.length,
      loaded_codes_count: Object.keys(stocks).length,
      stocks,
    }), 'utf8');
    console.log(JSON.stringify({ status: 'SNAPSHOT_READY', outFile, target: codes.length, loaded: Object.keys(stocks).length }));
  } finally {
    if (poolPri) await poolPri.end().catch(() => {});
    if (poolCsi) await poolCsi.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
