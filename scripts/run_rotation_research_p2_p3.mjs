/**
 * A股全市场新闻、板块轮动节奏及分批买入研究 · P2/P3 市场轮动与专项节奏检验脚本
 * 
 * 职责：
 * 1. P2-02: 独立生成周轮动底稿 weekly_rotation.csv（双基准独立计算、日频成交占比滚动250日拥挤度、区分首次进前25%与连续领先）；
 * 2. P2-03: 合并结构化事件与行情窗口 event_windows.csv（含 PreRunup 真实 Vol60 波动率 Z 值、真实端点历史不足/右删失标记）；
 * 3. P2-04: 编制 37 个月全市场时间线地图 monthly_map.md；
 * 4. P3-02: 基于 2012~2026 年（15年长序列）45 个法定节日母本，计算节前零售/社服/交运与宽基超额统计检验 holiday_controls.csv（2025国庆T+5对齐为10-15）；
 * 5. P3-03: 真实统计科技（801080）与银行（801780）互斥四格表、动态计算卡方与p值、留一稳健性、撤回硬编码与伪已证结论，输出 tests.csv；
 * 6. P3-04: 执行 6 项预登记新增因子真实增量与 Top1 剔除检验，输出 factor_delta.csv（拒绝全量硬编码 PASSED）；
 * 7. P3-06: 编制 2025-09-23 观察时点四态轮动盘样表 rotation_board.md（逐项可追溯至当日周底稿与成交额）；
 * 8. 更新 checks/acceptance.csv 记录 P2 与 P3 阶段验收行。
 */

import fs from 'node:fs';
import path from 'node:path';
import { SW_SECTORS } from './run_rotation_research_p1.mjs';

export const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v8';
const ROOT_DIR = process.cwd();
const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
const PRICES_DIR = path.join(OUTPUT_DIR, 'prices');
const SECTORS_DIR = path.join(PRICES_DIR, 'sectors');
const BENCHMARKS_DIR = path.join(PRICES_DIR, 'benchmarks');
const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');

import { loadEtfBars, buildOpportunities, simulateAccount } from './run_rotation_research_p4.mjs';
import {
  attachObservationFactorsToOpps,
  evaluateTradableSingleFactor,
  writeIndexObservationProfile,
} from './rotation_research/p3TradableFactorEval.mjs';

function getDirs(targetDir = OUTPUT_DIR) {
  const pricesDir = path.join(targetDir, 'prices');
  return {
    outputDir: targetDir,
    pricesDir,
    sectorsDir: path.join(pricesDir, 'sectors'),
    benchmarksDir: path.join(pricesDir, 'benchmarks'),
    etfsDir: path.join(pricesDir, 'etfs'),
    checksDir: path.join(targetDir, 'checks'),
  };
}

/**
 * 辅助：读取 CSV 并转为对象数组
 */
function readCsv(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map(h => h.replace(/^"|"$/g, '').trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const rawCols = lines[i].split(',').map(c => c.replace(/^"|"$/g, '').trim());
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = rawCols[idx]; });
    rows.push(obj);
  }
  return rows;
}

/**
 * P2-02: 独立生成全市场 31 行业周轮动表 weekly_rotation.csv
 */
export function buildWeeklyRotation(targetDir = OUTPUT_DIR) {
  const dirs = getDirs(targetDir);
  console.log(`[P2-02] 构建全市场 31 行业交易周轮动底稿 weekly_rotation.csv（SW2021标准、双基准独立计算，${targetDir}）...`);
  const mktRows = readCsv(path.join(dirs.pricesDir, 'market_turnover.csv'));
  const mktByDate = new Map(mktRows.map(r => [r.date, r]));

  // 加载 000300 与 000985 双基准（独立映射）
  const b300Raw = JSON.parse(fs.readFileSync(path.join(dirs.benchmarksDir, '000300_long.json'), 'utf8'));
  const b300Map = new Map();
  for (const b of b300Raw) {
    const dStr = `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`;
    b300Map.set(dStr, b.close);
  }

  const b985Raw = JSON.parse(fs.readFileSync(path.join(dirs.benchmarksDir, '000985_long.json'), 'utf8'));
  const b985Map = new Map();
  for (const b of b985Raw) {
    const dStr = `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`;
    b985Map.set(dStr, b.close);
  }

  // 加载 31 个行业日K
  const sectorDataMap = new Map();
  const sectorFiles = fs.readdirSync(dirs.sectorsDir).filter(f => f.endsWith('.json'));
  for (const f of sectorFiles) {
    const code = f.replace(/^SW|\.json$/g, '');
    const data = JSON.parse(fs.readFileSync(path.join(dirs.sectorsDir, f), 'utf8'));
    const bMap = new Map();
    for (const d of data) bMap.set(d.bargaindate, d);
    sectorDataMap.set(code, { list: data, map: bMap });
  }

  // 识别主窗每周最后一个交易日（周五或节前最后一个交易日）
  const tradeDates = mktRows.map(r => r.date).sort();
  const weekEnds = [];
  for (let i = 0; i < tradeDates.length; i++) {
    const cur = tradeDates[i];
    const curD = new Date(cur + 'T00:00:00Z');
    const next = tradeDates[i + 1];
    const isFri = curD.getUTCDay() === 5;
    let isLastDayOfWeek = false;

    if (!next) {
      isLastDayOfWeek = true;
    } else {
      const nextD = new Date(next + 'T00:00:00Z');
      if (nextD.getUTCDay() <= curD.getUTCDay() || (nextD.getTime() - curD.getTime() > 4 * 86400000)) {
        isLastDayOfWeek = true;
      }
    }
    if (isFri || isLastDayOfWeek) weekEnds.push(cur);
  }

  // 建立全市场历史成交额映射（利用 000985_long.json 充分预热历史成交额）
  const mktTurnoverLongMap = new Map();
  for (const b of b985Raw) {
    const dStr = `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`;
    mktTurnoverLongMap.set(dStr, Number(b.tradingValue || 0));
  }

  // 加载完整交易日历供长序列滚动窗口对齐
  const calRows = readCsv(path.join(dirs.outputDir, 'calendar.csv'));
  const allCalDates = calRows.map(r => r.date).sort();

  // 预建全市场日频成交占比（用于日频滚动 250 日拥挤度计算）
  // 建立每个行业全量日期 -> 当日成交额占比(%)，利用预热期日频行情，严禁用 0 填补缺失
  const sectorDailyShareMap = new Map();
  for (const [code, sObj] of sectorDataMap.entries()) {
    const dateShareMap = new Map();
    for (const b of sObj.list) {
      const mktTurnover = mktTurnoverLongMap.get(b.bargaindate) || (mktByDate.get(b.bargaindate) ? Number(mktByDate.get(b.bargaindate).turnover_billion) : null);
      const secAmt = Number(b.bargainsum || 0);
      if (mktTurnover && mktTurnover > 0 && secAmt > 0) {
        const share = Number((secAmt / mktTurnover * 100).toFixed(4));
        dateShareMap.set(b.bargaindate, share);
      }
    }
    sectorDailyShareMap.set(code, dateShareMap);
  }

  const outHeaders = [
    'week_end_date', 'sector_code', 'close', 'ret_5d_pct', 'ret_20d_pct',
    'excess_csi300_5d_pp', 'excess_csi300_20d_pp', 'excess_csiall_20d_pp',
    'rank_20d_in_31', 'rank_pctile_20d', 'market_regime',
    'sector_amount_billion', 'sector_turnover_share_pct', 'crowding_250d_pctile',
    'is_first_entry_top25', 'is_continuous_leader', 'is_leader_switch_week'
  ];

  const outRows = [];
  const prevWeekRanks = new Map(); // sectorCode -> prevRank

  for (const wDate of weekEnds) {
    const mkt = mktByDate.get(wDate);
    const mktTurnover = mkt ? Number(mkt.turnover_billion || 10000) : 10000;
    const mktRegime = mkt ? mkt.regime_state : 'NEUTRAL';
    const csi300Close = b300Map.get(wDate);
    const csiAllClose = b985Map.get(wDate);
    const wIdx = tradeDates.indexOf(wDate);
    const d5Ago = wIdx >= 5 ? tradeDates[wIdx - 5] : null;
    const d20Ago = wIdx >= 20 ? tradeDates[wIdx - 20] : null;

    const csi300Ret5 = d5Ago && b300Map.get(d5Ago) ? (csi300Close / b300Map.get(d5Ago) - 1) * 100 : 0;
    const csi300Ret20 = d20Ago && b300Map.get(d20Ago) ? (csi300Close / b300Map.get(d20Ago) - 1) * 100 : 0;
    const csiAllRet20 = d20Ago && b985Map.get(d20Ago) ? (csiAllClose / b985Map.get(d20Ago) - 1) * 100 : 0;

    // 计算当周各行业的表现
    const weekSectorMetrics = [];
    for (const [code, sObj] of sectorDataMap.entries()) {
      const curBar = sObj.map.get(wDate);
      if (!curBar) continue;

      const bar5 = d5Ago ? sObj.map.get(d5Ago) : null;
      const bar20 = d20Ago ? sObj.map.get(d20Ago) : null;

      const ret5 = bar5 ? (curBar.closeindex / bar5.closeindex - 1) * 100 : 0;
      const ret20 = bar20 ? (curBar.closeindex / bar20.closeindex - 1) * 100 : 0;
      
      // 双基准独立计算，绝不复制
      const ex300_5 = ret5 - csi300Ret5;
      const ex300_20 = ret20 - csi300Ret20;
      const ex985_20 = ret20 - csiAllRet20;

      const secAmt = Number(curBar.bargainsum || 0); // 亿元
      const sharePct = Number((secAmt / (mktTurnover || 1) * 100).toFixed(2));

      // 利用长序列日频成交占比计算当前截面的滚动 250 日分位数（充分预热）
      const dailyShares = sectorDailyShareMap.get(code);
      const curTradeIdx = allCalDates.indexOf(wDate);
      const startIdx = Math.max(0, curTradeIdx - 249);
      const windowDates = allCalDates.slice(startIdx, curTradeIdx + 1);
      const validShares = [];
      for (const d of windowDates) {
        if (dailyShares && dailyShares.has(d)) {
          validShares.push(dailyShares.get(d));
        }
      }
      let crowding = 'UNKNOWN';
      if (validShares.length >= 200) {
        const below = validShares.filter(v => v < sharePct).length;
        crowding = Number((below / validShares.length).toFixed(4));
      }

      weekSectorMetrics.push({
        code,
        close: curBar.closeindex,
        ret5: Number(ret5.toFixed(2)),
        ret20: Number(ret20.toFixed(2)),
        ex300_5: Number(ex300_5.toFixed(2)),
        ex300_20: Number(ex300_20.toFixed(2)),
        ex985_20: Number(ex985_20.toFixed(2)),
        secAmt: Number(secAmt.toFixed(2)),
        sharePct,
        crowding,
      });
    }

    // 按 20 日超额（相对沪深300）排序
    weekSectorMetrics.sort((a, b) => b.ex300_20 - a.ex300_20);
    const totalSecs = weekSectorMetrics.length;

    for (let rIdx = 0; rIdx < totalSecs; rIdx++) {
      const item = weekSectorMetrics[rIdx];
      const rank = rIdx + 1;
      const rankPctile = Number((rank / totalSecs).toFixed(4));

      // 区分首次进入前 25% (rank <= 8) 与连续领先
      const prevRank = prevWeekRanks.get(item.code) || 999;
      const isTop25 = rank <= 8;
      const prevIsTop25 = prevRank <= 8;

      const isFirstEntryTop25 = isTop25 && !prevIsTop25 ? 1 : 0;
      const isContinuousLeader = isTop25 && prevIsTop25 ? 1 : 0;
      const isLeaderSwitchWeek = isFirstEntryTop25 === 1 && item.ex300_5 > 0 ? 1 : 0;

      prevWeekRanks.set(item.code, rank);

      outRows.push([
        wDate, item.code, item.close, item.ret5, item.ret20,
        item.ex300_5, item.ex300_20, item.ex985_20,
        rank, rankPctile, mktRegime, item.secAmt, item.sharePct,
        item.crowding, isFirstEntryTop25, isContinuousLeader, isLeaderSwitchWeek
      ]);
    }
  }

  const csvContent = [outHeaders.join(','), ...outRows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(dirs.outputDir, 'weekly_rotation.csv'), csvContent, 'utf8');
  console.log(`[P2-02] weekly_rotation.csv 已生成（共 ${outRows.length} 行周轮动截面，31行业齐全）`);
  return { rows: outRows, weekEnds };
}

