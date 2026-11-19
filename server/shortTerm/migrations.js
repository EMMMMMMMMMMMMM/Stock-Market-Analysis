/**
 * 1～5 日短线研究与模拟账本隔离数据库迁移模块（CommonJS）
 * 独立存放于 server/data/short_term_pilot/short_term_pilot.db，绝不写入 quant.db
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SCHEMA_VERSION = 'short_term_v1_002';

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS st_schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_inputs (
  input_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  source_time TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  payload_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (kind, source, content_hash)
);

CREATE TABLE IF NOT EXISTS st_jobs (
  job_id TEXT PRIMARY KEY,
  job_key TEXT UNIQUE NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retry_wait', 'succeeded', 'failed', 'missed')),
  lease_owner TEXT,
  lease_until TEXT,
  fence INTEGER NOT NULL DEFAULT 1,
  attempt INTEGER NOT NULL DEFAULT 1,
  result_ref TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_runs (
  run_id TEXT PRIMARY KEY,
  strategy_version TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  horizon INTEGER NOT NULL CHECK (horizon IN (1, 3, 5)),
  execution_hash TEXT NOT NULL,
  statistics_hash TEXT,
  manifest_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('development', 'validation', 'holdout', 'forward_pilot')),
  status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_accounts (
  account_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES st_runs(run_id),
  initial_cash_u INTEGER NOT NULL CHECK (initial_cash_u > 0),
  cash_u INTEGER NOT NULL CHECK (cash_u >= 0),
  frozen_cash_u INTEGER NOT NULL DEFAULT 0 CHECK (frozen_cash_u >= 0 AND frozen_cash_u <= cash_u),
  nav_high_watermark_u INTEGER NOT NULL CHECK (nav_high_watermark_u >= 0),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  state_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  strategy_version TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  decision_at TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  execution_hash TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('complete', 'partial', 'unavailable')),
  manifest_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (strategy_version, trade_date, input_hash)
);

CREATE TABLE IF NOT EXISTS st_candidates (
  snapshot_id TEXT NOT NULL REFERENCES st_snapshots(snapshot_id),
  variant_id TEXT NOT NULL,
  security_id TEXT NOT NULL,
  name TEXT NOT NULL,
  eligible INTEGER NOT NULL CHECK (eligible IN (0, 1)),
  rank INTEGER,
  close_u INTEGER NOT NULL,
  ret_3d_pct REAL NOT NULL,
  vol_ratio REAL NOT NULL,
  close_in_range_pos REAL NOT NULL,
  board_name TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  latest_notice_title TEXT,
  reason_json TEXT NOT NULL,
  features_json TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, variant_id, security_id)
);
CREATE INDEX IF NOT EXISTS idx_st_candidates_rank ON st_candidates(snapshot_id, variant_id, eligible, rank);

CREATE TABLE IF NOT EXISTS st_orders (
  order_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES st_runs(run_id),
  account_id TEXT NOT NULL REFERENCES st_accounts(account_id),
  snapshot_id TEXT REFERENCES st_snapshots(snapshot_id),
  security_id TEXT NOT NULL,
  name TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  qty INTEGER NOT NULL CHECK (qty > 0),
  filled_qty INTEGER NOT NULL DEFAULT 0 CHECK (filled_qty >= 0 AND filled_qty <= qty),
  limit_price_u INTEGER NOT NULL CHECK (limit_price_u > 0),
  avg_fill_price_u INTEGER,
  fee_u INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planned', 'submitted', 'partial', 'filled', 'expired', 'cancelled', 'rejected')),
  reason TEXT,
  idempotency_key TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_st_orders_run ON st_orders(run_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS st_fills (
  fill_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES st_orders(order_id),
  account_id TEXT NOT NULL REFERENCES st_accounts(account_id),
  source_event_id TEXT NOT NULL,
  fill_sequence INTEGER NOT NULL DEFAULT 1,
  qty INTEGER NOT NULL CHECK (qty > 0),
  price_u INTEGER NOT NULL CHECK (price_u > 0),
  fee_json TEXT NOT NULL,
  fill_hash TEXT NOT NULL,
  filled_at TEXT NOT NULL,
  UNIQUE (order_id, source_event_id, fill_sequence)
);

CREATE TABLE IF NOT EXISTS st_ledger (
  entry_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES st_accounts(account_id),
  fill_id TEXT REFERENCES st_fills(fill_id),
  event_type TEXT NOT NULL,
  delta_cash_u INTEGER NOT NULL,
  delta_qty INTEGER NOT NULL,
  security_id TEXT,
  event_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_lots (
  lot_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES st_accounts(account_id),
  security_id TEXT NOT NULL,
  name TEXT NOT NULL,
  acquired_trade_date TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty >= 0),
  settled_qty INTEGER NOT NULL DEFAULT 0 CHECK (settled_qty >= 0 AND settled_qty <= qty),
  reserved_qty INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0 AND reserved_qty <= settled_qty),
  cost_u INTEGER NOT NULL CHECK (cost_u > 0),
  last_price_u INTEGER NOT NULL CHECK (last_price_u > 0)
);
CREATE INDEX IF NOT EXISTS idx_st_lots_acct ON st_lots(account_id, security_id, acquired_trade_date);

CREATE TABLE IF NOT EXISTS st_equity (
  account_id TEXT NOT NULL REFERENCES st_accounts(account_id),
  as_of TEXT NOT NULL,
  cash_u INTEGER NOT NULL,
  market_value_u INTEGER NOT NULL,
  nav_u INTEGER NOT NULL,
  quality TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  PRIMARY KEY (account_id, as_of, input_hash)
);

CREATE TABLE IF NOT EXISTS st_outcomes (
  outcome_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES st_runs(run_id),
  snapshot_id TEXT REFERENCES st_snapshots(snapshot_id),
  security_id TEXT,
  horizon INTEGER NOT NULL CHECK (horizon IN (1, 3, 5)),
  basis TEXT NOT NULL CHECK (basis IN ('signal_observation', 'executable_trade', 'account_nav')),
  scope_key TEXT NOT NULL,
  evaluation_version TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'partial', 'complete', 'invalid')),
  net_return_pct REAL,
  net_pnl_u INTEGER,
  metrics_json TEXT NOT NULL,
  UNIQUE (run_id, basis, scope_key, evaluation_version)
);

CREATE TABLE IF NOT EXISTS st_reports (
  report_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES st_runs(run_id),
  report_version TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('engineering_pass', 'candidate', 'insufficient', 'failed')),
  checks_json TEXT NOT NULL,
  evidence_manifest TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS st_requests (
  request_key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  job_id TEXT NOT NULL,
  result_ref TEXT,
  created_at TEXT NOT NULL
);
`;

function sqlVal(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function execSql(dbPath, sql) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  execFileSync('sqlite3', [dbPath], {
    input: `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;\n${sql}\n`,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function queryJson(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return [];
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const raw = execFileSync('sqlite3', [
    '-cmd', `.output ${nullDevice}`,
    '-cmd', 'PRAGMA busy_timeout = 5000;',
    '-cmd', 'PRAGMA foreign_keys = ON;',
    '-cmd', '.output stdout',
    '-json',
    dbPath,
    sql,
  ], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  return JSON.parse(trimmed);
}

function runShortTermMigrations(dbPath) {
  const checksum = crypto.createHash('sha256').update(MIGRATION_SQL.trim()).digest('hex');
  execSql(dbPath, `
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS st_schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const rows = queryJson(dbPath, `SELECT version, checksum FROM st_schema_migrations WHERE version = ${sqlVal(SCHEMA_VERSION)};`);
  if (rows.length > 0) {
    if (rows[0].checksum !== checksum) {
      throw new Error(`短线库迁移校验和冲突 (${SCHEMA_VERSION})，拒绝启动`);
    }
    return { schemaVersion: SCHEMA_VERSION, migrated: false };
  }

  const nowIso = new Date().toISOString();
  execSql(dbPath, `
    BEGIN IMMEDIATE;
    ${MIGRATION_SQL}
    INSERT INTO st_schema_migrations (version, checksum, applied_at)
    VALUES (${sqlVal(SCHEMA_VERSION)}, ${sqlVal(checksum)}, ${sqlVal(nowIso)});
    COMMIT;
  `);
  return { schemaVersion: SCHEMA_VERSION, migrated: true };
}

module.exports = {
  SCHEMA_VERSION,
  sqlVal,
  execSql,
  queryJson,
  runShortTermMigrations,
};
