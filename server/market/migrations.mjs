/**
 * 隔离市场库（P1-01）版本化迁移、校验和审计与回滚检查模块
 * 严格遵循设计方案 §3.1～3.2 建表契约：价点与 OHLCV 分层、来源与粒度入键、外键与价量约束完整
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { execSqlFile, queryJson, checkDbIntegrity, sqlVal } from './sqliteRunner.mjs';

const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS md_schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS md_source (
  source_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  feed TEXT NOT NULL,
  granularity TEXT NOT NULL,
  shape TEXT NOT NULL,
  clock_semantics TEXT NOT NULL,
  volume_unit TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS md_instrument (
  instrument_id TEXT PRIMARY KEY,
  exchange TEXT NOT NULL CHECK (exchange IN ('SH','SZ','UNKNOWN')),
  code TEXT NOT NULL,
  name TEXT,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('stock','etf','index','unknown')),
  identity_basis TEXT NOT NULL DEFAULT 'unknown',
  listed_from TEXT,
  listed_to TEXT
);

CREATE TABLE IF NOT EXISTS md_trading_session (
  market TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  session_start TEXT,
  session_end TEXT,
  status TEXT NOT NULL CHECK (status IN ('open','closed','unknown')),
  holiday_name TEXT,
  source TEXT NOT NULL,
  PRIMARY KEY (market, trade_date)
);

CREATE TABLE IF NOT EXISTS md_capture (
  capture_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  source_time INTEGER,
  request_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  raw_ref TEXT NOT NULL,
  shape TEXT NOT NULL,
  granularity_seconds INTEGER,
  status TEXT NOT NULL CHECK (status IN ('received','validated','rejected')),
  CHECK (received_at >= request_at)
);
CREATE INDEX IF NOT EXISTS idx_md_capture_source_time ON md_capture(source, received_at);
CREATE INDEX IF NOT EXISTS idx_md_capture_params ON md_capture(source, endpoint, params_hash);

CREATE TABLE IF NOT EXISTS md_ingest_job (
  job_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','running','completed','failed','missed')),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  fence TEXT NOT NULL,
  lease_until INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS md_quote_snapshot (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  quote_time INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  last_price_u INTEGER NOT NULL CHECK (last_price_u > 0),
  bid_ask_json TEXT,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, quote_time, source_id)
);

CREATE TABLE IF NOT EXISTS md_price_point (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  interval_end INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  granularity_seconds INTEGER NOT NULL CHECK (granularity_seconds > 0),
  price_u INTEGER NOT NULL CHECK (price_u > 0),
  avg_u INTEGER,
  volume_raw INTEGER CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  availability_basis TEXT NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, interval_end, source_id, revision),
  CHECK (available_at >= first_seen_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_md_point_asof ON md_price_point(trade_date, available_at, instrument_id);

CREATE TABLE IF NOT EXISTS md_minute_bar (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  interval_end INTEGER NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  granularity_seconds INTEGER NOT NULL CHECK (granularity_seconds IN (60, 300)),
  open_u INTEGER NOT NULL CHECK (open_u > 0),
  high_u INTEGER NOT NULL CHECK (high_u > 0),
  low_u INTEGER NOT NULL CHECK (low_u > 0),
  close_u INTEGER NOT NULL CHECK (close_u > 0),
  volume_raw INTEGER CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  amount_u INTEGER,
  first_seen_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, interval_end, source_id, revision),
  CHECK (high_u >= open_u AND high_u >= close_u AND high_u >= low_u),
  CHECK (low_u <= open_u AND low_u <= close_u AND low_u <= high_u),
  CHECK (available_at >= first_seen_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_md_minute_asof ON md_minute_bar(trade_date, available_at, instrument_id);

CREATE TABLE IF NOT EXISTS md_daily_bar (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  adjust_flag TEXT NOT NULL CHECK (adjust_flag IN ('raw','qfq','hfq')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  open_u INTEGER NOT NULL CHECK (open_u > 0),
  high_u INTEGER NOT NULL CHECK (high_u > 0),
  low_u INTEGER NOT NULL CHECK (low_u > 0),
  close_u INTEGER NOT NULL CHECK (close_u > 0),
  preclose_u INTEGER,
  volume_raw INTEGER CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  amount_u INTEGER,
  amount_unit TEXT NOT NULL,
  trade_status TEXT NOT NULL,
  is_st INTEGER NOT NULL DEFAULT 0,
  first_seen_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  finalized_at INTEGER,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, source_id, adjust_flag, revision),
  CHECK (high_u >= open_u AND high_u >= close_u AND high_u >= low_u),
  CHECK (low_u <= open_u AND low_u <= close_u AND low_u <= high_u),
  CHECK (available_at >= first_seen_at)
);
CREATE INDEX IF NOT EXISTS idx_md_daily_date ON md_daily_bar(trade_date, available_at, instrument_id);

CREATE TABLE IF NOT EXISTS md_board (
  board_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  board_code TEXT NOT NULL,
  board_name TEXT NOT NULL,
  board_type TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS md_membership (
  board_id TEXT NOT NULL REFERENCES md_board(board_id),
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  known_at INTEGER NOT NULL,
  effective_from TEXT NOT NULL,
  effective_to TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (board_id, instrument_id, known_at, revision)
);
CREATE INDEX IF NOT EXISTS idx_md_membership_asof ON md_membership(board_id, known_at);

CREATE TABLE IF NOT EXISTS md_event (
  event_id TEXT NOT NULL,
  event_cluster_id TEXT NOT NULL,
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  title TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  notice_date TEXT NOT NULL,
  time_precision TEXT NOT NULL CHECK (time_precision IN ('minute','date_only','unknown')),
  first_seen_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  body_available INTEGER NOT NULL DEFAULT 0,
  metadata_hash TEXT NOT NULL,
  raw_ref TEXT NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (event_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_md_event_asof ON md_event(instrument_id, first_seen_at);

CREATE TABLE IF NOT EXISTS md_corporate_action (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  ex_date TEXT NOT NULL,
  action_type TEXT NOT NULL,
  cash_dividend_per_share_u INTEGER,
  raw_fields_json TEXT NOT NULL,
  pit_coverage_status TEXT NOT NULL DEFAULT 'unknown',
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, ex_date, action_type)
);

CREATE TABLE IF NOT EXISTS md_coverage (
  market TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  universe_version TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  expected_count INTEGER NOT NULL,
  received_count INTEGER NOT NULL,
  valid_count INTEGER NOT NULL,
  missing_reason TEXT,
  PRIMARY KEY (market, trade_date, universe_version, source_id)
);

CREATE TABLE IF NOT EXISTS md_watermark (
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  scope TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  last_source_time INTEGER,
  last_seen_at INTEGER NOT NULL,
  last_committed_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received','validated','published')),
  PRIMARY KEY (source_id, scope, trade_date)
);

CREATE TABLE IF NOT EXISTS md_feature_snapshot (
  snapshot_id TEXT PRIMARY KEY,
  definition_version TEXT NOT NULL,
  decision_at INTEGER NOT NULL,
  input_hash TEXT NOT NULL,
  features_ref TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('complete','partial','unavailable'))
);
`;

export const DEFAULT_MIGRATIONS = [
  { version: '001_init_market_schema', sql: MIGRATION_001_SQL },
];

export function computeSqlChecksum(sql) {
  return crypto.createHash('sha256').update(sql.trim()).digest('hex');
}

/**
 * 执行版本化迁移（支持幂等复跑、校验和防篡改与失败事务回滚）
 */