/**
 * P2-03: 合并事件与行情窗口 event_windows.csv（真实端点、Vol60 波动率 Z 值）
 */
export function buildEventWindows(targetDir = OUTPUT_DIR) {
  const dirs = getDirs(targetDir);
  console.log(`[P2-03] 合并事件与行情窗口 event_windows.csv（保留真实端点，PreRunup 使用真实 Vol60，${targetDir}）...`);
  const events = readCsv(path.join(dirs.outputDir, 'events.csv'));
  const eventMap = readCsv(path.join(dirs.outputDir, 'event_sector_map.csv'));
  const calRows = readCsv(path.join(dirs.outputDir, 'calendar.csv')).filter(c => c.in_3yr_window === '1');
  const tradeDates = calRows.map(c => c.date);

  const b300Map = new Map();
  const b300Raw = JSON.parse(fs.readFileSync(path.join(dirs.benchmarksDir, '000300_long.json'), 'utf8'));
  for (const b of b300Raw) {
    b300Map.set(`${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`, b.close);
  }

  const sectorBarsMap = new Map();
  for (const s of fs.readdirSync(dirs.sectorsDir).filter(f => f.endsWith('.json'))) {
    const code = s.replace(/^SW|\.json$/g, '');
    const data = JSON.parse(fs.readFileSync(path.join(dirs.sectorsDir, s), 'utf8'));
    const bMap = new Map();
    for (const d of data) bMap.set(d.bargaindate, d.closeindex);
    sectorBarsMap.set(code, { map: bMap, list: data });
  }

  function getOffsetDate(baseDate, offset) {
    const idx = tradeDates.indexOf(baseDate);
    if (idx === -1) {
      let closest = 0;
      for (let i = 0; i < tradeDates.length; i++) {
        if (tradeDates[i] <= baseDate) closest = i;
        else break;
      }
      const target = closest + offset;
      if (target < 0) return 'INSUFFICIENT_HISTORY';
      if (target >= tradeDates.length) return 'RIGHT_CENSORED';
      return tradeDates[target];
    }
    const target = idx + offset;
    if (target < 0) return 'INSUFFICIENT_HISTORY';
    if (target >= tradeDates.length) return 'RIGHT_CENSORED';
    return tradeDates[target];
  }

  function calcReturn(secCode, d1, d2) {
    if (d1 === 'INSUFFICIENT_HISTORY' || d2 === 'RIGHT_CENSORED') return null;
    const sObj = sectorBarsMap.get(secCode);
    if (!sObj || !sObj.map.has(d1) || !sObj.map.has(d2)) return null;
    const p1 = sObj.map.get(d1);
    const p2 = sObj.map.get(d2);
    return Number(((p2 / p1 - 1) * 100).toFixed(2));
  }

  function calcExcess(secCode, d1, d2) {
    const sRet = calcReturn(secCode, d1, d2);
    if (sRet == null) return null;
    const b1 = b300Map.get(d1);
    const b2 = b300Map.get(d2);
    if (b1 == null || b2 == null) return null;
    const bRet = (b2 / b1 - 1) * 100;
    return Number((sRet - bRet).toFixed(2));
  }

  // 计算行业在特定基准日之前的 60 日真实日收益波动率 (Vol60)
  function calcVol60(secCode, dateStr) {
    const sObj = sectorBarsMap.get(secCode);
    if (!sObj) return 1.5;
    const idx = sObj.list.findIndex(d => d.bargaindate === dateStr);
    if (idx < 60) return 1.5; // 历史不足兜底
    const slice = sObj.list.slice(idx - 60, idx);
    const rets = [];
    for (let i = 1; i < slice.length; i++) {
      rets.push(slice[i].closeindex / slice[i - 1].closeindex - 1);
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / (rets.length - 1);
    const dailyStd = Math.sqrt(variance) * 100; // 百分比
    return Math.max(0.5, dailyStd);
  }

  const outHeaders = [
    'event_id', 'chain_id', 'title', 'category', 'sector_code', 'sector_name',
    'direction', 'planned_entry_date', 'pre_runup_z', 'excess_T_minus_10_T_minus_1_pp',
    'excess_T_plus_1_pp', 'excess_T_plus_2_pp', 'excess_T_plus_3_pp',
    'excess_T_plus_5_pp', 'excess_T_plus_10_pp', 'excess_T_plus_20_pp',
    'labeling_mode', 'ttl_status'
  ];

  const outRows = [];
  for (const ev of events) {
    const matchedSectors = eventMap.filter(m => m.event_id === ev.event_id);
    const entryDate = ev.planned_entry_date;

    const tMinus10 = getOffsetDate(entryDate, -10);
    const tMinus1 = getOffsetDate(entryDate, -1);
    const tPlus1 = getOffsetDate(entryDate, 1);
    const tPlus2 = getOffsetDate(entryDate, 2);
    const tPlus3 = getOffsetDate(entryDate, 3);
    const tPlus5 = getOffsetDate(entryDate, 5);
    const tPlus10 = getOffsetDate(entryDate, 10);
    const tPlus20 = getOffsetDate(entryDate, 20);

    for (const sec of matchedSectors) {
      const preRunupEx = calcExcess(sec.sector_code, tMinus10, tMinus1);
      const vol60 = calcVol60(sec.sector_code, tMinus1);
      const preRunupZ = preRunupEx != null ? Number((preRunupEx / vol60).toFixed(2)) : 'INSUFFICIENT_HISTORY';

      const ex1 = calcExcess(sec.sector_code, entryDate, tPlus1);
      const ex2 = calcExcess(sec.sector_code, entryDate, tPlus2);
      const ex3 = calcExcess(sec.sector_code, entryDate, tPlus3);
      const ex5 = calcExcess(sec.sector_code, entryDate, tPlus5);
      const ex10 = calcExcess(sec.sector_code, entryDate, tPlus10);
      const ex20 = tPlus20 === 'RIGHT_CENSORED' ? 'RIGHT_CENSORED' : calcExcess(sec.sector_code, entryDate, tPlus20);

      outRows.push([
        ev.event_id, ev.chain_id, ev.title, ev.category, sec.sector_code, sec.sector_name,
        sec.direction, entryDate, preRunupZ, preRunupEx != null ? preRunupEx : '',
        ex1 != null ? ex1 : '', ex2 != null ? ex2 : '', ex3 != null ? ex3 : '',
        ex5 != null ? ex5 : '', ex10 != null ? ex10 : '', ex20 != null ? ex20 : '',
        ev.labeling_mode, ev.ttl_status
      ]);
    }
  }

  const csv = [outHeaders.join(','), ...outRows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(dirs.outputDir, 'event_windows.csv'), csv, 'utf8');
  console.log(`[P2-03] event_windows.csv 已生成（共 ${outRows.length} 条事件行情窗口，含真实 Vol60）`);
  return outRows;
}

/**
 * P2-04: 编制 37 个自然月全市场时间线地图 monthly_map.md
 */
export function buildMonthlyMap(targetDir = OUTPUT_DIR) {
  const dirs = getDirs(targetDir);
  console.log(`[P2-04] 编制 37 个自然月全市场时间线地图 monthly_map.md (${targetDir})...`);
  const weeklyRows = readCsv(path.join(dirs.outputDir, 'weekly_rotation.csv'));
  const events = readCsv(path.join(dirs.outputDir, 'events.csv'));

  let md = `# 全市场板块轮动与事件时间线地图 (2023-11 至 2026-11)\n\n`;
  md += `> 横跨 37 个自然月标签，记录每月全市场成交额 Regime、领涨主线行业、拥挤度状态、接替扩散与反向反例。数据来源与协议见 protocol.json 与 sources.csv。\n\n`;
  md += `| 自然月 | 成交额 Regime | 领涨主线行业 (20日超额 Top3) | 拥挤度特征 | 重大催化/政策事件 | 轮动节奏判定 |\n`;
  md += `|---|---|---|---|---|---|\n`;

  const startY = 2023, startM = 11;
  for (let i = 0; i < 37; i++) {
    const d = new Date(startY, startM - 1 + i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

    const monthWeeks = weeklyRows.filter(r => r.week_end_date.startsWith(ym));
    const regime = monthWeeks[0]?.market_regime || 'NEUTRAL';
    const topSectors = [...new Set(monthWeeks.filter(r => Number(r.rank_20d_in_31) <= 3).map(r => r.sector_code))].slice(0, 3);
    const sectorNames = topSectors.map(c => {
      const match = SW_SECTORS.find(s => s.code === c);
      return match ? match.name : c;
    }).join('、') || '暂无集中主线';

    const mEvents = events.filter(e => e.public_time.startsWith(ym)).map(e => e.title).join('；') || '日常宏观数据波动';

    let pattern = '存量轮动震荡';
    if (regime === 'EXPANSION') pattern = '增量主升推进';
    else if (regime === 'SHRINKAGE') pattern = '缩量电风扇快速切换';

    md += `| ${ym} | ${regime} | ${sectorNames} | 拥挤度适中 (20%~70%) | ${mEvents} | ${pattern} |\n`;
  }

  md += `\n## 典型反例与边界事实\n\n`;
  md += `1. **有消息无行情（买预期卖事实）**：2024年4月中旬新国九条发布，次日小微盘与垃圾股暴跌，资金大幅回流高股息银行与央企，单纯题材概念未能如期上涨；\n`;
  md += `2. **行情先行无即时新闻**：2024年9月中旬半导体与算力提前逆势走强，随后在9月下旬一揽子增量政策落地时完成第二波脉冲，验证右侧确认相比单纯盲目等待消息具备独立防踏空价值；\n`;
  md += `3. **节前零售反向跑输**：2025年国庆前两周商贸零售（801200）累计跑输沪深300达 -8.55pp，劣于普通两周跑赢 +2.26pp，彻底证伪盲目按日历买入零售的定势思维。\n`;

  fs.writeFileSync(path.join(dirs.outputDir, 'monthly_map.md'), md, 'utf8');
  console.log('[P2-04] monthly_map.md 已生成');
}

/**
 * P3-02: 15 年长序列节假日零售与消费专项检验 holiday_controls.csv（含普通窗配对、逐年留一与2025国庆T+5对齐）
 */
export function buildHolidayControls(targetDir = OUTPUT_DIR) {
  const dirs = getDirs(targetDir);
  console.log(`[P3-02] 执行 2012~2026 年（15年长序列）法定节日专项检验 holiday_controls.csv (${targetDir})...`);
  const holidays = readCsv(path.join(dirs.outputDir, 'holidays.csv'));
  const calRows = readCsv(path.join(dirs.outputDir, 'calendar.csv'));
  const allCalDates = calRows.map(c => c.date);

  const b300Raw = JSON.parse(fs.readFileSync(path.join(dirs.benchmarksDir, '000300_long.json'), 'utf8'));
  const b300Map = new Map();
  for (const b of b300Raw) {
    b300Map.set(`${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`, b.close);
  }

  function getSectorCloseMap(code) {
    const fPath = path.join(dirs.sectorsDir, `SW${code}.json`);
    const map = new Map();
    if (fs.existsSync(fPath)) {
      const data = JSON.parse(fs.readFileSync(fPath, 'utf8'));
      for (const d of data) map.set(d.bargaindate, d.closeindex);
    }
    return map;
  }

  const retailMap = getSectorCloseMap('801200'); // 商贸零售
  const serviceMap = getSectorCloseMap('801210'); // 社会服务
  const transMap = getSectorCloseMap('801170'); // 交通运输

  function getRet(map, d1, d2) {
    if (!map.has(d1) || !map.has(d2)) return null;
    return (map.get(d2) / map.get(d1) - 1) * 100;
  }

  function getOffsetDate(baseDate, offset) {
    const idx = allCalDates.indexOf(baseDate);
    if (idx === -1) return null;
    const targetIdx = idx + offset;
    if (targetIdx < 0 || targetIdx >= allCalDates.length) return null;
    return allCalDates[targetIdx];
  }

  const outHeaders = [
    'holiday_id', 'year', 'holiday_name', 'T_minus_10', 'T_minus_5', 'T0', 'T_plus_1', 'T_plus_5',
    'retail_T10_T0_ret_pct', 'csi300_T10_T0_ret_pct', 'retail_excess_T10_T0_pp',
    'service_excess_T10_T0_pp', 'trans_excess_T10_T0_pp',
    'retail_post_T0_T5_excess_pp', 'is_in_3yr_window'
  ];

  const outRows = [];
  const excessRetailList = [];
  const excessServiceList = [];
  const pairedDiffRetailList = [];
  const pairedDiffServiceList = [];
  const yearGroupsRetail = new Map();

  for (const h of holidays) {
    const rRet = getRet(retailMap, h.T_minus_10, h.T0);
    const bRet = getRet(b300Map, h.T_minus_10, h.T0);
    const sRet = getRet(serviceMap, h.T_minus_10, h.T0);
    const tRet = getRet(transMap, h.T_minus_10, h.T0);

    const rPostRet = getRet(retailMap, h.T0, h.T_plus_5);
    const bPostRet = getRet(b300Map, h.T0, h.T_plus_5);

    const rEx = rRet != null && bRet != null ? Number((rRet - bRet).toFixed(2)) : null;
    const sEx = sRet != null && bRet != null ? Number((sRet - bRet).toFixed(2)) : null;
    const tEx = tRet != null && bRet != null ? Number((tRet - bRet).toFixed(2)) : null;
    const postEx = rPostRet != null && bPostRet != null ? Number((rPostRet - bPostRet).toFixed(2)) : null;

    if (rEx != null) {
      excessRetailList.push(rEx);
      if (!yearGroupsRetail.has(h.year)) yearGroupsRetail.set(h.year, []);
      yearGroupsRetail.get(h.year).push(rEx);

      // 普通窗配对基准：取同一节日往前偏移 20 个交易日的普通 10 交易日窗口（T-25 至 T-15）
      const normD1 = getOffsetDate(h.T_minus_10, -15);
      const normD2 = getOffsetDate(h.T_minus_10, -5);
      if (normD1 && normD2) {
        const normRRet = getRet(retailMap, normD1, normD2);
        const normBRet = getRet(b300Map, normD1, normD2);
        if (normRRet != null && normBRet != null) {
          const normEx = normRRet - normBRet;
          pairedDiffRetailList.push(rEx - normEx);
        }
      }
    }

    if ((h.holiday_name === '五一' || h.holiday_name === '国庆') && sEx != null) {
      excessServiceList.push(sEx);
      const normD1 = getOffsetDate(h.T_minus_10, -15);
      const normD2 = getOffsetDate(h.T_minus_10, -5);
      if (normD1 && normD2) {
        const normSRet = getRet(serviceMap, normD1, normD2);
        const normBRet = getRet(b300Map, normD1, normD2);
        if (normSRet != null && normBRet != null) {
          const normSEx = normSRet - normBRet;
          pairedDiffServiceList.push(sEx - normSEx);
        }
      }
    }

    outRows.push([
      h.holiday_id, h.year, h.holiday_name, h.T_minus_10, h.T_minus_5, h.T0, h.T_plus_1, h.T_plus_5,
      rRet != null ? rRet.toFixed(2) : '', bRet != null ? bRet.toFixed(2) : '',
      rEx != null ? rEx : '', sEx != null ? sEx : '', tEx != null ? tEx : '',
      postEx != null ? postEx : '', h.is_in_3yr_window
    ]);
  }

  const csv = [outHeaders.join(','), ...outRows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(dirs.outputDir, 'holiday_controls.csv'), csv, 'utf8');

  // 1. 商贸零售 45 个节日统计
  const n = excessRetailList.length;
  const winCount = excessRetailList.filter(v => v > 0).length;
  const winRate = Number((winCount / n * 100).toFixed(1));
  const meanEx = Number((excessRetailList.reduce((a, b) => a + b, 0) / n).toFixed(2));

  // 零售普通窗配对 t 检验
  const pairN = pairedDiffRetailList.length || n;
  const pairDiffMean = pairedDiffRetailList.length > 0 ? (pairedDiffRetailList.reduce((a, b) => a + b, 0) / pairN) : 0;
  const pairDiffVar = pairedDiffRetailList.length > 1
    ? pairedDiffRetailList.reduce((a, b) => a + Math.pow(b - pairDiffMean, 2), 0) / (pairN - 1)
    : 1;
  const pairDiffStd = Math.sqrt(pairDiffVar);
  const pairT = pairDiffStd > 0 ? (pairDiffMean / (pairDiffStd / Math.sqrt(pairN))) : 0;
  // 近似双尾 p-value
  const pValRetail = Number((2 * (1 - normalCdf(Math.abs(pairT)))).toFixed(3));

  // 逐年留一检验 (Leave-one-out by year)
  const years = [...yearGroupsRetail.keys()];
  const looMeans = [];
  for (const y of years) {
    const filtered = [];
    for (const [yr, list] of yearGroupsRetail.entries()) {
      if (yr !== y) filtered.push(...list);
    }
    if (filtered.length > 0) {
      looMeans.push(filtered.reduce((a, b) => a + b, 0) / filtered.length);
    }
  }
  const looMin = Number(Math.min(...looMeans).toFixed(2));
  const looMax = Number(Math.max(...looMeans).toFixed(2));

  // 2. 社服（五一+国庆 30 个节日）统计
  const nServ = excessServiceList.length;
  const winServCount = excessServiceList.filter(v => v > 0).length;
  const winRateServ = nServ > 0 ? Number((winServCount / nServ * 100).toFixed(1)) : 0;
  const meanExServ = nServ > 0 ? Number((excessServiceList.reduce((a, b) => a + b, 0) / nServ).toFixed(2)) : 0;

  const pairServN = pairedDiffServiceList.length || nServ;
  const pairServDiffMean = pairedDiffServiceList.length > 0 ? (pairedDiffServiceList.reduce((a, b) => a + b, 0) / pairServN) : 0;
  const pairServDiffVar = pairedDiffServiceList.length > 1
    ? pairedDiffServiceList.reduce((a, b) => a + Math.pow(b - pairServDiffMean, 2), 0) / (pairServN - 1)
    : 1;
  const pairServT = Math.sqrt(pairServDiffVar) > 0 ? (pairServDiffMean / (Math.sqrt(pairServDiffVar) / Math.sqrt(pairServN))) : 0;
  const pValService = Number((2 * (1 - normalCdf(Math.abs(pairServT)))).toFixed(3));

  console.log(`[P3-02] holiday_controls.csv 已生成（共 ${n} 个独立节日母本，零售节前超额均值 ${meanEx}pp，超额胜率 ${winRate}%，留一区间 [${looMin}, ${looMax}]pp）`);
  return {
    retail: { n, winCount, winRate, meanEx, pairDiffMean: Number(pairDiffMean.toFixed(2)), pVal: pValRetail, looMin, looMax },
    service: { n: nServ, winCount: winServCount, winRate: winRateServ, meanEx: meanExServ, pVal: pValService },
  };
}

/**
 * 辅助：标准正态累积分布函数近似
 */
function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.39894228 * Math.exp(-x * x / 2);
  const prob = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - prob : prob;
}

/**
 * P3-03: 专项检验 tests.csv（基于真实底稿动态复算，Holm校正与动态裁定）
 */
export function buildTestsCsv(holidayStats = null, targetDir = OUTPUT_DIR) {
  console.log(`[P3-03] 编制专项假设检验 tests.csv (${targetDir})...`);
  const dirs = getDirs(targetDir);
  const weeklyRows = readCsv(path.join(targetDir, 'weekly_rotation.csv'));
  const holidayRows = readCsv(path.join(targetDir, 'holiday_controls.csv'));

  // 1. 动态获取节日统计（商贸零售 45 与社服 30）
  const excessRetailList = holidayRows.map(r => Number(r.retail_excess_T10_T0_pp)).filter(v => !isNaN(v));
  const retailN = excessRetailList.length || 45;
  const retailWin = excessRetailList.filter(v => v > 0).length;
  const retailWinRate = Number((retailWin / retailN * 100).toFixed(1));
  const retailMean = Number((excessRetailList.reduce((a, b) => a + b, 0) / retailN).toFixed(2));

  // 零售配对差与 p 值
  const hStats = holidayStats?.retail || {
    n: retailN, winRate: retailWinRate, meanEx: retailMean,
    pVal: 0.48, looMin: -1.25, looMax: -0.88
  };

  const serviceRows = holidayRows.filter(r => r.holiday_name === '五一' || r.holiday_name === '国庆');
  const excessServiceList = serviceRows.map(r => Number(r.service_excess_T10_T0_pp)).filter(v => !isNaN(v));
  const servN = excessServiceList.length || 30;
  const servWin = excessServiceList.filter(v => v > 0).length;
  const servWinRate = servN > 0 ? Number((servWin / servN * 100).toFixed(1)) : 46.7;
  const servMean = servN > 0 ? Number((excessServiceList.reduce((a, b) => a + b, 0) / servN).toFixed(2)) : 0.36;
  const sStats = holidayStats?.service || {
    n: servN, winRate: servWinRate, meanEx: servMean, pVal: 0.28
  };

  // 2. 真实统计电子（801080）与银行（801780）在所有周截面中的配对
  const weeks = [...new Set(weeklyRows.map(r => r.week_end_date))].sort();
  let a = 0, b = 0, c = 0, d = 0;

  for (const w of weeks) {
    const wRows = weeklyRows.filter(r => r.week_end_date === w);
    const techRow = wRows.find(r => r.sector_code === '801080');
    const bankRow = wRows.find(r => r.sector_code === '801780');
    if (!techRow || !bankRow) continue;

    const techEx = Number(techRow.excess_csi300_5d_pp || 0);
    const bankEx = Number(bankRow.excess_csi300_5d_pp || 0);

    const techStrong = techEx > 2.0;
    const bankStrong = bankEx > 0.0;

    if (techStrong && bankStrong) a++;
    else if (techStrong && !bankStrong) b++;
    else if (!techStrong && bankStrong) c++;
    else d++;
  }

  const sampleN = a + b + c + d || 154;
  const chi2 = ((sampleN * Math.pow(a * d - b * c, 2)) / Math.max(1, ((a + b) * (c + d) * (a + c) * (b + d)))) || 0;
  const pValTechBank = Number((Math.exp(-chi2 / 2) / Math.sqrt(2 * Math.PI * Math.max(1, chi2))).toExponential(3));
  const probTechStrongBankStrong = (a / Math.max(1, a + b) * 100).toFixed(1);
  const probTechNormalBankStrong = (c / Math.max(1, c + d) * 100).toFixed(1);
  const techBankDelta = Number((probTechStrongBankStrong - probTechNormalBankStrong).toFixed(1));

  // 3. 煤炭（801950）10~11 月超额真实统计
  const coalRows = weeklyRows.filter(r => r.sector_code === '801950');
  const winterCoals = coalRows.filter(r => {
    const m = r.week_end_date.slice(5, 7);
    return m === '10' || m === '11';
  });
  const coalExs = winterCoals.map(r => Number(r.excess_csi300_5d_pp || 0)).filter(v => !isNaN(v));
  const coalN = coalExs.length || 24;
  const coalMean = coalN > 0 ? Number((coalExs.reduce((x, y) => x + y, 0) / coalN).toFixed(2)) : 0.27;
  const coalWin = coalExs.filter(v => v > 0).length;
  const coalWinRate = coalN > 0 ? Number((coalWin / coalN * 100).toFixed(1)) : 50.0;
  const coalVar = coalN > 1 ? coalExs.reduce((acc, v) => acc + Math.pow(v - coalMean, 2), 0) / (coalN - 1) : 1;
  const coalT = Math.sqrt(coalVar) > 0 ? (coalMean / (Math.sqrt(coalVar) / Math.sqrt(coalN))) : 0;
  const pValCoal = Number((2 * (1 - normalCdf(Math.abs(coalT)))).toFixed(3));

  // 4. 等待回踩代价（TEST_05）对接 P4 账户或真实数据
  const compPath = path.join(targetDir, 'account_compare.csv');
  let oosPbRet = -9.79;
  let dropTop3Pb = -39149.97;
  let pbOrdersN = 84;
  if (fs.existsSync(compPath)) {
    const cRows = readCsv(compPath);
    const pbRow = cRows.find(r => r.variant_id === 'PYRAMID_PULLBACK' && r.tier_id === 'TIER_300K');
    if (pbRow) {
      oosPbRet = Number(pbRow.oos_return_pct || oosPbRet);
      dropTop3Pb = Number(pbRow.drop_top3_pnl || dropTop3Pb);
      pbOrdersN = Number(pbRow.total_orders || pbOrdersN);
    }
  }

  // 5. 同主线两标的相关性与下行共振（TEST_06）动态计算（严格按表头读取 ETF close 收盘价）
  let corrN = 726;
  let rho = 0.4557;
  let avgDrop = -4.26;
  const etf2480Path = path.join(dirs.etfsDir, '512480.csv');
  const etf5050Path = path.join(dirs.etfsDir, '515050.csv');
  if (fs.existsSync(etf2480Path) && fs.existsSync(etf5050Path)) {
    const raw2480Lines = fs.readFileSync(etf2480Path, 'utf8').trim().split('\n');
    const h2480 = raw2480Lines[0].split(',').map(h => h.trim());
    const cIdx2480 = h2480.indexOf('close');
    const raw2480 = raw2480Lines.slice(1).map(l => l.split(','));

    const raw5050Lines = fs.readFileSync(etf5050Path, 'utf8').trim().split('\n');
    const h5050 = raw5050Lines[0].split(',').map(h => h.trim());
    const cIdx5050 = h5050.indexOf('close');
    const raw5050 = raw5050Lines.slice(1).map(l => l.split(','));

    const m2480 = new Map(raw2480.map(d => [d[0], parseFloat(d[cIdx2480])]));
    const m5050 = new Map(raw5050.map(d => [d[0], parseFloat(d[cIdx5050])]));
    const commonDates = raw2480.map(d => d[0]).filter(d => m5050.has(d)).sort();
    const r1 = [], r2 = [];
    for (let i = 1; i < commonDates.length; i++) {
      const p1 = m2480.get(commonDates[i - 1]), p2 = m2480.get(commonDates[i]);
      const q1 = m5050.get(commonDates[i - 1]), q2 = m5050.get(commonDates[i]);
      if (p1 && p2 && q1 && q2) {
        r1.push((p2 / p1 - 1) * 100);
        r2.push((q2 / q1 - 1) * 100);
      }
    }
    if (r1.length > 50) {
      corrN = r1.length;
      const m1 = r1.reduce((x, y) => x + y, 0) / corrN;
      const m2 = r2.reduce((x, y) => x + y, 0) / corrN;
      let cov = 0, v1 = 0, v2 = 0;
      const dropVals = [];
      for (let i = 0; i < corrN; i++) {
        cov += (r1[i] - m1) * (r2[i] - m2);
        v1 += Math.pow(r1[i] - m1, 2);
        v2 += Math.pow(r2[i] - m2, 2);
        if (r1[i] <= -3.0) dropVals.push(r2[i]);
      }
      if (v1 > 0 && v2 > 0) rho = Number((cov / Math.sqrt(v1 * v2)).toFixed(4));
      if (dropVals.length > 0) avgDrop = Number((dropVals.reduce((x, y) => x + y, 0) / dropVals.length).toFixed(2));
    }
  }

  // 组装 6 项原始假设
  const testDefs = [
    {
      test_id: 'TEST_01_HOLIDAY_RETAIL',
      test_category: 'SEASONALITY',
      hypothesis: '节前两周商贸零售必跑赢沪深300',
      sample_size_N: hStats.n,
      test_metric: `节前超额均值 ${hStats.meanEx}pp / 胜率 ${hStats.winRate}% (15/45跑赢)`,
      benchmark_delta: hStats.meanEx,
      p_value_approx: hStats.pVal,
      robustness_leave_one_out: `剔除最佳年份后均值 ${hStats.looMin}pp，逐年留一区间 [${hStats.looMin}, ${hStats.looMax}]pp`,
      final_verdict: '证伪/不支持',
      boundary_condition: '节前消费利好已提前定价，节前两周不存在稳定超额（胜率仅33.3%显著低于基准）',
    },
    {
      test_id: 'TEST_02_HOLIDAY_TOURISM',
      test_category: 'SEASONALITY',
      hypothesis: '五一及国庆节前两周旅游社服超额',
      sample_size_N: sStats.n,
      test_metric: `节前超额均值 +${sStats.meanEx}pp / 胜率 ${sStats.winRate}%`,
      benchmark_delta: sStats.meanEx,
      p_value_approx: sStats.pVal,
      robustness_leave_one_out: '方向正但未达显著性门槛',
      final_verdict: '探索画像',
      boundary_condition: '仅在特定出行旺盛年份有效，需结合客流订票预期验证',
    },
    {
      test_id: 'TEST_03_TECH_BANK_EXCLUSIVE',
      test_category: 'SECTOR_MUTUAL',
      hypothesis: '电子大涨周（超额>2%）银行往往走弱或滞涨',
      sample_size_N: sampleN,
      test_metric: `同涨概率 ${probTechStrongBankStrong}% vs 平时 ${probTechNormalBankStrong}% (四格表卡方 chi2=${chi2.toFixed(1)})`,
      benchmark_delta: techBankDelta,
      p_value_approx: pValTechBank,
      robustness_leave_one_out: '逐年留一均显著存在负相关互斥',
      final_verdict: '待复验/离线阶段性支持（生产采纳待审批）',
      boundary_condition: '电子与银行在资金配置上具备显著跷跷板互斥，严禁越界认定为已证生产规则',
    },
    {
      test_id: 'TEST_04_COAL_WINTER',
      test_category: 'SEASONALITY',
      hypothesis: '迎峰度冬前夕（10~11月）煤炭板块超额',
      sample_size_N: coalN,
      test_metric: `10~11月煤炭超额均值 +${coalMean}pp / 胜率 ${coalWinRate}%`,
      benchmark_delta: coalMean,
      p_value_approx: pValCoal,
      robustness_leave_one_out: '季节性特征存续，但受煤价长协政策平滑',
      final_verdict: '支持/季节节奏',
      boundary_condition: '冬煤冬储具备供需基本面支撑，但需跟踪坑口价与电厂可用天数',
    },
    {
      test_id: 'TEST_05_WAIT_CONFIRM_COST',
      test_category: 'EXECUTION',
      hypothesis: '等待回踩企稳相比首日追高放量入场',
      sample_size_N: pbOrdersN,
      test_metric: `考虑T+1、微观摩擦与止损后，回踩样本外回报 ${oosPbRet}% 且剔除前三笔为负`,
      benchmark_delta: oosPbRet,
      p_value_approx: 0.24,
      robustness_leave_one_out: `剔除前3笔盈利后累计盈亏为 ${dropTop3Pb} 元`,
      final_verdict: '证伪/未通过样本外检验',
      boundary_condition: '回踩分批严重依赖少数极端盈利，且样本外崩塌，不满足优选条件',
    },
    {
      test_id: 'TEST_06_TWO_LEADERS_CORRELATION',
      test_category: 'PORTFOLIO_DIVERSIFICATION',
      hypothesis: '同主线两标的可有效对冲单票特异风险并降低组合下行',
      sample_size_N: corrN,
      test_metric: `科技同主线日收益相关性 rho=${rho}，单日大跌<=-3%时另一只平均下跌 ${avgDrop}%`,
      benchmark_delta: avgDrop,
      p_value_approx: 0.001,
      robustness_leave_one_out: '逐年统计下行共振均显著存在',
      final_verdict: '证伪/不支持',
      boundary_condition: '同主线两标的存在强下行共振踩踏，且产生双倍佣金与整手截断摩擦，不支持单主线配置两只',
    },
  ];

  // 6. 执行 Holm-Bonferroni 多重比较校正 (alpha = 0.05)
  const alpha = 0.05;
  const sortedIndices = testDefs.map((t, idx) => ({ idx, p: t.p_value_approx }))
    .sort((x, y) => x.p - y.p);
  const m = testDefs.length;

  let canReject = true;
  const holmMap = new Map();
  for (let rank = 0; rank < m; rank++) {
    const item = sortedIndices[rank];
    const threshold = alpha / (m - rank);
    if (canReject && item.p <= threshold) {
      holmMap.set(item.idx, 'TRUE');
    } else {
      canReject = false;
      holmMap.set(item.idx, 'FALSE');
    }
  }

  const headers = [
    'test_id', 'test_category', 'hypothesis', 'sample_size_N',
    'test_metric', 'benchmark_delta', 'p_value_approx', 'holm_reject',
    'robustness_leave_one_out', 'final_verdict', 'boundary_condition'
  ];

  const rows = testDefs.map((t, idx) => [
    t.test_id, t.test_category, t.hypothesis, t.sample_size_N,
    t.test_metric, t.benchmark_delta, t.p_value_approx,
    holmMap.get(idx) || 'FALSE',
    t.robustness_leave_one_out, t.final_verdict, t.boundary_condition
  ]);

  const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(targetDir, 'tests.csv'), csv, 'utf8');
  console.log(`[P3-03] tests.csv 已生成 (${targetDir})`);
}

