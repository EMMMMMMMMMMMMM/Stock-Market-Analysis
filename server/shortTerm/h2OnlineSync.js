/**
 * H2 行业池东财在线增量日线同步、Neon 自动回写与复权平滑合并模块（CommonJS）
 * 严格职责：
 * 1. 同步科技（40只）、银行（42只）、零售（87只）三池从 2026-09-01 起至最新交易日的增量日线；
 * 2. 增量数据写入隔离缓存目录 backtest/output_tech_research/online_daily_cache/，并异步幂等回写 Neon 主库；
 * 3. 基于交界重叠交易日（2026-09-01 起）比率中位数进行 TR 复权口径平滑衔接，并做单日跳变异常保护；
 * 4. 提供带 TTL 热缓存的 prefetchSectorFromNeon / loadMergedSectorBarsAsync，消除重复跨海拉取；
 * 5. 纯中文注释，单文件代码行数严格控制在 350 行以内。
 */

const fs = require('fs');
const path = require('path');

const CACHE_ROOT = path.resolve(__dirname, '../../backtest/output_tech_research/online_daily_cache');
const NEON_CACHE_DIR = path.resolve(__dirname, '../../.cache/neon_query_cache');
const DATA_DIRS = {
  tech: path.resolve(__dirname, '../../backtest/data15tech'),
  bank: path.resolve(__dirname, '../../backtest/data15bank'),
  retail: path.resolve(__dirname, '../../backtest/data15retail'),
};

function getSecid(code) {
  const isSh = code.startsWith('6') || code.startsWith('9');
  return `${isSh ? '1' : '0'}.${code}`;
}

function isCacheFresh(fp, ttlHours = 12) {
  if (!fs.existsSync(fp)) return false;
  try { return (Date.now() - fs.statSync(fp).mtimeMs) < ttlHours * 3600 * 1000; } catch { return false; }
}

