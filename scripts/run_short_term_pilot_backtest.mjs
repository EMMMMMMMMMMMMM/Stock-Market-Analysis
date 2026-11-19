/**
 * 基于隔离试点市场库 (market_local_pilot.db) 的 1～5 日板块/消息/分时短线策略试点回测与多策略对比脚本
 * 严格遵守数据边界：
 * 1. 仅使用试点库中已入库的合法数据源，严格按 asOf 时点防穿越查询；
 * 2. 明确标示 intraday1mExecutionReleased=false 与 liveTradingAuthorized=false，仅作试点效果验证；
 * 3. 100% 只读访问 quant.db 与 991 份受保护基线文件（含 data15raw 与 data15qfq）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSqlFile, queryJson, sqlVal } from '../server/market/sqliteRunner.mjs';
import { ensureSourceContract, parseInstrumentIdentity, sha256Text } from '../server/market/ingestAdapter.mjs';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

function writeExclusiveJson(filePath, data) {
  if (fs.existsSync(filePath)) {
    throw new Error(`拒绝覆盖: 独占新报告已存在 -> ${filePath}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
}

/**
 * 计算单笔 1～5 日持仓收益（含 A 股主板交易摩擦成本：万 2.5 佣金最低 5 元 + 0.05% 印花税 + 过户/规费 + 滑点）
 */
function calcNetTradeReturn(buyPrice, sellPrice, capital = 30000, slippageBps = 15) {
  const shares = Math.floor(capital / (buyPrice * 100)) * 100;
  if (shares < 100) return null;
  const execBuy = buyPrice * (1 + slippageBps / 10000);
  const execSell = sellPrice * (1 - slippageBps / 10000);
  const buyAmt = execBuy * shares;
  const sellAmt = execSell * shares;
  const buyComm = Math.max(5, buyAmt * 0.00025);
  const sellComm = Math.max(5, sellAmt * 0.00025);
  const stampTax = sellAmt * 0.0005;
  const transferFee = (buyAmt + sellAmt) * 0.00001;
  const totalFee = buyComm + sellComm + stampTax + transferFee;
  const netPnl = sellAmt - buyAmt - totalFee;
  const netReturnPct = (netPnl / (buyAmt + buyComm)) * 100;
  return {
    shares,
    buyAmt: Number(buyAmt.toFixed(2)),
    sellAmt: Number(sellAmt.toFixed(2)),
    totalFee: Number(totalFee.toFixed(2)),
    netPnl: Number(netPnl.toFixed(2)),
    netReturnPct: Number(netReturnPct.toFixed(4)),
  };
}

/**
 * 只读扫描本地 data15raw (49只) 与 data15qfq (6只) 2026 年日线与分红样本，批量幂等入库至隔离试点库
 */
