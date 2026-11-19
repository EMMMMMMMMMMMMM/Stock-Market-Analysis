/**
 * verify_data2_sector_features.mjs · DATA-2 板块定义、历史成员与特征计算验收脚本
 * 
 * 职责与修复：
 * 1. 验证板块ID、分页总数与不可变成员快照归档 (DATA-2-01)；
 * 2. 修复 R06: 严格前向起点为 2026-11-09，反证历史回填阻断 (查询 11-06 必须返回 unknown)；
 * 3. 修复 R04: 真实上涨数从快照实际生成；明确 0.025 与 250亿为纯算术测试夹具，严禁据此整批放行；
 * 4. 边界验收：分母防缩小硬反证 (42维持)、分页截断拒绝及未知报价上下界；
 * 5. 产出机读报告与批次裁定书 (明确整批仍待历史逐日数据输入)。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { querySectorMembersAtDate, fetchEastmoneySectorMembers } from './fetch_data2_sector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA2_DIR = path.join(__dirname, 'output_data2');
const SNAPSHOTS_DIR = path.join(DATA2_DIR, 'membership_snapshots');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

// 纯逻辑特征计算：上涨扩散率（带固定分母与上下界保护）
export function computeAdvanceDiffusionRatio(input) {
  const { declaredTotal, members, advanceThreshold = 0 } = input;
  if (!declaredTotal || declaredTotal <= 0) {
    return { value: null, reason: 'invalid_declared_total' };
  }
  if (!Array.isArray(members) || members.length !== declaredTotal) {
    return {
      value: null,
      reason: 'page_incomplete_or_truncated',
      declaredTotal,
      receivedCount: members ? members.length : 0,
    };
  }

  let advanceCount = 0;
  let declineCount = 0;
  let flatCount = 0;
  let unquotedCount = 0;

  for (const m of members) {
    const changePct = m[3];
    if (changePct === null || changePct === undefined) {
      unquotedCount++;
    } else if (changePct > advanceThreshold) {
      advanceCount++;
    } else if (changePct < -advanceThreshold) {
      declineCount++;
    } else {
      flatCount++;
    }
  }

  // 严格固定分母：严禁因为未报价或停牌而缩小分母！
  const fixedDenominator = declaredTotal;
  const ratio = advanceCount / fixedDenominator;
  const lowerBound = advanceCount / fixedDenominator;
  const upperBound = (advanceCount + unquotedCount) / fixedDenominator;

  return {
    value: ratio,
    lowerBound,
    upperBound,
    isAmbiguous: unquotedCount > 0 && Math.abs(upperBound - lowerBound) > 0.05,
    advanceCount,
    declineCount,
    flatCount,
    unquotedCount,
    fixedDenominator,
    reason: null,
  };
}

// 纯逻辑特征计算：板块 3 日超额收益 (纯算术)
export function computeSectorExcessReturn(sectorReturn3d, benchmarkReturn3d) {
  if (sectorReturn3d === null || sectorReturn3d === undefined) {
    return { value: null, reason: 'sector_return_missing' };
  }
  if (benchmarkReturn3d === null || benchmarkReturn3d === undefined) {
    return { value: null, reason: 'benchmark_return_missing' };
  }
  return { value: sectorReturn3d - benchmarkReturn3d, reason: null };
}

// 纯逻辑特征计算：板块成交额倍率 (纯算术)
export function computeSectorTurnoverRatio(currentAmount, median20dAmount) {
  if (!currentAmount || currentAmount <= 0) {
    return { value: null, reason: 'invalid_current_amount' };
  }
  if (!median20dAmount || median20dAmount <= 0) {
    return { value: null, reason: 'invalid_median_amount' };
  }
  return { value: currentAmount / median20dAmount, reason: null };
}

// 真实板块指标聚合器 (修复 R04: 需全成分股42只全集、基准与此前20日真实序列，数据不全时安全阻断)
export function computeRealSectorMetrics(constituentsDailyMap, asOfDate, benchmarkBar, options = {}) {
  const expectedCount = options.expectedCount || 42;

  if (!constituentsDailyMap || typeof constituentsDailyMap !== 'object' || Object.keys(constituentsDailyMap).length === 0) {
    return {
      status: 'blocked',
      reason: 'sector_daily_series_missing (成分股映射为空，尚未拉取板块成分股完整历史逐日线)',
      sectorExcessReturn: null,
      sectorTurnoverRatio: null,
    };
  }

  const keys = Object.keys(constituentsDailyMap);
  if (keys.length !== expectedCount) {
    return {
      status: 'blocked',
      reason: `incomplete_constituents_coverage (成分股数量不匹配或覆盖不全: 传入 ${keys.length}/${expectedCount} 只，未达 42 只全集要求)`,
      sectorExcessReturn: null,
      sectorTurnoverRatio: null,
    };
  }

  if (!benchmarkBar || typeof benchmarkBar !== 'object' || Object.keys(benchmarkBar).length === 0 || (benchmarkBar.value === null && benchmarkBar.close === undefined && benchmarkBar.return3d === undefined)) {
    return {
      status: 'blocked',
      reason: 'benchmark_data_missing (缺少基准指数日线或基准超额参照，空基准对象拒绝)',
      sectorExcessReturn: null,
      sectorTurnoverRatio: null,
    };
  }

  // 逐股检查日线完整性与历史 20 日前缀
  for (const code of keys) {
    const bars = constituentsDailyMap[code];
    if (!Array.isArray(bars) || bars.length === 0) {
      return {
        status: 'blocked',
        reason: `missing_daily_series_for_stock (成分股 ${code} 缺少逐日K线序列)`,
        sectorExcessReturn: null,
        sectorTurnoverRatio: null,
      };
    }
    const asOfBar = bars.find(b => b.date === asOfDate);
    if (!asOfBar) {
      return {
        status: 'blocked',
        reason: `as_of_date_bar_missing (成分股 ${code} 缺少评估日 ${asOfDate} 日线)`,
        sectorExcessReturn: null,
        sectorTurnoverRatio: null,
      };
    }
    const priorBars = bars.filter(b => b.date < asOfDate && b.tradestatus === '1');
    if (priorBars.length < 20) {
      return {
        status: 'blocked',
        reason: `insufficient_history_bars (成分股 ${code} 此前有效交易日仅有 ${priorBars.length} 日，不足20日门槛)`,
        sectorExcessReturn: null,
        sectorTurnoverRatio: null,
      };
    }
  }

  // 修复 F04/R04: 本批若未实现真实板块指标计算，所有输入一律返回 blocked+not_implemented，严禁占位 ready
  return {
    status: 'blocked',
    reason: 'sector_metrics_not_implemented (真实板块指标计算算法在当前分批中尚未实现，仅完成成员快照与PIT定义，禁止占位ready)',
    sectorExcessReturn: null,
    sectorTurnoverRatio: null,
  };
}

async function runVerification(options = {}) {
  console.log('=== DATA-2 板块定义、历史成员与特征计算验收 (复核整改版) ===\n');
  const targetDir = options.outputDir || process.env.BACKTEST_OUTPUT_DIR || DATA2_DIR;
  const shouldWrite = options.write || process.argv.includes('--write') || (targetDir !== DATA2_DIR);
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

  // 1. DATA-2-01: 板块ID、分页总数与不可变快照归档
  const snapshot = readJson(path.join(DATA2_DIR, 'sector_membership_snapshot.json'));
  const immutableSnapshotPath = path.join(DATA2_DIR, 'membership_snapshots', 'BK1283_20261109.json');
  const meta = snapshot.meta;
  const members = snapshot.members;

  assertCheck('DATA-2-01', '板块代码与供应商识别明确 (BK1283 银行, eastmoney)',
    meta.boardCode === 'BK1283' && meta.provider === 'eastmoney' && meta.boardName === '银行',
    { boardCode: meta.boardCode }
  );

  assertCheck('DATA-2-01', '声明总数与实际接收数量完全对齐 (42/42，无截断漏页)',
    meta.declaredTotal === 42 && meta.receivedTotal === 42 && members.length === 42 && meta.isCountFull,
    { declaredTotal: meta.declaredTotal, receivedTotal: meta.receivedTotal }
  );

  assertCheck('DATA-2-01', 'R06 修复: 板块成员落盘每日不可变快照 (BK1283_20261109.json，禁止单文件覆盖)',
    fs.existsSync(immutableSnapshotPath),
    { immutableSnapshotPath }
  );

  // 2. DATA-2-02: 历史 PIT 成员可得性核验与前向冻结 (修复 R06)
  const pitAudit = readJson(path.join(DATA2_DIR, 'historical_membership_audit.json'));

  assertCheck('DATA-2-02', '反证核准: 公开接口历史月份被忽略，禁止向过去回填历史成员',
    pitAudit.meta.historicalBackfillAllowed === false && pitAudit.mandatoryDecision.historicalMembershipReconstruction === 'BLOCKED_PROHIBITED',
    { pitAudit: pitAudit.mandatoryDecision }
  );

  assertCheck('DATA-2-02', 'R06 修复: 前向积累起点更正为真实快照日 (frozenForwardAccumulationStart=2026-11-09)',
    pitAudit.meta.frozenForwardAccumulationStart === '2026-11-09',
    { forwardStart: pitAudit.meta.frozenForwardAccumulationStart }
  );

  // R06 核心反证 1: 查询 2026-11-06 成员必须返回 unknown，绝对禁止回填
  const query1106 = querySectorMembersAtDate('BK1283', '2026-11-06');
  assertCheck('DATA-2-02', 'R06 历史回填阻断反证: 查询 2026-11-06 历史成员严格返回 unknown (绝不偷渡今日成员)',
    query1106.status === 'unknown' && query1106.members === null,
    { query1106 }
  );

  // R06 核心反证 2: PIT 时点可知性拦截反证 (在快照首见 knownAt 之前查询必须返回 unknown，杜绝时间偷渡)
  const pitQueryBlocked = querySectorMembersAtDate('BK1283', '2026-11-09', '2026-11-08T00:00:00Z');
  assertCheck('DATA-2-02', 'R06 PIT可知性反证: 在快照首见时间之前查询严格返回 unknown (point_in_time_unavailable)',
    pitQueryBlocked.status === 'unknown' && pitQueryBlocked.reason.includes('point_in_time_unavailable'),
    { pitQueryBlocked }
  );

  // R06 核心反证 3: 不可变存储幂等与异版本防覆盖反证 (修复 G07: 系统临时目录隔离，不污染 output_data2)
  const tmpTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-remediation-sector-'));
  try {
    const mockDiffData = members.map(m => ({ f12: m[0], f14: m[1], f2: m[2], f3: m[3], f6: m[4], f20: m[5] }));
    const mockFetchIdentical = async () => ({
      ok: true,
      json: async () => ({ data: { total: 42, diff: mockDiffData } }),
    });

    // 首次抓取落盘
    const initSave = await fetchEastmoneySectorMembers('BK1283', '20261109', mockFetchIdentical, tmpTestDir);
    // 第二次相同内容抓取：必须幂等，不覆盖
    const rep1 = await fetchEastmoneySectorMembers('BK1283', '20261109', mockFetchIdentical, tmpTestDir);
    assertCheck('DATA-2-02', 'R06 幂等重复采集反证: 相同内容再次采集幂等保留，哈希一致且不损坏快照',
      rep1.isIdempotentDuplicate === true && rep1.savedPath === initSave.savedPath,
      { rep1, initSave }
    );

    // 第三次异版本抓取：第一只股票代码或价格变动 (模拟成分股/行情发生变更)
    const revisionDiff = mockDiffData.map((m, i) => i === 0 ? { ...m, f2: 99.88, f14: '建设银行(修订)' } : m);
    const mockFetchRevision = async () => ({
      ok: true,
      json: async () => ({ data: { total: 42, diff: revisionDiff } }),
    });
    const rep2 = await fetchEastmoneySectorMembers('BK1283', '20261109', mockFetchRevision, tmpTestDir);
    assertCheck('DATA-2-02', 'R06 异版本防覆盖反证: 异版本采集生成新版本链(_v2)，原首见快照绝不被静默覆盖',
      rep2.savedPath.includes('_v2') && fs.existsSync(initSave.savedPath) && rep2.isIdempotentDuplicate === false,
      { savedPath: rep2.savedPath, isIdempotentDuplicate: rep2.isIdempotentDuplicate }
    );
  } finally {
    // 确保清理自身拥有的临时目录
    fs.rmSync(tmpTestDir, { recursive: true, force: true });
  }

  // 3. DATA-2-03: 特征计算与真实上涨扩散率 (修复 R04)
  const advanceCnt = meta.summary.advanceCount;
  const GOLDEN_DIFFUSION = advanceCnt / 42;
  const diffResult = computeAdvanceDiffusionRatio({
    declaredTotal: meta.declaredTotal,
    members: members,
  });

  assertCheck('DATA-2-03', `R04 真实扩散率: 按快照真实上涨家数对拍 (${advanceCnt}/42 = ${(GOLDEN_DIFFUSION * 100).toFixed(2)}%)`,
    diffResult.value !== null && Math.abs(diffResult.value - GOLDEN_DIFFUSION) < 1e-6 && diffResult.fixedDenominator === 42,
    { calculated: diffResult.value, golden: GOLDEN_DIFFUSION, advanceCount: advanceCnt }
  );

  // R04 核心修复与反例集合: 严禁非空对象直接 ready，逐级严格阻断
  // 反例 A: 空对象
  const r04EmptyCheck = computeRealSectorMetrics({}, '2026-11-09', null);
  assertCheck('DATA-2-03', 'R04 依赖阻断反证A: 空对象严格返回 blocked (sector_daily_series_missing)',
    r04EmptyCheck.status === 'blocked' && r04EmptyCheck.reason.includes('sector_daily_series_missing'),
    { r04EmptyCheck }
  );

  // 反例 B: 单股非空空数组 (原复现反例)
  const r04SingleStockCheck = computeRealSectorMetrics({ '601398': [] }, '2026-11-09', null);
  assertCheck('DATA-2-03', 'R04 依赖阻断反证B: 仅单股空数组严格返回 blocked (incomplete_constituents_coverage)',
    r04SingleStockCheck.status === 'blocked' && r04SingleStockCheck.reason.includes('incomplete_constituents_coverage'),
    { r04SingleStockCheck }
  );

  // 反例 C: 41只股票 (缺1只未达42全集)
  const map41 = {};
  members.slice(0, 41).forEach(m => { map41[m[0]] = [{ date: '2026-11-09', close: m[2], tradestatus: '1' }]; });
  const r04Count41Check = computeRealSectorMetrics(map41, '2026-11-09', { close: 4000 });
  assertCheck('DATA-2-03', 'R04 依赖阻断反证C: 41/42只成分股覆盖不全严格返回 blocked',
    r04Count41Check.status === 'blocked' && r04Count41Check.reason.includes('41/42'),
    { r04Count41Check }
  );

  // 反例 D: 42只成分股但缺少基准
  const map42 = {};
  members.forEach(m => { map42[m[0]] = [{ date: '2026-11-09', close: m[2], tradestatus: '1' }]; });
  const r04MissingBmCheck = computeRealSectorMetrics(map42, '2026-11-09', null);
  assertCheck('DATA-2-03', 'R04 依赖阻断反证D: 缺少基准数据严格返回 blocked (benchmark_data_missing)',
    r04MissingBmCheck.status === 'blocked' && r04MissingBmCheck.reason.includes('benchmark_data_missing'),
    { r04MissingBmCheck }
  );

  // 反例 E: 42只成分股与基准齐全但历史不足20日
  const map42Short = {};
  members.forEach(m => {
    // 构造仅 5 日历史
    map42Short[m[0]] = Array.from({ length: 5 }, (_, i) => ({
      date: `2026-11-0${i + 1}`,
      close: m[2],
      amount: '100000000',
      tradestatus: '1',
    }));
  });
  const r04HistoryShortCheck = computeRealSectorMetrics(map42Short, '2026-11-05', { close: 4000 });
  assertCheck('DATA-2-03', 'R04 依赖阻断反证E: 成分股此前历史不足20日严格返回 blocked (insufficient_history_bars)',
    r04HistoryShortCheck.status === 'blocked' && r04HistoryShortCheck.reason.includes('insufficient_history_bars'),
    { r04HistoryShortCheck }
  );

  // 4. DATA-2-03 严格边界反证测试
  // 负例 1: 分页截断/漏页保护
  const truncatedMembers = members.slice(0, 38);
  const truncatedResult = computeAdvanceDiffusionRatio({ declaredTotal: 42, members: truncatedMembers });
  assertCheck('DATA-2-03', '边界反证: 分页截断时拒绝计算扩散率 (返回 null + page_incomplete_or_truncated)',
    truncatedResult.value === null && truncatedResult.reason === 'page_incomplete_or_truncated',
    truncatedResult
  );

  // 负例 2: 停牌防缩小分母反证 (42固定)
  const haltedMembers = members.map((m, idx) => {
    const copy = [...m];
    if (idx >= 38) copy[3] = null; // 4 只停牌
    if (idx < 21) copy[3] = 1.5;   // 21 只上涨
    else if (idx < 38) copy[3] = -1.0;
    return copy;
  });
  const haltedDiffResult = computeAdvanceDiffusionRatio({ declaredTotal: 42, members: haltedMembers });
  assertCheck('DATA-2-03', '边界反证: 停牌股票存在时分母严格维持 42，严禁缩小分母导致假扩散',
    haltedDiffResult.value === (21 / 42) && haltedDiffResult.fixedDenominator === 42 && haltedDiffResult.value !== (21 / 38),
    { value: haltedDiffResult.value, expected: 21 / 42, illegalDistorted: 21 / 38 }
  );

  assertCheck('DATA-2-03', '边界反证: 未知报价时给出明确上下界区间 [下界=0.50, 上界=0.5952]',
    haltedDiffResult.lowerBound === 21 / 42 && Math.abs(haltedDiffResult.upperBound - (25 / 42)) < 1e-6,
    { lowerBound: haltedDiffResult.lowerBound, upperBound: haltedDiffResult.upperBound }
  );

  // 产出裁定书 (明确整批仍有缺口，仅基础测试单元通过)
  const gateDecision = {
    meta: {
      decidedAt: '2026-11-09',
      scope: 'DATA-2 板块定义、历史成员与特征计算验收 (复核整改版)',
      decision: 'DATA-2_PARTIAL_UNIT_PASSED',
      acceptancePass: results.summary.failedChecks === 0,
      totalChecks: results.summary.totalChecks,
      passedChecks: results.summary.passedChecks,
      failedChecks: results.summary.failedChecks,
    },
    findings: {
      R06_FIXED: '不可变快照目录建立，前向起点更正为2026-11-09，历史查询11-06严格返回unknown',
      R04_CLARIFIED: '扩散率依据真实快照统计，假定输入明确为算术测试夹具，真实指标引擎因缺成分股逐日线维持blocked',
    },
    nextScopeAllowed: {
      membership_snapshot_ready: true,
      sector_full_batch_release: false, // 严格不整批放行！
    }
  };

  const gatePath = path.join(targetDir, 'data2_gate_decision.json');
  if (shouldWrite) {
    writeJson(gatePath, gateDecision);
    console.log(`\nDATA-2 整改裁定已落盘: ${gatePath}`);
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