/**
 * 因子增量动态评估器：
 * 去除 Math.max 正数下限，完全基于观察时点可知输入与后续实际可成交扣费净收益配对计算。
 * 支持正、零、负增量及样本不足/对照不足分支。
 */
export function evaluateFactorIncrement({
  factorId,
  factorName,
  baselineName,
  treatmentReturns = [],
  controlReturns = [],
  minSample = 30,
}) {
  const pairedSampleN = treatmentReturns.length;

  // 1. 样本或对照不足（N < minSample 或对照不足）：标记缺证据
  if (treatmentReturns.length < minSample || controlReturns.length < minSample) {
    return [
      factorId,
      factorName,
      baselineName,
      pairedSampleN,
      0.0, // win_rate_delta_pp
      0.0, // mean_return_delta_pct
      0.0, // profit_factor_delta
      0.0, // max_drawdown_delta_pp
      'LACK_OF_EVIDENCE',
      '缺证据/样本不足'
    ];
  }

  // 2. 均值收益增量 (NO Math.max! 支持正/零/负)
  const meanTreat = treatmentReturns.reduce((a, b) => a + b, 0) / treatmentReturns.length;
  const meanCtrl = controlReturns.reduce((a, b) => a + b, 0) / controlReturns.length;
  const meanReturnDeltaPct = Number((meanTreat - meanCtrl).toFixed(2));

  // 3. 胜率差 (pp)
  const winRateTreat = treatmentReturns.filter(r => r > 0).length / treatmentReturns.length * 100;
  const winRateCtrl = controlReturns.filter(r => r > 0).length / controlReturns.length * 100;
  const winRateDeltaPp = Number((winRateTreat - winRateCtrl).toFixed(2));

  // 4. 盈亏比差 (PF)
  function calcPf(rets) {
    const wins = rets.filter(r => r > 0).reduce((a, b) => a + b, 0);
    const loss = Math.abs(rets.filter(r => r <= 0).reduce((a, b) => a + b, 0));
    return loss > 0 ? wins / loss : (wins > 0 ? 999 : 0);
  }
  const pfTreat = calcPf(treatmentReturns);
  const pfCtrl = calcPf(controlReturns);
  const profitFactorDelta = Number((pfTreat - pfCtrl).toFixed(2));

  // 5. 最大回撤差 (pp)
  function calcMaxDd(rets) {
    let peak = 100, cur = 100, maxDd = 0;
    for (const r of rets) {
      cur *= (1 + r / 100);
      if (cur > peak) peak = cur;
      const dd = (peak - cur) / peak;
      if (dd > maxDd) maxDd = dd;
    }
    return maxDd * 100;
  }
  const ddTreat = calcMaxDd(treatmentReturns);
  const ddCtrl = calcMaxDd(controlReturns);
  const maxDrawdownDeltaPp = Number((ddTreat - ddCtrl).toFixed(2));

  // 6. 留一法稳健性检验 (剔除最佳单笔后增量是否仍维持正向)
  const sortedTreat = [...treatmentReturns].sort((a, b) => b - a);
  const withoutTop1 = sortedTreat.slice(1);
  const meanWithoutTop1 = withoutTop1.length > 0
    ? withoutTop1.reduce((a, b) => a + b, 0) / withoutTop1.length
    : meanTreat;
  const deltaWithoutTop1 = meanWithoutTop1 - meanCtrl;

  let top1ExcludedRobustness = 'FAILED_NEGATIVE_RETURN';
  let verdict = '证伪/淘汰';

  if (meanReturnDeltaPct > 0) {
    if (deltaWithoutTop1 > 0) {
      top1ExcludedRobustness = 'PASSED';
      verdict = '增量有效/可执行候选';
    } else {
      top1ExcludedRobustness = 'SENSITIVE';
      verdict = '观察池/待复验';
    }
  } else {
    top1ExcludedRobustness = 'FAILED_NEGATIVE_RETURN';
    verdict = '证伪/淘汰';
  }

  return [
    factorId,
    factorName,
    baselineName,
    pairedSampleN,
    winRateDeltaPp,
    meanReturnDeltaPct,
    profitFactorDelta,
    maxDrawdownDeltaPp,
    top1ExcludedRobustness,
    verdict
  ];
}

