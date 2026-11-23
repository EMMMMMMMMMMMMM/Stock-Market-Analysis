/**
 * P5 主实验与敏感性实验共享账目校验及交易日历逐日对齐模块
 *
 * 职责边界：
 * 1. 强校验主窗交易日历非空、合法日期、无周末、严格递增且覆盖冻结首尾；
 * 2. 逐行比对 nav 与主窗交易日历日期集合（不仅比对行数），拒绝等行数错日/周末/错首尾/缺日替换；
 * 3. 校验 orders 入/出场日期均为合法主窗交易日且严格满足 entry_date < exit_date（T+1）；
 * 4. 共享执行 18 组账户唯一性、全数值有限性及 10 项核心指标从 orders + nav 深度复算勾稽（主实验与敏感性实验共用）。
 */

import fs from 'node:fs';
import path from 'node:path';

export const EXPECTED_VARIANTS = ['BASE_ONCE', 'PYRAMID_RIGHT', 'PYRAMID_PULLBACK', 'TWO_LEADERS', 'HALF_POSITION', 'TIMING_CONTROL'];
export const EXPECTED_TIERS = ['TIER_30K', 'TIER_30K_EXEMPT5', 'TIER_300K'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(dateStr) {
  if (!DATE_RE.test(dateStr)) return false;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === dateStr;
}

function isWeekendUtc(dateStr) {
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

/**
 * 读取并强校验 calendar.csv 主窗交易日历（拒绝空日历、周末、乱序、错首尾）
 */
export function loadAndValidateMainWindowCalendar(targetDir, readCsvFn) {
  const calPath = path.join(targetDir, 'calendar.csv');
  if (!fs.existsSync(calPath)) {
    throw new Error('[P5 校验阻断] 交易日历缺失: calendar.csv');
  }
  const calRows = readCsvFn(calPath);
  if (calRows.length === 0) {
    throw new Error('[P5 校验阻断] calendar.csv 为空或无有效交易日记录');
  }
  const mainDates = calRows.filter(c => c.in_3yr_window === '1').map(c => c.date);
  if (mainDates.length < 100) {
    throw new Error(`[P5 校验阻断] calendar.csv 主窗交易日历为空或记录数不足（实际 ${mainDates.length} 日）`);
  }

  let prev = '';
  for (let i = 0; i < mainDates.length; i++) {
    const d = mainDates[i];
    if (!isValidIsoDate(d)) {
      throw new Error(`[P5 校验阻断] calendar.csv 包含非法日期: ${d}`);
    }
    if (isWeekendUtc(d)) {
      throw new Error(`[P5 校验阻断] calendar.csv 主窗包含周末非交易日: ${d}`);
    }
    if (d <= prev) {
      throw new Error(`[P5 校验阻断] calendar.csv 主窗日期非严格递增: ${d} <= ${prev}`);
    }
    prev = d;
  }

  if (mainDates[0] !== '2023-11-20' || mainDates[mainDates.length - 1] !== '2026-11-19') {
    throw new Error(`[P5 校验阻断] calendar.csv 主窗起止交易日不符冻结窗口（期望 2023-11-20..2026-11-19，实际 ${mainDates[0]}..${mainDates[mainDates.length - 1]}）`);
  }

  return mainDates;
}

const PYRAMID_VARIANTS = new Set(['PYRAMID_RIGHT', 'PYRAMID_PULLBACK', 'TIMING_CONTROL']);

/**
 * 加载并强校验同运行目录的 opportunities.csv（主键非空、严格唯一、字段完整）
 */
export function loadAndValidateOpportunities(targetDir, readCsvFn) {
  const oppPath = path.join(targetDir, 'opportunities.csv');
  if (!fs.existsSync(oppPath)) {
    throw new Error('[P5 校验阻断] 候选机会文件缺失: opportunities.csv');
  }
  const lines = fs.readFileSync(oppPath, 'utf8').trim().split('\n');
  if (lines.length < 2) {
    throw new Error('[P5 校验阻断] opportunities.csv 为空或无有效机会记录');
  }
  const headers = lines[0].split(',').map(h => h.trim());
  for (const col of ['opp_id', 'code', 'strategy', 'sig_date', 'entry_date', 'reject_reason']) {
    if (!headers.includes(col)) {
      throw new Error(`[P5 校验阻断] opportunities.csv 缺少必需字段: ${col}`);
    }
  }
  const rows = readCsvFn(oppPath);
  const oppMap = new Map();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const oppId = String(r.opp_id ?? '').trim();
    if (!oppId || oppId === 'undefined' || oppId === 'null') {
      throw new Error(`[P5 校验阻断] opportunities.csv 第 ${i + 2} 行机会主键 opp_id 为空`);
    }
    if (oppMap.has(oppId)) {
      throw new Error(`[P5 校验阻断] opportunities.csv 存在重复机会主键: ${oppId}`);
    }
    if (!r.code || !r.entry_date || !r.sig_date) {
      throw new Error(`[P5 校验阻断] opportunities.csv 第 ${i + 2} 行 (${oppId}) 缺少证券或日期字段`);
    }
    oppMap.set(oppId, r);
  }
  return oppMap;
}

/**
 * 共享账目校验器：同时适用于主实验与第二笔独立持满 5 日敏感性实验
 */
export function verifyAccountArtifactSet({
  label,
  targetDir,
  compareFile,
  ordersFile,
  navFile,
  mainCalDates,
  readCsvFn,
  requireTrancheId = false,
  requireOppId = true,
  oppMap = null,
}) {
  const mainCalSet = new Set(mainCalDates);
  const calIdxMap = new Map(mainCalDates.map((d, idx) => [d, idx]));
  const frozenOppMap = requireOppId ? (oppMap || loadAndValidateOpportunities(targetDir, readCsvFn)) : null;

  // 1. 逐日校验 nav 文件（行数 + 逐行日期与主窗交易日历严格一致 + 18 列正有限净值）
  const navPath = path.join(targetDir, navFile);
  if (!fs.existsSync(navPath)) {
    throw new Error(`[P5 校验阻断] (${label}) 缺失净值文件: ${navFile}`);
  }
  const navLines = fs.readFileSync(navPath, 'utf8').trim().split('\n');
  if (navLines.length < 100) {
    throw new Error(`[P5 校验阻断] (${label}) ${navFile} 记录数不足或仅剩表头（实际 ${navLines.length} 行）`);
  }
  const navHeaders = navLines[0].split(',').map(h => h.trim());
  if (!navHeaders.includes('date')) {
    throw new Error(`[P5 校验阻断] (${label}) ${navFile} 缺少必需主键列: date`);
  }
  for (const v of EXPECTED_VARIANTS) {
    for (const t of EXPECTED_TIERS) {
      const colName = `${v}_${t}`;
      if (!navHeaders.includes(colName)) {
        throw new Error(`[P5 校验阻断] (${label}) ${navFile} 缺少账户净值列: ${colName}`);
      }
    }
  }

  const navRows = [];
  let prevNavDate = '';
  for (let i = 1; i < navLines.length; i++) {
    const cols = navLines[i].split(',').map(c => c.trim());
    if (cols.length !== navHeaders.length) {
      throw new Error(`[P5 校验阻断] (${label}) ${navFile} 第 ${i + 1} 行字段数量不匹配`);
    }
    const obj = {};
    navHeaders.forEach((h, idx) => { obj[h] = cols[idx]; });
    if (!isValidIsoDate(obj.date)) {
      throw new Error(`[P5 校验阻断] (${label}) ${navFile} 第 ${i + 1} 行日期格式非法: ${obj.date}`);
    }
    if (isWeekendUtc(obj.date)) {
      throw new Error(`[P5 校验阻断] (${label}) ${navFile} 第 ${i + 1} 行包含周末非交易日: ${obj.date}`);
    }
    if (obj.date <= prevNavDate) {
      throw new Error(`[P5 校验阻断] (${label}) ${navFile} 日期非严格递增: ${obj.date} <= ${prevNavDate}`);
    }
    prevNavDate = obj.date;

    for (const v of EXPECTED_VARIANTS) {
      for (const t of EXPECTED_TIERS) {
        const col = `${v}_${t}`;
        if (obj[col] === '' || obj[col] === undefined || obj[col] === null) {
          throw new Error(`[P5 校验阻断] (${label}) ${navFile} 字段为空: ${col} (date: ${obj.date})`);
        }
        const valNum = Number(obj[col]);
        if (!Number.isFinite(valNum) || valNum <= 0) {
          throw new Error(`[P5 校验阻断] (${label}) ${navFile} 包含非有限或非正数值: ${col}=${obj[col]} (date: ${obj.date})`);
        }
      }
    }
    navRows.push(obj);
  }

  if (navRows.length !== mainCalDates.length) {
    throw new Error(`[P5 校验阻断] (${label}) ${navFile} 交易日行数与 calendar.csv 主窗不一致（期望 ${mainCalDates.length}，实际 ${navRows.length}）`);
  }
  for (let i = 0; i < mainCalDates.length; i++) {
    if (navRows[i].date !== mainCalDates[i]) {
      throw new Error(`[P5 校验阻断] (${label}) ${navFile} 第 ${i + 2} 行日期与主窗交易日历错位（期望 ${mainCalDates[i]}，实际 ${navRows[i].date}）`);
    }
  }

  // 2. 校验 orders 文件结构、日期合法性（须在主窗交易日历内且 entry_date < exit_date）、数值有限性与单笔勾稽
  const ordersPath = path.join(targetDir, ordersFile);
  if (!fs.existsSync(ordersPath)) {
    throw new Error(`[P5 校验阻断] (${label}) 缺失订单文件: ${ordersFile}`);
  }
  const orderLines = fs.readFileSync(ordersPath, 'utf8').trim().split('\n');
  if (orderLines.length < 2) {
    throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 为空或无有效订单记录`);
  }
  const orderHeaders = orderLines[0].split(',').map(h => h.trim());
  const reqOrderCols = ['order_id', 'variant_id', 'tier_id', 'code', 'entry_date', 'exit_date', 'entry_price', 'exit_price', 'shares', 'invested_capital', 'pnl_yuan', 'net_return', 'held_days', 'exit_reason'];
  if (requireTrancheId) reqOrderCols.push('tranche_id');
  if (requireOppId) reqOrderCols.push('opp_id');
  for (const col of reqOrderCols) {
    if (!orderHeaders.includes(col)) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 缺少必需字段: ${col}`);
    }
  }

  const reqOrderStrCols = ['order_id', 'variant_id', 'tier_id', 'code', 'entry_date', 'exit_date', 'exit_reason'];
  if (requireOppId) reqOrderStrCols.push('opp_id');
  const reqOrderNumCols = ['entry_price', 'exit_price', 'shares', 'invested_capital', 'pnl_yuan', 'net_return', 'held_days'];
  if (requireTrancheId) reqOrderNumCols.push('tranche_id');

  const orderRows = [];
  for (let i = 1; i < orderLines.length; i++) {
    const cols = orderLines[i].split(',').map(c => c.trim());
    if (cols.length !== orderHeaders.length) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行字段数量不匹配（期望 ${orderHeaders.length}，实际 ${cols.length}）`);
    }
    const obj = {};
    orderHeaders.forEach((h, idx) => { obj[h] = cols[idx]; });
    for (const sc of reqOrderStrCols) {
      if (!obj[sc] || obj[sc] === 'undefined' || obj[sc] === 'null') {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行必需字段为空: ${sc}`);
      }
    }
    if (!mainCalSet.has(obj.entry_date) || !mainCalSet.has(obj.exit_date)) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行入/出场日期不在主窗交易日历内: ${obj.entry_date} -> ${obj.exit_date}`);
    }
    if (obj.entry_date >= obj.exit_date) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行入/出场日期不满足 T+1 先后关系: ${obj.entry_date} >= ${obj.exit_date}`);
    }
    for (const nc of reqOrderNumCols) {
      if (obj[nc] === '' || obj[nc] === undefined || obj[nc] === 'undefined' || !Number.isFinite(Number(obj[nc]))) {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行包含非法数值 (${nc}: ${obj[nc]}, pnl_yuan: ${obj.pnl_yuan}, shares: ${obj.shares})`);
      }
    }
    if (requireOppId && frozenOppMap) {
      const linkedOpp = frozenOppMap.get(obj.opp_id);
      if (!linkedOpp) {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行引用不存在的冻结机会主键: ${obj.opp_id}`);
      }
      if (obj.code !== linkedOpp.code) {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行订单证券(${obj.code})与机会 ${obj.opp_id} 证券(${linkedOpp.code})不一致`);
      }
      if (linkedOpp.reject_reason && linkedOpp.reject_reason !== 'NONE') {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行引用了已被前置拦截的机会: ${obj.opp_id} (${linkedOpp.reject_reason})`);
      }
      const trancheNum = Number(obj.tranche_id ?? 1);
      const oppEntryIdx = calIdxMap.get(linkedOpp.entry_date);
      const ordEntryIdx = calIdxMap.get(obj.entry_date);
      if (trancheNum === 1) {
        if (obj.entry_date !== linkedOpp.entry_date) {
          throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行首笔入场日期(${obj.entry_date})与候选机会入场日期(${linkedOpp.entry_date})不一致 (${obj.opp_id})`);
        }
      } else if (trancheNum === 2) {
        if (!PYRAMID_VARIANTS.has(obj.variant_id)) {
          throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行非分批方案(${obj.variant_id})不应存在第二批次订单 (${obj.opp_id})`);
        }
        if (oppEntryIdx == null || ordEntryIdx !== oppEntryIdx + 1) {
          throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行第二批次加仓日期(${obj.entry_date})不符合次一交易日加仓规则 (候选入场日 ${linkedOpp.entry_date}, ${obj.opp_id})`);
        }
      } else {
        throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行批次编号非法: ${obj.tranche_id}`);
      }
    }

    const pnl = Number(obj.pnl_yuan);
    const shares = Number(obj.shares);
    const capital = Number(obj.invested_capital);
    const entryPrice = Number(obj.entry_price);
    const exitPrice = Number(obj.exit_price);
    const netRet = Number(obj.net_return);

    if (shares <= 0 || shares % 100 !== 0 || !Number.isInteger(shares)) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行订单股数非法 (shares: ${shares})`);
    }
    const grossCost = shares * entryPrice;
    const minComm = (obj.tier_id === 'TIER_30K') ? 5.0 : 0.0;
    const comm = Math.max(minComm, grossCost * 0.00025);
    const expectedCapital = grossCost + comm;
    if (Math.abs(capital - expectedCapital) > 0.05) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行买入成本与成交股数勾稽不一致 (期望 ${expectedCapital.toFixed(2)}, 实际 ${capital.toFixed(2)}, 股数 ${shares})`);
    }
    const grossProceeds = shares * exitPrice;
    const commExit = Math.max(minComm, grossProceeds * 0.00025);
    const expectedPnl = Number((grossProceeds - commExit - capital).toFixed(2));
    const maxRoundingTolerance = 0.0006 * shares + 0.1;
    if (Math.abs(pnl - expectedPnl) > maxRoundingTolerance) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行盈亏与成交参数勾稽不一致 (期望 ${expectedPnl.toFixed(2)}, 实际 ${pnl.toFixed(2)})`);
    }
    const expectedNetRet = Number((pnl / capital).toFixed(4));
    if (Math.abs(netRet - expectedNetRet) > 0.001) {
      throw new Error(`[P5 校验阻断] (${label}) ${ordersFile} 第 ${i + 1} 行净收益率勾稽不一致 (期望 ${expectedNetRet.toFixed(4)}, 实际 ${netRet.toFixed(4)})`);
    }
    orderRows.push(obj);
  }

  // 3. 校验 compare 文件 18 组账户唯一性、数值有限性及 10 项指标深度复算勾稽
  const compPath = path.join(targetDir, compareFile);
  if (!fs.existsSync(compPath)) {
    throw new Error(`[P5 校验阻断] (${label}) 缺失账户对比文件: ${compareFile}`);
  }
  const compLines = fs.readFileSync(compPath, 'utf8').trim().split('\n');
  if (compLines.length < 19) {
    throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 记录数不足（期望 18 组账户 + 1 表头，实际 ${compLines.length} 行）`);
  }
  const compHeaders = compLines[0].split(',').map(h => h.trim());
  const numericCompCols = [
    'total_orders', 'win_rate_pct', 'profit_factor', 'max_drawdown_pct',
    'strategy_util_return_pct', 'account_total_return_pct', 'total_pnl_yuan',
    'min_comm_loss_yuan', 'lot_truncation_loss_yuan', 'exposure_pct',
    'avg_mae_pct', 'avg_mfe_pct', 'mfe_capture_ratio', 'calmar_ratio',
    'drop_top1_pnl', 'drop_top3_pnl', 'is_return_pct', 'oos_return_pct'
  ];
  for (const col of ['variant_id', 'tier_id', ...numericCompCols]) {
    if (!compHeaders.includes(col)) {
      throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 缺少必需列: ${col}`);
    }
  }

  const compRows = readCsvFn(compPath);
  if (compRows.length !== EXPECTED_VARIANTS.length * EXPECTED_TIERS.length) {
    throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 账户行数异常（期望 18 行，实际 ${compRows.length} 行）`);
  }
  const seenKeys = new Set();
  for (const row of compRows) {
    if (!row.variant_id || !row.tier_id) {
      throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 存在缺失 variant_id 或 tier_id 的记录`);
    }
    const accKey = `${row.variant_id}_${row.tier_id}`;
    if (seenKeys.has(accKey)) {
      throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 存在重复账户组合: ${accKey}`);
    }
    seenKeys.add(accKey);
    for (const col of numericCompCols) {
      const valStr = row[col];
      if (valStr === '' || valStr === undefined || valStr === null) {
        throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 字段缺失或为空: ${col} (${accKey})`);
      }
      if (!Number.isFinite(Number(valStr))) {
        throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 包含非有限数值 (NaN/Infinity): ${col}=${valStr} (${accKey})`);
      }
    }
  }

  for (const v of EXPECTED_VARIANTS) {
    for (const t of EXPECTED_TIERS) {
      const compRow = compRows.find(r => r.variant_id === v && r.tier_id === t);
      if (!compRow) {
        throw new Error(`[P5 校验阻断] (${label}) ${compareFile} 缺失必需账户组合: ${v}_${t}`);
      }
      const matchedOrders = orderRows.filter(o => o.variant_id === v && o.tier_id === t);
      const compOrders = Number(compRow.total_orders);
      if (matchedOrders.length !== compOrders) {
        throw new Error(`[P5 校验阻断] (${label}) 订单数量勾稽不一致 (${v}_${t}): ${ordersFile} 中 ${matchedOrders.length} 笔 vs ${compareFile} 中 ${compOrders} 笔`);
      }

      const sumPnl = Number(matchedOrders.reduce((acc, o) => acc + Number(o.pnl_yuan), 0).toFixed(2));
      if (Math.abs(sumPnl - Number(compRow.total_pnl_yuan)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 累计盈亏勾稽不一致 (${v}_${t}): ${ordersFile} 之和 ${sumPnl.toFixed(2)} 元 vs ${compareFile} 的 ${compRow.total_pnl_yuan} 元`);
      }

      const winCount = matchedOrders.filter(o => Number(o.pnl_yuan) > 0).length;
      const recomputedWinRate = matchedOrders.length > 0 ? Number((winCount / matchedOrders.length * 100).toFixed(2)) : 0;
      if (Math.abs(recomputedWinRate - Number(compRow.win_rate_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 胜率勾稽不一致 (${v}_${t}): 复算 ${recomputedWinRate}% vs ${compRow.win_rate_pct}%`);
      }

      const grossProfit = matchedOrders.filter(o => Number(o.pnl_yuan) > 0).reduce((acc, o) => acc + Number(o.pnl_yuan), 0);
      const grossLoss = Math.abs(matchedOrders.filter(o => Number(o.pnl_yuan) <= 0).reduce((acc, o) => acc + Number(o.pnl_yuan), 0));
      const recomputedPf = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 999 : 0);
      if (Math.abs(recomputedPf - Number(compRow.profit_factor)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 盈亏比勾稽不一致 (${v}_${t}): 复算 ${recomputedPf} vs ${compRow.profit_factor}`);
      }

      const singleOrderBudget = (t === 'TIER_300K') ? 75000 : 7500;
      const recomputedUtilRet = Number((sumPnl / (singleOrderBudget * 2) * 100).toFixed(2));
      if (Math.abs(recomputedUtilRet - Number(compRow.strategy_util_return_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 策略占用收益率勾稽不一致 (${v}_${t}): 复算 ${recomputedUtilRet}% vs ${compRow.strategy_util_return_pct}%`);
      }

      const initialCapital = (t === 'TIER_300K') ? 300000 : 30000;
      const accCol = `${v}_${t}`;
      const finalNav = Number(navRows[navRows.length - 1][accCol]);
      const recomputedAccRet = Number(((finalNav / initialCapital - 1) * 100).toFixed(2));
      if (Math.abs(recomputedAccRet - Number(compRow.account_total_return_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 账户总收益率勾稽不一致 (${v}_${t}): 复算 ${recomputedAccRet}% vs ${compRow.account_total_return_pct}%`);
      }

      let peak = -Infinity, maxDd = 0;
      for (const r of navRows) {
        const nv = Number(r[accCol]);
        if (nv > peak) peak = nv;
        const dd = peak > 0 ? (peak - nv) / peak : 0;
        if (dd > maxDd) maxDd = dd;
      }
      const recomputedMaxDd = Number((maxDd * 100).toFixed(2));
      if (Math.abs(recomputedMaxDd - Number(compRow.max_drawdown_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 最大回撤勾稽不一致 (${v}_${t}): 复算 ${recomputedMaxDd}% vs ${compRow.max_drawdown_pct}%`);
      }

      const sortedByPnl = [...matchedOrders].sort((a, b) => Number(b.pnl_yuan) - Number(a.pnl_yuan));
      const top1Profit = Number(sortedByPnl[0]?.pnl_yuan || 0);
      const recomputedDropTop1 = Number((sumPnl - (top1Profit > 0 ? top1Profit : 0)).toFixed(2));
      const top3Profit = sortedByPnl.slice(0, 3).reduce((acc, o) => acc + (Number(o.pnl_yuan) > 0 ? Number(o.pnl_yuan) : 0), 0);
      const recomputedDropTop3 = Number((sumPnl - top3Profit).toFixed(2));
      if (Math.abs(recomputedDropTop1 - Number(compRow.drop_top1_pnl)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 剔除首笔盈利勾稽不一致 (${v}_${t}): 复算 ${recomputedDropTop1} vs ${compRow.drop_top1_pnl}`);
      }
      if (Math.abs(recomputedDropTop3 - Number(compRow.drop_top3_pnl)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 剔除前三笔盈利勾稽不一致 (${v}_${t}): 复算 ${recomputedDropTop3} vs ${compRow.drop_top3_pnl}`);
      }

      const isOrders = matchedOrders.filter(o => o.exit_date < '2025-11-20');
      const oosOrders = matchedOrders.filter(o => o.exit_date >= '2025-11-20');
      const isPnl = isOrders.reduce((acc, o) => acc + Number(o.pnl_yuan), 0);
      const oosPnl = oosOrders.reduce((acc, o) => acc + Number(o.pnl_yuan), 0);
      const recomputedIsRet = Number((isPnl / (singleOrderBudget * 2) * 100).toFixed(2));
      const recomputedOosRet = Number((oosPnl / (singleOrderBudget * 2) * 100).toFixed(2));
      if (Math.abs(recomputedIsRet - Number(compRow.is_return_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 样本内收益率勾稽不一致 (${v}_${t}): 复算 ${recomputedIsRet}% vs ${compRow.is_return_pct}%`);
      }
      if (Math.abs(recomputedOosRet - Number(compRow.oos_return_pct)) > 0.05) {
        throw new Error(`[P5 校验阻断] (${label}) 样本外收益率勾稽不一致 (${v}_${t}): 复算 ${recomputedOosRet}% vs ${compRow.oos_return_pct}%`);
      }
    }
  }

  return { navRows, orderRows, compRows };
}
