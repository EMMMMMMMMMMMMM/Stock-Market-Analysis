/**
 * Neon 数据库迁移公共工具模块
 * 负责加载 .env.local 凭证、建立连接、SHA256 幂等审计、代码规范化与定点数转换
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client, Pool } = require('../../../server/node_modules/pg');

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const SOURCE_MACHINE = `${os.hostname()}-${os.platform()}`;

/** 将连接串中的 sslmode=require 规范化为 verify-full，消除 pg v8 警告并兼容 pg v9 */
export function normalizePgUrl(url) {
  if (!url || !/^postgres(ql)?:\/\//i.test(url)) return url;
  return url.replace(/([?&])sslmode=(prefer|require|verify-ca)(?=&|$)/gi, '$1sslmode=verify-full');
}

/**
 * 读取根目录 .env.local（若不存在则回退 .env）
 */
export function loadNeonEnv() {
  const candidates = [path.join(REPO_ROOT, '.env.local'), path.join(REPO_ROOT, '.env')];
  const envMap = {};
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const idx = line.indexOf('=');
      const k = line.slice(0, idx).trim();
      let v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k.startsWith('DATABASE_URL')) v = normalizePgUrl(v);
      if (!(k in envMap)) envMap[k] = v;
    }
  }
  return envMap;
}

export function createUnpooledClient() {
  const env = loadNeonEnv();
  const cs = normalizePgUrl(process.env.DATABASE_URL_UNPOOLED || env.DATABASE_URL_UNPOOLED || env.DATABASE_URL);
  if (!cs) throw new Error('未找到 DATABASE_URL_UNPOOLED 或 DATABASE_URL，请确认已执行 neon deploy');
  return new Client({ connectionString: cs });
}

