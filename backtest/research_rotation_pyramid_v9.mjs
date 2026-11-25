/**
 * research_rotation_pyramid_v9.mjs · A股轮动 v9 顺势浮盈分批与风控改进实验编排入口
 *
 * 职责划分（模块化保持入口精简 <= 300 行）：
 * - 撮合与等暴露审计：scripts/rotation_research/pyramidEngineV9.mjs
 * - 冻结校验与不可变批次原子发布：scripts/rotation_research/v9FrozenAndRelease.mjs
 * - 动态验收门禁与全动态报告生成：scripts/rotation_research/v9AcceptanceAndReport.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEtfBars, buildOpportunities } from '../scripts/run_rotation_research_p4.mjs';
import { attachObservationFactorsToOpps } from '../scripts/rotation_research/p3TradableFactorEval.mjs';
import { simulatePyramidV9Core, auditV9EqualExposure, OOS_SPLIT_DATE } from '../scripts/rotation_research/pyramidEngineV9.mjs';
import {
  collectImmutableEntries,
  verifyExistingFrozenManifest,
  atomicPublishReleaseBundle,
  resolveCurrentReleaseDir,
} from '../scripts/rotation_research/v9FrozenAndRelease.mjs';
import {
  evaluateLeaveOneOut,
  evaluateLeaveOneOutReplay,
  evaluateV9AcceptanceChecks,
  buildV9ReportMarkdown,
} from '../scripts/rotation_research/v9AcceptanceAndReport.mjs';

export { resolveCurrentReleaseDir };

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_V8_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_20261119_v8');
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'exp_v9_pyramid_redesign');

function readCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.replace(/^"|"$/g, '').trim());
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i]; });
    return obj;
  });
}

function buildBarLookup(stockMap) {
  const lookup = new Map();
  for (const [code, stock] of stockMap.entries()) {
    const byDate = new Map();
    for (const b of stock.bars) byDate.set(b.date, b);
    lookup.set(code, byDate);
  }
  return lookup;
}

function writeCsv(filePath, headers, rows) {
  const content = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');
}

/** 运行 v9 全套对比实验、动态验收与不可变批次原子发布 */
export function runPyramidV9Experiment(options = {}) {
  const {
    injectAuditFailure = false,
    injectLookaheadFailure = false,
    injectExpiryFailure = false,
    isAdoptedInProduction = false,
    liveTradingAuthorized = false,
    assertOnFail = true,
    allowRebaseline = false,
    outDir = DEFAULT_OUT_DIR,
    v8Dir = DEFAULT_V8_DIR,
  } = options;

  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  const runId = `v9_${new Date().toISOString().replace(/[:.]/g, '-')}_${crypto.randomBytes(3).toString('hex')}`;

  // 0. 计算前强核验必需输入与 ETF 股票池全集（首次运行与重基线亦强制阻断空目录/缺标的/仅表头）
  const preImmutable = collectImmutableEntries(ROOT_DIR, v8Dir);
  const preFrozenCheck = verifyExistingFrozenManifest(outDir, preImmutable, ROOT_DIR, { allowRebaseline, v8Dir });

  if (!preFrozenCheck.ok) {
    const detail = preFrozenCheck.mismatches.join('; ');
    if (assertOnFail) {
      throw new Error(`[v9 冻结输入阻断] 既有冻结清单与当前输入/依赖代码不匹配，拒绝沿用原实验身份: ${detail}`);
    }
    return {
      meta: {
        runId,
        generatedAt: new Date().toISOString(),
        sourceRunId: path.basename(v8Dir),
        oosSplitDate: OOS_SPLIT_DATE,
        isAdoptedInProduction: Boolean(isAdoptedInProduction),
        liveTradingAuthorized: Boolean(liveTradingAuthorized),
        protectedDataZeroMutation: false,
        hasFailedCheck: true,
      },
      hasFailedCheck: true,
      frozenInputVerification: preFrozenCheck,
      matrix: [],
    };
  }

  // 所有产物先写入独立暂存目录，验收全部通过后移入 releases/<runId> 并原子切换 current 指针
  const stagingDir = path.join(outDir, `.staging_${runId}`);
  const stagingChecksDir = path.join(stagingDir, 'checks');
  fs.mkdirSync(stagingChecksDir, { recursive: true });

  const b300 = JSON.parse(fs.readFileSync(path.join(v8Dir, 'prices', 'benchmarks', '000300_long.json'), 'utf8'));
  const calendar = b300
    .map((b) => `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`)
    .filter((d) => d >= '2023-11-20' && d <= '2026-11-19');

  const stockMap = loadEtfBars(path.join(v8Dir, 'prices', 'etfs'));
  const barLookup = buildBarLookup(stockMap);
  const mktTurnoverRows = readCsv(path.join(v8Dir, 'prices', 'market_turnover.csv'));
  const weeklyRows = readCsv(path.join(v8Dir, 'weekly_rotation.csv'));

  const opps = buildOpportunities(stockMap, stagingDir);
  const tmpOppCsv = path.join(stagingDir, 'opportunities.csv');
  if (fs.existsSync(tmpOppCsv)) fs.unlinkSync(tmpOppCsv);

  const enrichedOpps = attachObservationFactorsToOpps(opps, mktTurnoverRows, weeklyRows, stockMap, calendar);
  const passesF4 = (o) => (
    o.obsRank20d != null && o.obsRank20d <= 8 &&
    o.obsCrowding250d != null && o.obsCrowding250d <= 0.8 &&
    o.obsMarketRegime != null && o.obsMarketRegime !== 'SHRINKAGE'
  );

  const syncHoldDays = injectExpiryFailure ? 6 : 5;
  const baseConfigs = [
    { id: 'EXP1_BASE_ONCE', label: '1. 一次性建仓基线 (BASE_ONCE)', filter: () => true, mode: 'BASE_ONCE', useTrailingStop: false },
    { id: 'EXP2_PULLBACK_V8_SYNC', label: '2. v8旧版回踩主实验 (同步退出)', filter: () => true, mode: 'PULLBACK', useTrailingStop: false, independentT5: false, holdExpiryDays: syncHoldDays },
    { id: 'EXP3_PULLBACK_V8_IND', label: '3. v8旧版回踩敏感性 (独立持满5日)', filter: () => true, mode: 'PULLBACK', useTrailingStop: false, independentT5: true },
    { id: 'EXP4_PROFIT_RIDE_SYNC', label: '4. v9顺势浮盈主实验 (前日确认保本)', filter: () => true, mode: 'PROFIT_RIDE', profitThreshold: 0.015, useTrailingStop: true, independentT5: false, holdExpiryDays: syncHoldDays },
    { id: 'EXP5_PROFIT_RIDE_IND', label: '5. v9顺势浮盈敏感性 (独立持满5日)', filter: () => true, mode: 'PROFIT_RIDE', profitThreshold: 0.015, useTrailingStop: true, independentT5: true },
    { id: 'EXP6_F4_BASE_ONCE', label: '6. F4因子过滤 + 一次性建仓', filter: passesF4, mode: 'BASE_ONCE', useTrailingStop: false },
    { id: 'EXP7_F4_PULLBACK_SYNC', label: '7. F4因子过滤 + 回踩主实验', filter: passesF4, mode: 'PULLBACK', useTrailingStop: false, independentT5: false, holdExpiryDays: syncHoldDays },
    { id: 'EXP8_F4_PROFIT_TRAILING', label: '8. F4因子 + 顺势加仓 + 移动保本止损', filter: passesF4, mode: 'PROFIT_RIDE', profitThreshold: 0.015, useTrailingStop: true, independentT5: false, holdExpiryDays: syncHoldDays },
  ];

  const tiers = ['TIER_300K', 'TIER_30K', 'TIER_30K_EXEMPT5'];
  const matrix = [];
  const detailedSimResults = new Map();
  const equalExposureAudits = {};

  const pushMatrixRow = (cfg, tierId, res, oppsForCfg, simConfig, extra = {}) => {
    const loo1 = evaluateLeaveOneOut(res.closedOrders, res.mainlineBudget, res.initialCapital, 1);
    const loo3 = evaluateLeaveOneOut(res.closedOrders, res.mainlineBudget, res.initialCapital, 3);
    const loo3Replay = evaluateLeaveOneOutReplay({
      closedOrders: res.closedOrders, oppsForCfg, barLookup, calendar, tierId, config: simConfig, dropTopN: 3,
    });
    const degradeReasons = [];
    if (res.oosOrdersCount < 10) degradeReasons.push('OOS_SMALL_SAMPLE');
    if (res.oosOrdersCount > 0 && res.oosStrategyReturnPct < 0) degradeReasons.push('OOS_NEGATIVE_RETURN');
    if (res.totalPnlYuan > 0 && (loo3.pnlYuan < 0 || loo3Replay.pnlYuan < 0)) degradeReasons.push('HIGH_CONCENTRATION_RISK');
    if (extra.equalExposureAudit && !extra.equalExposureAudit.matched) degradeReasons.push('EQUAL_EXPOSURE_MISMATCH');

    matrix.push({
      expId: cfg.id, expLabel: cfg.label, tierId,
      totalOrders: res.totalOrders, isOrdersCount: res.isOrdersCount, oosOrdersCount: res.oosOrdersCount,
      winRatePct: res.winRatePct, profitFactor: res.profitFactor, maxDrawdownPct: res.maxDrawdownPct,
      totalPnlYuan: res.totalPnlYuan, realizedPnlYuan: res.realizedPnlYuan, unrealizedPnlYuan: res.unrealizedPnlYuan,
      totalStrategyReturnPct: res.totalStrategyReturnPct, totalAccountReturnPct: res.totalAccountReturnPct,
      isStrategyReturnPct: res.isStrategyReturnPct, isAccountReturnPct: res.isAccountReturnPct,
      oosStrategyReturnPct: res.oosStrategyReturnPct, oosAccountReturnPct: res.oosAccountReturnPct,
      capitalDays: res.capitalDays,
      dropTop1Pnl: loo1.pnlYuan, dropTop3Pnl: loo3.pnlYuan,
      dropTop1StrategyReturnPct: loo1.strategyReturnPct, dropTop3StrategyReturnPct: loo3.strategyReturnPct,
      dropTop3WinRatePct: loo3.winRatePct, dropTop3ProfitFactor: loo3.profitFactor,
      loo3StaticOrdersCount: loo3.remainingOrdersCount,
      dropTop3ReplayPnl: loo3Replay.pnlYuan, dropTop3ReplayStrategyReturnPct: loo3Replay.strategyReturnPct,
      dropTop3ReplayMaxDrawdownPct: loo3Replay.maxDrawdownPct, loo3Replay,
      isDegraded: degradeReasons.length > 0, degradeReasons,
      minCommLossYuan: res.minCommLossYuan, openPositionsCount: res.openPositionsCount,
      isExPostReferenceOnly: Boolean(extra.isExPostReferenceOnly),
      executableStrategy: extra.executableStrategy !== undefined ? extra.executableStrategy : true,
      ...(extra.equalExposureAudit ? { equalExposureAudit: extra.equalExposureAudit } : {}),
    });
  };

  // 1. 运行 EXP1..EXP8
  for (const cfg of baseConfigs) {
    const oppsForCfg = enrichedOpps.map((o) => {
      if (o.rejectReason) return { ...o };
      if (!o.hasTradableCarrier || !cfg.filter(o)) return { ...o, rejectReason: 'FILTERED_OUT' };
      return { ...o };
    });
    for (const tierId of tiers) {
      const res = simulatePyramidV9Core({ opps: oppsForCfg, barLookup, calendar, tierId, config: cfg });
      detailedSimResults.set(`${cfg.id}_${tierId}`, res);
      pushMatrixRow(cfg, tierId, res, oppsForCfg, cfg);
    }
  }

  // 2. 分资金档独立构建 EXP9 等暴露参照（事后信息参照，非可执行策略）
  const exp9Cfg = {
    id: 'EXP9_F4_EQUAL_EXPOSURE',
    label: '9. F4因子 + 严格等暴露参照 (分档事后参照，非可执行策略)',
    filter: passesF4,
    mode: 'EQUAL_EXPOSURE',
    useTrailingStop: true,
  };
  const f4OppsForEq = enrichedOpps.map((o) => {
    if (o.rejectReason) return { ...o };
    if (!o.hasTradableCarrier || !passesF4(o)) return { ...o, rejectReason: 'FILTERED_OUT' };
    return { ...o };
  });

  for (const tierId of tiers) {
    const refSim = detailedSimResults.get(`EXP8_F4_PROFIT_TRAILING_${tierId}`);
    // 按机会级时间加权资金占用（总金额×天数 / 机会持仓天数）构造严格等暴露首日预算
    const byOpp = new Map();
    for (const o of refSim.closedOrders) {
      const cur = byOpp.get(o.oppId) || { capDays: 0, maxHeld: 0 };
      cur.capDays += o.investedCapital * o.heldDays;
      cur.maxHeld = Math.max(cur.maxHeld, o.heldDays);
      byOpp.set(o.oppId, cur);
    }
    const tierExposureMap = new Map();
    for (const [oppId, stat] of byOpp.entries()) {
      if (stat.maxHeld > 0) {
        tierExposureMap.set(oppId, Number((stat.capDays / stat.maxHeld).toFixed(2)));
      }
    }
    const eqSimConfig = { ...exp9Cfg, equalExposureMap: tierExposureMap };
    const eqRes = simulatePyramidV9Core({
      opps: f4OppsForEq, barLookup, calendar, tierId,
      config: eqSimConfig,
    });
    detailedSimResults.set(`${exp9Cfg.id}_${tierId}`, eqRes);
    const eqAudit = auditV9EqualExposure(refSim, eqRes);
    equalExposureAudits[tierId] = eqAudit;
    pushMatrixRow(exp9Cfg, tierId, eqRes, f4OppsForEq, eqSimConfig, {
      isExPostReferenceOnly: true, executableStrategy: false, equalExposureAudit: eqAudit,
    });
  }

  // 3. 将订单与净值写入暂存目录
  const orderHeaders = [
    'order_id', 'opp_id', 'code', 'tranche_id', 'entry_date', 'exit_date',
    'entry_price', 'exit_price', 'shares', 'gross_amount', 'commission',
    'net_amount', 'invested_capital', 'pnl_yuan', 'net_return', 'held_days',
    'exit_reason', 'mfe_pct', 'mae_pct',
  ];
  const formatOrderRows = (orders) => orders.map((o) => [
    o.orderId, o.oppId, o.code, o.trancheId, o.entryDate, o.exitDate,
    o.entryPrice, o.exitPrice, o.shares, o.grossAmount, o.commission,
    o.netAmount, o.investedCapital, o.pnlYuan, o.netReturn, o.heldDays,
    o.exitReason, o.mfePct, o.maePct,
  ]);

  const primarySim = detailedSimResults.get('EXP8_F4_PROFIT_TRAILING_TIER_300K');
  const v8Sim = detailedSimResults.get('EXP2_PULLBACK_V8_SYNC_TIER_300K');
  const baseSim = detailedSimResults.get('EXP1_BASE_ONCE_TIER_300K');
  const primaryRows = formatOrderRows(primarySim.closedOrders);
  writeCsv(path.join(stagingDir, 'orders.csv'), orderHeaders, primaryRows);
  writeCsv(path.join(stagingDir, 'orders_v9_profit_ride.csv'), orderHeaders, primaryRows);
  writeCsv(path.join(stagingDir, 'orders_v8_pullback_baseline.csv'), orderHeaders, formatOrderRows(v8Sim.closedOrders));
  writeCsv(path.join(stagingDir, 'orders_base_once.csv'), orderHeaders, formatOrderRows(baseSim.closedOrders));

  let peak = primarySim.initialCapital;
  const navHeaders = ['date', 'cash', 'market_value', 'equity', 'drawdown_pct'];
  const navRows = primarySim.navHistory.map((n) => {
    if (n.equity > peak) peak = n.equity;
    const dd = peak > 0 ? Number((((peak - n.equity) / peak) * 100).toFixed(2)) : 0;
    return [n.date, n.cash, n.marketValue, n.equity, dd];
  });
  writeCsv(path.join(stagingDir, 'nav.csv'), navHeaders, navRows);
  writeCsv(path.join(stagingDir, 'nav_v9_profit_ride.csv'), navHeaders, navRows);

  // 4. 计算后再次核对不可变输入与依赖代码，执行动态验收门槛评估
  const postImmutable = collectImmutableEntries(ROOT_DIR, v8Dir);
  const postRunMutations = [];
  for (const pre of preImmutable) {
    const post = postImmutable.find((p) => p.file === pre.file);
    if (!post || !post.exists || post.sha256 !== pre.sha256) {
      postRunMutations.push(`运行期间文件变动: ${pre.file}`);
    }
  }

  const { protectedAudit, orderReconcileDiffMax, acceptanceChecks, hasFailedCheck } = evaluateV9AcceptanceChecks({
    rootDir: ROOT_DIR, detailedSimResults, barLookup, calendar, matrix,
    primarySim, v8Sim, baseSim, preFrozenCheck, postRunMutations,
    injectAuditFailure, injectLookaheadFailure, isAdoptedInProduction, liveTradingAuthorized,
  });

  writeCsv(
    path.join(stagingChecksDir, 'acceptance.csv'),
    ['check_id', 'check_name', 'metric_expected', 'metric_actual', 'status', 'detail'],
    acceptanceChecks,
  );

  const outputJson = {
    meta: {
      runId,
      generatedAt: new Date().toISOString(),
      sourceRunId: path.basename(v8Dir),
      oosSplitDate: OOS_SPLIT_DATE,
      isAdoptedInProduction: Boolean(isAdoptedInProduction),
      liveTradingAuthorized: Boolean(liveTradingAuthorized),
      protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
      hasFailedCheck,
    },
    hasFailedCheck,
    equalExposureAudits,
    matrix,
  };
  fs.writeFileSync(path.join(stagingDir, 'pyramid_v9_compare.json'), JSON.stringify(outputJson, null, 2) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(stagingDir, 'report.md'),
    buildV9ReportMarkdown({
      v8Dir, runId, matrix, equalExposureAudits, orderReconcileDiffMax, isAdoptedInProduction, liveTradingAuthorized,
    }),
    'utf8',
  );

  // 5. 验收失败时隔离留存失败诊断包，严禁触碰当前有效发布批次
  if (hasFailedCheck || postRunMutations.length > 0) {
    const failedRunsRoot = path.join(outDir, 'failed_runs');
    fs.mkdirSync(failedRunsRoot, { recursive: true });
    const failedDiagnosticDir = path.join(failedRunsRoot, runId);
    fs.renameSync(stagingDir, failedDiagnosticDir);
    if (assertOnFail) {
      const failedDetails = acceptanceChecks.filter((c) => c[4] === 'FAIL').map((c) => `${c[0]}: ${c[1]} (${c[5]})`).join('; ');
      throw new Error(`[v9 验收门禁阻断] 存在未通过检查项: ${failedDetails} (失败诊断包已保留: ${failedDiagnosticDir})`);
    }
    return { ...outputJson, failedDiagnosticDir };
  }

  // 6. 验收全部通过：不可变批次目录 + 单次原子切换 current 指针
  const releaseInfo = atomicPublishReleaseBundle({ outDir, stagingDir, runId, postImmutable, rootDir: ROOT_DIR });
  return { ...outputJson, releaseDir: releaseInfo.releaseDir };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allowRebaseline = process.argv.includes('--rebaseline');
  const res = runPyramidV9Experiment({ allowRebaseline });
  console.log('[v9 顺势浮盈分批与风控改进实验完成]', {
    runId: res.meta.runId,
    rows: res.matrix.length,
    protectedDataZeroMutation: res.meta.protectedDataZeroMutation,
    outDir: DEFAULT_OUT_DIR,
  });
}
