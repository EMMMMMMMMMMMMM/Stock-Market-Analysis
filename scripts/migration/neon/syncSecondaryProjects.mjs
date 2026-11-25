/**
 * Neon Free 套餐多项目分库同步脚本（方案二：零费用绕开 Object Storage 403）
 * - Project 2 (DATABASE_URL_CSI500): 承接 data500pit 剩余 772 只中证 500 股票日 K（1 GB 专库，紧凑 BRIN 索引）
 * - Project 3 (DATABASE_URL_OUTPUTS): 承接 backtest/output* 全部 28 个目录（1 GB 专库，利用 PG TOAST 自动压缩）
 * 支持跨电脑 SHA256 秒跳去重与字段级无损合并，严格只读本地文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  REPO_ROOT, SOURCE_MACHINE, loadNeonEnv, createUnpooledClient,
  sha256File, loadIngestedSet, recordFileIngestBatch,
  toFixedU, toInt, normalizeInstrument, ensureSource, ensureCapture, upsertInstrumentsBatch,
} from './neonClient.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('../../../server/node_modules/pg');

const NOW_MS = Date.now();
const BATCH_CAP = 'cap_neon_secondary_v1';

async function initSchema(client) {
  const sql = fs.readFileSync(path.join(REPO_ROOT, 'scripts/migration/neon/001_init_schema.sql'), 'utf8');
  await client.query(sql);
}

/** 迁移剩余 data500pit 到 Project 2 */
async function syncCsi500Project(primarySet, csiClient) {
  await initSchema(csiClient);
  await ensureSource(csiClient, {
    source_id: 'backtest_data500pit_tr', provider: 'tencent_em', feed: 'csi500_pit_tr',
    granularity: '1d', shape: 'daily_bar', clock_semantics: 'trade_date', volume_unit: 'share',
  });
  await ensureCapture(csiClient, {
    capture_id: BATCH_CAP, source: 'neon_migration', endpoint: 'csi500_secondary',
    params_hash: 'csi500_v1', request_at: NOW_MS, received_at: NOW_MS,
    content_hash: 'csi500_v1', raw_ref: 'backtest/data500pit', shape: 'batch', status: 'validated',
  });

  // 合并主库和分库指纹：已在主库的前 228 个及已传进分库的自动跳过
  const secondarySet = await loadIngestedSet(csiClient);

  const dir = path.join(REPO_ROOT, 'backtest/data500pit');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && /^[0-9]{6}/.test(f)).sort();

  const instBuf = [], barBuf = [], metaBuf = [];
  let totalBars = 0, uploadedFiles = 0, skippedFiles = 0;

  const flush = async (force = false) => {
    if (!force && barBuf.length < 25000) return;
    if (instBuf.length) await upsertInstrumentsBatch(csiClient, instBuf.splice(0));
    if (barBuf.length) {
      const dedup = new Map();
      for (const b of barBuf.splice(0)) {
        if (!b.instrument_id || !b.trade_date || b.close_u === null) continue;
        dedup.set(`${b.instrument_id}|${b.trade_date}|${b.source_id}|${b.adjust_flag}|1`, b);
      }
      const rows = [...dedup.values()];
      for (let i = 0; i < rows.length; i += 4000) {
        const s = rows.slice(i, i + 4000);
        await csiClient.query(
          `INSERT INTO md_daily_bar (
            instrument_id, trade_date, source_id, adjust_flag, revision,
            open_u, high_u, low_u, close_u, volume_raw, volume_unit, amount_u, amount_unit,
            trade_status, is_st, quality_flags, first_seen_at, available_at, capture_id
          )
          SELECT * FROM UNNEST(
            $1::text[],$2::date[],$3::text[],$4::text[],$5::int[],
            $6::bigint[],$7::bigint[],$8::bigint[],$9::bigint[],$10::bigint[],$11::text[],$12::bigint[],$13::text[],
            $14::text[],$15::int[],$16::jsonb[],$17::bigint[],$18::bigint[],$19::text[]
          )
          ON CONFLICT (instrument_id, trade_date, source_id, adjust_flag, revision) DO UPDATE SET
            open_u = COALESCE(EXCLUDED.open_u, md_daily_bar.open_u),
            high_u = COALESCE(EXCLUDED.high_u, md_daily_bar.high_u),
            low_u = COALESCE(EXCLUDED.low_u, md_daily_bar.low_u),
            close_u = COALESCE(EXCLUDED.close_u, md_daily_bar.close_u),
            volume_raw = COALESCE(EXCLUDED.volume_raw, md_daily_bar.volume_raw),
            amount_u = COALESCE(EXCLUDED.amount_u, md_daily_bar.amount_u)`,
          [
            s.map((r) => r.instrument_id), s.map((r) => r.trade_date), s.map((r) => r.source_id),
            s.map((r) => r.adjust_flag), s.map(() => 1),
            s.map((r) => r.open_u), s.map((r) => r.high_u), s.map((r) => r.low_u), s.map((r) => r.close_u),
            s.map((r) => r.volume_raw), s.map(() => 'share'), s.map((r) => r.amount_u), s.map(() => 'cny'),
            s.map(() => 'normal'), s.map(() => 0), s.map(() => '{}'),
            s.map(() => NOW_MS), s.map(() => NOW_MS), s.map(() => BATCH_CAP),
          ]
        );
      }
      totalBars += rows.length;
    }
    if (metaBuf.length) await recordFileIngestBatch(csiClient, metaBuf.splice(0));
  };

  for (const f of files) {
    const fp = path.join(dir, f);
    const rel = path.relative(REPO_ROOT, fp);
    const sha = sha256File(fp);
    if (primarySet.has(`${rel}|${sha}`) || secondarySet.has(`${rel}|${sha}`)) {
      skippedFiles++;
      continue;
    }
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!obj || !Array.isArray(obj.rows)) continue;
    const norm = normalizeInstrument(obj.meta?.code || f.slice(0, 6), 'stock');
    instBuf.push({
      instrument_id: norm.instrumentId, exchange: norm.exchange, code: norm.code,
      name: obj.meta?.name || null, asset_type: 'stock', industry: obj.meta?.industry || null,
    });
    const cols = obj.cols || ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'];
    const cIdx = Object.fromEntries(cols.map((c, i) => [c, i]));
    for (const r of obj.rows) {
      barBuf.push({
        instrument_id: norm.instrumentId, trade_date: r[cIdx.date],
        source_id: 'backtest_data500pit_tr', adjust_flag: 'tr',
        open_u: toFixedU(r[cIdx.open]), high_u: toFixedU(r[cIdx.high]),
        low_u: toFixedU(r[cIdx.low]), close_u: toFixedU(r[cIdx.close]),
        volume_raw: toInt(r[cIdx.volume]), amount_u: cIdx.amount !== undefined ? toFixedU(r[cIdx.amount]) : null,
      });
    }
    metaBuf.push({ relPath: rel, sha256: sha, datasetGroup: 'backtest/data500pit', fileSizeBytes: fs.statSync(fp).size, rowCount: obj.rows.length });
    uploadedFiles++;
    await flush(false);
  }
  await flush(true);

  const sz = await csiClient.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size`);
  const cnt = await csiClient.query(`SELECT COUNT(*)::bigint AS bars FROM md_daily_bar`);
  return { uploadedFiles, skippedFiles, totalBarsInserted: totalBars, dbBarsTotal: Number(cnt.rows[0].bars), dbSize: sz.rows[0].db_size };
}

/** 迁移全部 28 个 backtest/output* 目录到 Project 3（利用 PG TOAST 自动压缩） */
async function syncOutputsProject(outClient) {
  await initSchema(outClient);
  const ingested = await loadIngestedSet(outClient);
  const btDir = path.join(REPO_ROOT, 'backtest');
  const files = [];
  for (const ent of fs.readdirSync(btDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !ent.name.startsWith('output')) continue;
    const stack = [path.join(btDir, ent.name)];
    while (stack.length) {
      const cur = stack.pop();
      for (const sub of fs.readdirSync(cur, { withFileTypes: true })) {
        if (sub.name.startsWith('.') || sub.isSymbolicLink()) continue;
        const fp = path.join(cur, sub.name);
        if (sub.isDirectory()) stack.push(fp);
        else if (sub.isFile()) files.push({ outputDir: ent.name, fp });
      }
    }
  }
  files.sort((a, b) => a.fp.localeCompare(b.fp));

  let uploaded = 0, skipped = 0, failed = 0;
  let batch = [], batchBytes = 0;

  const flush = async () => {
    if (!batch.length) return;
    const s = batch.splice(0);
    batchBytes = 0;
    await outClient.query(
      `INSERT INTO research_artifact_payload (rel_path, content_sha256, output_dir, file_ext, file_size_bytes, payload_json, payload_text, source_machine)
       SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::jsonb[],$7::text[],$8::text[])
       ON CONFLICT (rel_path, content_sha256) DO NOTHING`,
      [
        s.map((r) => r.relPath), s.map((r) => r.sha256), s.map((r) => r.outputDir),
        s.map((r) => r.ext), s.map((r) => r.size),
        s.map((r) => r.payloadJson), s.map((r) => r.payloadText), s.map(() => SOURCE_MACHINE),
      ]
    );
    await recordFileIngestBatch(outClient, s.map((r) => ({
      relPath: r.relPath, sha256: r.sha256, datasetGroup: `output:${r.outputDir}`, fileSizeBytes: r.size, rowCount: 1,
    })));
    uploaded += s.length;
  };

  for (const { outputDir, fp } of files) {
    const relPath = path.relative(REPO_ROOT, fp);
    const sha256 = sha256File(fp);
    if (ingested.has(`${relPath}|${sha256}`)) { skipped++; continue; }
    const size = fs.statSync(fp).size;
    const ext = path.extname(fp).toLowerCase() || '(no_ext)';
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      // 仅对 <= 64KB 的 JSON 额外存 JSONB 便于直接 SQL 过滤，其余统一存 TEXT 走 PG TOAST 高压缩省空间
      let payloadJson = null;
      let payloadText = raw;
      if (ext === '.json' && size <= 65536) {
        try { JSON.parse(raw); payloadJson = raw; payloadText = null; } catch {}
      }
      batch.push({ relPath, sha256, outputDir, ext, size, payloadJson, payloadText });
      batchBytes += size;
      if (batch.length >= 25 || batchBytes >= 4 * 1024 * 1024) await flush();
    } catch (err) {
      failed++;
      console.error(`[OUT_ERR] ${relPath}:`, err.message);
    }
  }
  await flush();

  const sz = await outClient.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size`);
  const cnt = await outClient.query(`SELECT COUNT(*)::int AS files FROM research_artifact_payload`);
  return { totalFiles: files.length, uploaded, skipped, failed, dbFilesTotal: cnt.rows[0].files, dbSize: sz.rows[0].db_size };
}

