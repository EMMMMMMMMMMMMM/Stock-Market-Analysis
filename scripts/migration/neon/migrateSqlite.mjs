/**
 * 三个本地 SQLite 库（market_local_pilot.db / short_term_pilot.db / 只读 quant.db）
 * 严格以只读不可变模式读取并幂等合并入 Neon PostgreSQL
 */

import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT, sha256File, isFileIngested, recordFileIngest } from './neonClient.mjs';

/**
 * 通过 Python 内置 sqlite3 以严格只读不可变模式导出单表行数组，避免 Node ABI 冲突且绝不修改本地库
 */
function readSqliteTable(dbAbsPath, tableName) {
  const py = `
import sqlite3, json, sys
p, tbl = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(f'file:{p}?mode=ro&immutable=1', uri=True)
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute(f'SELECT * FROM "{tbl}"')]
conn.close()
sys.stdout.write(json.dumps(rows, ensure_ascii=False))
`;
  const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
  const out = execFileSync(pythonBin, ['-c', py, dbAbsPath, tableName], {
    maxBuffer: 256 * 1024 * 1024,
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

/**
 * 通用分批参数化 UPSERT（支持跨电脑字段级 COALESCE / JSONB 合并）
 */
async function upsertTableRows(client, tableName, rows, columns, pkCols, jsonbCols = new Set()) {
  if (!rows.length) return 0;
  const nonPk = columns.filter((c) => !pkCols.includes(c));
  const updateClause = nonPk.length
    ? `DO UPDATE SET ${nonPk
        .map((c) =>
          jsonbCols.has(c)
            ? `${c} = COALESCE(${tableName}.${c}, '{}'::jsonb) || COALESCE(EXCLUDED.${c}, '{}'::jsonb)`
            : `${c} = COALESCE(EXCLUDED.${c}, ${tableName}.${c})`
        )
        .join(', ')}`
    : 'DO NOTHING';

  const BATCH = Math.max(1, Math.floor(30000 / columns.length));
  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH);
    const values = [];
    const placeholders = slice.map((r, rIdx) => {
      const base = rIdx * columns.length;
      const ph = columns.map((c, cIdx) => {
        let v = r[c];
        if (jsonbCols.has(c)) {
          if (v === null || v === undefined || v === '') v = null;
          else if (typeof v !== 'string') v = JSON.stringify(v);
          else {
            try { JSON.parse(v); } catch { v = JSON.stringify({ raw: v }); }
          }
          values.push(v);
          return `$${base + cIdx + 1}::jsonb`;
        }
        values.push(v === undefined ? null : v);
        return `$${base + cIdx + 1}`;
      });
      return `(${ph.join(',')})`;
    });
    const sql = `INSERT INTO ${tableName} (${columns.join(',')}) VALUES ${placeholders.join(',')} ON CONFLICT (${pkCols.join(',')}) ${updateClause}`;
    await client.query(sql, values);
  }
  return rows.length;
}

const SQLITE_PLANS = [
  {
    relPath: 'server/data/market_pilot/market_local_pilot.db',
    datasetGroup: 'sqlite_market_pilot',
    tables: [
      { src: 'md_source', dst: 'md_source', pk: ['source_id'], cols: ['source_id','provider','feed','granularity','shape','clock_semantics','volume_unit'] },
      { src: 'md_instrument', dst: 'md_instrument', pk: ['instrument_id'], cols: ['instrument_id','exchange','code','name','asset_type','identity_basis','listed_from','listed_to'] },
      { src: 'md_trading_session', dst: 'md_trading_session', pk: ['market','trade_date'], cols: ['market','trade_date','session_start','session_end','status','holiday_name','source'] },
      { src: 'md_capture', dst: 'md_capture', pk: ['capture_id'], cols: ['capture_id','source','endpoint','params_hash','source_time','request_at','received_at','content_hash','raw_ref','shape','granularity_seconds','status'] },
      { src: 'md_ingest_job', dst: 'md_ingest_job', pk: ['job_key'], cols: ['job_key','scope','source','state','attempt','fence','lease_until','error'] },
      { src: 'md_quote_snapshot', dst: 'md_quote_snapshot', pk: ['instrument_id','quote_time','source_id'], cols: ['instrument_id','quote_time','received_at','source_id','last_price_u','bid_ask_json','capture_id'], jsonb: ['bid_ask_json'] },
      { src: 'md_price_point', dst: 'md_price_point', pk: ['instrument_id','trade_date','interval_end','source_id','revision'], cols: ['instrument_id','trade_date','interval_end','source_id','revision','granularity_seconds','price_u','avg_u','volume_raw','volume_unit','first_seen_at','available_at','availability_basis','capture_id'] },
      { src: 'md_minute_bar', dst: 'md_minute_bar', pk: ['instrument_id','trade_date','interval_end','source_id','revision'], cols: ['instrument_id','trade_date','interval_end','source_id','revision','granularity_seconds','open_u','high_u','low_u','close_u','volume_raw','volume_unit','amount_u','first_seen_at','available_at','capture_id'] },
      { src: 'md_daily_bar', dst: 'md_daily_bar', pk: ['instrument_id','trade_date','source_id','adjust_flag','revision'], cols: ['instrument_id','trade_date','source_id','adjust_flag','revision','open_u','high_u','low_u','close_u','preclose_u','volume_raw','volume_unit','amount_u','amount_unit','trade_status','is_st','first_seen_at','available_at','finalized_at','capture_id'] },
      { src: 'md_board', dst: 'md_board', pk: ['board_id'], cols: ['board_id','provider','board_code','board_name','board_type'] },
      { src: 'md_membership', dst: 'md_membership', pk: ['board_id','instrument_id','known_at','revision'], cols: ['board_id','instrument_id','known_at','effective_from','effective_to','revision','capture_id'] },
      { src: 'md_event', dst: 'md_event', pk: ['event_id','revision'], cols: ['event_id','event_cluster_id','instrument_id','title','published_at','notice_date','time_precision','first_seen_at','revision','body_available','metadata_hash','raw_ref','capture_id'] },
      { src: 'md_corporate_action', dst: 'md_corporate_action', pk: ['instrument_id','ex_date','action_type','source_id'], cols: ['instrument_id','ex_date','action_type','cash_dividend_per_share_u','raw_fields_json','pit_coverage_status','capture_id'], jsonb: ['raw_fields_json'], injectSourceId: 'market_local_pilot' },
      { src: 'md_coverage', dst: 'md_coverage', pk: ['market','trade_date','universe_version','source_id'], cols: ['market','trade_date','universe_version','source_id','expected_count','received_count','valid_count','missing_reason'] },
      { src: 'md_watermark', dst: 'md_watermark', pk: ['source_id','scope','trade_date'], cols: ['source_id','scope','trade_date','last_source_time','last_seen_at','last_committed_at','state'] },
      { src: 'md_feature_snapshot', dst: 'md_feature_snapshot', pk: ['snapshot_id'], cols: ['snapshot_id','definition_version','decision_at','input_hash','features_ref','quality'] },
    ],
  },
  {
    relPath: 'server/data/short_term_pilot/short_term_pilot.db',
    datasetGroup: 'sqlite_short_term_pilot',
    tables: [
      { src: 'st_runs', dst: 'st_runs', pk: ['run_id'], cols: ['run_id','strategy_version','variant_id','horizon','execution_hash','statistics_hash','manifest_hash','manifest_json','phase','status','created_at'], jsonb: ['manifest_json'] },
      { src: 'st_accounts', dst: 'st_accounts', pk: ['account_id'], cols: ['account_id','run_id','initial_cash_u','cash_u','frozen_cash_u','nav_high_watermark_u','paused','state_version','updated_at'] },
      { src: 'st_snapshots', dst: 'st_snapshots', pk: ['snapshot_id'], cols: ['snapshot_id','strategy_version','trade_date','decision_at','input_hash','execution_hash','quality','manifest_json','created_at'], jsonb: ['manifest_json'] },
      { src: 'st_candidates', dst: 'st_candidates', pk: ['snapshot_id','variant_id','security_id'], cols: ['snapshot_id','variant_id','security_id','name','eligible','rank','close_u','ret_3d_pct','vol_ratio','close_in_range_pos','board_name','event_count','latest_notice_title','reason_json','features_json'], jsonb: ['reason_json','features_json'] },
      { src: 'st_orders', dst: 'st_orders', pk: ['order_id'], cols: ['order_id','run_id','account_id','snapshot_id','security_id','name','side','qty','filled_qty','limit_price_u','avg_fill_price_u','fee_u','submitted_at','expires_at','state','reason','idempotency_key'] },
      { src: 'st_fills', dst: 'st_fills', pk: ['fill_id'], cols: ['fill_id','order_id','account_id','source_event_id','fill_sequence','qty','price_u','fee_json','fill_hash','filled_at'], jsonb: ['fee_json'] },
      { src: 'st_ledger', dst: 'st_ledger', pk: ['entry_id'], cols: ['entry_id','account_id','fill_id','event_type','delta_cash_u','delta_qty','security_id','event_at'] },
      { src: 'st_lots', dst: 'st_lots', pk: ['lot_id'], cols: ['lot_id','account_id','security_id','name','acquired_trade_date','qty','settled_qty','reserved_qty','cost_u','last_price_u'] },
      { src: 'st_equity', dst: 'st_equity', pk: ['account_id','as_of'], cols: ['account_id','as_of','cash_u','market_value_u','nav_u','quality','input_hash'] },
      { src: 'st_outcomes', dst: 'st_outcomes', pk: ['outcome_id'], cols: ['outcome_id','run_id','snapshot_id','security_id','horizon','basis','scope_key','evaluation_version','trade_date','status','net_return_pct','net_pnl_u','metrics_json'], jsonb: ['metrics_json'] },
      { src: 'st_reports', dst: 'st_reports', pk: ['report_id'], cols: ['report_id','run_id','report_version','verdict','checks_json','evidence_manifest','created_at'], jsonb: ['checks_json','evidence_manifest'] },
      { src: 'st_requests', dst: 'st_requests', pk: ['request_key'], cols: ['request_key','action','payload_hash','job_id','result_ref','created_at'] },
      { src: 'st_inputs', dst: 'st_inputs', pk: ['input_id'], cols: ['input_id','kind','source','source_time','first_seen_at','available_at','content_hash','payload_ref','created_at'] },
      { src: 'st_jobs', dst: 'st_jobs', pk: ['job_id'], cols: ['job_id','job_key','payload_hash','state','lease_owner','lease_until','fence','attempt','result_ref','error','created_at','updated_at'] },
    ],
  },
  {
    relPath: 'server/data/quant/quant.db',
    datasetGroup: 'sqlite_quant_readonly',
    tables: [
      { src: 'analysis_snapshot', dst: 'quant_analysis_snapshot', pk: ['snapshot_id'], cols: ['snapshot_id','context_id','schema_version','rule_version','trigger','target_type','stock_code','sector_code','chain_node_id','trade_date','session','generated_at','data_as_of','timezone','trigger_price','trigger_price_type','stage','signals_json','metrics_json','keywords_json','condition_hash','data_quality_json','evaluation_status','outcome_id','created_at','updated_at'], jsonb: ['signals_json','metrics_json','keywords_json','data_quality_json'] },
      { src: 'evaluation_outcome', dst: 'quant_evaluation_outcome', pk: ['outcome_id'], cols: ['outcome_id','snapshot_id','stock_code','trade_date','status','return_1d','return_3d','return_5d','return_10d','return_20d','mfe_5d','mae_5d','mfe_20d','mae_20d','vs_market_5d','vs_sector_5d','completed_horizon','target_horizon','details_json','evaluation_version','created_at','updated_at'], jsonb: ['details_json'] },
      { src: 'signal_label', dst: 'quant_signal_label', pk: ['snapshot_id'], cols: ['snapshot_id','trade_date','stock_code','sector_stage','bucket_hash','features_json','created_at'], jsonb: ['features_json'] },
      { src: 'signal_stats_cache', dst: 'quant_signal_stats_cache', pk: ['cache_key'], cols: ['cache_key','bucket_hash','sample_count','win_rate_3d','win_rate_5d','avg_return_5d','stats_json','updated_at'], jsonb: ['stats_json'] },
    ],
  },
];

export async function migrateAllSqliteDbs(client) {
  const summary = [];
  for (const plan of SQLITE_PLANS) {
    const absPath = path.join(REPO_ROOT, plan.relPath);
    if (!fs.existsSync(absPath)) continue;
    const sha256 = sha256File(absPath);
    if (await isFileIngested(client, plan.relPath, sha256)) {
      summary.push({ db: plan.relPath, skipped: true });
      continue;
    }
    let totalRows = 0;
    for (const t of plan.tables) {
      let rows = readSqliteTable(absPath, t.src);
      let cols = [...t.cols];
      if (t.injectSourceId) {
        rows = rows.map((r) => ({ ...r, source_id: t.injectSourceId }));
        cols.push('source_id');
      }
      if (t.dst === 'quant_evaluation_outcome') {
        // SQLite 允许历史测试行 outcome_id 为空，PG 主键非空，用确定性派生键保证跨机幂等
        rows = rows.map((r) => ({ ...r, outcome_id: r.outcome_id || `out_${r.snapshot_id}` }));
      }
      const n = await upsertTableRows(client, t.dst, rows, cols, t.pk, new Set(t.jsonb || []));
      totalRows += n;
    }
    await recordFileIngest(client, {
      relPath: plan.relPath,
      sha256,
      datasetGroup: plan.datasetGroup,
      fileSizeBytes: fs.statSync(absPath).size,
      rowCount: totalRows,
    });
    summary.push({ db: plan.relPath, rows: totalRows, skipped: false });
  }
  return summary;
}
