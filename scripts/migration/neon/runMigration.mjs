/**
 * Neon 全盘迁移统一入口脚本
 * 用法：
 *   node scripts/migration/neon/runMigration.mjs --stage=sqlite|market|outputs|all
 *   node scripts/migration/neon/runMigration.mjs --verify
 */

import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, createUnpooledClient } from './neonClient.mjs';
import { migrateAllSqliteDbs } from './migrateSqlite.mjs';
import { migrateAllMarketFiles } from './migrateMarketFiles.mjs';
import { migrateAllOutputs } from './migrateOutputs.mjs';

function parseArgs() {
  const args = process.argv.slice(2);
  const stageArg = args.find((a) => a.startsWith('--stage='));
  const hasVerify = args.includes('--verify');
  return {
    initSchema: args.includes('--init-schema'),
    stage: stageArg ? stageArg.split('=')[1] : (hasVerify ? 'none' : 'all'),
    verify: hasVerify,
  };
}

async function printVerification(client) {
  const sizeRes = await client.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size, pg_database_size(current_database()) AS db_bytes`);
  const tables = [
    'md_instrument', 'md_trading_session', 'md_daily_bar', 'md_minute_bar', 'md_price_point',
    'md_corporate_action', 'md_financial_quarterly', 'md_fundflow_daily', 'md_macro_timeline',
    'st_runs', 'st_candidates', 'st_orders', 'st_fills', 'st_equity',
    'quant_analysis_snapshot', 'quant_evaluation_outcome',
    'research_artifact_payload', 'meta_ingest_batch',
  ];
  const counts = {};
  for (const t of tables) {
    const r = await client.query(`SELECT COUNT(*)::bigint AS c FROM ${t}`);
    counts[t] = Number(r.rows[0].c);
  }
  const sample = await client.query(
    `SELECT instrument_id, stock_code, trade_date, source_id, adjust_flag, open, high, low, close, volume_shares
     FROM v_daily_bar_readable WHERE stock_code = '000001' ORDER BY trade_date DESC LIMIT 3`
  );
  console.log('NEON_VERIFY_REPORT:', JSON.stringify({
    dbSize: sizeRes.rows[0].db_size,
    dbBytes: Number(sizeRes.rows[0].db_bytes),
    counts,
    sample000001: sample.rows,
  }, null, 2));
}

async function main() {
  const opts = parseArgs();
  const client = createUnpooledClient();
  await client.connect();
  try {
    if (opts.initSchema) {
      const sql = fs.readFileSync(path.join(REPO_ROOT, 'scripts/migration/neon/001_init_schema.sql'), 'utf8');
      await client.query(sql);
      console.log('INIT_SCHEMA_OK');
    }
    if (opts.stage === 'sqlite' || opts.stage === 'all') {
      const res = await migrateAllSqliteDbs(client);
      console.log('STAGE_SQLITE_OK:', JSON.stringify(res));
    }
    if (opts.stage === 'ref') {
      const res = await migrateAllMarketFiles(client, { onlyRef: true });
      console.log('STAGE_REF_OK:', JSON.stringify(res));
    }
    if (opts.stage === 'market' || opts.stage === 'all') {
      const res = await migrateAllMarketFiles(client);
      console.log('STAGE_MARKET_OK:', JSON.stringify(res));
    }
    if (opts.stage === 'outputs' || opts.stage === 'all') {
      const res = await migrateAllOutputs(client);
      console.log('STAGE_OUTPUTS_OK:', JSON.stringify(res));
    }
    if (opts.verify || opts.stage === 'all') {
      await printVerification(client);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('MIGRATION_FATAL:', err);
  process.exit(1);
});
