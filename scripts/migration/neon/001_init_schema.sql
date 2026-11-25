-- =============================================================================
-- Stock-Market-Analysis 统一 Neon PostgreSQL Schema (v1.0)
-- 覆盖：
--   1. md_*       行情底座（兼容 server/data/market_pilot/market_local_pilot.db + data/minutes + backtest 全部 A 股源）
--   2. st_*       短线纸面账本与候选引擎（兼容 server/data/short_term_pilot/short_term_pilot.db）
--   3. quant_*    量化快照与后验评测只读镜像（兼容 server/data/quant/quant.db）
--   4. research_* 方案 B 回测研究清单与产物归档（按 rel_path + content_sha256 去重，双版本保留）
--   5. meta_*     跨电脑幂等同步与文件级 SHA256 去重审计
-- 所有整数金额/价格（*_u）与毫秒时间戳均使用 BIGINT，防止 32 位整型溢出。
-- =============================================================================

-- ------------------------- 0. 跨电脑同步与迁移审计 -------------------------

CREATE TABLE IF NOT EXISTS meta_schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta_ingest_batch (
  rel_path TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  dataset_group TEXT NOT NULL,
  source_machine TEXT,
  file_size_bytes BIGINT NOT NULL DEFAULT 0,
  row_count BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('running','done','failed','skipped')),
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (rel_path, content_sha256)
);
CREATE INDEX IF NOT EXISTS idx_meta_ingest_group_status ON meta_ingest_batch(dataset_group, status);

-- ------------------------- 1. 行情底座 (md_*) -------------------------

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
  exchange TEXT NOT NULL CHECK (exchange IN ('SH','SZ','BJ','IDX','THS','UNKNOWN')),
  code TEXT NOT NULL,
  name TEXT,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('stock','etf','index','sector_index','unknown')),
  identity_basis TEXT NOT NULL DEFAULT 'unknown',
  listed_from TEXT,
  listed_to TEXT,
  board TEXT,
  industry TEXT,
  sw_l1 TEXT,
  sw_l2 TEXT,
  industry_source TEXT,
  extra_json JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_md_instrument_code ON md_instrument(code);
CREATE INDEX IF NOT EXISTS idx_md_instrument_industry ON md_instrument(asset_type, sw_l1, industry);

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
  source_time BIGINT,
  request_at BIGINT NOT NULL,
  received_at BIGINT NOT NULL,
  content_hash TEXT NOT NULL,
  raw_ref TEXT NOT NULL,
  shape TEXT NOT NULL,
  granularity_seconds INTEGER,
  status TEXT NOT NULL CHECK (status IN ('received','validated','rejected')),
  CHECK (received_at >= request_at)
);
CREATE INDEX IF NOT EXISTS idx_md_capture_source_time ON md_capture(source, received_at);

CREATE TABLE IF NOT EXISTS md_ingest_job (
  job_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','running','completed','failed','missed')),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  fence TEXT NOT NULL,
  lease_until BIGINT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS md_quote_snapshot (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  quote_time BIGINT NOT NULL,
  received_at BIGINT NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  last_price_u BIGINT NOT NULL CHECK (last_price_u > 0),
  bid_ask_json JSONB,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, quote_time, source_id)
);

-- 分时点表（5 分钟均价线等，如 data/minutes/ 与 market_local_pilot.db）
CREATE TABLE IF NOT EXISTS md_price_point (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  interval_end BIGINT NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  granularity_seconds INTEGER NOT NULL CHECK (granularity_seconds > 0),
  price_u BIGINT NOT NULL CHECK (price_u > 0),
  avg_u BIGINT,
  volume_raw BIGINT CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  first_seen_at BIGINT NOT NULL,
  available_at BIGINT NOT NULL,
  availability_basis TEXT NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, interval_end, source_id, revision),
  CHECK (available_at >= first_seen_at)
);
CREATE INDEX IF NOT EXISTS idx_md_point_asof ON md_price_point(trade_date, available_at, instrument_id);

