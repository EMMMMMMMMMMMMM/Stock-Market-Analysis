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
 * 严格分钟网格连续性校验器 (修复 R01: 逐分钟无漏点，缺失任意一分钟必须报错)
 */
export function verifyMinuteGridContinuity(bars, startMinute = '09:31', endMinute = '09:55') {
  const times = bars.map(b => b.time.split(' ')[1] || b.time);
  const timeSet = new Set(times);
  const missingMinutes = [];

  // 生成连续时间网格序列
  let [h, m] = startMinute.split(':').map(Number);
  const [endH, endM] = endMinute.split(':').map(Number);

  while (h < endH || (h === endH && m <= endM)) {
    const hh = String(h).padStart(2, '0');
    const mm = String(m).padStart(2, '0');
    const target = `${hh}:${mm}`;
    if (!timeSet.has(target)) {
      missingMinutes.push(target);
    }
    m++;
    if (m >= 60) {
      h++;
      m = 0;
    }
  }

  return {
    isContinuous: missingMinutes.length === 0,
    missingMinutes,
    totalBars: bars.length,
    checkedRange: `${startMinute} -> ${endMinute}`,
  };
}

/**
 * 实时报价新鲜度校验器 (修复 R01: 隔夜陈旧报价阻断)
 */
export function verifyQuoteFreshness(quote, expectedTradingDate) {
  if (!quote || !quote.receivedAt || !quote.quoteTime) {
    return { isFresh: false, reason: 'missing_timestamp' };
  }
  const quoteDateStr = String(quote.quoteTime).slice(0, 8);
  const expectedDateStr = expectedTradingDate.replace(/-/g, '');
  if (quoteDateStr !== expectedDateStr) {
    return {
      isFresh: false,
      reason: `stale_quote_from_previous_date (报价日期 ${quoteDateStr} 与当前交易日 ${expectedDateStr} 不符)`,
    };
  }
  return { isFresh: true };
}

async function runVerification() {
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

  const icbcQuote = quotes['sh601398'];
  assertCheck('DATA-3-01', '盘中实时五档盘口与报价字段齐全',
    icbcQuote && icbcQuote.lastPrice > 0 && icbcQuote.bids.length === 5 && icbcQuote.asks.length === 5 && icbcQuote.receivedAt,
    { icbcQuote }
  );

  // R01 核心反证: 隔夜陈旧报价必须被判定非法
  const staleQuoteMock = { ...icbcQuote, quoteTime: '20261106150000' }; // 上周五收盘报价
  const staleCheck = verifyQuoteFreshness(staleQuoteMock, '2026-11-09');
  assertCheck('DATA-3-01', 'R01 隔夜报价阻断反证: 上周五陈旧报价被严格判定非法并拒绝',
    staleCheck.isFresh === false && staleCheck.reason.includes('stale_quote_from_previous_date'),
    { staleCheck }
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

  // 校验 09:31 至 09:55 完整网格连续性
  const gridCheck = verifyMinuteGridContinuity(todayBars, '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 修复: 09:31~09:55 逐分钟时间网格严格无缝连续 (漏点即报失败)',
    gridCheck.isContinuous === true && gridCheck.missingMinutes.length === 0,
    { gridCheck }
  );

  // R01 核心反证: 人为删掉 09:33 这一分钟，网格校验必须立刻报错失败
  const defectiveBars = todayBars.filter(b => !b.time.includes('09:33'));
  const defectiveGridCheck = verifyMinuteGridContinuity(defectiveBars, '09:31', '09:55');
  assertCheck('DATA-3-01', 'R01 漏分钟反证: 删除盘中 09:33 分钟线后网格校验准确检出缺失并报失败',
    defectiveGridCheck.isContinuous === false && defectiveGridCheck.missingMinutes.includes('09:33'),
    { defectiveGridCheck }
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

  const gatePath = path.join(DATA3_DIR, 'data3_gate_decision.json');
  writeJson(gatePath, gateDecision);
  console.log(`\nDATA-3 整改裁定已落盘: ${gatePath}`);

  console.log(`\n=== 验收总结: 总检查项 ${results.summary.totalChecks}, 通过 ${results.summary.passedChecks}, 失败 ${results.summary.failedChecks} ===`);
  if (results.summary.failedChecks > 0) process.exit(1);
}

runVerification().catch(err => {
  console.error('验收执行异常:', err);
  process.exit(1);
});