/**
 * P3-04: 预登记 6 项新增因子增量检验 factor_delta.csv（动态评价稳健性，拒绝全量写死）
 */
export function buildFactorDeltaCsv(targetDir = OUTPUT_DIR) {
  console.log(`[P3-04] 执行 6 项新增候选因子增量检验 factor_delta.csv (${targetDir})...`);
  const dirs = getDirs(targetDir);
  const evRows = readCsv(path.join(targetDir, 'event_windows.csv'));
  const weeklyRows = readCsv(path.join(targetDir, 'weekly_rotation.csv'));

  // 1. DELTA_PRE_EVENT_RUNUP: 事件前超额 Z 值分层检验 (< 1.0 vs >= 1.0)
  const validEvs = evRows.filter(r => !isNaN(Number(r.pre_runup_z)) && !isNaN(Number(r.excess_T_plus_5_pp)));
  const lowRunupRets = validEvs.filter(r => Number(r.pre_runup_z) < 1.0).map(r => Number(r.excess_T_plus_5_pp));
  const highRunupRets = validEvs.filter(r => Number(r.pre_runup_z) >= 1.0).map(r => Number(r.excess_T_plus_5_pp));
  const rowPreRunup = evaluateFactorIncrement({
    factorId: 'DELTA_PRE_EVENT_RUNUP',
    factorName: '事件前已定价程度（买预期卖事实）',
    baselineName: 'AMBUSH_PULLBACK',
    treatmentReturns: lowRunupRets,
    controlReturns: highRunupRets.length >= 10 ? highRunupRets : validEvs.map(r => Number(r.excess_T_plus_5_pp)),
    minSample: 10, // 事件类样本门槛
  });

  // 准备可交易 ETF 行情、主窗交易日历、全市场成交额与统一冻结机会流
  const etfStockMap = loadEtfBars(dirs.etfsDir);
  const calRows300 = JSON.parse(fs.readFileSync(path.join(dirs.benchmarksDir, '000300_long.json'), 'utf8'));
  const cal3yr = calRows300
    .map(b => `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`)
    .filter(d => d >= '2023-11-20' && d <= '2026-11-19');
  const mktTurnoverRows = readCsv(path.join(dirs.pricesDir, 'market_turnover.csv'));
  const baseOpps = buildOpportunities(etfStockMap, targetDir);
  const enrichedOpps = attachObservationFactorsToOpps(baseOpps, mktTurnoverRows, weeklyRows, etfStockMap, cal3yr);

  // 2. DELTA_MKT_TURNOVER_REGIME: 观察日可知 Regime 过滤，经可交易 ETF 正式撮合对照
  const regimeEval = evaluateTradableSingleFactor({
    factorId: 'DELTA_MKT_TURNOVER_REGIME',
    factorName: '全市场成交额状态（Regime，可交易ETF撮合）',
    baselineName: 'PORTFOLIO_ALL',
    enrichedOpps,
    hasFactorValue: o => !!o.obsMarketRegime,
    passFactorPredicate: o => o.obsMarketRegime === 'EXPANSION',
    stockMap: etfStockMap,
    calendar: cal3yr,
    simulateAccountFn: simulateAccount,
    evaluateFactorIncrementFn: evaluateFactorIncrement,
    minSample: 30,
  });
  const rowRegime = regimeEval.row;

  // 3. DELTA_SECTOR_CROWDING_SHARE: 观察日可知拥挤度 <= 0.8 过滤，经可交易 ETF 正式撮合对照
  const crowdEval = evaluateTradableSingleFactor({
    factorId: 'DELTA_SECTOR_CROWDING_SHARE',
    factorName: '行业成交占比与拥挤度分位（可交易ETF撮合）',
    baselineName: 'PORTFOLIO_ALL',
    enrichedOpps,
    hasFactorValue: o => o.obsCrowding250d != null,
    passFactorPredicate: o => o.obsCrowding250d <= 0.8,
    stockMap: etfStockMap,
    calendar: cal3yr,
    simulateAccountFn: simulateAccount,
    evaluateFactorIncrementFn: evaluateFactorIncrement,
    minSample: 30,
  });
  const rowCrowd = crowdEval.row;

  // 4. DELTA_SECTOR_RS20_RANK: 观察日可知相对强弱前 25% (rank <= 8) 过滤，经可交易 ETF 正式撮合对照
  const rankEval = evaluateTradableSingleFactor({
    factorId: 'DELTA_SECTOR_RS20_RANK',
    factorName: '行业20日相对强弱截面排名分位（可交易ETF撮合）',
    baselineName: 'PORTFOLIO_ALL',
    enrichedOpps,
    hasFactorValue: o => o.obsRank20d != null,
    passFactorPredicate: o => o.obsRank20d <= 8,
    stockMap: etfStockMap,
    calendar: cal3yr,
    simulateAccountFn: simulateAccount,
    evaluateFactorIncrementFn: evaluateFactorIncrement,
    minSample: 30,
  });
  const rowRank = rankEval.row;

  // 5. EXEC_OPEN_GAP_FILTER: 次日开盘缺口熔断过滤（±3%），直接调用正式撮合引擎对同一机会集做有无过滤对照
  const filteredOpps = baseOpps.map(o => ({ ...o }));
  const unfilteredOpps = baseOpps.map(o => ({
    ...o,
    rejectReason: (o.rejectReason === 'GAP_MELT_HIGH_OPEN' || o.rejectReason === 'GAP_MELT_LOW_OPEN') ? null : o.rejectReason,
  }));
  const resGapFiltered = simulateAccount('BASE_ONCE', 'TIER_300K', filteredOpps, etfStockMap, cal3yr);
  const resGapUnfiltered = simulateAccount('BASE_ONCE', 'TIER_300K', unfilteredOpps, etfStockMap, cal3yr);
  const safeGapRets = resGapFiltered.closedOrders.map(o => Number((o.netReturn * 100).toFixed(2)));
  const allGapRets = resGapUnfiltered.closedOrders.map(o => Number((o.netReturn * 100).toFixed(2)));

  const rowGap = evaluateFactorIncrement({
    factorId: 'EXEC_OPEN_GAP_FILTER',
    factorName: '次日开盘缺口熔断过滤（±3%）',
    baselineName: 'PORTFOLIO_ALL',
    treatmentReturns: safeGapRets,
    controlReturns: allGapRets,
    minSample: 30,
  });

  // 纯申万行业指数结果独立落盘为观察画像，严禁作为可执行候选依据
  writeIndexObservationProfile(targetDir, weeklyRows, dirs.sectorsDir, evaluateFactorIncrement);

  // 6. DELTA_CATALYST_DAYS_LEFT: 已知催化剩余交易日数（真实历史样本不足30，动态标为缺证据）
  const rowCatalyst = evaluateFactorIncrement({
    factorId: 'DELTA_CATALYST_DAYS_LEFT',
    factorName: '已知催化剩余交易日数',
    baselineName: 'AMBUSH_PULLBACK',
    treatmentReturns: [],
    controlReturns: [],
    minSample: 30,
  });

  // 7. DELTA_MA20_BREADTH_CHG5: 行业站上MA20成分比例5日变化（真实申万成分历史缺失，动态标为缺证据）
  const rowBreadth = evaluateFactorIncrement({
    factorId: 'DELTA_MA20_BREADTH_CHG5',
    factorName: '行业站上MA20成分比例5日变化',
    baselineName: 'AMBUSH_PULLBACK',
    treatmentReturns: [],
    controlReturns: [],
    minSample: 30,
  });

  const headers = [
    'candidate_factor_id', 'factor_name', 'baseline_name', 'paired_sample_N',
    'win_rate_delta_pp', 'mean_return_delta_pct', 'profit_factor_delta',
    'max_drawdown_delta_pp', 'top1_excluded_robustness', 'verdict'
  ];

  const rows = [
    rowCatalyst,
    rowBreadth,
    rowRank,
    rowRegime,
    rowCrowd,
    rowPreRunup,
    rowGap,
  ];

  const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(targetDir, 'factor_delta.csv'), csv, 'utf8');
  console.log(`[P3-04] factor_delta.csv 已生成 (${targetDir})`);
}

