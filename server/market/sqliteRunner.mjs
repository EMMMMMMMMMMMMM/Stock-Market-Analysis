/**
 * 隔离市场库 SQLite 执行辅助模块
 * 使用本机 sqlite3 CLI 执行参数化事务与 JSON 查询，避免跨 Node 版本原生模块 ABI 冲突
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

/**
 * 解析独立市场库路径（默认 server/data/market/market.db，可通过 MARKET_DB_PATH 覆盖）
 * @param {Record<string, string|undefined>} env
 * @param {string} rootDir
 */
export function resolveMarketDbPath(env = process.env, rootDir = process.cwd()) {
  if (env.MARKET_DB_PATH) {
    return path.resolve(rootDir, env.MARKET_DB_PATH);
  }
  if (env.DATA_DIR) {
    return path.resolve(rootDir, env.DATA_DIR, 'market', 'market.db');
  }
  return path.join(rootDir, 'server', 'data', 'market', 'market.db');
}

/**
 * 安全转义 SQLite 字面量
 * @param {string|number|boolean|null|undefined} val
 */
export function sqlVal(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`非法非有限数值写入 SQLite: ${val}`);
    return String(val);
  }
  if (typeof val === 'boolean') return val ? '1' : '0';
  return `'${String(val).replace(/'/g, "''")}'`;
}

/**
 * 通过临时 SQL 文件执行批量 SQLite 语句（自动开启外键与忙等待）
 * @param {string} dbPath
 * @param {string} sqlText
 */
export function execSqlFile(dbPath, sqlText) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-sql-'));
  const sqlFile = path.join(tempDir, 'exec.sql');
  const fullSql = `PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = 5000;\n${sqlText}\n`;
  try {
    fs.writeFileSync(sqlFile, fullSql, 'utf8');
    return execFileSync('sqlite3', [dbPath, `.read ${sqlFile}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 执行只读查询并返回 JSON 数组
 * @param {string} dbPath
 * @param {string} sqlText
 * @returns {Array<Record<string, any>>}
 */
export function queryJson(dbPath, sqlText) {
  if (!fs.existsSync(dbPath)) return [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-qry-'));
  const sqlFile = path.join(tempDir, 'query.sql');
  const fullSql = `PRAGMA foreign_keys = ON;\n${sqlText}\n`;
  try {
    fs.writeFileSync(sqlFile, fullSql, 'utf8');
    const out = execFileSync('sqlite3', ['-json', '-cmd', '.timeout 5000', dbPath, `.read ${sqlFile}`], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
    if (!out) return [];
    return JSON.parse(out);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 执行只读查询并返回按行切分的纯文本（适用于 EXPLAIN QUERY PLAN 等非 JSON 输出语句）
 * @param {string} dbPath
 * @param {string} sqlText
 * @returns {string[]}
 */
export function queryText(dbPath, sqlText) {
  if (!fs.existsSync(dbPath)) return [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-txt-'));
  const sqlFile = path.join(tempDir, 'query.sql');
  const fullSql = `PRAGMA foreign_keys = ON;\n${sqlText}\n`;
  try {
    fs.writeFileSync(sqlFile, fullSql, 'utf8');
    const out = execFileSync('sqlite3', ['-cmd', '.timeout 5000', dbPath, `.read ${sqlFile}`], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
    if (!out) return [];
    return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 对数据库执行完整性与外键核查
 * @param {string} dbPath
 */
export function checkDbIntegrity(dbPath) {
  const integrityRows = queryJson(dbPath, 'PRAGMA integrity_check;');
  const integrityOk = integrityRows.length === 1 && Object.values(integrityRows[0])[0] === 'ok';
  const fkRows = queryJson(dbPath, 'PRAGMA foreign_key_check;');
  const journalRows = queryJson(dbPath, 'PRAGMA journal_mode;');
  const journalMode = journalRows[0] ? String(Object.values(journalRows[0])[0]).toLowerCase() : 'unknown';

  return {
    integrityOk,
    foreignKeyViolations: fkRows.length,
    foreignKeyOk: fkRows.length === 0,
    journalMode,
  };
}
