/**
 * 扩充隔离市场试点库 (market_local_pilot.db) 股票池至 150+ 只
 * 严格职责：
 * 1. 100% 只读扫描本地已证数据目录 backtest/data15bank、backtest/data15retail、backtest/data15tech；
 * 2. 幂等入库 md_instrument、md_board、md_membership 与 md_daily_bar；
 * 3. 严格不修改 991 份受保护基线文件与 quant.db，执行前后跑验证核验；
 * 4. 纯中文注释，单文件代码控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSqlFile, queryJson, sqlVal } from '../server/market/sqliteRunner.mjs';
import { ensureSourceContract, parseInstrumentIdentity, sha256Text } from '../server/market/ingestAdapter.mjs';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

export function expandMarketPilotPool(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const baselinePath = options.baselinePath || path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  console.log('[开始扩充试点股票池至 150+ 只]', { dbPath });

  // 1. 前置基线核验
  const preAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!preAudit.noOriginalDataMutation) {
    throw new Error('受保护基线前置检查失败，拒绝执行');
  }

  // 2. 注册数据源契约（严格标明为 TR 总回报后复权口径）
  ensureSourceContract(dbPath, {
    sourceId: 'local_data15_pool',
    provider: 'local_archive_data15',
    feed: 'daily_bars_multi_sector_hfq',
    granularity: '1d',
    shape: 'daily_bar',
    clockSemantics: 'shanghai_trade_date',
    volumeUnit: 'shares',
  });

  const nowMs = Date.now();
  const capId = 'cap_local_data15_multi_sector_150';
  const stmts = ['BEGIN IMMEDIATE;'];

  stmts.push(`
    INSERT OR IGNORE INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(capId)}, 'local_data15_pool', 'local_data15_multi_sector', ${sqlVal(sha256Text(capId))}, ${sqlVal(nowMs)}, ${sqlVal(nowMs)}, ${sqlVal(nowMs)}, ${sqlVal(sha256Text('data15_pool_150'))}, 'backtest/data15*', 'daily_bar', 86400, 'validated');
  `);

  // 3. 注册三大板块
  const boards = [
    { id: 'sector_bank', code: 'BK_BANK', name: '银行板块', type: 'industry' },
    { id: 'sector_retail', code: 'BK_RETAIL', name: '消费零售板块', type: 'industry' },
    { id: 'sector_tech', code: 'BK_TECH', name: '科技芯片板块', type: 'industry' },
  ];

  for (const b of boards) {
    stmts.push(`
      INSERT INTO md_board (board_id, provider, board_code, board_name, board_type)
      VALUES (${sqlVal(b.id)}, 'local_sector_pool', ${sqlVal(b.code)}, ${sqlVal(b.name)}, ${sqlVal(b.type)})
      ON CONFLICT(board_id) DO UPDATE SET board_name = excluded.board_name;
    `);
  }

  // 4. 扫描数据源
  const sectorDirs = [
    { dir: path.join(rootDir, 'backtest', 'data15bank'), boardId: 'sector_bank' },
    { dir: path.join(rootDir, 'backtest', 'data15retail'), boardId: 'sector_retail' },
    { dir: path.join(rootDir, 'backtest', 'data15tech'), boardId: 'sector_tech' },
  ];

  const processedSecIds = new Set();
  let importedStocks = 0;
  let importedBars = 0;

  for (const item of sectorDirs) {
    if (!fs.existsSync(item.dir)) continue;
    const files = fs.readdirSync(item.dir).filter((f) => f.endsWith('.json')).sort();

    for (const file of files) {
      const code6 = file.replace('.json', '');
      const iden = parseInstrumentIdentity(code6, undefined, 'stock');
      if (!iden.valid) continue;

      const fullPath = path.join(item.dir, file);
      let content;
      try {
        content = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        continue;
      }

      const meta = content.meta || {};
      const stockName = meta.name || iden.code;
      const isSt = stockName.toUpperCase().includes('ST') ? 1 : 0;

      stmts.push(`
        INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
        VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(iden.exchange)}, ${sqlVal(iden.code)}, ${sqlVal(stockName)}, 'stock', 'local_data15_json')
        ON CONFLICT(instrument_id) DO UPDATE SET name = COALESCE(md_instrument.name, excluded.name);
      `);

      stmts.push(`
        INSERT OR IGNORE INTO md_membership (board_id, instrument_id, known_at, effective_from, effective_to, revision, capture_id)
        VALUES (${sqlVal(item.boardId)}, ${sqlVal(iden.instrumentId)}, ${sqlVal(nowMs)}, '2026-01-01', NULL, 1, ${sqlVal(capId)});
      `);

      if (!processedSecIds.has(iden.instrumentId)) {
        processedSecIds.add(iden.instrumentId);
        importedStocks++;

        const rows = Array.isArray(content.rows) ? content.rows : [];
        for (const row of rows) {
          // row: [date, open, close, high, low, volume, amount]
          const [date, open, close, high, low, volume, amount] = row;
          if (!date || String(date) < '2026-01-01') continue;

          const openU = Math.round(Number(open) * 10000);
          const closeU = Math.round(Number(close) * 10000);
          const highU = Math.round(Number(high) * 10000);
          const lowU = Math.round(Number(low) * 10000);
          const vol = volume != null && volume !== '' ? Math.round(Number(volume)) : 0;
          const amtU = amount != null && amount !== '' ? Math.round(Number(amount) * 100) : 0;

          // 校验合法价格
          if (!(openU > 0 && highU >= openU && highU >= closeU && highU >= lowU && lowU <= openU && lowU <= closeU)) {
            continue;
          }

          stmts.push(`
            INSERT OR IGNORE INTO md_daily_bar (instrument_id, trade_date, source_id, adjust_flag, revision, open_u, high_u, low_u, close_u, preclose_u, volume_raw, volume_unit, amount_u, amount_unit, trade_status, is_st, first_seen_at, available_at, finalized_at, capture_id)
            VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(date)}, 'local_data15_pool', 'hfq', 1, ${openU}, ${highU}, ${lowU}, ${closeU}, NULL, ${vol}, 'shares', ${amtU}, 'CNY', '1', ${isSt}, ${nowMs}, ${nowMs}, ${nowMs}, ${sqlVal(capId)});
          `);
          importedBars++;
        }
      }
    }
  }

  stmts.push('COMMIT;');

  // 分批写入，防止 SQL 语句过长
  console.log(`准备执行导入: ${importedStocks} 只股票, ${importedBars} 条日线记录...`);
  const chunkSize = 2000;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    const sqlText = (i === 0 ? '' : 'BEGIN IMMEDIATE;\n') + chunk.join('\n') + (i + chunkSize >= stmts.length ? '' : '\nCOMMIT;');
    execSqlFile(dbPath, sqlText);
  }

  // 5. 最终数据库统计
  const distinctDailySecs = queryJson(dbPath, 'SELECT count(distinct instrument_id) AS c FROM md_daily_bar;')[0]?.c || 0;
  const distinctTotalSecs = queryJson(dbPath, 'SELECT count(distinct instrument_id) AS c FROM md_instrument;')[0]?.c || 0;
  const totalDailyBars = queryJson(dbPath, 'SELECT count(*) AS c FROM md_daily_bar;')[0]?.c || 0;

  // 6. 后置受保护基线核验
  const postAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!postAudit.noOriginalDataMutation) {
    throw new Error('受保护基线后置检查失败: 发现数据篡改');
  }

  const result = {
    distinctDailySecs,
    distinctTotalSecs,
    totalDailyBars,
    poolTargetReached: distinctDailySecs >= 150,
    protectedDataZeroMutation: postAudit.noOriginalDataMutation,
  };

  console.log('[股票池扩充完成]', result);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = expandMarketPilotPool();
    if (!res.poolTargetReached) {
      console.error(`扩充后股票数 ${res.distinctDailySecs} 未达到 150 只目标`);
      process.exit(1);
    }
  } catch (err) {
    console.error('[股票池扩充失败]', err);
    process.exit(1);
  }
}
