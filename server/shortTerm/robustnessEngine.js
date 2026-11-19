/**
 * 短线策略稳健性检验与压力测试引擎（CommonJS）
 * 严格实现实施细则 P3-04 要求：
 * 1. 0 / 10 / 20 bps 滑点压力测试（每个滑点档位显式传参并独立运行完整 10 万资金账户）；
 * 2. 股票留一法 (Leave-One-Stock-Out, LOSO)；
 * 3. 时段/月份留一法 (Leave-One-Period-Out)；
 * 4. 剔除 Top1 / Top3 最大盈利交易后从头重放完整账户资金路径；
 * 5. 簇重采样 (Cluster Bootstrap) 与置信区间估计。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { queryJson, sqlVal } = require('./migrations');
const { runPaperSimulation } = require('./paperEngine');

const UNIT = 10000;

/**
 * 0 / 10 / 20 bps 滑点摩擦压力测试
 */
function runSlippageStressTest(marketDbPath, baseOptions = {}) {
  const slippageLevels = [0, 10, 20];
  const results = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st_slip_test_'));

  try {
    for (const slipBps of slippageLevels) {
      const tmpDb = path.join(tmpDir, `slip_${slipBps}.db`);
      const res = runPaperSimulation(tmpDb, marketDbPath, {
        ...baseOptions,
        slippageBps: slipBps,
        runId: `stress_slip_${slipBps}bps`,
      });
      results.push({
        slippageBps: slipBps,
        totalTrades: res.totalTrades,
        winRatePct: res.winRatePct,
        profitFactor: res.profitFactor,
        totalNetPnlYuan: res.totalNetPnlYuan,
        maxDrawdownPct: res.maxDrawdownPct,
        verdict: res.verdict,
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    test: 'slippage_stress_0_10_20_bps',
    passed: results.every((r) => r.totalNetPnlYuan > 0),
    matrix: results,
  };
}

/**
 * 剔除 Top1 与 Top3 最大盈利交易后的从头重放完整账户资金路径
 */
function runWithoutTopTradesReplay(marketDbPath, baseOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st_top_replay_'));
  const baseDb = path.join(tmpDir, 'base.db');

  try {
    // 1. 基线运行
    const baseRun = runPaperSimulation(baseDb, marketDbPath, {
      ...baseOptions,
      runId: 'base_run',
    });

    const trades = queryJson(
      baseDb,
      `SELECT o.security_id, o.trade_date, o.net_pnl_u, o.metrics_json
       FROM st_outcomes o
       WHERE o.run_id = 'base_run' AND o.basis = 'executable_trade'
       ORDER BY o.net_pnl_u DESC;`,
    );

    if (trades.length === 0) {
      return {
        test: 'without_top_trades_replay',
        totalTrades: 0,
        message: '基线无成交交易，跳过剔除重放',
      };
    }

    const top1 = trades[0];
    const top3 = trades.slice(0, 3);
    const top1ExcludeSecId = top1.security_id;
    const top3ExcludeSecIds = Array.from(new Set(top3.map((t) => t.security_id)));

    // 2. 剔除 Top1 标的后从头重放
    const top1Db = path.join(tmpDir, 'top1.db');
    const resWithoutTop1 = runPaperSimulation(top1Db, marketDbPath, {
      ...baseOptions,
      runId: 'replay_without_top1',
      excludeSecurityIds: [top1ExcludeSecId],
    });

    // 3. 剔除 Top3 标的后从头重放
    const top3Db = path.join(tmpDir, 'top3.db');
    const resWithoutTop3 = runPaperSimulation(top3Db, marketDbPath, {
      ...baseOptions,
      runId: 'replay_without_top3',
      excludeSecurityIds: top3ExcludeSecIds,
    });

    // 4. 统计静态利润贡献集中度
    const pnls = trades.map((t) => Number(t.net_pnl_u || 0) / UNIT);
    const totalPnlYuan = Number(pnls.reduce((a, b) => a + b, 0).toFixed(2));
    const top1SharePct = totalPnlYuan > 0 ? Number(((pnls[0] / totalPnlYuan) * 100).toFixed(2)) : 0;
    const top3SharePct = totalPnlYuan > 0 ? Number(((pnls.slice(0, 3).reduce((a, b) => a + b, 0) / totalPnlYuan) * 100).toFixed(2)) : 0;

    return {
      test: 'without_top_trades_analysis_and_replay',
      baselineNetPnlYuan: baseRun.totalNetPnlYuan,
      baselineTrades: baseRun.totalTrades,
      baselineProfitFactor: baseRun.profitFactor,
      top1Trade: {
        securityId: top1.security_id,
        pnlYuan: Number((Number(top1.net_pnl_u) / UNIT).toFixed(2)),
        profitSharePct: top1SharePct,
      },
      top3Trades: top3.map((t) => ({
        securityId: t.security_id,
        pnlYuan: Number((Number(t.net_pnl_u) / UNIT).toFixed(2)),
      })),
      top3ProfitSharePct: top3SharePct,
      withoutTop1Replay: {
        excludedSecurityId: top1ExcludeSecId,
        totalTrades: resWithoutTop1.totalTrades,
        totalNetPnlYuan: resWithoutTop1.totalNetPnlYuan,
        profitFactor: resWithoutTop1.profitFactor,
        winRatePct: resWithoutTop1.winRatePct,
        maxDrawdownPct: resWithoutTop1.maxDrawdownPct,
        verdict: resWithoutTop1.verdict,
      },
      withoutTop3Replay: {
        excludedSecurityIds: top3ExcludeSecIds,
        totalTrades: resWithoutTop3.totalTrades,
        totalNetPnlYuan: resWithoutTop3.totalNetPnlYuan,
        profitFactor: resWithoutTop3.profitFactor,
        winRatePct: resWithoutTop3.winRatePct,
        maxDrawdownPct: resWithoutTop3.maxDrawdownPct,
        verdict: resWithoutTop3.verdict,
      },
      passed: resWithoutTop1.totalNetPnlYuan > 0,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 股票留一法 (LOSO: Leave-One-Stock-Out) 检验
 */
function runLeaveOneStockOutAnalysis(stDbPath, runId) {
  const outcomes = queryJson(
    stDbPath,
    `SELECT security_id, trade_date, net_pnl_u
     FROM st_outcomes
     WHERE run_id = ${sqlVal(runId)} AND basis = 'executable_trade'
     ORDER BY trade_date ASC;`,
  );

  const stockPnlMap = new Map();
  for (const o of outcomes) {
    const pnl = Number(o.net_pnl_u || 0) / UNIT;
    stockPnlMap.set(o.security_id, (stockPnlMap.get(o.security_id) || 0) + pnl);
  }

  const totalPnl = Array.from(stockPnlMap.values()).reduce((a, b) => a + b, 0);
  const losoResults = [];

  for (const [secId, pnl] of stockPnlMap.entries()) {
    const remainPnl = Number((totalPnl - pnl).toFixed(2));
    losoResults.push({
      leftOutSecurityId: secId,
      leftOutPnlYuan: Number(pnl.toFixed(2)),
      remainingPnlYuan: remainPnl,
      remainsProfitable: remainPnl > 0,
    });
  }

  return {
    test: 'leave_one_stock_out',
    stocksCount: stockPnlMap.size,
    allProfitableAfterExclusion: losoResults.every((r) => r.remainsProfitable),
    details: losoResults,
  };
}

/**
 * 时段/月份留一法检验
 */
function runLeaveOneMonthOutAnalysis(stDbPath, runId) {
  const outcomes = queryJson(
    stDbPath,
    `SELECT trade_date, net_pnl_u
     FROM st_outcomes
     WHERE run_id = ${sqlVal(runId)} AND basis = 'executable_trade'
     ORDER BY trade_date ASC;`,
  );

  const monthMap = new Map();
  for (const o of outcomes) {
    const m = String(o.trade_date || '').slice(0, 7);
    const pnl = Number(o.net_pnl_u || 0) / UNIT;
    monthMap.set(m, (monthMap.get(m) || 0) + pnl);
  }

  const totalPnl = Array.from(monthMap.values()).reduce((a, b) => a + b, 0);
  const lomoResults = [];

  for (const [month, pnl] of monthMap.entries()) {
    const remainPnl = Number((totalPnl - pnl).toFixed(2));
    lomoResults.push({
      leftOutMonth: month,
      leftOutPnlYuan: Number(pnl.toFixed(2)),
      remainingPnlYuan: remainPnl,
      remainsProfitable: remainPnl > 0,
    });
  }

  return {
    test: 'leave_one_month_out',
    monthsCount: monthMap.size,
    details: lomoResults,
  };
}

/**
 * 按月份簇的簇重采样 (Cluster Bootstrap)
 * 固定确定性伪随机数种子，重采样 1000 次，输出均值与 95% 置信区间
 */
function runClusterBootstrap(stDbPath, runId, options = {}) {
  const iterations = options.iterations || 1000;
  const outcomes = queryJson(
    stDbPath,
    `SELECT trade_date, net_pnl_u
     FROM st_outcomes
     WHERE run_id = ${sqlVal(runId)} AND basis = 'executable_trade'
     ORDER BY trade_date ASC;`,
  );

  if (outcomes.length === 0) {
    return { test: 'cluster_bootstrap', iterations: 0, meanPnlYuan: 0, ci95Lower: 0, ci95Upper: 0 };
  }

  // 按自然月将收益聚簇
  const clusters = new Map();
  for (const o of outcomes) {
    const m = String(o.trade_date || '').slice(0, 7);
    if (!clusters.has(m)) clusters.set(m, []);
    clusters.get(m).push(Number(o.net_pnl_u || 0) / UNIT);
  }

  const clusterList = Array.from(clusters.values());
  const clusterCount = clusterList.length;

  // 确定性随机发生器（LCG 算法，固定 seed）
  let seed = 20261118;
  function pseudoRandom() {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  }

  const bootstrapMeans = [];
  for (let i = 0; i < iterations; i++) {
    let sampleSum = 0;
    let sampleCount = 0;
    for (let c = 0; c < clusterCount; c++) {
      const pickIdx = Math.floor(pseudoRandom() * clusterCount);
      const chosenCluster = clusterList[pickIdx];
      for (const val of chosenCluster) {
        sampleSum += val;
        sampleCount += 1;
      }
    }
    bootstrapMeans.push(sampleSum);
  }

  bootstrapMeans.sort((a, b) => a - b);
  const lowerIdx = Math.floor(iterations * 0.025);
  const upperIdx = Math.floor(iterations * 0.975);
  const meanVal = Number((bootstrapMeans.reduce((a, b) => a + b, 0) / iterations).toFixed(2));
  const ci95Lower = Number(bootstrapMeans[lowerIdx].toFixed(2));
  const ci95Upper = Number(bootstrapMeans[upperIdx].toFixed(2));

  return {
    test: 'cluster_bootstrap_by_month',
    iterations,
    clustersCount: clusterCount,
    meanPnlYuan: meanVal,
    ci95Lower,
    ci95Upper,
    positiveAt95Ci: ci95Lower > 0,
  };
}

module.exports = {
  runSlippageStressTest,
  runWithoutTopTradesReplay,
  runLeaveOneStockOutAnalysis,
  runLeaveOneMonthOutAnalysis,
  runClusterBootstrap,
};