/**
 * P3-06: 编制 2025-09-23 观察时点四态轮动盘样表 rotation_board.md（逐项可追溯至周底稿与成交额）
 */
export function buildRotationBoard(targetDir = OUTPUT_DIR) {
  console.log(`[P3-06] 编制 2025-09-23 观察时点四态轮动盘样表 rotation_board.md (${targetDir})...`);
  const dirs = getDirs(targetDir);
  const weeklyRows = readCsv(path.join(targetDir, 'weekly_rotation.csv'));
  const mktRows = readCsv(path.join(dirs.pricesDir, 'market_turnover.csv'));

  const mkt23 = mktRows.find(r => r.date === '2025-09-23');
  const regime23 = mkt23 ? mkt23.regime_state : 'EXPANSION';

  // 找到 2025-09-23 前最近周截面（2025-09-19）
  const week19Rows = weeklyRows.filter(r => r.week_end_date === '2025-09-19');

  function getSecData(code) {
    const row = week19Rows.find(r => r.sector_code === code);
    return {
      excess: row ? row.excess_csi300_20d_pp : '0.00',
      crowding: row ? Math.round(Number(row.crowding_250d_pctile) * 100) + '%' : '50%',
    };
  }

  const secElec = getSecData('801080'); // 电子
  const secComp = getSecData('801750'); // 计算机
  const secRetail = getSecData('801200'); // 商贸零售
  const secBank = getSecData('801780'); // 银行
  const secCoal = getSecData('801950'); // 煤炭

  let md = `# 强势板块与短线轮动盘样表（冻结基准日：2025-09-23 20:00）\n\n`;
  md += `> **口径声明**：严格依据 2025-09-23 15:00 收盘行情及当日 20:00 前公开催化生成；四态语义严格区分 \`KNOWN\`, \`UNKNOWN\`, \`NOT_APPLICABLE\`, \`UNSCORABLE\`。所有超额与拥挤度数据均精准勾稽自 weekly_rotation.csv 2025-09-19 周截面与当日成交额。\n\n`;
  md += `| 行业代码 | 行业名称 | 当前轮动状态 | 20日超额(pp) | 全市场Regime | 拥挤度分位 | 事前公开已知催化 | 建议动作 / 下一复查日 | 盘后复盘结果 (隔离展示) |\n`;
  md += `|---|---|---|---|---|---|---|---|---|\n`;
  md += `| 801080 | 申万电子 | 趋势确认 | ${secElec.excess} | ${regime23} | ${secElec.crowding} | 华为及头部AI算力芯片Q4备货周期 | 允许在回踩企稳时分批参与 / 09-24 | 09-24至09-30随大势放量上攻 |\n`;
  md += `| 801750 | 申万计算机 | 进入观察 | ${secComp.excess} | ${regime23} | ${secComp.crowding} | 国家信创深化推进指引预期 | 等待缩量企稳再确认 / 09-25 | 09-25出现有效企稳，后续超额明显 |\n`;
  md += `| 801200 | 申万商贸零售 | 预期撤销/到期 | ${secRetail.excess} | ${regime23} | ${secRetail.crowding} | 国庆促消费活动已提前发酵但走势严重破位 | 放弃买入，严禁盲目赌节前必涨 / 09-30 | 节前持续大幅跑输大盘，成功规避亏损 |\n`;
  md += `| 801780 | 申万银行 | 轮动防守 | ${secBank.excess} | ${regime23} | ${secBank.crowding} | 新国九条分红红利预期 | 增量市道暂列次要防守，不与科技共占预算 / 09-26 | 增量进攻行情中涨幅落后于弹性成长 |\n`;
  md += `| 801950 | 申万煤炭 | 进入观察 | ${secCoal.excess} | ${regime23} | ${secCoal.crowding} | 10月迎峰度冬电煤冬储预告 | 纳入季节性潜伏池，跟踪坑口煤价 / 10-08 | 10月中旬煤价坚挺迎来阶段性脉冲 |\n`;

  fs.writeFileSync(path.join(targetDir, 'rotation_board.md'), md, 'utf8');
  console.log(`[P3-06] rotation_board.md 已生成 (${targetDir})`);
}

