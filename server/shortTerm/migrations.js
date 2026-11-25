/**
 * 1～5 日短线研究与模拟账本 Neon PostgreSQL 数据访问层（CommonJS）
 * 严格职责：
 * 1. 统一通过 server/db/neonRouter.js 主库连接池读写 st_* 账本表与 md_* 行情表；
 * 2. 自动将 PostgreSQL DATE (OID 1082) 解析为 YYYY-MM-DD 字符串，与前端及历史口径保持 100% 一致；
 * 3. 兼容 Neon JSONB 与字符串 JSON 字段解析（parseJson）；
 * 4. 彻底移除本地 SQLite 命令行依赖，绝不触碰 quant.db。
 */

const { types } = require('pg');
const { getPool } = require('../db/neonRouter');

// 保持 DATE 字段返回 'YYYY-MM-DD' 字符串，避免 JS Date 时区偏移
types.setTypeParser(1082, (v) => v);

const SCHEMA_VERSION = 'short_term_neon_v2_001';

/** 安全 SQL 字面量转义 */
function sqlVal(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  return `'${String(val).replace(/'/g, "''")}'`;
}

/** 兼容 Neon JSONB 已解析对象与文本 JSON 字符串 */
function parseJson(val, fallback = {}) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

/** 检查 Neon 主库连接池是否可用 */
function isNeonAvailable() {
  return Boolean(getPool('primary'));
}

/** 执行只读或返回行的 PostgreSQL 查询 */
async function pgQuery(sql, params = []) {
  const pool = getPool('primary');
  if (!pool) throw new Error('未配置 Neon 主库连接串 (DATABASE_URL)');
  const res = params.length > 0 ? await pool.query(sql, params) : await pool.query(sql);
  return res.rows || [];
}

/** 在单连接上执行多语句写入或事务 SQL（兼容旧 BEGIN IMMEDIATE 写法） */
async function pgExec(sql) {
  const pool = getPool('primary');
  if (!pool) throw new Error('未配置 Neon 主库连接串 (DATABASE_URL)');
  const normalized = String(sql || '').replace(/\bBEGIN\s+IMMEDIATE\s*;/gi, 'BEGIN;');
  const client = await pool.connect();
  try {
    await client.query(normalized);
  } catch (err) {
    try { await client.query('ROLLBACK;'); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

/** Neon 侧表结构已由 001_init_schema.sql 统一维护，此处仅校验连接就绪 */
async function runShortTermMigrations() {
  if (!isNeonAvailable()) {
    throw new Error('Neon 主库未配置，无法初始化短线账本');
  }
  return { schemaVersion: SCHEMA_VERSION, migrated: false, backend: 'neon_postgres' };
}

module.exports = {
  SCHEMA_VERSION,
  sqlVal,
  parseJson,
  isNeonAvailable,
  pgQuery,
  pgExec,
  runShortTermMigrations,
};