async function fetchEastmoneyKlineWithRetry(secid, begDate = '20260901', endDate = '20500101', maxRetries = 3) {
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=2&beg=${begDate}&end=${endDate}`;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      return json?.data?.klines || [];
    } catch (err) {
      if (attempt === maxRetries) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
  return [];
}

async function runWithConcurrency(tasks, limit = 5) {
  const results = [];
  const running = new Set();
  for (const task of tasks) {
    const p = Promise.resolve().then(task);
    results.push(p);
    running.add(p);
    const clean = () => running.delete(p);
    p.then(clean).catch(clean);
    if (running.size >= limit) await Promise.race(running);
  }
  return Promise.allSettled(results);
}

/** 将最新抓取的东财增量后复权日线幂等回写至 Neon 主库 md_daily_bar（非致命，离线自动跳过） */
async function upsertOnlineBarsToNeon(code, name, bars) {
  if (!bars || bars.length === 0) return 0;
  try {
    const { getPool } = require('../db/neonRouter');
    const pool = getPool('primary');
    if (!pool) return 0;
    const isSh = code.startsWith('6') || code.startsWith('9');
    const ex = isSh ? 'SH' : 'SZ';
    const instId = `${ex}.${code}`;
    const nowMs = Date.now();
    const capId = `em_h2_online_${new Date().toISOString().slice(0, 10)}`;

    await pool.query(
      `INSERT INTO md_source (source_id, provider, feed, granularity, shape, clock_semantics, volume_unit)
       VALUES ('eastmoney_online_h2','eastmoney','kline_hfq','1d','ohlcv','exchange_close','share')
       ON CONFLICT (source_id) DO NOTHING`
    );
    await pool.query(
      `INSERT INTO md_capture (capture_id, source, endpoint, params_hash, request_at, received_at, content_hash, raw_ref, shape, status)
       VALUES ($1,'eastmoney_online_h2','push2his/kline','h2_online',$2,$2,$1,'online_daily_cache','ohlcv','validated')
       ON CONFLICT (capture_id) DO NOTHING`,
      [capId, nowMs]
    );
    await pool.query(
      `INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
       VALUES ($1,$2,$3,$4,'stock','h2_online_sync')
       ON CONFLICT (instrument_id) DO UPDATE SET name = COALESCE(md_instrument.name, EXCLUDED.name)`,
      [instId, ex, code, name || code]
    );
    const toU = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) : null);
    await pool.query(
      `INSERT INTO md_daily_bar (
         instrument_id, trade_date, source_id, adjust_flag, revision,
         open_u, high_u, low_u, close_u, volume_raw, volume_unit, amount_u, amount_unit,
         first_seen_at, available_at, capture_id
       )
       SELECT $1, d::date, 'eastmoney_online_h2', 'hfq', 1, o, h, l, c, v, 'share', a, 'cny', $9, $9, $10
       FROM UNNEST($2::text[],$3::bigint[],$4::bigint[],$5::bigint[],$6::bigint[],$7::bigint[],$8::bigint[]) AS t(d,o,h,l,c,v,a)
       ON CONFLICT (instrument_id, trade_date, source_id, adjust_flag, revision) DO UPDATE SET
         open_u = COALESCE(EXCLUDED.open_u, md_daily_bar.open_u),
         high_u = COALESCE(EXCLUDED.high_u, md_daily_bar.high_u),
         low_u = COALESCE(EXCLUDED.low_u, md_daily_bar.low_u),
         close_u = EXCLUDED.close_u,
         volume_raw = COALESCE(EXCLUDED.volume_raw, md_daily_bar.volume_raw),
         amount_u = COALESCE(EXCLUDED.amount_u, md_daily_bar.amount_u)`,
      [
        instId,
        bars.map((b) => b.date), bars.map((b) => toU(b.open)), bars.map((b) => toU(b.high)),
        bars.map((b) => toU(b.low)), bars.map((b) => toU(b.close)),
        bars.map((b) => Math.round(Number(b.volume || 0))), bars.map((b) => toU(b.amount)),
        nowMs, capId,
      ]
    );
    return bars.length;
  } catch {
    return 0;
  }
}

/** 同步三大行业池的东财增量日线至隔离缓存目录，并自动回写 Neon 主库 */
async function syncH2OnlineDailyBars({ sectors = ['tech', 'bank', 'retail'], concurrency = 5, begDate = '20260901', syncToNeon = true } = {}) {
  let syncedCount = 0;
  let failedCount = 0;
  let neonUpsertedBars = 0;
  let latestTradeDate = '';
  const failedCodes = [];

  for (const sector of sectors) {
    const dir = DATA_DIRS[sector];
    if (!dir || !fs.existsSync(dir)) continue;
    const poolPath = path.join(dir, 'pool.json');
    if (!fs.existsSync(poolPath)) continue;

    const pool = JSON.parse(fs.readFileSync(poolPath, 'utf-8'));
    const stocks = pool.stocks || [];
    const sectorCacheDir = path.join(CACHE_ROOT, sector);
    fs.mkdirSync(sectorCacheDir, { recursive: true });

    const tasks = stocks.map((s) => async () => {
      const secid = getSecid(s.code);
      try {
        const klines = await fetchEastmoneyKlineWithRetry(secid, begDate, '20500101', 3);
        if (!klines || klines.length === 0) { failedCount++; failedCodes.push(s.code); return; }

        const bars = klines.map((line) => {
          const [d, open, close, high, low, volLots, amtYuan] = line.split(',');
          return {
            date: d, open: Number(open), close: Number(close), high: Number(high), low: Number(low),
            volume: Math.round(Number(volLots) * 100), amount: Number(amtYuan),
          };
        }).sort((a, b) => a.date.localeCompare(b.date));

        if (bars.length > 0) {
          const lastDate = bars[bars.length - 1].date;
          if (!latestTradeDate || lastDate > latestTradeDate) latestTradeDate = lastDate;
        }
        const payload = { code: s.code, name: s.name, sector, secid, updatedAt: new Date().toISOString(), barsCount: bars.length, bars };
        fs.writeFileSync(path.join(sectorCacheDir, `${s.code}.json`), JSON.stringify(payload, null, 2), 'utf-8');
        if (syncToNeon) neonUpsertedBars += await upsertOnlineBarsToNeon(s.code, s.name, bars);
        syncedCount++;
      } catch (_err) {
        failedCount++;
        failedCodes.push(s.code);
      }
    });
    await runWithConcurrency(tasks, concurrency);
  }
  return { success: true, syncedCount, failedCount, neonUpsertedBars, latestTradeDate, failedCodes };
}

/** 合并历史 TR 日线与东财隔离增量缓存的公共纯函数 */
function mergeHistWithOnlineCache(sector, code, histBars) {
  if (!histBars || histBars.length === 0) return [];
  let cacheFile = path.join(CACHE_ROOT, sector, `${code}.json`);
  if (!fs.existsSync(cacheFile)) {
    for (const sec of ['tech', 'bank', 'retail']) {
      const cand = path.join(CACHE_ROOT, sec, `${code}.json`);
      if (fs.existsSync(cand)) { cacheFile = cand; break; }
    }
  }
  if (!fs.existsSync(cacheFile)) return histBars;

  const cacheJson = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  const onlineBars = cacheJson.bars || [];
  if (onlineBars.length === 0) return histBars;

  const histMap = new Map(histBars.map((b) => [b.date, b]));
  const overlapRatios = [];
  const histLastDate = histBars[histBars.length - 1].date;
  for (const ob of onlineBars) {
    if (ob.date !== histLastDate && histMap.has(ob.date) && ob.close > 0) {
      overlapRatios.push(histMap.get(ob.date).close / ob.close);
    }
  }

  let scaleRatio = 1.0;
  if (overlapRatios.length > 0) {
    overlapRatios.sort((a, b) => a - b);
    scaleRatio = overlapRatios[Math.floor(overlapRatios.length / 2)];
  } else if (histMap.has(histLastDate) && onlineBars[0]?.close > 0) {
    scaleRatio = histMap.get(histLastDate).close / onlineBars[0].close;
  }

  const cutOffDate = overlapRatios.length >= 2 ? histBars[histBars.length - 2].date : histLastDate;
  const lastBaseBar = histMap.get(cutOffDate) || histBars[histBars.length - 1];
  const newBars = [];
  for (const ob of onlineBars) {
    if (ob.date <= cutOffDate) continue;
    newBars.push({
      date: ob.date,
      open: Number((ob.open * scaleRatio).toFixed(4)),
      close: Number((ob.close * scaleRatio).toFixed(4)),
      high: Number((ob.high * scaleRatio).toFixed(4)),
      low: Number((ob.low * scaleRatio).toFixed(4)),
      volume: ob.volume,
      amount: ob.amount,
    });
  }
  if (newBars.length > 0) {
    const jumpPct = Math.abs(newBars[0].close - lastBaseBar.close) / (lastBaseBar.close || 1);
    if (jumpPct > 0.35) return histBars;
  }

  const mergedMap = new Map();
  for (const b of histBars) { if (b.date <= cutOffDate) mergedMap.set(b.date, b); }
  for (const b of newBars) mergedMap.set(b.date, b);
  return [...mergedMap.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 读取本地热缓存或原始本地文件（同步，优先读 Neon 热缓存，次选本地原文件） */
function readLocalHistBars(sector, code) {
  const neonCacheFp = path.join(NEON_CACHE_DIR, `sector_tr_${code}.json`);
  if (fs.existsSync(neonCacheFp)) {
    try {
      const cached = JSON.parse(fs.readFileSync(neonCacheFp, 'utf-8'));
      if (Array.isArray(cached) && cached.length > 0) return cached;
    } catch (_e) {}
  }
  let histDir = DATA_DIRS[sector];
  let histPath = histDir ? path.join(histDir, `${code}.json`) : null;
  if (!histPath || !fs.existsSync(histPath)) {
    for (const d of Object.values(DATA_DIRS)) {
      const candidate = path.join(d, `${code}.json`);
      if (fs.existsSync(candidate)) { histPath = candidate; break; }
    }
  }
  if (!histPath || !fs.existsSync(histPath)) return null;
  const raw = JSON.parse(fs.readFileSync(histPath, 'utf-8'));
  if (!Array.isArray(raw.rows)) return null;
  const cols = raw.cols || ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'];
  const [dIdx, oIdx, cIdx, hIdx, lIdx, vIdx, aIdx] = ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'].map((k) => cols.indexOf(k));
  return raw.rows.map((r) => ({
    date: String(r[dIdx]).slice(0, 10),
    open: Number(r[oIdx]), close: Number(r[cIdx]), high: Number(r[hIdx]), low: Number(r[lIdx]),
    volume: Number(r[vIdx]), amount: Number(r[aIdx]),
  })).sort((a, b) => a.date.localeCompare(b.date));
}

function toInstrumentCandidates(codes) {
  const ids = [];
  for (const c of codes) {
    const s = String(c).trim();
    if (!s) continue;
    ids.push(s.startsWith('6') || s.startsWith('9') ? `SH.${s}` : `SZ.${s}`);
    ids.push(`BJ.${s}`, s);
  }
  return [...new Set(ids)];
}

/** 批量从 Neon 主库预热行业池 TR 日线（支持按板块+起始日期 TTL 热缓存，二次查询 <10ms） */
async function prefetchSectorFromNeon(codes, { sinceDate = null, sector = null, ttlHours = 12 } = {}) {
  const recentCacheFp = (sinceDate && sector)
    ? path.join(NEON_CACHE_DIR, `recent_tr_${sector}_${sinceDate}.json`)
    : null;
  if (recentCacheFp && isCacheFresh(recentCacheFp, ttlHours)) {
    try {
      const obj = JSON.parse(fs.readFileSync(recentCacheFp, 'utf-8'));
      return new Map(Object.entries(obj));
    } catch (_e) {}
  }

  const missing = sinceDate
    ? codes
    : codes.filter((c) => !isCacheFresh(path.join(NEON_CACHE_DIR, `sector_tr_${c}.json`), 24));
  if (missing.length === 0) return new Map();

  const { getPool } = require('../db/neonRouter');
  const pool = getPool('primary');
  if (!pool) return new Map();
  const instIds = toInstrumentCandidates(missing);
  const r = await pool.query(
    `SELECT DISTINCT ON (COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id), b.trade_date)
            COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id) AS stock_code,
            b.trade_date::text AS date,
            (b.open_u / 10000.0)::double precision AS open,
            (b.close_u / 10000.0)::double precision AS close,
            (b.high_u / 10000.0)::double precision AS high,
            (b.low_u / 10000.0)::double precision AS low,
            (CASE WHEN b.volume_unit = 'hand' THEN b.volume_raw * 100 ELSE b.volume_raw END)::double precision AS volume,
            (b.amount_u / 10000.0)::double precision AS amount
     FROM md_daily_bar b
     WHERE b.instrument_id = ANY($1::text[])
       AND b.adjust_flag = 'tr'
       AND ($2::date IS NULL OR b.trade_date >= $2::date)
     ORDER BY COALESCE(NULLIF(split_part(b.instrument_id, '.', 2), ''), b.instrument_id) ASC,
              b.trade_date ASC,
              CASE WHEN b.source_id = 'backtest_sector_tr' THEN 0 ELSE 1 END ASC`,
    [instIds, sinceDate]
  );

  const byCode = new Map();
  for (const row of r.rows) {
    if (!byCode.has(row.stock_code)) byCode.set(row.stock_code, []);
    byCode.get(row.stock_code).push({
      date: row.date, open: row.open, close: row.close, high: row.high, low: row.low,
      volume: row.volume, amount: row.amount,
    });
  }
  fs.mkdirSync(NEON_CACHE_DIR, { recursive: true });
  if (recentCacheFp && byCode.size > 0) {
    fs.writeFileSync(recentCacheFp, JSON.stringify(Object.fromEntries(byCode)), 'utf-8');
  } else if (!sinceDate) {
    for (const [c, bars] of byCode.entries()) {
      fs.writeFileSync(path.join(NEON_CACHE_DIR, `sector_tr_${c}.json`), JSON.stringify(bars), 'utf-8');
    }
  }
  return byCode;
}

function loadMergedSectorBars(sector, code) {
  if (!code) return [];
  const histBars = readLocalHistBars(sector, code);
  return histBars ? mergeHistWithOnlineCache(sector, code, histBars) : [];
}

async function loadMergedSectorBarsAsync(sector, code) {
  if (!code) return [];
  let histBars = readLocalHistBars(sector, code);
  if (!histBars) {
    await prefetchSectorFromNeon([code]);
    histBars = readLocalHistBars(sector, code);
  }
  return histBars ? mergeHistWithOnlineCache(sector, code, histBars) : [];
}

module.exports = {
  syncH2OnlineDailyBars,
  upsertOnlineBarsToNeon,
  loadMergedSectorBars,
  loadMergedSectorBarsAsync,
  prefetchSectorFromNeon,
  mergeHistWithOnlineCache,
  CACHE_ROOT,
};
