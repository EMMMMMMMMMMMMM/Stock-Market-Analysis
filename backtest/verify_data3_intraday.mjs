/**
 * verify_data3_intraday.mjs · DATA-3 盘中报价与 09:35 执行时点验收脚本
 * 
 * 职责与修复：
 * 1. 验证实时五档报价时延与当日有效性 (修复 R01: 隔夜陈旧报价严格拒绝)；
 * 2. 验证 09:35 真实 1 分钟 OHLCV 存在性与 K 线形态合法性；
 * 3. 修复 R01: 严格分钟网格无缝连续性 (逐分钟比对，删掉中间分钟必须失败)；
 * 4. 修复 R01: 回查能力与即时执行严格解耦，execution_0935_simulation_enabled 保持 false；
 * 5. 产出机读报告与批次裁定书。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseStrictTimestampMs } from './data5_execution_helpers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA3_DIR = path.join(__dirname, 'output_data3');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

/**
 * 解析各种格式的行情时间戳为 Asia/Shanghai 绝对毫秒时间戳 (严格公历与时间契约)
 */
export function parseQuoteTimestamp(rawTime) {
  return parseStrictTimestampMs(rawTime, '+08:00');
}

/**
 * 严格分钟网格连续性校验器 (修复 F01/R01: 从真实time解析日期、OHLCV完整性、午休/重复点与未完整bar检测)
 */
export function verifyMinuteGridContinuity(bars, expectedTradingDate, startMinute = '09:31', endMinute = '09:55') {
  if (!Array.isArray(bars) || bars.length === 0) {
    return { isContinuous: false, reason: 'empty_bars', missingMinutes: [], duplicateMinutes: [], incompleteBars: [], invalidDateBars: [] };
  }

  const times = [];
  const timeSet = new Set();
  const duplicateMinutes = [];
  const incompleteBars = [];
  const invalidDateBars = [];

  for (const b of bars) {
    if (!b) {
      incompleteBars.push(b);
      continue;
    }

    // 1. 从真实 b.time (如 '2026-11-09 09:31') 严格提取日期与时间部分
    let barDate = null;
    let barTimePart = null;
    if (typeof b.time === 'string') {
      const parts = b.time.trim().split(/\s+/);
      if (parts.length >= 2) {
        barDate = parts[0];
        barTimePart = parts[1];
      } else if (parts.length === 1) {
        if (parts[0].includes('-')) {
          barDate = parts[0];
        } else if (parts[0].includes(':')) {
          barTimePart = parts[0];
        }
      }
    }

    // 若对象同时显式声明了 b.date，两者必须严格吻合
    if (b.date) {
      if (barDate && b.date !== barDate) {
        invalidDateBars.push({ time: b.time, date: b.date, barDate, reason: 'date_time_conflict' });
      }
      barDate = b.date;
    }

    // 日期核对：缺少日期或与期望交易日不符必须拒绝
    if (expectedTradingDate) {
      if (!barDate || barDate !== expectedTradingDate) {
        invalidDateBars.push({ time: b.time, date: barDate, expected: expectedTradingDate });
      }
    }

    // 2. 检查形态完整性 (open/high/low/close/volume)
    const hasOhlc = Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close);
    const rawVol = b.volume !== undefined ? b.volume : (b.volumeLots !== undefined ? b.volumeLots : b.vol);
    const hasVolume = Number.isFinite(rawVol) && rawVol >= 0;
    const validShape = b.high >= Math.max(b.open, b.close, b.low) && b.low <= Math.min(b.open, b.close, b.high);
    if (!hasOhlc || !hasVolume || !validShape) {
      incompleteBars.push(b);
    }

    // 3. 提取 HH:mm 分钟并检查时段合法性
    const minuteStr = barTimePart ? barTimePart.slice(0, 5) : (b.time && b.time.includes(':') ? b.time.slice(0, 5) : null);
    if (!minuteStr) {
      incompleteBars.push(b);
      continue;
    }

    // 检查尚未结束的 bar (若提供 receivedAt，接收时间不得早于分钟 K 线区间结束时刻)
    if (b.receivedAt && barDate) {
      const recMs = parseQuoteTimestamp(b.receivedAt);
      const barEndMs = parseQuoteTimestamp(`${barDate} ${minuteStr}:00`);
      if (recMs !== null && barEndMs !== null && recMs < barEndMs) {
        incompleteBars.push({ ...b, reason: 'uncompleted_bar_received_before_interval_end' });
      }
    }

    const [hh, mm] = minuteStr.split(':').map(Number);
    // 检查是否落在非法交易时段 (如法定午休 11:31~12:59，或收盘后 15:01~)
    const isLunchBreak = (hh === 11 && mm > 30) || hh === 12;
    const isAfterClose = hh > 15 || (hh === 15 && mm > 0);
    const isBeforeOpen = hh < 9 || (hh === 9 && mm < 15);
    if (isLunchBreak || isAfterClose || isBeforeOpen) {
      incompleteBars.push({ ...b, reason: 'illegal_trading_session_time' });
    }

    // 4. 重复分钟点检查
    if (timeSet.has(minuteStr)) {
      duplicateMinutes.push(minuteStr);
    } else {
      timeSet.add(minuteStr);
      times.push(minuteStr);
    }
  }

  // 5. 网格连续性扫描
  const missingMinutes = [];
  let [h, m] = startMinute.split(':').map(Number);
  const [endH, endM] = endMinute.split(':').map(Number);

  while (h < endH || (h === endH && m <= endM)) {
    const hh = String(h).padStart(2, '0');
    const mm = String(m).padStart(2, '0');
    const target = `${hh}:${mm}`;
    // 排除法定午休时段 11:31~12:59
    const isLunchBreak = (h === 11 && m > 30) || h === 12;
    if (!isLunchBreak && !timeSet.has(target)) {
      missingMinutes.push(target);
    }
    m++;
    if (m >= 60) {
      h++;
      m = 0;
    }
  }

  const isContinuous = missingMinutes.length === 0 && duplicateMinutes.length === 0 && incompleteBars.length === 0 && invalidDateBars.length === 0;

  return {
    isContinuous,
    missingMinutes,
    duplicateMinutes,
    incompleteBars,
    invalidDateBars,
    totalBars: bars.length,
    checkedRange: `${startMinute} -> ${endMinute}`,
  };
}