export function runMarketMigrations(options = {}) {
  const dbPath = options.dbPath;
  if (!dbPath) throw new Error('runMarketMigrations 必须指定 dbPath');
  const migrations = options.migrations || DEFAULT_MIGRATIONS;

  execSqlFile(dbPath, `
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS md_schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const existingRows = queryJson(dbPath, 'SELECT version, checksum, applied_at FROM md_schema_migrations ORDER BY version;');
  const appliedMap = new Map(existingRows.map((r) => [r.version, r]));

  for (const mig of migrations) {
    const checksum = computeSqlChecksum(mig.sql);
    const prev = appliedMap.get(mig.version);
    if (prev) {
      if (prev.checksum !== checksum) {
        throw new Error(`迁移校验和冲突(${mig.version}): 期望 ${prev.checksum}, 实际 ${checksum}，拒绝启动！`);
      }
      continue;
    }

    const nowIso = new Date().toISOString();
    const txSql = `BEGIN IMMEDIATE;\n${mig.sql}\nINSERT INTO md_schema_migrations (version, checksum, applied_at) VALUES (${sqlVal(mig.version)}, ${sqlVal(checksum)}, ${sqlVal(nowIso)});\nCOMMIT;`;
    execSqlFile(dbPath, txSql);
  }

  const tables = queryJson(dbPath, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;").map((r) => r.name);
  const applied = queryJson(dbPath, 'SELECT version, checksum, applied_at FROM md_schema_migrations ORDER BY version;');
  const integrity = checkDbIntegrity(dbPath);
  if (!integrity.integrityOk || !integrity.foreignKeyOk) {
    throw new Error(`数据库完整性或外键校验失败: ${JSON.stringify(integrity)}`);
  }

  return {
    dbPath,
    dbExists: fs.existsSync(dbPath),
    tables,
    appliedMigrations: applied,
    integrity,
  };
}
