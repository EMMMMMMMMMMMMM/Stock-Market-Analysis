/**
 * 全仓文件型 A 股行情与参考数据统一迁移模块（高速批量版）
 * 特性：启动时一次性加载已入库 SHA256 指纹集合，批量 UNNEST 写入主表与审计表，消除逐文件网络往返。
 * 覆盖：data/minutes（只读）、data_market_raw、data15*、etf15、data500pit、
 *       data_seasonality、data15div、data15fund、data_sector_pit、fundflow_cache、data15enso
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT, sha256File, loadIngestedSet, recordFileIngestBatch,
  toFixedU, toInt, toFloat, normalizeInstrument,
  ensureSource, ensureCapture, upsertInstrumentsBatch,
} from './neonClient.mjs';

const NOW_MS = Date.now();
const BATCH_CAP = 'cap_neon_migration_v1';

/** 简单高效 CSV 解析（支持 UTF-8 BOM 与引号字段） */
function parseCsvLines(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/).filter((l) => l.length > 0);
  if (!lines.length) return { header: [], rows: [] };
  const splitLine = (line) => {
    const out = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ;
      } else if (ch === ',' && !inQ) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const header = splitLine(lines[0]).map((s) => s.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) rows.push(splitLine(lines[i]));
  return { header, rows };
}

/** 批量 UNNEST 写入 md_daily_bar（按年份 RANGE 分区，原生 5 列主键，COALESCE/JSONB 合并） */
async function flushDailyBars(client, bars) {
  if (!bars.length) return 0;
  const dedup = new Map();
  for (const b of bars) {
    if (!b.instrument_id || !b.trade_date || b.close_u === null) continue;
    dedup.set(`${b.instrument_id}|${b.trade_date}|${b.source_id}|${b.adjust_flag}|${b.revision || 1}`, b);
  }
  const rows = [...dedup.values()];
  const CHUNK = 4000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const s = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO md_daily_bar (
        instrument_id, trade_date, source_id, adjust_flag, revision,
        open_u, high_u, low_u, close_u, preclose_u,
        volume_raw, volume_unit, amount_u, amount_unit,
        turnover, pct_chg, outstanding_share, factor_qfq, factor_hfq,
        trade_status, is_st, quality_flags, first_seen_at, available_at, capture_id
      )
      SELECT * FROM UNNEST(
        $1::text[],$2::date[],$3::text[],$4::text[],$5::int[],
        $6::bigint[],$7::bigint[],$8::bigint[],$9::bigint[],$10::bigint[],
        $11::bigint[],$12::text[],$13::bigint[],$14::text[],
        $15::double precision[],$16::double precision[],$17::double precision[],$18::double precision[],$19::double precision[],
        $20::text[],$21::int[],$22::jsonb[],$23::bigint[],$24::bigint[],$25::text[]
      )
      ON CONFLICT (instrument_id, trade_date, source_id, adjust_flag, revision) DO UPDATE SET
        open_u = COALESCE(EXCLUDED.open_u, md_daily_bar.open_u),
        high_u = COALESCE(EXCLUDED.high_u, md_daily_bar.high_u),
        low_u = COALESCE(EXCLUDED.low_u, md_daily_bar.low_u),
        close_u = COALESCE(EXCLUDED.close_u, md_daily_bar.close_u),
        preclose_u = COALESCE(EXCLUDED.preclose_u, md_daily_bar.preclose_u),
        volume_raw = COALESCE(EXCLUDED.volume_raw, md_daily_bar.volume_raw),
        amount_u = COALESCE(EXCLUDED.amount_u, md_daily_bar.amount_u),
        turnover = COALESCE(EXCLUDED.turnover, md_daily_bar.turnover),
        pct_chg = COALESCE(EXCLUDED.pct_chg, md_daily_bar.pct_chg),
        outstanding_share = COALESCE(EXCLUDED.outstanding_share, md_daily_bar.outstanding_share),
        factor_qfq = COALESCE(EXCLUDED.factor_qfq, md_daily_bar.factor_qfq),
        factor_hfq = COALESCE(EXCLUDED.factor_hfq, md_daily_bar.factor_hfq),
        quality_flags = md_daily_bar.quality_flags || EXCLUDED.quality_flags`,
      [
        s.map((r) => r.instrument_id), s.map((r) => r.trade_date), s.map((r) => r.source_id),
        s.map((r) => r.adjust_flag), s.map((r) => r.revision || 1),
        s.map((r) => r.open_u), s.map((r) => r.high_u), s.map((r) => r.low_u), s.map((r) => r.close_u), s.map((r) => r.preclose_u ?? null),
        s.map((r) => r.volume_raw ?? null), s.map((r) => r.volume_unit || 'share'), s.map((r) => r.amount_u ?? null), s.map((r) => r.amount_unit || 'cny'),
        s.map((r) => r.turnover ?? null), s.map((r) => r.pct_chg ?? null), s.map((r) => r.outstanding_share ?? null),
        s.map((r) => r.factor_qfq ?? null), s.map((r) => r.factor_hfq ?? null),
        s.map((r) => r.trade_status || 'normal'), s.map((r) => r.is_st || 0),
        s.map((r) => JSON.stringify(r.quality_flags || {})),
        s.map(() => NOW_MS), s.map(() => NOW_MS), s.map(() => BATCH_CAP),
      ]
    );
  }
  return rows.length;
}

async function flushPricePoints(client, pts) {
  if (!pts.length) return 0;
  const dedup = new Map();
  for (const p of pts) {
    if (!p.instrument_id || !p.trade_date || !p.price_u || p.price_u <= 0) continue;
    dedup.set(`${p.instrument_id}|${p.trade_date}|${p.interval_end}|${p.source_id}|1`, p);
  }
  const rows = [...dedup.values()];
  const CHUNK = 5000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const s = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO md_price_point (
        instrument_id, trade_date, interval_end, source_id, revision,
        granularity_seconds, price_u, avg_u, volume_raw, volume_unit,
        first_seen_at, available_at, availability_basis, capture_id
      )
      SELECT * FROM UNNEST(
        $1::text[],$2::text[],$3::bigint[],$4::text[],$5::int[],
        $6::int[],$7::bigint[],$8::bigint[],$9::bigint[],$10::text[],
        $11::bigint[],$12::bigint[],$13::text[],$14::text[]
      )
      ON CONFLICT (instrument_id, trade_date, interval_end, source_id, revision) DO UPDATE SET
        price_u = COALESCE(EXCLUDED.price_u, md_price_point.price_u),
        avg_u = COALESCE(EXCLUDED.avg_u, md_price_point.avg_u),
        volume_raw = COALESCE(EXCLUDED.volume_raw, md_price_point.volume_raw)`,
      [
        s.map((r) => r.instrument_id), s.map((r) => r.trade_date), s.map((r) => r.interval_end),
        s.map((r) => r.source_id), s.map(() => 1), s.map((r) => r.granularity_seconds),
        s.map((r) => r.price_u), s.map((r) => r.avg_u ?? null), s.map((r) => r.volume_raw ?? null),
        s.map((r) => r.volume_unit || 'share'), s.map(() => NOW_MS), s.map(() => NOW_MS),
        s.map(() => 'backfill_minutes'), s.map(() => BATCH_CAP),
      ]
    );
  }
  return rows.length;
}