async function main() {
  const env = loadNeonEnv();
  const csiUrl = process.env.DATABASE_URL_CSI500 || env.DATABASE_URL_CSI500;
  const outUrl = process.env.DATABASE_URL_OUTPUTS || env.DATABASE_URL_OUTPUTS;
  if (!csiUrl && !outUrl) {
    throw new Error('未在 .env.local 中找到 DATABASE_URL_CSI500 或 DATABASE_URL_OUTPUTS');
  }

  const report = {};
  if (csiUrl) {
    // 仅在开始时读一次主库指纹后立即关闭主库连接，避免上传期间主库 5 分钟空闲休眠触发 57P01
    const primary = createUnpooledClient();
    await primary.connect();
    let primarySet;
    try {
      primarySet = await loadIngestedSet(primary);
    } finally {
      await primary.end().catch(() => {});
    }
    const csi = new Client({ connectionString: csiUrl });
    csi.on('error', (e) => console.error('[CSI_CLIENT_ERR]', e.message));
    await csi.connect();
    try {
      report.csi500 = await syncCsi500Project(primarySet, csi);
    } finally {
      await csi.end().catch(() => {});
    }
  }
  if (outUrl) {
    const out = new Client({ connectionString: outUrl });
    out.on('error', (e) => console.error('[OUT_CLIENT_ERR]', e.message));
    await out.connect();
    try {
      report.outputs = await syncOutputsProject(out);
    } finally {
      await out.end().catch(() => {});
    }
  }
  console.log('SECONDARY_SYNC_OK:', JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('SECONDARY_SYNC_FATAL:', err);
  process.exit(1);
});