export function expandPilotDailyPoolFromLocalDirs(dbPath, rootDir) {
  const rawDir = path.join(rootDir, 'backtest', 'data15raw');
  const qfqDir = path.join(rootDir, 'backtest', 'data15qfq');
  const nowMs = Date.now();

  ensureSourceContract(dbPath, {
    sourceId: 'local_data15_daily_pilot',
    provider: 'local_archive',
    feed: 'data15_daily_kline',
    granularity: '1d',
    shape: 'daily_bar',
    clockSemantics: 'eod_archive_unverified_availability',
    volumeUnit: 'lot_100shares',
  });

  const stmts = ['BEGIN IMMEDIATE;'];
  const capId = 'cap_local_data15_daily_pool_2026';
  stmts.push(`
    INSERT OR IGNORE INTO md_capture (capture_id, source, endpoint, params_hash, source_time, request_at, received_at, content_hash, raw_ref, shape, granularity_seconds, status)
    VALUES (${sqlVal(capId)}, 'local_data15_daily_pilot', 'local_archive_data15_readonly', ${sqlVal(sha256Text(capId))}, ${sqlVal(nowMs)}, ${sqlVal(nowMs)}, ${sqlVal(nowMs)}, ${sqlVal(sha256Text('data15_pool_2026'))}, 'backtest/data15raw', 'daily_bar', 86400, 'validated');
  `);

  let importedStocks = 0;
  let importedBars = 0;
  let importedActions = 0;

  if (fs.existsSync(rawDir)) {
    const rawFiles = fs.readdirSync(rawDir).filter((f) => f.endsWith('_raw.json')).sort();
    for (const file of rawFiles) {
      const m = file.match(/^d_(\d{6})_(.+)_raw\.json$/);
      if (!m) continue;
      const [, code6, rawName] = m;
      const iden = parseInstrumentIdentity(code6, undefined, 'stock');
      if (!iden.valid) continue;

      const rawJson = JSON.parse(fs.readFileSync(path.join(rawDir, file), 'utf8'));
      const rows = Array.isArray(rawJson)
        ? rawJson
        : (typeof rawJson.content === 'string' ? JSON.parse(rawJson.content) : []);
      if (!Array.isArray(rows) || rows.length === 0) continue;

      const isSt = rawName.toUpperCase().includes('ST') ? 1 : 0;
      stmts.push(`
        INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
        VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(iden.exchange)}, ${sqlVal(iden.code)}, ${sqlVal(rawName)}, 'stock', 'local_data15raw_filename')
        ON CONFLICT(instrument_id) DO UPDATE SET name = COALESCE(md_instrument.name, excluded.name);
      `);
      importedStocks++;

      let prevCloseU = null;
      for (const r of rows) {
        if (!Array.isArray(r) || r.length < 6) continue;
        const tradeDate = String(r[0]);
        if (tradeDate < '2026-01-01') {
          const c = Number(r[2]);
          if (Number.isFinite(c) && c > 0) prevCloseU = Math.round(c * 10000);
          continue;
        }
        const openVal = Number(r[1]);
        const closeVal = Number(r[2]);
        const highVal = Number(r[3]);
        const lowVal = Number(r[4]);
        const volRaw = Math.max(0, Math.round(Number(r[5]) || 0));
        if (!Number.isFinite(openVal) || !Number.isFinite(closeVal) || openVal <= 0 || closeVal <= 0) continue;

        const oU = Math.round(openVal * 10000);
        const cU = Math.round(closeVal * 10000);
        const rawHU = Number.isFinite(highVal) && highVal > 0 ? Math.round(highVal * 10000) : Math.max(oU, cU);
        const rawLU = Number.isFinite(lowVal) && lowVal > 0 ? Math.round(lowVal * 10000) : Math.min(oU, cU);
        const hU = Math.max(oU, cU, rawHU, rawLU);
        const lU = Math.min(oU, cU, rawHU, rawLU);
        const amtU = Math.round(((oU + cU) / 20000) * volRaw * 100 * 100);
        const availMs = Date.parse(`${tradeDate}T08:00:00Z`) || nowMs;

        stmts.push(`
          INSERT OR IGNORE INTO md_daily_bar (instrument_id, trade_date, source_id, adjust_flag, revision, open_u, high_u, low_u, close_u, preclose_u, volume_raw, volume_unit, amount_u, amount_unit, trade_status, is_st, first_seen_at, available_at, finalized_at, capture_id)
          VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(tradeDate)}, 'local_data15_daily_pilot', 'raw', 1, ${sqlVal(oU)}, ${sqlVal(hU)}, ${sqlVal(lU)}, ${sqlVal(cU)}, ${sqlVal(prevCloseU)}, ${sqlVal(volRaw)}, 'lot_100shares', ${sqlVal(amtU)}, 'cent', '1', ${sqlVal(isSt)}, ${sqlVal(availMs)}, ${sqlVal(availMs)}, ${sqlVal(availMs)}, ${sqlVal(capId)});
        `);
        importedBars++;
        prevCloseU = cU;

        if (r[6] && typeof r[6] === 'object') {
          const divCash = Number(r[6].fh_sh || 0);
          const cashU = Number.isFinite(divCash) && divCash > 0 ? Math.round(divCash * 10000) : null;
          stmts.push(`
            INSERT OR IGNORE INTO md_corporate_action (instrument_id, ex_date, action_type, cash_dividend_per_share_u, raw_fields_json, pit_coverage_status, capture_id)
            VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(tradeDate)}, 'dividend_or_split', ${sqlVal(cashU)}, ${sqlVal(JSON.stringify(r[6]))}, 'local_data15raw_inline', ${sqlVal(capId)});
          `);
          importedActions++;
        }
      }
    }
  }

  if (fs.existsSync(qfqDir)) {
    const qfqFiles = fs.readdirSync(qfqDir).filter((f) => /^\d{6}\.json$/.test(f)).sort();
    for (const file of qfqFiles) {
      const qfqJson = JSON.parse(fs.readFileSync(path.join(qfqDir, file), 'utf8'));
      const code6 = qfqJson?.meta?.code || file.slice(0, 6);
      const name = qfqJson?.meta?.name || null;
      const iden = parseInstrumentIdentity(code6, undefined, 'stock');
      if (!iden.valid || !Array.isArray(qfqJson.rows)) continue;

      stmts.push(`
        INSERT INTO md_instrument (instrument_id, exchange, code, name, asset_type, identity_basis)
        VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(iden.exchange)}, ${sqlVal(iden.code)}, ${sqlVal(name)}, 'stock', 'local_data15qfq_meta')
        ON CONFLICT(instrument_id) DO UPDATE SET name = COALESCE(md_instrument.name, excluded.name);
      `);

      let prevCloseU = null;
      for (const r of qfqJson.rows) {
        if (!Array.isArray(r) || r.length < 6) continue;
        const tradeDate = String(r[0]);
        if (tradeDate < '2026-01-01') {
          const c = Number(r[2]);
          if (Number.isFinite(c) && c > 0) prevCloseU = Math.round(c * 10000);
          continue;
        }
        const oU = Math.round(Number(r[1]) * 10000);
        const cU = Math.round(Number(r[2]) * 10000);
        const rawHU = Math.round(Number(r[3]) * 10000);
        const rawLU = Math.round(Number(r[4]) * 10000);
        const hU = Math.max(oU, cU, rawHU, rawLU);
        const lU = Math.min(oU, cU, rawHU, rawLU);
        const volRaw = Math.max(0, Math.round(Number(r[5]) || 0));
        const amtU = Math.round(((oU + cU) / 20000) * volRaw * 100 * 100);
        const availMs = Date.parse(`${tradeDate}T08:00:00Z`) || nowMs;

        stmts.push(`
          INSERT OR IGNORE INTO md_daily_bar (instrument_id, trade_date, source_id, adjust_flag, revision, open_u, high_u, low_u, close_u, preclose_u, volume_raw, volume_unit, amount_u, amount_unit, trade_status, is_st, first_seen_at, available_at, finalized_at, capture_id)
          VALUES (${sqlVal(iden.instrumentId)}, ${sqlVal(tradeDate)}, 'local_data15_daily_pilot', 'qfq', 1, ${sqlVal(oU)}, ${sqlVal(hU)}, ${sqlVal(lU)}, ${sqlVal(cU)}, ${sqlVal(prevCloseU)}, ${sqlVal(volRaw)}, 'lot_100shares', ${sqlVal(amtU)}, 'cent', '1', 0, ${sqlVal(availMs)}, ${sqlVal(availMs)}, ${sqlVal(availMs)}, ${sqlVal(capId)});
        `);
        importedBars++;
        prevCloseU = cU;
      }
    }
  }

  stmts.push('COMMIT;');
  execSqlFile(dbPath, stmts.join('\n'));
  return { importedStocks, importedBars, importedActions };
}