-- 分钟 OHLCV K 线表（1 分钟 / 5 分钟，如 data_market_raw/eastmoney & tencent）
CREATE TABLE IF NOT EXISTS md_minute_bar (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  interval_end BIGINT NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  granularity_seconds INTEGER NOT NULL CHECK (granularity_seconds IN (60, 300)),
  open_u BIGINT NOT NULL CHECK (open_u > 0),
  high_u BIGINT NOT NULL CHECK (high_u > 0),
  low_u BIGINT NOT NULL CHECK (low_u > 0),
  close_u BIGINT NOT NULL CHECK (close_u > 0),
  volume_raw BIGINT CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  amount_u BIGINT,
  first_seen_at BIGINT NOT NULL,
  available_at BIGINT NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, interval_end, source_id, revision),
  CHECK (high_u >= open_u AND high_u >= close_u AND high_u >= low_u),
  CHECK (low_u <= open_u AND low_u <= close_u AND low_u <= high_u),
  CHECK (available_at >= first_seen_at)
);
CREATE INDEX IF NOT EXISTS idx_md_minute_asof ON md_minute_bar(trade_date, available_at, instrument_id);

-- 统一日 K 线表（量化标准方案二：按年份 PARTITION BY RANGE (trade_date) 原生分区）
-- 原生 5 列自然主键与 market_local_pilot.db 100% 对齐，不污染主键；
-- 每年均匀分区（全市场 5200 股约 127 万行/年），历史冷年份可剪枝不膨胀。
CREATE TABLE IF NOT EXISTS md_daily_bar (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date DATE NOT NULL,
  source_id TEXT NOT NULL REFERENCES md_source(source_id),
  adjust_flag TEXT NOT NULL CHECK (adjust_flag IN ('raw','qfq','hfq','tr','price')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  open_u BIGINT,
  high_u BIGINT,
  low_u BIGINT,
  close_u BIGINT NOT NULL,
  preclose_u BIGINT,
  volume_raw BIGINT CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  amount_u BIGINT,
  amount_unit TEXT NOT NULL,
  turnover DOUBLE PRECISION,
  pct_chg DOUBLE PRECISION,
  outstanding_share DOUBLE PRECISION,
  factor_qfq DOUBLE PRECISION,
  factor_hfq DOUBLE PRECISION,
  trade_status TEXT NOT NULL DEFAULT 'normal',
  is_st INTEGER NOT NULL DEFAULT 0,
  quality_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at BIGINT NOT NULL,
  available_at BIGINT NOT NULL,
  finalized_at BIGINT,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, trade_date, source_id, adjust_flag, revision),
  CHECK (available_at >= first_seen_at)
) PARTITION BY RANGE (trade_date);

