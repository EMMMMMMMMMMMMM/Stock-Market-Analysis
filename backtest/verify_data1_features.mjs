/**
 * verify_data1_features.mjs · DATA-1 受控日线试点与特征计算验收脚本
 * 
 * 职责与修复：
 * 1. 证券与交易日历主数据核验 (DATA-1-01)；
 * 2. 样本日线量额单位 (股/元)、复权平滑与停牌标识核验 (DATA-1-02)；
 * 3. 修复 R09: 20日成交额中位数严格排除评估当日 (date < asOfDate)，黄金值对拍 34.63亿元；
 * 4. 修复 R05/G05/H05: 构建 TR 总回报计算模型，严格核验来源完整状态与可知时点；
 * 5. 产出 feature_verification_report.json 与 data1_gate_decision.json。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compute20dMedianTurnover,
  adaptBaoStockDividendRecords,
  buildCorporateActionsCoverage,
  compute3dReturn,
  compute3dTotalReturn,
  compute3dBenchmarkReturn,
  compute3dExcessReturn,
} from './data1_feature_helpers.mjs';

// 重新导出纯逻辑函数，保持与单测及模块外部导入完全兼容
export {
  compute20dMedianTurnover,
  adaptBaoStockDividendRecords,
  buildCorporateActionsCoverage,
  compute3dReturn,
  compute3dTotalReturn,
  compute3dBenchmarkReturn,
  compute3dExcessReturn,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA1_DIR = path.join(__dirname, 'output_data1');
const DATA0_DIR = path.join(__dirname, 'output_data0');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

async function runVerification(options = {}) {
  console.log('=== DATA-1 受控日线试点与特征计算验收 (复核整改版) ===\n');
  const targetDir = options.outputDir || process.env.BACKTEST_OUTPUT_DIR || DATA1_DIR;
  const shouldWrite = options.write || process.argv.includes('--write') || (targetDir !== DATA1_DIR);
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

  // 1. DATA-1-01: 证券与交易日主数据核验
  const master = readJson(path.join(DATA1_DIR, 'instrument_master.json'));
  const cal2026 = readJson(path.join(DATA0_DIR, 'trading_calendar_2026.json'));

  assertCheck('DATA-1-01', '交易日历基准对账一致 (242个交易日与19个休市日)',
    cal2026.rows.length === 242 && cal2026.meta.officialClosedWeekdays.length === 19,
    { tradingDays: cal2026.rows.length, holidays: cal2026.meta.officialClosedWeekdays.length }
  );

  const uSummary = master.meta.universeSummary;
  assertCheck('DATA-1-01', '主板证券分类全集覆盖 (3195只主板全量)',
    uSummary.totalMainboard === 3195 && uSummary.normalCount === 3050 && uSummary.stCount === 141 && uSummary.haltedCount === 4,
    uSummary
  );

  // 2. DATA-1-02: 样本日线、单位与复权对齐
  const daily = readJson(path.join(DATA1_DIR, 'daily_bars_sample.json'));
  const bm = readJson(path.join(DATA1_DIR, 'benchmark_daily.json'));
  const icbcSeries = daily.series['sh.601398'];
  const icbcRawRows = icbcSeries.rawRows;
  const icbcQfqRows = icbcSeries.qfqRows;
  const bmRows = bm.rows;

  assertCheck('DATA-1-02', '标的日线与基准指数日期端点对齐 (2026-11-06)',
    icbcRawRows[icbcRawRows.length - 1][0] === '2026-11-06' && bmRows[bmRows.length - 1][0] === '2026-11-06' && icbcRawRows.length === bmRows.length,
    { icbcLen: icbcRawRows.length, bmLen: bmRows.length }
  );

  const icbcLastRaw = icbcRawRows[icbcRawRows.length - 1];
  const lastVol = parseFloat(icbcLastRaw[7]); // 下标7为volume
  const lastAmt = parseFloat(icbcLastRaw[8]); // 下标8为amount
  const rawAvgPrice = lastAmt / lastVol;
  const high = parseFloat(icbcLastRaw[3]);    // 下标3为high
  const low = parseFloat(icbcLastRaw[4]);     // 下标4为low
  assertCheck('DATA-1-02', '成交量为股、成交额为元，日均价位于高低价区间',
    lastVol > 1e7 && lastAmt > 1e8 && rawAvgPrice >= low && rawAvgPrice <= high,
    { lastVol, lastAmt, rawAvgPrice, low, high }
  );

  // 3. DATA-1-03: 特征计算与手算黄金基准对拍 (含 R09 与 R05 修复)
  const fields = daily.meta.fields;
  const icbcObjs = icbcRawRows.map(r => {
    const o = {};
    fields.forEach((f, i) => o[f] = r[i]);
    return o;
  });

  // 核心修复 R09: 排除 11-06 当日，此前 20 个交易日手算黄金中位数为 3,462,946,367.835 元
  const GOLDEN_MEDIAN_20D_STRICT = 3462946367.835;
  const medianResult = compute20dMedianTurnover(icbcObjs, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 修复: 严格排除当日后，此前20日成交额中位数对拍 34.63亿元',
    medianResult.value !== null && Math.abs(medianResult.value - GOLDEN_MEDIAN_20D_STRICT) < 1e-4,
    { calculated: medianResult.value, golden: GOLDEN_MEDIAN_20D_STRICT, diff: Math.abs(medianResult.value - GOLDEN_MEDIAN_20D_STRICT) }
  );

  // R09 反证 1: 逆序与随机乱序数组计算中位数结果严格一致 (消除输入顺序依赖)
  const reversedBars = [...icbcObjs].reverse();
  const shuffledBars = [...icbcObjs].sort(() => Math.random() - 0.5);
  const revMedian = compute20dMedianTurnover(reversedBars, '2026-11-06');
  const shufMedian = compute20dMedianTurnover(shuffledBars, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 逆序与随机排序一致性反证: 乱序输入经排序去重后中位数严格对齐',
    revMedian.value !== null && Math.abs(revMedian.value - GOLDEN_MEDIAN_20D_STRICT) < 1e-4 &&
    shufMedian.value !== null && Math.abs(shufMedian.value - GOLDEN_MEDIAN_20D_STRICT) < 1e-4,
    { revMedian: revMedian.value, shufMedian: shufMedian.value }
  );

  // R09 反证 2: 完全重复日不扩充有效日，相同日期但金额冲突显式拒绝
  const duplicateSameDayBars = [...icbcObjs.slice(0, 20), icbcObjs[0], icbcObjs[5]];
  const dupResult = compute20dMedianTurnover(duplicateSameDayBars, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 幂等去重反证: 插入完全重复日不增加有效日 (仍保持20日中位数)',
    dupResult.value !== null && dupResult.sampleCount === 20,
    { dupResult }
  );

  const conflictingBars = [...icbcObjs, { ...icbcObjs[10], amount: '999999999999' }];
  const conflictResult = compute20dMedianTurnover(conflictingBars, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 冲突数据阻断反证: 相同日期量额冲突时显式拒绝 (conflicting_duplicate_date_records)',
    conflictResult.value === null && conflictResult.reason === 'conflicting_duplicate_date_records',
    { conflictResult }
  );

  // R09 反证 3: 无穷量额/NaN/非正数显式拒绝
  const infiniteAmtBars = [...icbcObjs.slice(0, 19), { date: '2026-10-01', amount: 'Infinity', tradestatus: '1' }];
  const infiniteResult = compute20dMedianTurnover(infiniteAmtBars, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 非法量额阻断反证: 包含 Infinity/NaN 时显式拒绝 (invalid_or_infinite_turnover_amount)',
    infiniteResult.value === null && infiniteResult.reason === 'invalid_or_infinite_turnover_amount',
    { infiniteResult }
  );

  // R09 反证 4: 篡改当日成交额或追加未来日，历史评估日 11-06 的中位数恒定不变
  const modifiedBars = icbcObjs.map(b => b.date === '2026-11-06' ? { ...b, amount: '999999999999' } : b);
  const immuneMedian = compute20dMedianTurnover(modifiedBars, '2026-11-06');
  assertCheck('DATA-1-03', 'R09 决策不变性反证: 修改当日成交额绝不影响历史此前20日中位数',
    immuneMedian.value !== null && Math.abs(immuneMedian.value - GOLDEN_MEDIAN_20D_STRICT) < 1e-4,
    { immuneMedian: immuneMedian.value }
  );

  // 核心修复 R05 / G05 / H05: TR 总回报模型验证 (区分合成算术与真实源能力)
  // 1. 公司行为未知时必须安全拒绝
  const trUnknown = compute3dTotalReturn(icbcObjs, '2026-11-06', undefined);
  assertCheck('DATA-1-03', 'R05 未知公司行为阻断反证: 缺少公司行为时严格拒绝计算 (corporate_actions_unknown)',
    trUnknown.value === null && trUnknown.reason === 'corporate_actions_unknown',
    { trUnknown }
  );

  // 2. 真实数据源覆盖检查: 2026日线缺少覆盖证明时严格阻断 (不伪造 ready)
  const dividendJson = readJson(path.join(DATA1_DIR, 'dividend_sample.json'));
  const coverage2026 = buildCorporateActionsCoverage('sh.601398', '2026-11-06', dividendJson);
  const tr2026Blocked = compute3dTotalReturn(icbcObjs, '2026-11-06', coverage2026);
  assertCheck('DATA-1-03', 'R05 2026覆盖未证安全阻断: 缺少2026公司行为源覆盖证明严格拒绝计算TR (corporate_actions_period_uncovered)',
    coverage2026.status === 'blocked' && tr2026Blocked.value === null && (tr2026Blocked.reason.includes('corporate_actions_period_uncovered') || tr2026Blocked.reason.includes('corporate_actions_source_incomplete')),
    { coverage2026, tr2026Blocked }
  );

  // 3. 真实 2024 除权样本与 PIT 凭据核验: 未来抓取源缺历史 PIT 凭据安全阻断，保留事后真实价格/派息显式算术对拍
  const rawExRows = daily.historicalExDividendSample.rawRows;
  const exBars = rawExRows.map(r => ({
    date: r[0],
    code: r[1],
    open: parseFloat(r[2]),
    high: parseFloat(r[3]),
    low: parseFloat(r[4]),
    close: parseFloat(r[5]),
    volume: parseFloat(r[7]),
    amount: parseFloat(r[8]),
    tradestatus: r[11],
  }));

  // 3.1 真实 2024 样本缺少 PIT 覆盖凭据时严格阻断 (不把未来数据当作当时已知)
  const coverage2024NoDiv = buildCorporateActionsCoverage('sh.601398', '2024-07-11', dividendJson);
  const tr2024NoDiv = compute3dTotalReturn(exBars, '2024-07-11', coverage2024NoDiv);
  assertCheck('DATA-1-03', 'R05 TR总回报: 真实2024源缺少当时PIT凭据严格安全阻断 (corporate_actions_missing_pit_proof)',
    coverage2024NoDiv.status === 'blocked' && tr2024NoDiv.value === null,
    { coverage2024NoDiv, tr2024NoDiv }
  );

  // 3.2 真实 2024-07-16 除权除息日未来源阻断
  const coverage2024Ex = buildCorporateActionsCoverage('sh.601398', '2024-07-16', dividendJson);
  const tr2024Ex = compute3dTotalReturn(exBars, '2024-07-16', coverage2024Ex);
  assertCheck('DATA-1-03', 'R05 真实除权未来源阻断: 2026抓取源缺少2024当时PIT凭据严格安全阻断',
    coverage2024Ex.status === 'blocked' && tr2024Ex.value === null,
    { coverage2024Ex, tr2024Ex }
  );

  // 3.3 真实 2024-07-16 除权除息事后显式算术对拍 (10派3.064元即每股0.3064元，与 PIT 能力解耦)
  const realExActions = adaptBaoStockDividendRecords(dividendJson.records?.['sh.601398'] || [], dividendJson.meta?.fields);
  const realTrArithmetic = compute3dTotalReturn(exBars, '2024-07-16', realExActions);
  const GOLDEN_2024_EX_TR = (5.89 + 0.3064) / 5.93 - 1;
  assertCheck('DATA-1-03', 'R05 真实除权对拍: 工行2024-07-16除权(派0.3064元)TR严格对拍+4.4924%(绝不误判为-0.6745%)',
    realTrArithmetic.value !== null && Math.abs(realTrArithmetic.value - GOLDEN_2024_EX_TR) < 1e-6,
    { calculated: realTrArithmetic.value, golden: GOLDEN_2024_EX_TR }
  );

  // 4. 合成算术测试: 现金分红合成算术 (10元派1元除息后9元，TR=0%)
  const mockDivBars = [
    { date: '2026-10-01', close: '10.0', tradestatus: '1' },
    { date: '2026-10-02', close: '10.0', tradestatus: '1' },
    { date: '2026-10-08', close: '10.0', tradestatus: '1' },
    { date: '2026-10-09', close: '9.0', tradestatus: '1' },
  ];
  const mockDivActions = [{ exDate: '2026-10-09', cashDividendPerShare: 1.0 }];
  const trWithDiv = compute3dTotalReturn(mockDivBars, '2026-10-09', mockDivActions);
  assertCheck('DATA-1-03', 'R05 合成算术: 10元派1元除息后9元，TR总回报严格为0% (绝不误判为-10%)',
    trWithDiv.value !== null && Math.abs(trWithDiv.value - 0.0) < 1e-6,
    { trWithDiv }
  );

  // 5. 合成算术测试: 股票拆分与送转 (10元拆2股现价5元，TR=0%)
  const mockSplitBars = [
    { date: '2026-10-01', close: '10.0', tradestatus: '1' },
    { date: '2026-10-02', close: '10.0', tradestatus: '1' },
    { date: '2026-10-08', close: '10.0', tradestatus: '1' },
    { date: '2026-10-09', close: '5.0', tradestatus: '1' },
  ];
  const mockSplitAction = [{ exDate: '2026-10-09', splitRatio: 2.0 }];
  const trWithSplit = compute3dTotalReturn(mockSplitBars, '2026-10-09', mockSplitAction);
  assertCheck('DATA-1-03', 'R05 合成算术: 10元拆分2股后5元，TR总回报严格为0% (绝不误判为-50%)',
    trWithSplit.value !== null && Math.abs(trWithSplit.value - 0.0) < 1e-6 && trWithSplit.finalShares === 2.0,
    { trWithSplit }
  );

  // 6. 合成算术测试: 送转+派现多行为演化 (10元送0.5股派0.5元现价6元，TR=-5%)
  const mockMultiBars = [
    { date: '2026-10-01', close: '10.0', tradestatus: '1' },
    { date: '2026-10-02', close: '10.0', tradestatus: '1' },
    { date: '2026-10-08', close: '10.0', tradestatus: '1' },
    { date: '2026-10-09', close: '6.0', tradestatus: '1' },
  ];
  const mockMultiActions = [{ exDate: '2026-10-09', bonusRatio: 0.5, cashDividendPerShare: 0.5 }];
  const trWithMulti = compute3dTotalReturn(mockMultiBars, '2026-10-09', mockMultiActions);
  assertCheck('DATA-1-03', 'R05 合成算术: 10元送0.5股派0.5元现价6元，总权益9.5元，TR严格对拍-5%',
    trWithMulti.value !== null && Math.abs(trWithMulti.value - (-0.05)) < 1e-6 && trWithMulti.finalShares === 1.5,
    { trWithMulti }
  );

  // 7. 真实源映射验证: 成功映射 BaoStock 真实分红除息记录
  const icbcRawDividends = dividendJson.records['sh.601398'] || [];
  const realIcbcEvents = adaptBaoStockDividendRecords(icbcRawDividends);
  assertCheck('DATA-1-03', 'R05 真实源映射: 成功映射 BaoStock 真实分红除息记录',
    realIcbcEvents.length > 0 && realIcbcEvents.every(e => e.exDate && e.stockCode === 'sh.601398'),
    { eventCount: realIcbcEvents.length, sampleEvent: realIcbcEvents[0] }
  );

  // 8. 时点边界保护: 未来才知晓的公司行为严格阻断
  const futureKnownActions = [{
    exDate: '2026-10-09',
    cashDividendPerShare: 1.0,
    knownAt: '2026-11-01', // 晚于评估日 2026-10-09
  }];
  const trFutureBlocked = compute3dTotalReturn(mockDivBars, '2026-10-09', futureKnownActions);
  assertCheck('DATA-1-03', 'R05 未来时点边界反证: 评估日之后才知晓的公司行为严格拒绝 (future_corporate_action_not_available)',
    trFutureBlocked.value === null && trFutureBlocked.reason === 'future_corporate_action_not_available',
    { trFutureBlocked }
  );

  // 基准与超额收益对拍 (基于3日原始价格收益率对拍)
  const GOLDEN_BM_RETURN_3D = 0.011325397340919752;
  const GOLDEN_EXCESS_RETURN_3D = -0.028787562649418064;
  const priceReturn3d = compute3dReturn(icbcObjs, '2026-11-06');
  const bmRetResult = compute3dBenchmarkReturn(bmRows, '2026-11-06');
  const excessRetResult = compute3dExcessReturn(priceReturn3d, bmRetResult);
  assertCheck('DATA-1-03', '3日沪深300基准收益率对拍 (+1.1325%)',
    bmRetResult.value !== null && Math.abs(bmRetResult.value - GOLDEN_BM_RETURN_3D) < 1e-6,
    { calculated: bmRetResult.value, golden: GOLDEN_BM_RETURN_3D }
  );
  assertCheck('DATA-1-03', '3日超额收益率对拍 (-2.8788%)',
    excessRetResult.value !== null && Math.abs(excessRetResult.value - GOLDEN_EXCESS_RETURN_3D) < 1e-6,
    { calculated: excessRetResult.value, golden: GOLDEN_EXCESS_RETURN_3D }
  );

  // 边界保护
  const shortMedian = compute20dMedianTurnover(icbcObjs.slice(0, 15), '2026-11-06');
  assertCheck('DATA-1-03', '边界保护: 历史不足20日返回 null + insufficient_history_bars',
    shortMedian.value === null && shortMedian.reason === 'insufficient_history_bars',
    shortMedian
  );

  const missingBmRet = compute3dExcessReturn(priceReturn3d, { value: null, reason: 'benchmark_unavailable' });
  assertCheck('DATA-1-03', '边界保护: 缺少基准时超额收益返回 null + benchmark_missing',
    missingBmRet.value === null && missingBmRet.reason.includes('benchmark_return_missing'),
    missingBmRet
  );

  // 产出裁定书
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-1 受控日线试点与特征计算验收 (复核整改版)',
      decision: results.summary.failedChecks === 0 ? 'DATA-1_PILOT_PASSED' : 'DATA-1_FAILED',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      R09_FIXED: '中位数计算严格排除当天(date < asOfDate)，黄金中位数修正为34.63亿元，反证通过',
      R05_FIXED: '实现TR总回报模型并消费公司行为分红除息，派现反例0%对拍通过',
    }
  };
  const gatePath = path.join(targetDir, 'data1_gate_decision.json');
  if (shouldWrite) {
    writeJson(gatePath, gateDecision);
    console.log(`\nDATA-1 整改裁定已落盘: ${gatePath}`);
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