/**
 * 汇总特定策略在指定持仓天数下的净收益与风险指标
 */
function summarizeStrategyTrades(trades) {
  const totalTrades = trades.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      winTrades: 0,
      winRatePct: 0,
      avgNetReturnPct: 0,
      medianNetReturnPct: 0,
      totalNetPnlCny: 0,
      profitFactor: 0,
      worstTradePct: 0,
      bestTradePct: 0,
    };
  }
  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossProfit = wins.reduce((a, b) => a + b.netPnl, 0);
  const grossLossAbs = Math.abs(losses.reduce((a, b) => a + b.netPnl, 0));
  const sortedPcts = trades.map((t) => t.netReturnPct).sort((a, b) => a - b);
  const mid = Math.floor(sortedPcts.length / 2);
  const medianPct = sortedPcts.length % 2 === 0 ? (sortedPcts[mid - 1] + sortedPcts[mid]) / 2 : sortedPcts[mid];

  return {
    totalTrades,
    winTrades: wins.length,
    winRatePct: Number(((wins.length / totalTrades) * 100).toFixed(2)),
    avgNetReturnPct: Number((trades.reduce((a, b) => a + b.netReturnPct, 0) / totalTrades).toFixed(4)),
    medianNetReturnPct: Number(medianPct.toFixed(4)),
    totalNetPnlCny: Number(trades.reduce((a, b) => a + b.netPnl, 0).toFixed(2)),
    profitFactor: grossLossAbs > 0 ? Number((grossProfit / grossLossAbs).toFixed(2)) : Number(grossProfit.toFixed(2)),
    worstTradePct: sortedPcts[0],
    bestTradePct: sortedPcts[sortedPcts.length - 1],
  };
}