/**
 * 实时报价新鲜度校验器 (修复 R01: 逐证券真实时间校验、时区绝对时刻、隔夜/同日超时/未来/坏时间防御)
 */
export function verifyQuoteFreshness(quote, expectedTradingDate, options = {}) {
  if (!quote) {
    return { isFresh: false, reason: 'quote_object_missing' };
  }
  const rawSourceTime = quote.sourceTime || quote.quoteTime;
  const rawReceivedAt = quote.receivedAt;

  if (!rawSourceTime || !rawReceivedAt) {
    return { isFresh: false, reason: 'missing_timestamp (缺少 sourceTime/quoteTime 或 receivedAt)' };
  }

  const sourceMs = parseQuoteTimestamp(rawSourceTime);
  const receivedMs = parseQuoteTimestamp(rawReceivedAt);

  if (sourceMs === null || receivedMs === null) {
    return { isFresh: false, reason: `invalid_or_corrupted_timestamp (无法解析的时间戳: source=${rawSourceTime}, received=${rawReceivedAt})` };
  }

  // 1. 完整日期对账 (基于东八区日历)
  const sourceDate = new Date(sourceMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
  if (expectedTradingDate && sourceDate !== expectedTradingDate) {
    return {
      isFresh: false,
      reason: `stale_quote_from_previous_date (报价日期 ${sourceDate} 与当前交易日 ${expectedTradingDate} 不符)`,
      sourceDate,
      expectedTradingDate,
    };
  }

  // 2. 正负时延计算
  const latencyMs = receivedMs - sourceMs;

  // 未来报价拦截 (源时间领先接收时间超过 2000ms 容限)
  if (latencyMs < -2000) {
    return {
      isFresh: false,
      reason: `future_quote_timestamp (源时间晚于本地接收时间 ${Math.abs(latencyMs)}ms，涉嫌未来偷渡)`,
      latencyMs,
    };
  }

  // 同日超时拦截 (例如 09:30 报价在 14:30 收到)
  const maxDelayMs = options.maxFreshnessDelayMs || 10000; // 默认最大容限 10 秒
  if (latencyMs > maxDelayMs) {
    return {
      isFresh: false,
      reason: `stale_quote_delayed (报价接收时延 ${latencyMs}ms 超过新鲜度门槛 ${maxDelayMs}ms)`,
      latencyMs,
      maxDelayMs,
    };
  }

  return { isFresh: true, latencyMs, sourceDate };
}

async function runVerification(options = {}) {
  const targetDir = options.targetDir || options.outputDir || process.env.BACKTEST_OUTPUT_DIR || DATA3_DIR;
  const shouldWrite = Boolean(options.write || process.argv.includes('--write') || process.env.WRITE_OUTPUT === 'true');
  console.log('=== DATA-3 真实盘中报价与 09:35 执行时点验收 (复核整改版) ===\n');
  const results = {
    executedAt: new Date().toISOString(),
    nodes: {},
    summary: { totalChecks: 0, passedChecks: 0, failedChecks: 0 },
  };

  function assertCheck(nodeId, checkName, condition, details = {}) {
    results.summary.totalChecks++;
    if (!results.nodes[nodeId]) {
      results.nodes[nodeId] = { id: nodeId, checks: [], pass: true };
    }
    const item = { checkName, passed: Boolean(condition), details };
    results.nodes[nodeId].checks.push(item);
    if (!condition) {
      results.nodes[nodeId].pass = false;
      results.summary.failedChecks++;
      console.error(`❌ [${nodeId}] ${checkName} 失败:`, details);
    } else {
      results.summary.passedChecks++;
      console.log(`✅ [${nodeId}] ${checkName}`);
    }
  }

  // 1. DATA-3-01: 实时五档报价与时效
  const quotesData = readJson(path.join(DATA3_DIR, 'intraday_quote_sample.json'));
  const qMeta = quotesData.meta;
  const quotes = quotesData.quotes;

  assertCheck('DATA-3-01', '实时报价单次网络往返时延合规 (RTT < 2000ms)',
    qMeta.latencyMs < 2000 && qMeta.latencyMs > 0,
    { latencyMs: qMeta.latencyMs }
  );

  // 修复 R01: 逐证券真实行情调用时间新鲜度校验
  for (const [secCode, secQuote] of Object.entries(quotes)) {
    const realFreshCheck = verifyQuoteFreshness(secQuote, '2026-11-09', { maxFreshnessDelayMs: 60000 });
    assertCheck('DATA-3-01', `R01 真实时效: 证券 ${secCode} 盘中报价通过真实新鲜度校验 (sourceTime=${secQuote.sourceTime})`,
      realFreshCheck.isFresh === true && realFreshCheck.latencyMs >= -2000 && realFreshCheck.sourceDate === '2026-11-09',
      { secCode, realFreshCheck }
    );
  }

  const icbcQuote = quotes['sh601398'];
  assertCheck('DATA-3-01', '盘中实时五档盘口与报价字段齐全',
    icbcQuote && icbcQuote.lastPrice > 0 && icbcQuote.bids.length === 5 && icbcQuote.asks.length === 5 && icbcQuote.receivedAt,
    { icbcQuote }
  );

  // R01 核心反证全集：
  // 反例 1: 真实输入改隔夜报价被判定非法 (隔日阻断)
  const staleQuoteMock = { ...icbcQuote, sourceTime: '20261106150000' }; // 上周五收盘报价
  const staleCheck = verifyQuoteFreshness(staleQuoteMock, '2026-11-09');
  assertCheck('DATA-3-01', 'R01 隔夜报价阻断反证: 上周五隔夜报价被严格判定非法并拒绝',
    staleCheck.isFresh === false && staleCheck.reason.includes('stale_quote_from_previous_date'),
    { staleCheck }
  );

  // 反例 2: 真实输入改同日陈旧超时报价 (同日09:30报价在14:30收到，时延5小时)
  const intradayStaleMock = {
    ...icbcQuote,
    sourceTime: '20261109093000',
    receivedAt: '2026-11-09T06:30:00.000Z', // UTC 06:30 即北京时间 14:30
  };
  const intradayStaleCheck = verifyQuoteFreshness(intradayStaleMock, '2026-11-09', { maxFreshnessDelayMs: 10000 });
  assertCheck('DATA-3-01', 'R01 同日超时阻断反证: 同日09:30报价在14:30收到严格超时拒绝 (stale_quote_delayed)',
    intradayStaleCheck.isFresh === false && intradayStaleCheck.reason.includes('stale_quote_delayed'),
    { intradayStaleCheck }
  );

  // 反例 3: 真实输入改未来偷渡报价 (源时间超前接收时间超过门槛)
  const futureQuoteMock = {
    ...icbcQuote,
    sourceTime: '20261109150000', // 下午收盘时间
    receivedAt: '2026-11-09T01:55:48.000Z', // 上午09:55
  };
  const futureCheck = verifyQuoteFreshness(futureQuoteMock, '2026-11-09');
  assertCheck('DATA-3-01', 'R01 未来报价阻断反证: 源时间晚于接收时间被严格判定未来偷渡并拒绝',
    futureCheck.isFresh === false && futureCheck.reason.includes('future_quote_timestamp'),
    { futureCheck }
  );

  // 反例 4: 坏时间戳与非法日期反证
  const badTimeMock = { ...icbcQuote, sourceTime: '20269999999999' };
  const badTimeCheck = verifyQuoteFreshness(badTimeMock, '2026-11-09');
  assertCheck('DATA-3-01', 'R01 非法坏时间阻断反证: 非法月份/损坏时间戳严格拒绝 (invalid_or_corrupted_timestamp)',
    badTimeCheck.isFresh === false && badTimeCheck.reason.includes('invalid_or_corrupted_timestamp'),
    { badTimeCheck }
  );

  // 反例 5: 缺失时间戳反证
  const missingTimeMock = { ...icbcQuote, sourceTime: null, quoteTime: null };
  const missingTimeCheck = verifyQuoteFreshness(missingTimeMock, '2026-11-09');
  assertCheck('DATA-3-01', 'R01 缺失时间戳阻断反证: 缺少时间戳字段严格拒绝 (missing_timestamp)',
    missingTimeCheck.isFresh === false && missingTimeCheck.reason.includes('missing_timestamp'),
    { missingTimeCheck }
  );

  // 2. DATA-3-01: 09:35 执行时点 1 分钟真实 OHLCV 核验
  const ev0935Data = readJson(path.join(DATA3_DIR, 'execution_0935_evidence.json'));
  const ev = ev0935Data.evidence;

  for (const [code, info] of Object.entries(ev)) {
    const em = info.eastmoney;
    const tx = info.tencent;

    assertCheck('DATA-3-01', `标的 ${info.name} (${code}) 09:35 真实1分钟K线存在且形态合法`,
      em && tx && em.high >= Math.max(em.open, em.close, em.low) && em.low <= Math.min(em.open, em.close, em.high),
      { em, tx }
    );

    const priceAligned = em && tx && Math.abs(em.open - tx.open) < 1e-4 && Math.abs(em.close - tx.close) < 1e-4 && Math.abs(em.low - tx.low) < 1e-4;
    assertCheck('DATA-3-01', `标的 ${info.name} (${code}) 09:35 双源核心价格吻合 (开/收/低)`,
      priceAligned,
      { emOpen: em.open, txOpen: tx.open }
    );
  }

  // 3. DATA-3-01: 盘中时间网格无缝连续性核验 (修复 R01)
  const barsData = readJson(path.join(DATA3_DIR, 'intraday_1m_bars_sample.json'));
  const icbcBars = barsData.series['601398'].eastmoney.bars;
  const todayBars = icbcBars.filter(b => b.time.startsWith('2026-11-09'));

  // 校验 09:31 至 09:55 完整网格连续性与日期一致性
  const gridCheck = verifyMinuteGridContinuity(todayBars, '2026-11-09', '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 修复: 09:31~09:55 逐分钟时间网格严格无缝连续 (漏点即报失败)',
    gridCheck.isContinuous === true && gridCheck.missingMinutes.length === 0,
    { gridCheck }
  );

  // R01 核心反证 1: 人为删掉 09:33 这一分钟，网格校验必须立刻报错失败
  const defectiveBars = todayBars.filter(b => !b.time.includes('09:33'));
  const defectiveGridCheck = verifyMinuteGridContinuity(defectiveBars, '2026-11-09', '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 漏分钟反证: 删除盘中 09:33 分钟线后网格校验准确检出缺失并报失败',
    defectiveGridCheck.isContinuous === false && defectiveGridCheck.missingMinutes.includes('09:33'),
    { defectiveGridCheck }
  );

  // R01 核心反证 2: 重复分钟点反证 (同一分钟出现两条记录)
  const duplicateBars = [...todayBars, todayBars[2]];
  const dupGridCheck = verifyMinuteGridContinuity(duplicateBars, '2026-11-09', '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 重复分钟反证: 出现重复分钟点严格拒绝 (duplicateMinutes > 0)',
    dupGridCheck.isContinuous === false && dupGridCheck.duplicateMinutes.length > 0,
    { dupGridCheck }
  );

  // R01 核心反证 3: 混入跨日/错误日期分钟线反证
  const crossDateBars = todayBars.map((b, i) => i === 0 ? { ...b, date: '2026-11-08' } : { ...b, date: '2026-11-09' });
  const crossDateCheck = verifyMinuteGridContinuity(crossDateBars, '2026-11-09', '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 跨日错误反证: 混入非当天分钟线被准确检出并拒绝 (invalidDateBars > 0)',
    crossDateCheck.isContinuous === false && crossDateCheck.invalidDateBars.length > 0,
    { crossDateCheck }
  );

  // R01 核心反证 4: 形态残缺/未完整bar反证 (例如 high < low 违背物理规律)
  const incompleteBars = todayBars.map((b, i) => i === 5 ? { ...b, high: 1.0, low: 10.0 } : b);
  const incompleteCheck = verifyMinuteGridContinuity(incompleteBars, '2026-11-09', '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 未完整bar反证: 形态非法/缺少OHLCV的残缺分钟线严格拒绝 (incompleteBars > 0)',
    incompleteCheck.isContinuous === false && incompleteCheck.incompleteBars.length > 0,
    { incompleteCheck }
  );

  // 4. 汇总与产出落盘 (明确回查通过不等于即时放行)
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-3 盘中实时报价与09:35执行时点1分钟OHLCV验收 (复核整改版)',
      decision: 'DATA-3-01_LOOKUP_PROVEN_BUT_FORWARD_PENDING',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      R01_FIXED: '建立分钟网格连续性与隔夜陈旧报价阻断检查；回查能力与前向即时执行严格解耦',
      DATA_3_02_STATUS: '全天240分钟日内线必须待今日15:00收盘后形成并入库对拍',
    },
    nextScopeAllowed: {
      historical_0935_lookup_ready: true,
      execution_0935_simulation_enabled: false, // 修复 R01: 坚决不自动开启执行模拟！
      full_day_closure_pending: '15:00_market_close',
    }
  };

  const gatePath = path.join(targetDir, 'data3_gate_decision.json');
  if (shouldWrite || targetDir !== DATA3_DIR) {
    writeJson(gatePath, gateDecision);
    console.log(`\nDATA-3 整改裁定已落盘: ${gatePath}`);
  }

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0 && !options.silent) process.exit(1);
  return results;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runVerification().catch(err => {
    console.error('验收执行异常:', err);
    process.exit(1);
  });
}

export { runVerification };
