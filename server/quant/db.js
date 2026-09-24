/**
 * 轻量量化 + AI 分析闭环 v2.2 - SQLite 数据库管理模块
 * 依据 02_共享_持久化与数据生命周期.md
 * 库文件路径：server/data/quant/quant.db
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.QUANT_DB_PATH
  ? path.dirname(process.env.QUANT_DB_PATH)
  : (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'quant') : path.join(__dirname, '..', 'data', 'quant'));
const DB_PATH = process.env.QUANT_DB_PATH || path.join(DATA_DIR, 'quant.db');

let dbInstance = null;

/**
 * 获取或初始化数据库实例
 */
function getDb() {
  if (dbInstance) return dbInstance;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  dbInstance = new Database(DB_PATH);
  // 启用 WAL 模式提高并发性能
  dbInstance.pragma('journal_mode = WAL');
  dbInstance.pragma('synchronous = NORMAL');

  initTables(dbInstance);
  return dbInstance;
}

/**
 * 初始化数据表与索引结构
 */
function initTables(db) {
  db.exec(`
    -- 1. 量化不可变快照表
    CREATE TABLE IF NOT EXISTS analysis_snapshot (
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
      trigger_price REAL,
      trigger_price_type TEXT DEFAULT 'last',
      stage TEXT,
      signals_json TEXT,
      metrics_json TEXT NOT NULL,
      keywords_json TEXT,
      condition_hash TEXT NOT NULL,
      data_quality_json TEXT NOT NULL,
      evaluation_status TEXT NOT NULL DEFAULT 'pending',
      outcome_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_snapshot_date_stock ON analysis_snapshot(trade_date, stock_code);
    CREATE INDEX IF NOT EXISTS idx_snapshot_date_sector ON analysis_snapshot(trade_date, sector_code);
    CREATE INDEX IF NOT EXISTS idx_snapshot_hash ON analysis_snapshot(condition_hash);

    -- 2. 后验评测结果表
    CREATE TABLE IF NOT EXISTS evaluation_outcome (
      outcome_id TEXT PRIMARY KEY,
      snapshot_id TEXT NOT NULL UNIQUE,
      stock_code TEXT,
      trade_date TEXT NOT NULL,
      status TEXT NOT NULL, -- pending | partial | complete | invalid
      return_1d REAL,
      return_3d REAL,
      return_5d REAL,
      return_10d REAL,
      return_20d REAL,
      mfe_5d REAL,
      mae_5d REAL,
      mfe_20d REAL,
      mae_20d REAL,
      vs_market_5d REAL,
      vs_sector_5d REAL,
      completed_horizon INTEGER DEFAULT 0,
      target_horizon INTEGER DEFAULT 20,
      details_json TEXT,
      evaluation_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_outcome_snapshot ON evaluation_outcome(snapshot_id);
    CREATE INDEX IF NOT EXISTS idx_outcome_date ON evaluation_outcome(trade_date);
    CREATE INDEX IF NOT EXISTS idx_outcome_status ON evaluation_outcome(status);

    -- 3. 特征分桶与相似标签表
    CREATE TABLE IF NOT EXISTS signal_label (
      snapshot_id TEXT PRIMARY KEY,
      trade_date TEXT NOT NULL,
      stock_code TEXT,
      sector_stage TEXT,
      bucket_hash TEXT NOT NULL,
      features_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_signal_label_date_stage ON signal_label(trade_date, sector_stage);
    CREATE INDEX IF NOT EXISTS idx_signal_label_bucket ON signal_label(bucket_hash);

    -- 4. 相似统计缓存表
    CREATE TABLE IF NOT EXISTS signal_stats_cache (
      cache_key TEXT PRIMARY KEY,
      bucket_hash TEXT NOT NULL,
      sample_count INTEGER NOT NULL,
      win_rate_3d REAL,
      win_rate_5d REAL,
      avg_return_5d REAL,
      stats_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

/**
 * 插入新快照（不可变原则：若已存在则禁止修改核心业务字段）
 */
function insertSnapshot(snapshot) {
  const db = getDb();
  const existing = db.prepare('SELECT snapshot_id, condition_hash FROM analysis_snapshot WHERE snapshot_id = ?').get(snapshot.snapshotId);
  if (existing) {
    // 快照核心不可变
    return { ok: true, snapshotId: snapshot.snapshotId, isNew: false };
  }

  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO analysis_snapshot (
      snapshot_id, context_id, schema_version, rule_version,
      trigger, target_type, stock_code, sector_code, chain_node_id,
      trade_date, session, generated_at, data_as_of, timezone,
      trigger_price, trigger_price_type, stage,
      signals_json, metrics_json, keywords_json, condition_hash,
      data_quality_json, evaluation_status, outcome_id, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, 'pending', NULL, ?, ?
    )
  `);

  stmt.run(
    snapshot.snapshotId,
    snapshot.contextId,
    snapshot.schemaVersion || 'v2.2',
    snapshot.ruleVersion || 'v2.2',
    snapshot.trigger,
    snapshot.targetType,
    snapshot.stockCode || null,
    snapshot.sectorCode || null,
    snapshot.chainNodeId || null,
    snapshot.tradeDate,
    snapshot.session,
    snapshot.generatedAt || now,
    snapshot.dataAsOf,
    snapshot.timezone || 'Asia/Shanghai',
    snapshot.triggerPrice ?? null,
    snapshot.triggerPriceType || 'last',
    snapshot.stage || null,
    JSON.stringify(snapshot.signals || []),
    JSON.stringify(snapshot.metrics || {}),
    JSON.stringify(snapshot.keywords || []),
    snapshot.conditionHash,
    JSON.stringify(snapshot.dataQuality || {}),
    now,
    now
  );

  return { ok: true, snapshotId: snapshot.snapshotId, isNew: true };
}