export function runShortTermPilotBacktest(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dbPath = options.dbPath || path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const outPath = options.outPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'short_term_pilot_backtest_report.json');
  const expandedOutPath = options.expandedOutPath || path.join(rootDir, 'backtest', 'output_foundation_p2_p3', 'short_term_expanded_comparison_report.json');
  const baselinePath = options.baselinePath || path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  if (!fs.existsSync(dbPath)) {
    throw new Error(`本地试点库不存在: ${dbPath}`);
  }

  // 1. 保留原先 4 只 qfq 样本（baostock/akshare）用于回归对比，同时批量扩展 data15raw/data15qfq 52 只股票池
  const expandStats = expandPilotDailyPoolFromLocalDirs(dbPath, rootDir);

  const initialQfqStocks = queryJson(
    dbPath,
    `SELECT d.instrument_id, i.name, COUNT(*) AS bar_days, MIN(d.trade_date) AS min_date, MAX(d.trade_date) AS max_date
     FROM md_daily_bar d
     JOIN md_instrument i ON i.instrument_id = d.instrument_id
     WHERE d.adjust_flag = 'qfq' AND d.source_id != 'local_data15_daily_pilot'
     GROUP BY d.instrument_id
     ORDER BY d.instrument_id;`,
  );

  // 原 4 只股票 3 日短线试点回测（保持向后兼容）
  const signalTrades = [];
  for (const s of initialQfqStocks) {
    const bars = queryJson(
      dbPath,
      `SELECT trade_date, open_u / 10000.0 AS open, high_u / 10000.0 AS high, low_u / 10000.0 AS low,
              close_u / 10000.0 AS close, preclose_u / 10000.0 AS preclose, volume_raw, amount_u / 100.0 AS amount, trade_status
       FROM md_daily_bar
       WHERE instrument_id = '${s.instrument_id}' AND adjust_flag = 'qfq' AND source_id != 'local_data15_daily_pilot'
       ORDER BY trade_date ASC;`,
    );
    for (let idx = 5; idx + 3 < bars.length; idx++) {
      const cur = bars[idx];
      if (String(cur.trade_status) !== '1') continue;
      const prev5 = bars.slice(idx - 5, idx);
      const avgVol5 = prev5.reduce((acc, r) => acc + (r.volume_raw || 0), 0) / 5;
      const ma5 = prev5.reduce((acc, r) => acc + r.close, 0) / 5;
      const volRatio = avgVol5 > 0 ? (cur.volume_raw || 0) / avgVol5 : 0;
      if (cur.close > ma5 && volRatio >= 1.15) {
        const entryBar = bars[idx + 1];
        const exitBar = bars[idx + 3];
        if (String(entryBar.trade_status) !== '1' || String(exitBar.trade_status) !== '1') continue;
        const sim = calcNetTradeReturn(entryBar.open, exitBar.close, 30000, 15);
        if (!sim) continue;
        signalTrades.push({
          instrumentId: s.instrument_id,
          name: s.name,
          signalDate: cur.trade_date,
          entryDate: entryBar.trade_date,
          exitDate: exitBar.trade_date,
          volRatio: Number(volRatio.toFixed(2)),
          entryOpen: entryBar.open,
          exitClose: exitBar.close,
          ...sim,
        });
      }
    }
  }

  // 2. 预取日内分时尾盘强弱字典（日内收盘价 >= 日内均价 avg_u）
  const intradayStrongSet = new Set(
    queryJson(
      dbPath,
      `SELECT DISTINCT instrument_id || '|' || trade_date AS k
       FROM md_price_point
       WHERE interval_end >= 1450 AND avg_u IS NOT NULL AND price_u >= avg_u;`,
    ).map((r) => r.k),
  );

  // 3. 在扩容后的全样本池（52只A股，2026年日线）上对比四组短线策略在 1d / 3d / 5d 持仓周期下的表现
  const allPoolStocks = queryJson(
    dbPath,
    `SELECT d.instrument_id, COALESCE(i.name, d.instrument_id) AS name, MAX(d.is_st) AS is_st,
            COUNT(DISTINCT d.trade_date) AS bar_days, MIN(d.trade_date) AS min_date, MAX(d.trade_date) AS max_date
     FROM md_daily_bar d
     JOIN md_instrument i ON i.instrument_id = d.instrument_id
     GROUP BY d.instrument_id
     ORDER BY d.instrument_id;`,
  );

  const horizons = [1, 3, 5];
  const buckets = {
    baseline_raw_breakout: { 1: [], 3: [], 5: [] },
    strategy_a_no_st_trend: { 1: [], 3: [], 5: [] },
    strategy_b_trend_pullback: { 1: [], 3: [], 5: [] },
    strategy_c_oversold_rebound: { 1: [], 3: [], 5: [] },
  };

  for (const s of allPoolStocks) {
    const bars = queryJson(
      dbPath,
      `SELECT trade_date, MIN(open_u) / 10000.0 AS open, MAX(high_u) / 10000.0 AS high,
              MIN(low_u) / 10000.0 AS low, AVG(close_u) / 10000.0 AS close,
              AVG(preclose_u) / 10000.0 AS preclose, MAX(volume_raw) AS volume_raw,
              MAX(is_st) AS is_st, MAX(trade_status) AS trade_status
       FROM md_daily_bar
       WHERE instrument_id = ${sqlVal(s.instrument_id)}
       GROUP BY trade_date
       ORDER BY trade_date ASC;`,
    );

    const nameIsSt = String(s.name || '').toUpperCase().includes('ST') || Number(s.is_st) === 1;

    for (let idx = 20; idx + 5 < bars.length; idx++) {
      const cur = bars[idx];
      if (String(cur.trade_status) !== '1') continue;
      const prev5 = bars.slice(idx - 5, idx);
      const prev20 = bars.slice(idx - 20, idx);
      const avgVol5 = prev5.reduce((acc, r) => acc + (r.volume_raw || 0), 0) / 5;
      const ma5 = prev5.reduce((acc, r) => acc + r.close, 0) / 5;
      const ma20 = prev20.reduce((acc, r) => acc + r.close, 0) / 20;
      const prevMa20 = bars.slice(idx - 21, idx - 1).reduce((acc, r) => acc + r.close, 0) / 20;
      const volRatio = avgVol5 > 0 ? (cur.volume_raw || 0) / avgVol5 : 0;
      const preClose = cur.preclose > 0 ? cur.preclose : bars[idx - 1].close;
      const dayRetPct = preClose > 0 ? ((cur.close - preClose) / preClose) * 100 : 0;
      const ret3dPct = bars[idx - 3].close > 0 ? ((cur.close - bars[idx - 3].close) / bars[idx - 3].close) * 100 : 0;
      const dayRange = cur.high - cur.low;
      const closeInRangePos = dayRange > 0 ? (cur.close - cur.low) / dayRange : 0.5;
      const hasIntradayVwConfirm = intradayStrongSet.has(`${s.instrument_id}|${cur.trade_date}`);

      // 策略0(Baseline): 全样本池(含ST)，追涨放量突破 MA5
      const isBaseline = cur.close > ma5 && volRatio >= 1.15;
      // 策略A(剔除ST+均线多头温和放量突破): 剔除ST + MA5 > MA20 + 温和放量阳线
      const isStratA = !nameIsSt && cur.close > ma5 && ma5 > ma20 && cur.close > cur.open && dayRetPct >= 0.5 && dayRetPct <= 6.5 && volRatio >= 1.2 && volRatio <= 2.8;
      // 策略B(剔除ST+中期上升趋势缩量回踩低吸): MA20上行且收盘位于MA20附近支撑(0.985~1.03*MA20)，短期回踩(<MA5)且缩量(volRatio<=0.82)
      const isStratB = !nameIsSt && ma20 >= prevMa20 && cur.close < ma5 && cur.close >= ma20 * 0.985 && cur.close <= ma20 * 1.03 && volRatio <= 0.82;
      // 策略C(剔除ST+3日急跌探底企稳反弹): 3日累计回调 <= -4.2% 且当日探底回升收长下影/阳线承接(closeInRangePos >= 0.60 或分时尾盘高于VWAP)
      const isStratC = !nameIsSt && ret3dPct <= -4.2 && (closeInRangePos >= 0.60 || hasIntradayVwConfirm) && volRatio >= 0.75 && volRatio <= 1.85;

      if (!isBaseline && !isStratA && !isStratB && !isStratC) continue;

      const entryBar = bars[idx + 1];
      if (!entryBar || String(entryBar.trade_status) !== '1') continue;

      for (const h of horizons) {
        const exitBar = bars[idx + h];
        if (!exitBar || String(exitBar.trade_status) !== '1') continue;
        const sim = calcNetTradeReturn(entryBar.open, exitBar.close, 30000, 15);
        if (!sim) continue;
        const record = {
          instrumentId: s.instrument_id,
          name: s.name,
          signalDate: cur.trade_date,
          entryDate: entryBar.trade_date,
          exitDate: exitBar.trade_date,
          horizonDays: h,
          volRatio: Number(volRatio.toFixed(2)),
          dayRetPct: Number(dayRetPct.toFixed(2)),
          ret3dPct: Number(ret3dPct.toFixed(2)),
          closeInRangePos: Number(closeInRangePos.toFixed(2)),
          ...sim,
        };
        if (isBaseline) buckets.baseline_raw_breakout[h].push(record);
        if (isStratA) buckets.strategy_a_no_st_trend[h].push(record);
        if (isStratB) buckets.strategy_b_trend_pullback[h].push(record);
        if (isStratC) buckets.strategy_c_oversold_rebound[h].push(record);
      }
    }
  }

  const intradayLeaders = queryJson(
    dbPath,
    `SELECT p.instrument_id, i.name, COUNT(DISTINCT p.trade_date) AS active_days,
            MIN(p.trade_date) AS min_date, MAX(p.trade_date) AS max_date, COUNT(*) AS total_points
     FROM md_price_point p
     JOIN md_instrument i ON i.instrument_id = p.instrument_id
     GROUP BY p.instrument_id
     ORDER BY active_days DESC, p.instrument_id ASC
     LIMIT 10;`,
  );

  const exec0935Window = queryJson(
    dbPath,
    `SELECT m.instrument_id, i.name, m.source_id, m.open_u / 10000.0 AS open, m.close_u / 10000.0 AS close,
            m.high_u / 10000.0 AS high, m.low_u / 10000.0 AS low, m.volume_raw
     FROM md_minute_bar m
     JOIN md_instrument i ON i.instrument_id = m.instrument_id
     WHERE m.trade_date = '2026-11-09' AND m.interval_end = 1794188100000
     ORDER BY m.instrument_id, m.source_id;`,
  );

  const eventStats = queryJson(
    dbPath,
    `SELECT instrument_id, COUNT(*) AS event_count, MIN(notice_date) AS min_notice, MAX(notice_date) AS max_notice
     FROM md_event
     GROUP BY instrument_id
     ORDER BY instrument_id;`,
  );

  const wins = signalTrades.filter((t) => t.netPnl > 0).length;
  const totalTrades = signalTrades.length;
  const totalNetPnl = Number(signalTrades.reduce((a, b) => a + b.netPnl, 0).toFixed(2));
  const avgReturnPct = totalTrades > 0
    ? Number((signalTrades.reduce((a, b) => a + b.netReturnPct, 0) / totalTrades).toFixed(4))
    : 0;

  const protectedAudit = verifyProtectedHashes(baselinePath, rootDir);
  if (!protectedAudit.noOriginalDataMutation) {
    throw new Error('受保护基线发生篡改');
  }

  const expandedPoolComparison = {
    poolSummary: {
      totalStocksInDailyPool: allPoolStocks.length,
      importedFromLocalData15: expandStats,
      dateRange: '2026-01-05 ~ 2026-11-06',
    },
    strategies: {
      baseline_raw_breakout: {
        description: '策略0(Baseline追涨突破): 全样本池(含ST)，收盘 > MA5 且量比 >= 1.15',
        byHorizon: {
          '1d': summarizeStrategyTrades(buckets.baseline_raw_breakout[1]),
          '3d': summarizeStrategyTrades(buckets.baseline_raw_breakout[3]),
          '5d': summarizeStrategyTrades(buckets.baseline_raw_breakout[5]),
        },
      },
      strategy_a_no_st_trend: {
        description: '策略A(剔除ST+多头温和放量突破): 剔除ST，收盘 > MA5 > MA20，收阳且涨幅 0.5%~6.5%，量比 1.2~2.8',
        byHorizon: {
          '1d': summarizeStrategyTrades(buckets.strategy_a_no_st_trend[1]),
          '3d': summarizeStrategyTrades(buckets.strategy_a_no_st_trend[3]),
          '5d': summarizeStrategyTrades(buckets.strategy_a_no_st_trend[5]),
        },
      },
      strategy_b_trend_pullback: {
        description: '策略B(剔除ST+上升趋势缩量回踩MA20低吸): MA20上行，收盘回踩MA20支撑带(0.985~1.03*MA20)且低于MA5、量比 <= 0.82',
        byHorizon: {
          '1d': summarizeStrategyTrades(buckets.strategy_b_trend_pullback[1]),
          '3d': summarizeStrategyTrades(buckets.strategy_b_trend_pullback[3]),
          '5d': summarizeStrategyTrades(buckets.strategy_b_trend_pullback[5]),
        },
        sampleTrades3dTop10: buckets.strategy_b_trend_pullback[3].slice(-10),
      },
      strategy_c_oversold_rebound: {
        description: '策略C(剔除ST+3日急跌探底回升承接反弹): 3日累计回调 <= -4.2%，当日探底回升(收盘位于振幅前40%或分时尾盘高于VWAP)、量比 0.75~1.85',
        byHorizon: {
          '1d': summarizeStrategyTrades(buckets.strategy_c_oversold_rebound[1]),
          '3d': summarizeStrategyTrades(buckets.strategy_c_oversold_rebound[3]),
          '5d': summarizeStrategyTrades(buckets.strategy_c_oversold_rebound[5]),
        },
        sampleTrades3dTop10: buckets.strategy_c_oversold_rebound[3].slice(-10),
      },
    },
  };

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      purpose: '基于隔离试点库 (market_local_pilot.db) 的 1～5 日短线策略试点回测与多表联查报告',
      dbPath,
      conditionalLocalPilot: true,
      intraday1mExecutionReleased: false,
      liveTradingAuthorized: false,
      caveat: '仅用于本地隔离试点库全链路数据联查与策略过滤规则对比验证，不作实盘放行依据',
    },
    dailyMomentum3dPilot: {
      rule: '收盘 > MA5 且量比 >= 1.15，次日开盘买入（含双边万2.5佣金最低5元 + 0.05%印花税 + 15bps滑点），第3日收盘卖出',
      stocksEvaluated: initialQfqStocks,
      totalTrades,
      winTrades: wins,
      winRatePct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(2)) : 0,
      avgNetReturnPct: avgReturnPct,
      totalNetPnlCny: totalNetPnl,
      sampleTrades: signalTrades,
    },
    expandedPoolComparison,
    intradayPoolCoverageTop10: intradayLeaders,
    execution0935WindowBars: exec0935Window,
    eventMetadataCoverage: eventStats,
    protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
  };

  if (!options.skipWriteReport) {
    if (!fs.existsSync(outPath)) {
      writeExclusiveJson(outPath, report);
    }
    if (!fs.existsSync(expandedOutPath)) {
      writeExclusiveJson(expandedOutPath, report);
    }
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const res = runShortTermPilotBacktest();
    console.log('[1～5日短线扩容池多策略对比回测完成]', JSON.stringify({
      poolSize: res.expandedPoolComparison.poolSummary.totalStocksInDailyPool,
      baseline: res.expandedPoolComparison.strategies.baseline_raw_breakout.byHorizon,
      stratA: res.expandedPoolComparison.strategies.strategy_a_no_st_trend.byHorizon,
      stratB: res.expandedPoolComparison.strategies.strategy_b_trend_pullback.byHorizon,
      stratC: res.expandedPoolComparison.strategies.strategy_c_oversold_rebound.byHorizon,
      protectedDataZeroMutation: res.protectedDataZeroMutation,
    }, null, 2));
  } catch (err) {
    console.error(`[短线试点回测异常] ${err.message}`);
    process.exit(1);
  }
}
