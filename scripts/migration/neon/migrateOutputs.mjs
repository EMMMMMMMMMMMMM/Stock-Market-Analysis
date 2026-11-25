/**
 * 方案 B：将 backtest/output* 全部 28 个研究产物目录幂等归档入 Neon
 * 主键为 (rel_path, content_sha256)：
 *   - 两台电脑上传相同文件 -> 内存指纹秒跳不重复存储
 *   - 相同路径但内容有差异 -> 双版本并存不互相覆盖
 * 严格跳过 data_backups/，且对所有本地文件只读不改。
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, SOURCE_MACHINE, sha256File, loadIngestedSet, recordFileIngestBatch } from './neonClient.mjs';

function listOutputFiles() {
  const btDir = path.join(REPO_ROOT, 'backtest');
  const files = [];
  for (const ent of fs.readdirSync(btDir, { withFileTypes: true })) {
    if (!ent.isDirectory() || !ent.name.startsWith('output')) continue;
    const rootOut = path.join(btDir, ent.name);
    const stack = [rootOut];
    while (stack.length) {
      const cur = stack.pop();
      for (const sub of fs.readdirSync(cur, { withFileTypes: true })) {
        if (sub.name.startsWith('.')) continue;
        const fp = path.join(cur, sub.name);
        if (sub.isDirectory()) stack.push(fp);
        else files.push({ outputDir: ent.name, fp });
      }
    }
  }
  return files.sort((a, b) => a.fp.localeCompare(b.fp));
}

async function flushArtifacts(client, batch) {
  if (!batch.length) return;
  await client.query(
    `INSERT INTO research_artifact_payload (rel_path, content_sha256, output_dir, file_ext, file_size_bytes, payload_json, payload_text, source_machine)
     SELECT * FROM UNNEST($1::text[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::jsonb[],$7::text[],$8::text[])
     ON CONFLICT (rel_path, content_sha256) DO NOTHING`,
    [
      batch.map((b) => b.relPath), batch.map((b) => b.sha256), batch.map((b) => b.outputDir),
      batch.map((b) => b.ext), batch.map((b) => b.size),
      batch.map((b) => b.payloadJson), batch.map((b) => b.payloadText), batch.map(() => SOURCE_MACHINE),
    ]
  );
  await recordFileIngestBatch(client, batch.map((b) => ({
    relPath: b.relPath, sha256: b.sha256, datasetGroup: `output:${b.outputDir}`,
    fileSizeBytes: b.size, rowCount: 1,
  })));
}

export async function migrateAllOutputs(client) {
  const files = listOutputFiles();
  const ingested = await loadIngestedSet(client);
  let inserted = 0, skipped = 0, failed = 0;
  let quotaError = null;
  let batch = [];
  let batchBytes = 0;

  for (const { outputDir, fp } of files) {
    const relPath = path.relative(REPO_ROOT, fp);
    const stat = fs.statSync(fp);
    const sha256 = sha256File(fp);
    if (ingested.has(`${relPath}|${sha256}`)) {
      skipped++;
      continue;
    }
    const ext = path.extname(fp).toLowerCase() || '(no_ext)';
    let payloadJson = null;
    let payloadText = null;
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      if (ext === '.json') {
        try { JSON.parse(raw); payloadJson = raw; } catch { payloadText = raw; }
      } else {
        payloadText = raw;
      }
      batch.push({ relPath, sha256, outputDir, ext, size: stat.size, payloadJson, payloadText });
      batchBytes += stat.size;
      if (batch.length >= 25 || batchBytes >= 4 * 1024 * 1024) {
        await flushArtifacts(client, batch);
        inserted += batch.length;
        batch = [];
        batchBytes = 0;
      }
    } catch (err) {
      failed++;
      const msg = String(err?.message || err);
      if (/quota|size limit|exceeded|out of space|53100|53200/i.test(msg)) {
        quotaError = { relPath, message: msg };
        batch = [];
        break;
      }
      batch = [];
      batchBytes = 0;
    }
  }
  if (batch.length && !quotaError) {
    try {
      await flushArtifacts(client, batch);
      inserted += batch.length;
    } catch (err) {
      failed += batch.length;
      const msg = String(err?.message || err);
      if (/quota|size limit|exceeded|out of space|53100|53200/i.test(msg)) {
        quotaError = { relPath: batch[0]?.relPath, message: msg };
      }
    }
  }
  return { totalFiles: files.length, inserted, skipped, failed, quotaError };
}