/**
 * 查询单条快照
 */
function getSnapshotById(snapshotId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM analysis_snapshot WHERE snapshot_id = ?').get(snapshotId);
  if (!row) return null;

  return {
    snapshotId: row.snapshot_id,
    contextId: row.context_id,
    schemaVersion: row.schema_version,
    ruleVersion: row.rule_version,
    trigger: row.trigger,
    targetType: row.target_type,
    stockCode: row.stock_code,
    sectorCode: row.sector_code,
    chainNodeId: row.chain_node_id,
    tradeDate: row.trade_date,
    session: row.session,
    generatedAt: row.generated_at,
    dataAsOf: row.data_as_of,
    timezone: row.timezone,
    triggerPrice: row.trigger_price,
    triggerPriceType: row.trigger_price_type,
    stage: row.stage,
    signals: JSON.parse(row.signals_json || '[]'),
    metrics: JSON.parse(row.metrics_json || '{}'),
    keywords: JSON.parse(row.keywords_json || '[]'),
    conditionHash: row.condition_hash,
    dataQuality: JSON.parse(row.data_quality_json || '{}'),
    evaluationStatus: row.evaluation_status,
    outcomeId: row.outcome_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 列表查询快照
 */
function querySnapshots({ stockCode, sectorCode, tradeDate, limit = 50 }) {
  const db = getDb();
  let sql = 'SELECT * FROM analysis_snapshot WHERE 1=1';
  const params = [];

  if (stockCode) {
    sql += ' AND stock_code = ?';
    params.push(stockCode);
  }
  if (sectorCode) {
    sql += ' AND sector_code = ?';
    params.push(sectorCode);
  }
  if (tradeDate) {
    sql += ' AND trade_date = ?';
    params.push(tradeDate);
  }

  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);

  const rows = db.prepare(sql).all(...params);
  return rows.map((r) => ({
    snapshotId: r.snapshot_id,
    contextId: r.context_id,
    targetType: r.target_type,
    stockCode: r.stock_code,
    sectorCode: r.sector_code,
    tradeDate: r.trade_date,
    session: r.session,
    stage: r.stage,
    triggerPrice: r.trigger_price,
    conditionHash: r.condition_hash,
    evaluationStatus: r.evaluation_status,
    createdAt: r.created_at,
  }));
}

/**
 * 更新快照的评测状态
 */
function updateSnapshotEvaluation(snapshotId, evaluationStatus, outcomeId) {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE analysis_snapshot
    SET evaluation_status = ?, outcome_id = ?, updated_at = ?
    WHERE snapshot_id = ?
  `).run(evaluationStatus, outcomeId, now, snapshotId);
}

module.exports = {
  getDb,
  insertSnapshot,
  getSnapshotById,
  querySnapshots,
  updateSnapshotEvaluation,
};