CREATE TABLE IF NOT EXISTS md_daily_bar_pre_2010 PARTITION OF md_daily_bar FOR VALUES FROM (MINVALUE) TO ('2010-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2010 PARTITION OF md_daily_bar FOR VALUES FROM ('2010-01-01') TO ('2011-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2011 PARTITION OF md_daily_bar FOR VALUES FROM ('2011-01-01') TO ('2012-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2012 PARTITION OF md_daily_bar FOR VALUES FROM ('2012-01-01') TO ('2013-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2013 PARTITION OF md_daily_bar FOR VALUES FROM ('2013-01-01') TO ('2014-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2014 PARTITION OF md_daily_bar FOR VALUES FROM ('2014-01-01') TO ('2015-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2015 PARTITION OF md_daily_bar FOR VALUES FROM ('2015-01-01') TO ('2016-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2016 PARTITION OF md_daily_bar FOR VALUES FROM ('2016-01-01') TO ('2017-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2017 PARTITION OF md_daily_bar FOR VALUES FROM ('2017-01-01') TO ('2018-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2018 PARTITION OF md_daily_bar FOR VALUES FROM ('2018-01-01') TO ('2019-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2019 PARTITION OF md_daily_bar FOR VALUES FROM ('2019-01-01') TO ('2020-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2020 PARTITION OF md_daily_bar FOR VALUES FROM ('2020-01-01') TO ('2021-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2021 PARTITION OF md_daily_bar FOR VALUES FROM ('2021-01-01') TO ('2022-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2022 PARTITION OF md_daily_bar FOR VALUES FROM ('2022-01-01') TO ('2023-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2023 PARTITION OF md_daily_bar FOR VALUES FROM ('2023-01-01') TO ('2024-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2024 PARTITION OF md_daily_bar FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2025 PARTITION OF md_daily_bar FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2026 PARTITION OF md_daily_bar FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_2027 PARTITION OF md_daily_bar FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
CREATE TABLE IF NOT EXISTS md_daily_bar_default PARTITION OF md_daily_bar DEFAULT;

-- Free 套餐紧凑索引策略：主键前导列 (instrument_id, trade_date) 覆盖单股回测，BRIN 索引仅占几十 KB 覆盖日期范围扫描
CREATE INDEX IF NOT EXISTS idx_md_daily_date_brin ON md_daily_bar USING brin (trade_date);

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
  known_at BIGINT NOT NULL,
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
  published_at BIGINT NOT NULL,
  notice_date TEXT NOT NULL,
  time_precision TEXT NOT NULL CHECK (time_precision IN ('minute','date_only','unknown')),
  first_seen_at BIGINT NOT NULL,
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
  source_id TEXT NOT NULL DEFAULT 'default',
  cash_dividend_per_share_u BIGINT,
  raw_fields_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  pit_coverage_status TEXT NOT NULL DEFAULT 'unknown',
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id, ex_date, action_type, source_id)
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
  last_source_time BIGINT,
  last_seen_at BIGINT NOT NULL,
  last_committed_at BIGINT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('received','validated','published')),
  PRIMARY KEY (source_id, scope, trade_date)
);

CREATE TABLE IF NOT EXISTS md_feature_snapshot (
  snapshot_id TEXT PRIMARY KEY,
  definition_version TEXT NOT NULL,
  decision_at BIGINT NOT NULL,
  input_hash TEXT NOT NULL,
  features_ref TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('complete','partial','unavailable'))
);

-- 行情扩展表：季度财务 / 资金流 / 宏观与事件时间线
CREATE TABLE IF NOT EXISTS md_financial_quarterly (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  qdate TEXT NOT NULL,
  report_date TEXT,
  notice_date TEXT,
  roe DOUBLE PRECISION,
  np DOUBLE PRECISION,
  np_yoy DOUBLE PRECISION,
  rev_yoy DOUBLE PRECISION,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (instrument_id, qdate)
);

CREATE TABLE IF NOT EXISTS md_fundflow_daily (
  instrument_id TEXT NOT NULL REFERENCES md_instrument(instrument_id),
  trade_date TEXT NOT NULL,
  flow_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (instrument_id, trade_date)
);

CREATE TABLE IF NOT EXISTS md_macro_timeline (
  domain TEXT NOT NULL,
  event_key TEXT NOT NULL,
  event_date TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (domain, event_key)
);

-- ------------------------- 2. 短线纸面账本 (st_*) -------------------------

CREATE TABLE IF NOT EXISTS st_runs (
  run_id TEXT PRIMARY KEY,
  strategy_version TEXT,
  variant_id TEXT,
  horizon TEXT,
  execution_hash TEXT,
  statistics_hash TEXT,
  manifest_hash TEXT,
  manifest_json JSONB,
  phase TEXT,
  status TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS st_accounts (
  account_id TEXT PRIMARY KEY,
  run_id TEXT,
  initial_cash_u BIGINT,
  cash_u BIGINT,
  frozen_cash_u BIGINT,
  nav_high_watermark_u BIGINT,
  paused INTEGER,
  state_version INTEGER,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS st_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  strategy_version TEXT,
  trade_date TEXT,
  decision_at TEXT,
  input_hash TEXT,
  execution_hash TEXT,
  quality TEXT,
  manifest_json JSONB,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS st_candidates (
  snapshot_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  security_id TEXT NOT NULL,
  name TEXT,
  eligible INTEGER,
  rank INTEGER,
  close_u BIGINT,
  ret_3d_pct DOUBLE PRECISION,
  vol_ratio DOUBLE PRECISION,
  close_in_range_pos DOUBLE PRECISION,
  board_name TEXT,
  event_count INTEGER,
  latest_notice_title TEXT,
  reason_json JSONB,
  features_json JSONB,
  PRIMARY KEY (snapshot_id, variant_id, security_id)
);

CREATE TABLE IF NOT EXISTS st_orders (
  order_id TEXT PRIMARY KEY,
  run_id TEXT,
  account_id TEXT,
  snapshot_id TEXT,
  security_id TEXT,
  name TEXT,
  side TEXT,
  qty BIGINT,
  filled_qty BIGINT,
  limit_price_u BIGINT,
  avg_fill_price_u BIGINT,
  fee_u BIGINT,
  submitted_at TEXT,
  expires_at TEXT,
  state TEXT,
  reason TEXT,
  idempotency_key TEXT
);

CREATE TABLE IF NOT EXISTS st_fills (
  fill_id TEXT PRIMARY KEY,
  order_id TEXT,
  account_id TEXT,
  source_event_id TEXT,
  fill_sequence INTEGER,
  qty BIGINT,
  price_u BIGINT,
  fee_json JSONB,
  fill_hash TEXT,
  filled_at TEXT
);

CREATE TABLE IF NOT EXISTS st_ledger (
  entry_id TEXT PRIMARY KEY,
  account_id TEXT,
  fill_id TEXT,
  event_type TEXT,
  delta_cash_u BIGINT,
  delta_qty BIGINT,
  security_id TEXT,
  event_at TEXT
);

CREATE TABLE IF NOT EXISTS st_lots (
  lot_id TEXT PRIMARY KEY,
  account_id TEXT,
  security_id TEXT,
  name TEXT,
  acquired_trade_date TEXT,
  qty BIGINT,
  settled_qty BIGINT,
  reserved_qty BIGINT,
  cost_u BIGINT,
  last_price_u BIGINT
);

CREATE TABLE IF NOT EXISTS st_equity (
  account_id TEXT NOT NULL,
  as_of TEXT NOT NULL,
  cash_u BIGINT,
  market_value_u BIGINT,
  nav_u BIGINT,
  quality TEXT,
  input_hash TEXT,
  PRIMARY KEY (account_id, as_of)
);

CREATE TABLE IF NOT EXISTS st_outcomes (
  outcome_id TEXT PRIMARY KEY,
  run_id TEXT,
  snapshot_id TEXT,
  security_id TEXT,
  horizon TEXT,
  basis TEXT,
  scope_key TEXT,
  evaluation_version TEXT,
  trade_date TEXT,
  status TEXT,
  net_return_pct DOUBLE PRECISION,
  net_pnl_u BIGINT,
  metrics_json JSONB
);

CREATE TABLE IF NOT EXISTS st_reports (
  report_id TEXT PRIMARY KEY,
  run_id TEXT,
  report_version TEXT,
  verdict TEXT,
  checks_json JSONB,
  evidence_manifest JSONB,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS st_requests (
  request_key TEXT PRIMARY KEY,
  action TEXT,
  payload_hash TEXT,
  job_id TEXT,
  result_ref TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS st_inputs (
  input_id TEXT PRIMARY KEY,
  kind TEXT,
  source TEXT,
  source_time TEXT,
  first_seen_at TEXT,
  available_at TEXT,
  content_hash TEXT,
  payload_ref TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS st_jobs (
  job_id TEXT PRIMARY KEY,
  job_key TEXT,
  payload_hash TEXT,
  state TEXT,
  lease_owner TEXT,
  lease_until TEXT,
  fence TEXT,
  attempt INTEGER,
  result_ref TEXT,
  error TEXT,
  created_at TEXT,
  updated_at TEXT
);

-- ------------------------- 3. 量化快照只读镜像 (quant_*) -------------------------

CREATE TABLE IF NOT EXISTS quant_analysis_snapshot (
  snapshot_id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  trigger TEXT NOT NULL,
  target_type TEXT NOT NULL,
  stock_code TEXT,
  sector_code TEXT,
  chain_node_id TEXT,
  trade_date TEXT NOT NULL,
  session TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  data_as_of TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  trigger_price DOUBLE PRECISION,
  trigger_price_type TEXT DEFAULT 'last',
  stage TEXT,
  signals_json JSONB,
  metrics_json JSONB NOT NULL,
  keywords_json JSONB,
  condition_hash TEXT NOT NULL,
  data_quality_json JSONB NOT NULL,
  evaluation_status TEXT NOT NULL DEFAULT 'pending',
  outcome_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quant_evaluation_outcome (
  outcome_id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL UNIQUE,
  stock_code TEXT,
  trade_date TEXT NOT NULL,
  status TEXT NOT NULL,
  return_1d DOUBLE PRECISION,
  return_3d DOUBLE PRECISION,
  return_5d DOUBLE PRECISION,
  return_10d DOUBLE PRECISION,
  return_20d DOUBLE PRECISION,
  mfe_5d DOUBLE PRECISION,
  mae_5d DOUBLE PRECISION,
  mfe_20d DOUBLE PRECISION,
  mae_20d DOUBLE PRECISION,
  vs_market_5d DOUBLE PRECISION,
  vs_sector_5d DOUBLE PRECISION,
  completed_horizon INTEGER DEFAULT 0,
  target_horizon INTEGER DEFAULT 20,
  details_json JSONB,
  evaluation_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quant_signal_label (
  snapshot_id TEXT PRIMARY KEY,
  trade_date TEXT NOT NULL,
  stock_code TEXT,
  sector_stage TEXT,
  bucket_hash TEXT NOT NULL,
  features_json JSONB NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quant_signal_stats_cache (
  cache_key TEXT PRIMARY KEY,
  bucket_hash TEXT NOT NULL,
  sample_count INTEGER NOT NULL,
  win_rate_3d DOUBLE PRECISION,
  win_rate_5d DOUBLE PRECISION,
  avg_return_5d DOUBLE PRECISION,
  stats_json JSONB NOT NULL,
  updated_at TEXT NOT NULL
);

-- ------------------------- 4. 方案 B 研究产物归档 (research_*) -------------------------

CREATE TABLE IF NOT EXISTS research_artifact_payload (
  rel_path TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  output_dir TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  file_size_bytes BIGINT NOT NULL,
  payload_json JSONB,
  payload_text TEXT,
  source_machine TEXT,
  ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (rel_path, content_sha256)
);
CREATE INDEX IF NOT EXISTS idx_research_artifact_dir ON research_artifact_payload(output_dir, file_ext);

-- ------------------------- 5. 统一便捷查询视图 -------------------------

CREATE OR REPLACE VIEW v_daily_bar_readable AS
SELECT
  b.instrument_id,
  i.code AS stock_code,
  i.name AS stock_name,
  i.asset_type,
  b.trade_date,
  b.source_id,
  b.adjust_flag,
  b.revision,
  b.open_u / 10000.0 AS open,
  b.high_u / 10000.0 AS high,
  b.low_u / 10000.0 AS low,
  b.close_u / 10000.0 AS close,
  CASE WHEN b.volume_unit = 'hand' THEN b.volume_raw * 100 ELSE b.volume_raw END AS volume_shares,
  b.volume_raw,
  b.volume_unit,
  b.amount_u / 10000.0 AS amount_cny,
  b.turnover,
  b.pct_chg,
  b.factor_qfq,
  b.factor_hfq,
  b.quality_flags
FROM md_daily_bar b
JOIN md_instrument i ON i.instrument_id = b.instrument_id;

CREATE OR REPLACE VIEW v_intraday_unified AS
SELECT
  'minute_bar'::TEXT AS bar_kind,
  m.instrument_id,
  i.code AS stock_code,
  m.trade_date,
  m.interval_end,
  m.granularity_seconds,
  m.source_id,
  m.open_u / 10000.0 AS open,
  m.high_u / 10000.0 AS high,
  m.low_u / 10000.0 AS low,
  m.close_u / 10000.0 AS close,
  NULL::DOUBLE PRECISION AS avg_price,
  m.volume_raw,
  m.volume_unit,
  m.amount_u / 10000.0 AS amount_cny
FROM md_minute_bar m
JOIN md_instrument i ON i.instrument_id = m.instrument_id
UNION ALL
SELECT
  'price_point'::TEXT AS bar_kind,
  p.instrument_id,
  i.code AS stock_code,
  p.trade_date,
  p.interval_end,
  p.granularity_seconds,
  p.source_id,
  NULL::DOUBLE PRECISION AS open,
  NULL::DOUBLE PRECISION AS high,
  NULL::DOUBLE PRECISION AS low,
  p.price_u / 10000.0 AS close,
  p.avg_u / 10000.0 AS avg_price,
  p.volume_raw,
  p.volume_unit,
  NULL::DOUBLE PRECISION AS amount_cny
FROM md_price_point p
JOIN md_instrument i ON i.instrument_id = p.instrument_id;