async function flushMinuteBars(client, bars) {
  if (!bars.length) return 0;
  const dedup = new Map();
  for (const b of bars) {
    if (!b.instrument_id || !b.trade_date || !b.open_u || b.open_u <= 0) continue;
    const hi = Math.max(b.open_u, b.high_u, b.low_u, b.close_u);
    const lo = Math.min(b.open_u, b.high_u, b.low_u, b.close_u);
    if (lo <= 0) continue;
    dedup.set(`${b.instrument_id}|${b.trade_date}|${b.interval_end}|${b.source_id}|1`, { ...b, high_u: hi, low_u: lo });
  }
  const rows = [...dedup.values()];
  const CHUNK = 5000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const s = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO md_minute_bar (
        instrument_id, trade_date, interval_end, source_id, revision,
        granularity_seconds, open_u, high_u, low_u, close_u,
        volume_raw, volume_unit, amount_u, first_seen_at, available_at, capture_id
      )
      SELECT * FROM UNNEST(
        $1::text[],$2::text[],$3::bigint[],$4::text[],$5::int[],
        $6::int[],$7::bigint[],$8::bigint[],$9::bigint[],$10::bigint[],
        $11::bigint[],$12::text[],$13::bigint[],$14::bigint[],$15::bigint[],$16::text[]
      )
      ON CONFLICT (instrument_id, trade_date, interval_end, source_id, revision) DO UPDATE SET
        open_u = COALESCE(EXCLUDED.open_u, md_minute_bar.open_u),
        high_u = COALESCE(EXCLUDED.high_u, md_minute_bar.high_u),
        low_u = COALESCE(EXCLUDED.low_u, md_minute_bar.low_u),
        close_u = COALESCE(EXCLUDED.close_u, md_minute_bar.close_u),
        volume_raw = COALESCE(EXCLUDED.volume_raw, md_minute_bar.volume_raw),
        amount_u = COALESCE(EXCLUDED.amount_u, md_minute_bar.amount_u)`,
      [
        s.map((r) => r.instrument_id), s.map((r) => r.trade_date), s.map((r) => r.interval_end),
        s.map((r) => r.source_id), s.map(() => 1), s.map((r) => r.granularity_seconds || 60),
        s.map((r) => r.open_u), s.map((r) => r.high_u), s.map((r) => r.low_u), s.map((r) => r.close_u),
        s.map((r) => r.volume_raw ?? null), s.map((r) => r.volume_unit || 'share'), s.map((r) => r.amount_u ?? null),
        s.map(() => NOW_MS), s.map(() => NOW_MS), s.map(() => BATCH_CAP),
      ]
    );
  }
  return rows.length;
}

function walkFiles(dirAbs, exts) {
  const res = [];
  if (!fs.existsSync(dirAbs)) return res;
  const stack = [dirAbs];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const fp = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(fp);
      else if (!exts || exts.some((e) => ent.name.toLowerCase().endsWith(e))) res.push(fp);
    }
  }
  return res.sort();
}

async function registerBaseMetadata(client) {
  const sources = [
    { source_id: 'eastmoney_klt5_minutes', provider: 'eastmoney', feed: 'klt5_minutes', granularity: '5m', shape: 'price_point', clock_semantics: 'shanghai_close', volume_unit: 'share' },
    { source_id: 'raw_eastmoney_1m', provider: 'eastmoney', feed: 'klt1_live', granularity: '1m', shape: 'minute_bar', clock_semantics: 'epoch_ms', volume_unit: 'share' },
    { source_id: 'raw_tencent_1m', provider: 'tencent', feed: 'mkline_m1', granularity: '1m', shape: 'minute_bar', clock_semantics: 'epoch_ms', volume_unit: 'share' },
    { source_id: 'backtest_data15_hfq', provider: 'backtest', feed: 'data15_csv', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_data15_tr', provider: 'backtest', feed: 'data15tr_csv', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_etf15_hfq', provider: 'backtest', feed: 'etf15_csv', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_data15_raw', provider: 'tencent', feed: 'data15raw_json', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'hand' },
    { source_id: 'backtest_data15_qfq', provider: 'tencent', feed: 'data15qfq_json', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'hand' },
    { source_id: 'backtest_sector_tr', provider: 'tencent_em', feed: 'sector_pool_tr', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_data500pit_tr', provider: 'tencent_em', feed: 'csi500_pit_tr', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_data15_style', provider: 'backtest', feed: 'style_etf_close', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_seasonality', provider: 'seasonality_pkg', feed: 'delivery_20261124', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
    { source_id: 'backtest_sector_pit_idx', provider: 'cnindex', feed: 'sector_pit_idx', granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share' },
  ];
  for (const s of sources) await ensureSource(client, s);
  await ensureCapture(client, {
    capture_id: BATCH_CAP, source: 'neon_migration', endpoint: 'local_backfill',
    params_hash: 'neon_migration_v1', request_at: NOW_MS, received_at: NOW_MS,
    content_hash: 'neon_migration_v1', raw_ref: 'scripts/migration/neon', shape: 'batch', status: 'validated',
  });
}

async function migrateIntradayDirs(client, ingested) {
  let ptTotal = 0, minTotal = 0;
  const instBuf = [], ptBuf = [], mBuf = [], metaBuf = [];
  const flushAll = async () => {
    if (instBuf.length) await upsertInstrumentsBatch(client, instBuf.splice(0));
    if (ptBuf.length) ptTotal += await flushPricePoints(client, ptBuf.splice(0));
    if (mBuf.length) minTotal += await flushMinuteBars(client, mBuf.splice(0));
    if (metaBuf.length) await recordFileIngestBatch(client, metaBuf.splice(0));
  };

  for (const fp of walkFiles(path.join(REPO_ROOT, 'data/minutes'), ['.json'])) {
    const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const norm = normalizeInstrument(obj.code || path.basename(path.dirname(fp)), 'stock');
    instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: obj.name || null, asset_type: 'stock' });
    const tradeDate = obj.date || path.basename(fp, '.json');
    const granSec = (Number(obj.granularity) || 5) * 60;
    const items = Array.isArray(obj.items) ? obj.items : [];
    for (const it of items) {
      const ts = Date.parse(`${tradeDate}T${it.time}:00+08:00`);
      if (!Number.isFinite(ts)) continue;
      ptBuf.push({
        instrument_id: norm.instrumentId, trade_date: tradeDate, interval_end: ts,
        source_id: 'eastmoney_klt5_minutes', granularity_seconds: granSec,
        price_u: toFixedU(it.price), avg_u: toFixedU(it.avg), volume_raw: toInt(it.volume), volume_unit: 'share',
      });
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data_minutes_readonly', fileSizeBytes: fs.statSync(fp).size, rowCount: items.length });
    if (ptBuf.length >= 15000) await flushAll();
  }
  await flushAll();

  for (const fp of walkFiles(path.join(REPO_ROOT, 'backtest/data_market_raw'), ['.json'])) {
    const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const rows = Array.isArray(obj.rows) ? obj.rows : [];
    const baseName = path.basename(fp, '.json');
    if (rel.includes('/eastmoney/') || (rel.includes('/tencent/') && obj.meta?.shape === 'minute_bar')) {
      const isIdx = baseName.endsWith('000300') || baseName.endsWith('000985');
      const norm = normalizeInstrument(baseName, isIdx ? 'index' : 'stock');
      instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, asset_type: isIdx ? 'index' : 'stock' });
      const srcId = rel.includes('/eastmoney/') ? 'raw_eastmoney_1m' : 'raw_tencent_1m';
      for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const intervalEnd = toInt(r.intervalEnd || r.intervalStart);
        if (!intervalEnd) continue;
        mBuf.push({
          instrument_id: norm.instrumentId, trade_date: r.tradeDate, interval_end: intervalEnd,
          source_id: srcId, granularity_seconds: 60,
          open_u: toFixedU(r.open), high_u: toFixedU(r.high), low_u: toFixedU(r.low), close_u: toFixedU(r.close),
          volume_raw: toInt(r.volumeRaw), volume_unit: 'share', amount_u: toFixedU(r.amount),
        });
      }
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data_market_raw', fileSizeBytes: fs.statSync(fp).size, rowCount: rows.length });
    if (mBuf.length >= 15000) await flushAll();
  }
  await flushAll();
  return { pricePoints: ptTotal, minuteBars: minTotal };
}

async function migrateBacktestDailyDirs(client, ingested) {
  let totalBars = 0;
  const instBuf = [], barBuf = [], metaBuf = [];
  const flushIfBig = async (force = false) => {
    if (!force && barBuf.length < 30000) return;
    if (instBuf.length) await upsertInstrumentsBatch(client, instBuf.splice(0));
    if (barBuf.length) totalBars += await flushDailyBars(client, barBuf.splice(0));
    if (metaBuf.length) await recordFileIngestBatch(client, metaBuf.splice(0));
  };

  const csvSpecs = [
    { dir: 'backtest/data15', sourceId: 'backtest_data15_hfq', adjust: 'hfq', assetType: 'stock' },
    { dir: 'backtest/data15tr', sourceId: 'backtest_data15_tr', adjust: 'tr', assetType: 'stock' },
    { dir: 'backtest/etf15', sourceId: 'backtest_etf15_hfq', adjust: 'hfq', assetType: 'etf' },
  ];
  for (const sp of csvSpecs) {
    for (const fp of walkFiles(path.join(REPO_ROOT, sp.dir), ['.csv'])) {
      const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
      if (ingested.has(`${rel}|${sha}`)) continue;
      const m = path.basename(fp).match(/^[a-z]+_([0-9]{6})_([^_]+)_/i);
      if (!m) continue;
      const norm = normalizeInstrument(m[1], sp.assetType);
      instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: m[2], asset_type: sp.assetType });
      const { header, rows } = parseCsvLines(fs.readFileSync(fp, 'utf8'));
      const idx = Object.fromEntries(header.map((h, i) => [h, i]));
      for (const r of rows) {
        barBuf.push({
          instrument_id: norm.instrumentId, trade_date: r[idx.date], source_id: sp.sourceId, adjust_flag: sp.adjust,
          open_u: toFixedU(r[idx.open]), high_u: toFixedU(r[idx.high]), low_u: toFixedU(r[idx.low]), close_u: toFixedU(r[idx.close]),
          volume_raw: toInt(r[idx.volume]), volume_unit: 'share', amount_u: toFixedU(r[idx.amount]), amount_unit: 'cny',
        });
      }
      metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: sp.dir, fileSizeBytes: fs.statSync(fp).size, rowCount: rows.length });
      await flushIfBig(false);
    }
  }

  const jsonSpecs = [
    { dir: 'backtest/data15raw', sourceId: 'backtest_data15_raw', adjust: 'raw', volUnit: 'hand', kind: 'raw_arr' },
    { dir: 'backtest/data15qfq', sourceId: 'backtest_data15_qfq', adjust: 'qfq', volUnit: 'hand', kind: 'meta_rows' },
    { dir: 'backtest/data15bank', sourceId: 'backtest_sector_tr', adjust: 'tr', volUnit: 'share', kind: 'meta_rows' },
    { dir: 'backtest/data15retail', sourceId: 'backtest_sector_tr', adjust: 'tr', volUnit: 'share', kind: 'meta_rows' },
    { dir: 'backtest/data15tech', sourceId: 'backtest_sector_tr', adjust: 'tr', volUnit: 'share', kind: 'meta_rows' },
    { dir: 'backtest/data500pit', sourceId: 'backtest_data500pit_tr', adjust: 'tr', volUnit: 'share', kind: 'meta_rows' },
    { dir: 'backtest/data15style', sourceId: 'backtest_data15_style', adjust: 'price', volUnit: 'share', kind: 'style_close' },
  ];
  for (const sp of jsonSpecs) {
    for (const fp of walkFiles(path.join(REPO_ROOT, sp.dir), ['.json'])) {
      const base = path.basename(fp, '.json');
      if (!/^(d_)?[0-9]{6}/.test(base)) continue;
      const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
      if (ingested.has(`${rel}|${sha}`)) continue;
      const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
      let count = 0;
      if (sp.kind === 'raw_arr' && Array.isArray(obj)) {
        const m = base.match(/d_([0-9]{6})_([^_]+)_raw/);
        if (!m) continue;
        const norm = normalizeInstrument(m[1], 'stock');
        instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: m[2], asset_type: 'stock' });
        for (const r of obj) {
          barBuf.push({
            instrument_id: norm.instrumentId, trade_date: r[0], source_id: sp.sourceId, adjust_flag: sp.adjust,
            open_u: toFixedU(r[1]), high_u: toFixedU(r[3]), low_u: toFixedU(r[4]), close_u: toFixedU(r[2]),
            volume_raw: toInt(Number(r[5]) * 100), volume_unit: 'share', amount_u: null, amount_unit: 'cny',
            quality_flags: { orig_vol_unit: 'hand' },
          });
          count++;
        }
      } else if (sp.kind === 'meta_rows' && obj && Array.isArray(obj.rows)) {
        const norm = normalizeInstrument(obj.meta?.code || base.slice(0, 6), 'stock');
        instBuf.push({
          instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code,
          name: obj.meta?.name || null, asset_type: 'stock', industry: obj.meta?.industry || null,
        });
        const cols = obj.cols || ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'];
        const cIdx = Object.fromEntries(cols.map((c, i) => [c, i]));
        for (const r of obj.rows) {
          const closeU = toFixedU(r[cIdx.close]);
          const vol = sp.volUnit === 'hand' ? toInt(Number(r[cIdx.volume]) * 100) : toInt(r[cIdx.volume]);
          barBuf.push({
            instrument_id: norm.instrumentId, trade_date: r[cIdx.date], source_id: sp.sourceId, adjust_flag: sp.adjust,
            open_u: toFixedU(r[cIdx.open]), high_u: toFixedU(r[cIdx.high]), low_u: toFixedU(r[cIdx.low]), close_u: closeU,
            volume_raw: vol, volume_unit: 'share', amount_u: cIdx.amount !== undefined ? toFixedU(r[cIdx.amount]) : null, amount_unit: 'cny',
            quality_flags: (closeU !== null && closeU <= 0) ? { negative_qfq_price: true } : {},
          });
          count++;
        }
      } else if (sp.kind === 'style_close' && Array.isArray(obj)) {
        const m = base.match(/^([0-9]{6})_(.+)$/);
        const norm = normalizeInstrument(m ? m[1] : base.slice(0, 6), 'etf');
        instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: m ? m[2] : null, asset_type: 'etf' });
        for (const r of obj) {
          barBuf.push({
            instrument_id: norm.instrumentId, trade_date: r.date, source_id: sp.sourceId, adjust_flag: sp.adjust,
            open_u: null, high_u: null, low_u: null, close_u: toFixedU(r.close),
            volume_raw: null, volume_unit: 'share', amount_u: null, amount_unit: 'cny',
          });
          count++;
        }
      }
      metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: sp.dir, fileSizeBytes: fs.statSync(fp).size, rowCount: count });
      await flushIfBig(false);
    }
  }
  await flushIfBig(true);
  return totalBars;
}

async function migrateReferenceAndSeasonality(client, ingested) {
  const stats = { seasonalityBars: 0, corpActions: 0, financials: 0, fundflow: 0, macro: 0 };
  const fullDir = path.join(REPO_ROOT, 'backtest/data_seasonality/delivery_20261124/full');
  const instBuf = [], barBuf = [], metaBuf = [];

  const calFp = path.join(fullDir, '01_交易日历_2010_2026.csv');
  if (fs.existsSync(calFp)) {
    const rel = path.relative(REPO_ROOT, calFp), sha = sha256File(calFp);
    if (!ingested.has(`${rel}|${sha}`)) {
      const { header, rows } = parseCsvLines(fs.readFileSync(calFp, 'utf8'));
      const idx = Object.fromEntries(header.map((h, i) => [h, i]));
      for (let i = 0; i < rows.length; i += 2000) {
        const s = rows.slice(i, i + 2000);
        await client.query(
          `INSERT INTO md_trading_session (market, trade_date, status, source)
           SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[])
           ON CONFLICT (market, trade_date) DO UPDATE SET status = EXCLUDED.status`,
          [s.map(() => 'CN_A'), s.map((r) => r[idx.trade_date]), s.map((r) => (r[idx.is_trading] === '1' ? 'open' : 'closed')), s.map((r) => r[idx.source] || 'sina')]
        );
      }
      metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data_seasonality', fileSizeBytes: fs.statSync(calFp).size, rowCount: rows.length });
    }
  }

  for (const item of [
    { name: '02_基准指数_000300_000985.csv', assetType: 'index' },
    { name: '03_行业宽扫_CSI800_2010_2025.csv', assetType: 'sector_index' },
    { name: '04_行业主题_THS_电力零售煤炭.csv', assetType: 'sector_index' },
  ]) {
    const fp = path.join(fullDir, item.name);
    if (!fs.existsSync(fp)) continue;
    const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const { header, rows } = parseCsvLines(fs.readFileSync(fp, 'utf8'));
    const idx = Object.fromEntries(header.map((h, i) => [h, i]));
    for (const r of rows) {
      const norm = normalizeInstrument(r[idx.code], item.assetType);
      instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: r[idx.name] || null, asset_type: item.assetType });
      barBuf.push({
        instrument_id: norm.instrumentId, trade_date: r[idx.date], source_id: 'backtest_seasonality', adjust_flag: 'price',
        open_u: toFixedU(r[idx.open]), high_u: toFixedU(r[idx.high]), low_u: toFixedU(r[idx.low]), close_u: toFixedU(r[idx.close]),
        volume_raw: toInt(r[idx.volume]), volume_unit: 'share', amount_u: toFixedU(r[idx.amount]), amount_unit: r[idx.amount_unit] || 'cny',
        pct_chg: idx.pct_chg !== undefined ? toFloat(r[idx.pct_chg]) : null,
      });
      if (barBuf.length >= 25000) {
        await upsertInstrumentsBatch(client, instBuf.splice(0));
        stats.seasonalityBars += await flushDailyBars(client, barBuf.splice(0));
      }
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data_seasonality', fileSizeBytes: fs.statSync(fp).size, rowCount: rows.length });
  }

  const mergedFp = path.join(fullDir, '10_个股日线_合并审计.csv');
  if (fs.existsSync(mergedFp)) {
    const rel = path.relative(REPO_ROOT, mergedFp), sha = sha256File(mergedFp);
    if (!ingested.has(`${rel}|${sha}`)) {
      const { header, rows } = parseCsvLines(fs.readFileSync(mergedFp, 'utf8'));
      const idx = Object.fromEntries(header.map((h, i) => [h, i]));
      for (const r of rows) {
        const norm = normalizeInstrument(r[idx.code], 'stock');
        instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: r[idx.name], asset_type: 'stock', industry: r[idx.research_industry] || null });
        const common = {
          instrument_id: norm.instrumentId, trade_date: r[idx.date], source_id: 'backtest_seasonality',
          volume_raw: toInt(r[idx.volume]), volume_unit: 'share', amount_u: toFixedU(r[idx.amount]), amount_unit: 'cny',
          turnover: toFloat(r[idx.turnover]), outstanding_share: toFloat(r[idx.outstanding_share]),
          factor_qfq: toFloat(r[idx.factor_qfq]), factor_hfq: toFloat(r[idx.factor_hfq]),
        };
        barBuf.push({ ...common, adjust_flag: 'raw', open_u: toFixedU(r[idx.open]), high_u: toFixedU(r[idx.high]), low_u: toFixedU(r[idx.low]), close_u: toFixedU(r[idx.close]), pct_chg: toFloat(r[idx.ret_raw]) });
        barBuf.push({ ...common, adjust_flag: 'qfq', open_u: toFixedU(r[idx.qfq_open]), high_u: toFixedU(r[idx.qfq_high]), low_u: toFixedU(r[idx.qfq_low]), close_u: toFixedU(r[idx.qfq_close]), pct_chg: toFloat(r[idx.ret_qfq]) });
        barBuf.push({ ...common, adjust_flag: 'hfq', open_u: toFixedU(r[idx.hfq_open]), high_u: toFixedU(r[idx.hfq_high]), low_u: toFixedU(r[idx.hfq_low]), close_u: toFixedU(r[idx.hfq_close]), pct_chg: toFloat(r[idx.ret_hfq]) });
        if (barBuf.length >= 25000) {
          await upsertInstrumentsBatch(client, instBuf.splice(0));
          stats.seasonalityBars += await flushDailyBars(client, barBuf.splice(0));
        }
      }
      metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data_seasonality', fileSizeBytes: fs.statSync(mergedFp).size, rowCount: rows.length * 3 });
    }
  }
  if (instBuf.length) await upsertInstrumentsBatch(client, instBuf.splice(0));
  if (barBuf.length) stats.seasonalityBars += await flushDailyBars(client, barBuf.splice(0));

  // 分红配股批量写入
  const divRows = [];
  for (const fp of walkFiles(path.join(REPO_ROOT, 'backtest/data15div'), ['.json'])) {
    const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const m = path.basename(fp).match(/^([0-9]{6})_([^_.]+)(_sina)?\.json$/);
    if (!m) continue;
    const norm = normalizeInstrument(m[1], 'stock');
    instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: m[2], asset_type: 'stock' });
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const srcId = m[3] ? 'data15div_sina' : 'data15div_em';
    let cnt = 0;
    const pushItem = (exDate, type, cashU, raw) => { divRows.push({ instrument_id: norm.instrumentId, ex_date: exDate, action_type: type, source_id: srcId, cash_u: cashU, raw }); cnt++; };
    if (Array.isArray(obj)) {
      for (const d of obj) if (d.date) pushItem(d.date, 'dividend', toFixedU((Number(d.d) || 0) / 10), d);
    } else if (obj && typeof obj === 'object') {
      for (const d of obj.dividends || []) if (d.date) pushItem(d.date, 'dividend', toFixedU((Number(d.d) || 0) / 10), d);
      for (const p of obj.placements || []) if (p.date) pushItem(p.date, 'placement', null, p);
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data15div', fileSizeBytes: fs.statSync(fp).size, rowCount: cnt });
  }
  if (instBuf.length) await upsertInstrumentsBatch(client, instBuf.splice(0));
  if (divRows.length) {
    const dMap = new Map();
    for (const r of divRows) dMap.set(`${r.instrument_id}|${r.ex_date}|${r.action_type}|${r.source_id}`, r);
    const dedupDiv = [...dMap.values()];
    await client.query(
      `INSERT INTO md_corporate_action (instrument_id, ex_date, action_type, source_id, cash_dividend_per_share_u, raw_fields_json, capture_id)
       SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::jsonb[],$7::text[])
       ON CONFLICT (instrument_id, ex_date, action_type, source_id) DO UPDATE SET
         cash_dividend_per_share_u = COALESCE(EXCLUDED.cash_dividend_per_share_u, md_corporate_action.cash_dividend_per_share_u),
         raw_fields_json = md_corporate_action.raw_fields_json || EXCLUDED.raw_fields_json`,
      [
        dedupDiv.map((r) => r.instrument_id), dedupDiv.map((r) => r.ex_date), dedupDiv.map((r) => r.action_type),
        dedupDiv.map((r) => r.source_id), dedupDiv.map((r) => r.cash_u), dedupDiv.map((r) => JSON.stringify(r.raw)), dedupDiv.map(() => BATCH_CAP),
      ]
    );
    stats.corpActions = dedupDiv.length;
  }

  // 季度财务批量写入
  const finRows = [];
  for (const fp of walkFiles(path.join(REPO_ROOT, 'backtest/data15fund'), ['.json'])) {
    const rel = path.relative(REPO_ROOT, fp), sha = sha256File(fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const m = path.basename(fp).match(/^([0-9]{6})_([^.]+)\.json$/);
    if (!m) continue;
    const norm = normalizeInstrument(m[1], 'stock');
    instBuf.push({ instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, name: m[2], asset_type: 'stock' });
    const arr = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (Array.isArray(arr)) {
      for (const r of arr) if (r.qdate) finRows.push({ instrument_id: norm.instrumentId, ...r });
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'data15fund', fileSizeBytes: fs.statSync(fp).size, rowCount: Array.isArray(arr) ? arr.length : 0 });
  }
  if (instBuf.length) await upsertInstrumentsBatch(client, instBuf.splice(0));
  if (finRows.length) {
    const fMap = new Map();
    for (const r of finRows) fMap.set(`${r.instrument_id}|${r.qdate}`, r);
    const s = [...fMap.values()];
    await client.query(
      `INSERT INTO md_financial_quarterly (instrument_id, qdate, report_date, notice_date, roe, np, np_yoy, rev_yoy, metrics_json)
       SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::double precision[],$6::double precision[],$7::double precision[],$8::double precision[],$9::jsonb[])
       ON CONFLICT (instrument_id, qdate) DO UPDATE SET
         report_date = COALESCE(EXCLUDED.report_date, md_financial_quarterly.report_date),
         notice_date = COALESCE(EXCLUDED.notice_date, md_financial_quarterly.notice_date),
         roe = COALESCE(EXCLUDED.roe, md_financial_quarterly.roe),
         np = COALESCE(EXCLUDED.np, md_financial_quarterly.np),
         np_yoy = COALESCE(EXCLUDED.np_yoy, md_financial_quarterly.np_yoy),
         rev_yoy = COALESCE(EXCLUDED.rev_yoy, md_financial_quarterly.rev_yoy),
         metrics_json = md_financial_quarterly.metrics_json || EXCLUDED.metrics_json`,
      [
        s.map((r) => r.instrument_id), s.map((r) => r.qdate), s.map((r) => r.reportDate || null), s.map((r) => r.noticeDate || null),
        s.map((r) => toFloat(r.roe)), s.map((r) => toFloat(r.np)), s.map((r) => toFloat(r.npYoY)), s.map((r) => toFloat(r.revYoY)),
        s.map((r) => JSON.stringify(r)),
      ]
    );
    stats.financials = s.length;
  }

  // 资金流缓存批量写入
  const ffFp = path.join(REPO_ROOT, 'backtest/fundflow_cache.json');
  if (fs.existsSync(ffFp)) {
    const rel = path.relative(REPO_ROOT, ffFp), sha = sha256File(ffFp);
    if (!ingested.has(`${rel}|${sha}`)) {
      const obj = JSON.parse(fs.readFileSync(ffFp, 'utf8'));
      const entries = Object.entries(obj.stocks || {});
      const dateKey = obj.date || 'unknown';
      const ffInst = entries.map(([code]) => {
        const norm = normalizeInstrument(code, 'stock');
        return { instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code, asset_type: 'stock' };
      });
      await upsertInstrumentsBatch(client, ffInst);
      await client.query(
        `INSERT INTO md_fundflow_daily (instrument_id, trade_date, flow_json)
         SELECT * FROM UNNEST($1::text[],$2::text[],$3::jsonb[])
         ON CONFLICT (instrument_id, trade_date) DO UPDATE SET flow_json = md_fundflow_daily.flow_json || EXCLUDED.flow_json`,
        [ffInst.map((i) => i.instrument_id), ffInst.map(() => dateKey), entries.map(([, v]) => JSON.stringify(v))]
      );
      stats.fundflow = entries.length;
      metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'fundflow_cache', fileSizeBytes: fs.statSync(ffFp).size, rowCount: entries.length });
    }
  }

  // 宏观与时间线批量写入
  const macroFiles = [
    { domain: 'enso_roni', fp: path.join(REPO_ROOT, 'backtest/data15enso/roni.json') },
    { domain: 'seasonality_timeline', fp: path.join(fullDir, '15_时间线修订_v2.json') },
    { domain: 'seasonality_timeline', fp: path.join(fullDir, '2025消费与秋冬能源事前时间线.json') },
    { domain: 'seasonality_timeline', fp: path.join(fullDir, '2026电力事前时间线.json') },
    ...walkFiles(path.join(REPO_ROOT, 'backtest/data_sector_pit'), ['.json']).map((fp) => ({ domain: 'sector_pit', fp })),
  ];
  for (const mf of macroFiles) {
    if (!fs.existsSync(mf.fp)) continue;
    const rel = path.relative(REPO_ROOT, mf.fp), sha = sha256File(mf.fp);
    if (ingested.has(`${rel}|${sha}`)) continue;
    const obj = JSON.parse(fs.readFileSync(mf.fp, 'utf8'));
    await client.query(
      `INSERT INTO md_macro_timeline (domain, event_key, event_date, payload_json) VALUES ($1,$2,$3,$4::jsonb)
       ON CONFLICT (domain, event_key) DO UPDATE SET payload_json = md_macro_timeline.payload_json || EXCLUDED.payload_json`,
      [mf.domain, path.basename(mf.fp), null, JSON.stringify(obj)]
    );
    stats.macro++;
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: mf.domain, fileSizeBytes: fs.statSync(mf.fp).size, rowCount: 1 });
  }

  if (metaBuf.length) await recordFileIngestBatch(client, metaBuf.splice(0));
  return stats;
}

export async function migrateAllMarketFiles(client, { onlyRef = false } = {}) {
  await registerBaseMetadata(client);
  const ingested = await loadIngestedSet(client);
  if (onlyRef) {
    const ref = await migrateReferenceAndSeasonality(client, ingested);
    return { ref };
  }
  const intraday = await migrateIntradayDirs(client, ingested);
  const dailyBars = await migrateBacktestDailyDirs(client, ingested);
  const ref = await migrateReferenceAndSeasonality(client, ingested);
  return { intraday, dailyBars, ref };
}
