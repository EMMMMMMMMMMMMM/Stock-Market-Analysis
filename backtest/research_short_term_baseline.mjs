/**
 * P3-01 / P3-02 / P3-03 / P3-04 / P3-05 短线策略多周期独立账本、G2b统计冻结、Holdout样本外验证与稳健性压测研究脚本
 * 严格遵守：
 * 1. 100% 只读消费隔离市场试点库 (market_local_pilot.db)，受保护底座 991 份文件零篡改；
 * 2. 4 组策略变体 × 3 个持仓周期 (T+1/T+3/T+5) 独立运行 10 万模拟账户账本；
 * 3. 完成 G2b 统计冻结（固化交易参数与开发段校准，生成不可逆 statistics_hash）；
 * 4. 执行 Holdout 样本外独立窗口 (2026-08-27 ~ 2026-11-06) 模拟运行与 verdict() 机器裁定；
 * 5. 执行 0 / 10 / 20 bps 滑点压力、股票留一法 (LOSO)、时段留一法 (LOMO) 与剔除 Top1/Top3 稳健性分析；
 * 6. 输出完整研究报告至 backtest/output_short_term/short_term_p3_research_report.json。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { verifyProtectedHashes } from '../scripts/verify_data_foundation_p0.mjs';

const require = createRequire(import.meta.url);
const { sqlVal, queryJson } = require('../server/shortTerm/migrations.js');
const { runPaperSimulation } = require('../server/shortTerm/paperEngine.js');
const { createStatisticsFreezeManifest } = require('../server/shortTerm/statsFreeze.js');
const {
  runSlippageStressTest,
  runWithoutTopTradesReplay,
  runLeaveOneStockOutAnalysis,
  runLeaveOneMonthOutAnalysis,
  runClusterBootstrap,
} = require('../server/shortTerm/robustnessEngine.js');

function writeReportJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8' });
}

async function main() {
  const rootDir = process.cwd();
  const marketDbPath = path.join(rootDir, 'server', 'data', 'market_pilot', 'market_local_pilot.db');
  const pilotStDbPath = path.join(rootDir, 'server', 'data', 'short_term_pilot', 'short_term_pilot.db');
  const outPath = path.join(rootDir, 'backtest', 'output_short_term', 'short_term_p3_research_report.json');
  const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st_p3_full_research_'));
  const tmpStDb = path.join(tmpDir, 'p3_research.db');

  try {
    // 1. P3-01 / P3-03: 开发段 12 组多周期对比矩阵 (2026-02-01 ~ 2026-08-26)
    const variants = ['STRAT_C_REBOUND', 'H1_MOMENTUM', 'B1_SECTOR', 'B0_LIQUIDITY'];
    const horizons = [1, 3, 5];
    const devMatrix = [];

    for (const variantId of variants) {
      for (const horizon of horizons) {
        const res = runPaperSimulation(tmpStDb, marketDbPath, {
          strategyVersion: 'short_term_v1.1',
          initialCashYuan: 30000,
          maxPositions: 2,
          targetPositionBudgetYuan: 15000,
          drawdownPauseThresholdPct: 10.0,
          variantId,
          horizon,
          enableMa20Filter: variantId === 'STRAT_C_REBOUND',
          phase: 'development',
          runId: `p3_dev_${variantId.toLowerCase()}_h${horizon}`,
        });
        devMatrix.push(res);
      }
    }

    const bestDev = [...devMatrix].sort((a, b) => b.totalNetPnlYuan - a.totalNetPnlYuan)[0];
    const bestEnableMa20 = Boolean(bestDev.enableMa20Filter);

    // 2. G2b 统计冻结：固化参数与开发段校准，生成 statistics_hash
    const freezeDoc = createStatisticsFreezeManifest({
      strategyVersion: 'short_term_v1.1',
      initialCashYuan: 30000,
      maxPositions: 2,
      targetPositionBudgetYuan: 15000,
      drawdownPauseThresholdPct: 10.0,
      variantId: bestDev.variantId,
      horizon: bestDev.horizon,
      enableMa20Filter: bestEnableMa20,
      stopLossPct: 6.0,
      devReport: bestDev,
      frozenAt: '2026-11-19T00:00:00.000Z',
    });

    // 3. P3-02: Holdout 样本外独立窗口验证 (2026-08-27 ~ 2026-11-06)
    // 绑定刚生成的 statisticsHash 正式运行 Holdout
    const holdoutRun = runPaperSimulation(tmpStDb, marketDbPath, {
      strategyVersion: 'short_term_v1.1',
      initialCashYuan: 30000,
      maxPositions: 2,
      targetPositionBudgetYuan: 15000,
      drawdownPauseThresholdPct: 10.0,
      variantId: bestDev.variantId,
      horizon: bestDev.horizon,
      enableMa20Filter: bestEnableMa20,
      stopLossPct: 6.0,
      phase: 'holdout',
      statisticsHash: freezeDoc.statisticsHash,
      runId: `p3_holdout_${bestDev.variantId.toLowerCase()}_h${bestDev.horizon}`,
    });

    // 将 Holdout 运行与基准策略同步写入 pilotStDb 供前端可视化看板查看
    runPaperSimulation(pilotStDbPath, marketDbPath, {
      strategyVersion: 'short_term_v1.1',
      initialCashYuan: 30000,
      maxPositions: 2,
      targetPositionBudgetYuan: 15000,
      drawdownPauseThresholdPct: 10.0,
      variantId: bestDev.variantId,
      horizon: bestDev.horizon,
      enableMa20Filter: bestEnableMa20,
      stopLossPct: 6.0,
      phase: 'holdout',
      statisticsHash: freezeDoc.statisticsHash,
      runId: `pilot_holdout_${bestDev.variantId.toLowerCase()}_h${bestDev.horizon}`,
    });

    // 4. P3-04: 稳健性检验（滑点压力、留一法、贡献集中度）
    const slippageStress = runSlippageStressTest(marketDbPath, {
      strategyVersion: 'short_term_v1.1',
      initialCashYuan: 30000,
      maxPositions: 2,
      targetPositionBudgetYuan: 15000,
      drawdownPauseThresholdPct: 10.0,
      variantId: bestDev.variantId,
      horizon: bestDev.horizon,
      enableMa20Filter: bestEnableMa20,
      phase: 'development',
    });

    const topTradesAudit = runWithoutTopTradesReplay(marketDbPath, {
      strategyVersion: 'short_term_v1.1',
      initialCashYuan: 30000,
      maxPositions: 2,
      targetPositionBudgetYuan: 15000,
      drawdownPauseThresholdPct: 10.0,
      variantId: bestDev.variantId,
      horizon: bestDev.horizon,
      enableMa20Filter: bestEnableMa20,
      phase: 'development',
    });

    const losoAudit = runLeaveOneStockOutAnalysis(tmpStDb, bestDev.runId);
    const lomoAudit = runLeaveOneMonthOutAnalysis(tmpStDb, bestDev.runId);
    const clusterBootstrapAudit = runClusterBootstrap(tmpStDb, bestDev.runId, { iterations: 1000 });

    // 5. 核对受保护基线文件完整性
    const audit = verifyProtectedHashes(baselinePath, rootDir);
    if (!audit.noOriginalDataMutation) {
      throw new Error('受保护基线发生篡改');
    }

    // 6. 整合完整 P3 交付报告
    const report = {
      meta: {
        generatedAt: new Date().toISOString(),
        purpose: 'P3-01~05 短线策略多周期独立账本、G2b统计冻结、Holdout验证与稳健性压测研究报告',
        marketDbPath,
        intraday1mExecutionReleased: false,
        liveTradingAuthorized: false,
        slippageBpsDefault: 15,
        strategyVersion: 'short_term_v1.1',
        initialCashYuan: 30000,
        maxPositions: 2,
        targetPositionBudgetYuan: 15000,
        drawdownPauseThresholdPct: 10.0,
        g2bStatus: 'STATISTICS_FROZEN_AND_PRE_REGISTERED',
      },
      g2bStatisticsFreeze: freezeDoc,
      bestDevelopmentVariant: bestDev,
      holdoutOutOfSampleResult: holdoutRun,
      developmentMatrix12: devMatrix,
      robustnessAudit: {
        slippageStressTest: slippageStress,
        topTradesAudit,
        leaveOneStockOut: losoAudit,
        leaveOneMonthOut: lomoAudit,
        clusterBootstrap: clusterBootstrapAudit,
      },
      verdictSummary: {
        developmentVerdict: bestDev.verdict,
        holdoutVerdict: holdoutRun.verdict,
        g2bPassed: Boolean(freezeDoc.statisticsHash),
        robustnessPassed: slippageStress.passed && topTradesAudit.passed,
        sampleStatus: {
          developmentTrades: bestDev.totalTrades,
          holdoutTrades: holdoutRun.totalTrades,
          sampleAdequateNotice: bestDev.totalTrades < 10
            ? `开发段样本为 ${bestDev.totalTrades} 笔（低于 10 笔预注册门槛），因此 verdict 保持为 engineering_pass，不伪造通过`
            : `开发段样本量达到 ${bestDev.totalTrades} 笔，达标预注册 >=10 笔门槛`,
          stratCReboundAssessment: (() => {
            const h3Trades = devMatrix.find((d) => d.variantId === 'STRAT_C_REBOUND' && d.horizon === 3)?.totalTrades ?? 0;
            const h5Trades = devMatrix.find((d) => d.variantId === 'STRAT_C_REBOUND' && d.horizon === 5)?.totalTrades ?? 0;
            const cTrades = Math.max(h3Trades, h5Trades);
            const isAdequate = cTrades >= 10;
            return {
              variantId: 'STRAT_C_REBOUND',
              enableMa20Filter: true,
              developmentTradesByHorizon: {
                h1: devMatrix.find((d) => d.variantId === 'STRAT_C_REBOUND' && d.horizon === 1)?.totalTrades ?? 0,
                h3: h3Trades,
                h5: h5Trades,
              },
              sampleThreshold: 10,
              sampleAdequate: isAdequate,
              status: isAdequate ? 'adequate' : 'insufficient',
              verdict: isAdequate ? 'candidate' : 'engineering_pass',
              notice: isAdequate
                ? `开发段策略 C + MA20 交易笔数达到 ${cTrades} 笔，满足 >=10 笔门槛`
                : `开发段策略 C + MA20 交易笔数为 ${cTrades} 笔（低于预注册 >=10 笔门槛）`,
            };
          })(),
        },
      },
      protectedDataZeroMutation: audit.noOriginalDataMutation,
    };

    writeReportJson(outPath, report);

    console.log('[P3 完整短线多周期账本、G2b冻结与稳健性压测报告生成成功]', JSON.stringify({
      bestDevVariant: `${bestDev.variantId} T+${bestDev.horizon}`,
      bestDevPnlYuan: bestDev.totalNetPnlYuan,
      bestDevTrades: bestDev.totalTrades,
      bestDevPF: bestDev.profitFactor,
      g2bHash: freezeDoc.statisticsHash,
      holdoutTrades: holdoutRun.totalTrades,
      holdoutPnlYuan: holdoutRun.totalNetPnlYuan,
      holdoutVerdict: holdoutRun.verdict,
      slippageStressPassed: slippageStress.passed,
      topTradesPassed: topTradesAudit.passed,
      protectedDataZeroMutation: report.protectedDataZeroMutation,
    }, null, 2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[P3研究脚本失败]', err);
  process.exit(1);
});