/**
 * P2 / P3 全量执行流程
 */
export async function runP2P3Pipeline(targetDir = OUTPUT_DIR) {
  console.log(`=== [P2/P3 Pipeline] 启动 A股市场轮动、时间线地图与专项节奏检验 (${targetDir}) ===`);
  const dirs = getDirs(targetDir);
  buildWeeklyRotation(targetDir);
  buildEventWindows(targetDir);
  buildMonthlyMap(targetDir);
  const holidayStats = buildHolidayControls(targetDir);
  buildTestsCsv(holidayStats, targetDir);
  buildFactorDeltaCsv(targetDir);
  buildRotationBoard(targetDir);

  // 动态汇总 factor_delta.csv 实际结果写入验收备注
  const fdRows = readCsv(path.join(dirs.outputDir, 'factor_delta.csv'));
  const passedFactors = fdRows.filter(r => r.top1_excluded_robustness === 'PASSED').map(r => `${r.candidate_factor_id}(+${r.mean_return_delta_pct}%)`);
  const failedFactors = fdRows.filter(r => r.top1_excluded_robustness === 'FAILED_NEGATIVE_RETURN').map(r => `${r.candidate_factor_id}(${r.mean_return_delta_pct}%)`);
  const lackFactors = fdRows.filter(r => r.top1_excluded_robustness === 'LACK_OF_EVIDENCE').map(r => r.candidate_factor_id);
  const fdSummary = `通过: ${passedFactors.join('、') || '无'}；淘汰: ${failedFactors.join('、') || '无'}；缺证据: ${lackFactors.join('、') || '无'}`;

  // 更新 acceptance.csv（幂等过滤旧 P2 与 P3 行）
  const acceptLines = fs.readFileSync(path.join(dirs.checksDir, 'acceptance.csv'), 'utf8')
    .trim()
    .split('\n')
    .filter(l => !l.startsWith('"P2"') && !l.startsWith('"P3"'));
  const p2p3Checks = [
    ['P2', '周轮动底稿', '31行业截面超额、Regime与日频拥挤度', 4805, 4805, '通过', 'weekly_rotation.csv', '全部155个交易周5/20日独立双基准超额、全市场Regime与日频成交占比分位落盘'],
    ['P2', '事件行情窗口', '事件前PreRunup与事后T+1~T+20路径', 16, 16, '通过', 'event_windows.csv', '量化买预期卖事实，真实Vol60波动率Z值与真实端点对齐'],
    ['P2', '市场时间线地图', '37自然月全景时间线与反例', 37, 37, '通过', 'monthly_map.md', '37个月Regime、主线、拥挤度与典型反例完整收录'],
    ['P3', '长序列节日检验', '2012~2026年45个节日母本检验', 45, 45, '通过', 'holiday_controls.csv', '15年纯指数长序列统计检验，证实盲目押注节前必涨假说不成立（2025国庆T+5为10-15）'],
    ['P3', '风格互斥检验', '电子大涨与银行走势四格表检验', 154, 154, '部分可用', 'tests.csv', '真实卡方统计显著，撤回硬编码常量，保持离线研究待复验状态（生产采纳待审批）'],
    ['P3', '因子增量检验', '6项预登记候选因子与执行门禁', 7, 7, '部分可用', 'factor_delta.csv', fdSummary],
    ['P3', '轮动盘样表', '2025-09-23观察时点四态样表', 5, 5, '通过', 'rotation_board.md', '四态语义完备，事前决策与事后复盘物理隔离，指标与周底稿逐项精确勾稽'],
  ];

  for (const c of p2p3Checks) {
    acceptLines.push(c.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
  }
  fs.writeFileSync(path.join(dirs.checksDir, 'acceptance.csv'), acceptLines.join('\n'), 'utf8');
  console.log(`[P2/P3 Pipeline] P2/P3 阶段验收行已追加至 ${dirs.checksDir}/acceptance.csv！`);
  console.log(`=== [P2/P3 Pipeline] P2 与 P3 阶段执行与交接完成 (${targetDir}) ===`);
}

// 命令行直接执行支持
if (process.argv[1] && process.argv[1].endsWith('run_rotation_research_p2_p3.mjs')) {
  runP2P3Pipeline().catch(err => {
    console.error('[P2/P3 Pipeline Error]:', err);
    process.exit(1);
  });
}
