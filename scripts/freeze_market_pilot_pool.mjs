/**
 * freeze_market_pilot_pool.mjs · 盘前冻结研究池清单生成脚本 (DATA-3-02 前置)
 * 
 * 职责：
 * 1. 从隔离市场试点库 (market_local_pilot.db) 读取当前短线试点股票池（约 213～214 只 A 股）；
 * 2. 严格按 instrument_id 字母升序排序，计算确定性 SHA-256 清单哈希；
 * 3. 锁定冻结时刻 (frozenAt) 与目标交易日 (targetTradeDate)，核验开盘前锁定状态 (lockedBeforeOpen)；
 * 4. 固化覆盖分母 (coverageDenominator)，输出规范 manifest 至 backtest/output_foundation_p2_p3/frozen_pool_manifest.json；
 * 5. 纯中文注释，单文件代码控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { queryJson, sqlVal } from '../server/market/sqliteRunner.mjs';

/**
 * 计算文本 SHA-256
 */
function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 获取下一个有效交易日
 */
export function getNextTradeDate(dbPath, fromDate) {
  const rows = queryJson(
    dbPath,
    `SELECT trade_date FROM md_trading_session WHERE trade_date > ${sqlVal(fromDate)} AND status = 'open' ORDER BY trade_date ASC LIMIT 1;`,
  );
  return rows[0]?.trade_date || null;
}

/**
 * 判断冻结时间是否在目标交易日开盘 (09:25) 之前
 */
export function isLockedBeforeOpen(frozenAtStr, targetTradeDate) {
  const frozenMs = Date.parse(frozenAtStr);
  const openCutoffMs = Date.parse(`${targetTradeDate}T09:25:00+08:00`);
  if (!Number.isFinite(frozenMs) || !Number.isFinite(openCutoffMs)) {
    return false;
  }
  return frozenMs <= openCutoffMs;
}

/**
 * 盘前冻结研究池名单主函数
 */
export function freezeMarketPilotPool(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const outPath = options.outPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'frozen_pool_manifest.json');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`隔离试点库不存在: ${dbPath}`);
  }

  // 1. 读取当前有效 A 股股票清单
  const rawRows = queryJson(
    dbPath,
    `SELECT instrument_id, exchange, code, name FROM md_instrument WHERE asset_type = 'stock' ORDER BY instrument_id ASC;`,
  );

  if (rawRows.length === 0) {
    throw new Error('试点库 md_instrument 表无有效股票标的');
  }

  // 2. 结构规整与唯一性确定
  const instruments = rawRows.map((r) => ({
    instrumentId: r.instrument_id,
    exchange: r.exchange,
    code: r.code,
    name: r.name || r.code,
  })).sort((a, b) => a.instrumentId.localeCompare(b.instrumentId));

  const totalCount = instruments.length;
  const manifestSha256 = sha256Text(JSON.stringify(instruments));

  // 3. 确定目标交易日与冻结时刻
  const now = new Date();
  const frozenAt = options.frozenAt || now.toISOString();
  const todayShanghai = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const targetTradeDate = options.targetTradeDate || getNextTradeDate(dbPath, todayShanghai) || todayShanghai;
  const lockedBeforeOpen = isLockedBeforeOpen(frozenAt, targetTradeDate);

  const manifest = {
    manifestVersion: '1.0.0',
    poolName: 'short_term_pilot_pool',
    poolSource: 'market_local_pilot.db:md_instrument:stock',
    targetTradeDate,
    frozenAt,
    lockedBeforeOpen,
    totalCount,
    coverageDenominator: totalCount,
    manifestSha256,
    instruments,
  };

  // 4. 落盘清单
  if (!options.dryRun) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`[盘前研究池已冻结] 写入 -> ${outPath} (标的数: ${totalCount}, 目标交易日: ${targetTradeDate}, 开盘前锁定: ${lockedBeforeOpen})`);
  }

  return manifest;
}

/**
 * 读取已有冻结清单
 */
export function loadFrozenPoolManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`冻结清单文件不存在: ${manifestPath}`);
  }
  const content = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(content.instruments) || typeof content.coverageDenominator !== 'number') {
    throw new Error(`冻结清单格式损坏: ${manifestPath}`);
  }
  return content;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = freezeMarketPilotPool();
    console.log('[盘前研究池冻结完成]', {
      totalCount: res.totalCount,
      targetTradeDate: res.targetTradeDate,
      lockedBeforeOpen: res.lockedBeforeOpen,
      sha256Prefix: res.manifestSha256.slice(0, 12),
    });
  } catch (err) {
    console.error(`[盘前研究池冻结失败] ${err.message}`);
    process.exit(1);
  }
}