export function createPooledPool() {
  const env = loadNeonEnv();
  const cs = normalizePgUrl(process.env.DATABASE_URL || env.DATABASE_URL);
  if (!cs) throw new Error('未找到 DATABASE_URL，请确认已执行 neon deploy');
  return new Pool({ connectionString: cs, max: 6 });
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(absPath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** 一次性加载已入库文件指纹集合，消除逐文件查询的跨海网络往返 */
export async function loadIngestedSet(client) {
  const r = await client.query(`SELECT rel_path, content_sha256 FROM meta_ingest_batch WHERE status = 'done'`);
  const set = new Set();
  for (const row of r.rows) set.add(`${row.rel_path}|${row.content_sha256}`);
  return set;
}

export async function isFileIngested(client, relPath, sha256, cacheSet = null) {
  const key = `${relPath}|${sha256}`;
  if (cacheSet) return cacheSet.has(key);
  const r = await client.query(
    `SELECT 1 FROM meta_ingest_batch WHERE rel_path = $1 AND content_sha256 = $2 AND status = 'done'`,
    [relPath, sha256]
  );
  return r.rowCount > 0;
}

export async function recordFileIngest(client, { relPath, sha256, datasetGroup, fileSizeBytes, rowCount, status = 'done', metaJson = {} }) {
  await recordFileIngestBatch(client, [{ relPath, sha256, datasetGroup, fileSizeBytes, rowCount, status, metaJson }]);
}

/** 批量写入 meta_ingest_batch（500 条一次往返） */
export async function recordFileIngestBatch(client, items) {
  if (!items.length) return;
  const dedup = new Map();
  for (const it of items) dedup.set(`${it.relPath}|${it.sha256}`, it);
  const rows = [...dedup.values()];
  const CHUNK = 500;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const s = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO meta_ingest_batch (rel_path, content_sha256, dataset_group, source_machine, file_size_bytes, row_count, status, meta_json)
       SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::bigint[],$7::text[],$8::jsonb[])
       ON CONFLICT (rel_path, content_sha256) DO UPDATE SET
         row_count = GREATEST(meta_ingest_batch.row_count, EXCLUDED.row_count),
         status = EXCLUDED.status,
         meta_json = meta_ingest_batch.meta_json || EXCLUDED.meta_json,
         last_seen_at = NOW()`,
      [
        s.map((r) => r.relPath), s.map((r) => r.sha256), s.map((r) => r.datasetGroup),
        s.map(() => SOURCE_MACHINE), s.map((r) => r.fileSizeBytes || 0), s.map((r) => r.rowCount || 0),
        s.map((r) => r.status || 'done'), s.map((r) => JSON.stringify(r.metaJson || {})),
      ]
    );
  }
}

/**
 * 价格/金额转 1e4 定点数（对齐 market_local_pilot.db _u 规范）
 */
export function toFixedU(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 10000);
}

export function toInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n);
}

export function toFloat(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * 规范化证券/指数 instrument_id，与 market_local_pilot.db 保持一致
 */
export function normalizeInstrument(rawCode, assetType = 'stock') {
  const s = String(rawCode || '').trim().toUpperCase();
  if (/^(SH|SZ|BJ|IDX|THS)\.[A-Z0-9]+$/.test(s)) {
    const [ex, code] = s.split('.');
    return { instrumentId: s, exchange: ex, code };
  }
  const m = s.match(/^(SH|SZ|BJ)([0-9]{6})$/);
  if (m) return { instrumentId: `${m[1]}.${m[2]}`, exchange: m[1], code: m[2] };
  const code6 = s.replace(/[^0-9A-Z]/g, '');
  if (assetType === 'sector_index' && code6.startsWith('88')) {
    return { instrumentId: `THS.${code6}`, exchange: 'THS', code: code6 };
  }
  if (assetType === 'index' || assetType === 'sector_index') {
    if (code6.startsWith('399')) return { instrumentId: `SZ.${code6}`, exchange: 'SZ', code: code6 };
    if (code6.startsWith('000')) return { instrumentId: `SH.${code6}`, exchange: 'SH', code: code6 };
    return { instrumentId: `IDX.${code6}`, exchange: 'IDX', code: code6 };
  }
  if (assetType === 'etf') {
    const ex = code6.startsWith('5') ? 'SH' : (code6.startsWith('1') ? 'SZ' : 'UNKNOWN');
    return { instrumentId: `${ex}.${code6}`, exchange: ex, code: code6 };
  }
  let ex = 'UNKNOWN';
  if (/^(60|68|90)/.test(code6)) ex = 'SH';
  else if (/^(00|30|20)/.test(code6)) ex = 'SZ';
  else if (/^(4|8|92)/.test(code6)) ex = 'BJ';
  return { instrumentId: `${ex}.${code6}`, exchange: ex, code: code6 };
}

export async function ensureSource(client, src) {
  await client.query(
    `INSERT INTO md_source (source_id, provider, feed, granularity, shape, clock_semantics, volume_unit)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (source_id) DO NOTHING`,
    [src.source_id, src.provider, src.feed, src.granularity, src.shape, src.clock_semantics, src.volume_unit]
  );
}

export async function ensureCapture(client, cap) {
  await client.query(
    `INSERT INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (capture_id) DO NOTHING`,
    [
      cap.capture_id, cap.source, cap.endpoint, cap.params_hash,
      cap.source_time ?? null, cap.request_at, cap.received_at,
      cap.content_hash, cap.raw_ref, cap.shape, cap.granularity_seconds ?? null, cap.status || 'validated'
    ]
  );
}

export async function upsertInstrumentsBatch(client, items) {
  if (!items.length) return;
  const dedup = new Map();
  for (const it of items) {
    const prev = dedup.get(it.instrument_id);
    dedup.set(it.instrument_id, {
      instrument_id: it.instrument_id,
      exchange: it.exchange || prev?.exchange || 'UNKNOWN',
      code: it.code || prev?.code || '',
      name: it.name || prev?.name || null,
      asset_type: it.asset_type || prev?.asset_type || 'unknown',
      identity_basis: it.identity_basis || prev?.identity_basis || 'migration',
      listed_from: it.listed_from || prev?.listed_from || null,
      listed_to: it.listed_to || prev?.listed_to || null,
      board: it.board || prev?.board || null,
      industry: it.industry || prev?.industry || null,
      extra_json: { ...(prev?.extra_json || {}), ...(it.extra_json || {}) },
    });
  }
  const rows = [...dedup.values()];
  const CHUNK = 1000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    await client.query(
      `INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis, listed_from, listed_to, board, industry, extra_json)
       SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::text[],$7::text[],$8::text[],$9::text[],$10::text[],$11::jsonb[])
       ON CONFLICT (instrument_id) DO UPDATE SET
         name = COALESCE(EXCLUDED.name, md_instrument.name),
         asset_type = CASE WHEN md_instrument.asset_type = 'unknown' THEN EXCLUDED.asset_type ELSE md_instrument.asset_type END,
         listed_from = COALESCE(EXCLUDED.listed_from, md_instrument.listed_from),
         listed_to = COALESCE(EXCLUDED.listed_to, md_instrument.listed_to),
         board = COALESCE(EXCLUDED.board, md_instrument.board),
         industry = COALESCE(EXCLUDED.industry, md_instrument.industry),
         extra_json = md_instrument.extra_json || EXCLUDED.extra_json`,
      [
        slice.map((r) => r.instrument_id),
        slice.map((r) => r.exchange),
        slice.map((r) => r.code),
        slice.map((r) => r.name),
        slice.map((r) => r.asset_type),
        slice.map((r) => r.identity_basis),
        slice.map((r) => r.listed_from),
        slice.map((r) => r.listed_to),
        slice.map((r) => r.board),
        slice.map((r) => r.industry),
        slice.map((r) => JSON.stringify(r.extra_json || {})),
      ]
    );
  }
}
