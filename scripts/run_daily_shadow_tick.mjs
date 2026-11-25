/**
 * 短线每日前向影子跟踪与快照生成验证脚本（CommonJS/ESM 混部兼容）
 * 严格职责：
 * 1. 模拟调度器执行每日盘后双轨数据(hfq+raw)增量拉取与 20:00 截断不可变快照；
 * 2. 模拟次日 09:35 影子委托与账户估值推进（显式透传配置中心单笔止损与 raw 原价撮合）；
 * 3. 校验受保护数据基线零篡改；
 * 4. 纯中文注释，单文件代码控制在 400 行以内。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';

const require = createRequire(import.meta.url);
const { runSchedulerTick } = require('../server/shortTerm/scheduler.js');
const { runPaperSimulation } = require('../server/shortTerm/paperEngine.js');
const { resolvePaths } = require('../server/shortTerm/repository.js');
const { getShanghaiDateStr } = require('../server/shortTerm/dailyIngestService.js');
const { DEFAULT_SHORT_TERM_CONFIG } = require('../server/shortTerm/config.js');

export async function runDailyShadowTick(options = {}) {
  const rootDir = process.cwd();
  const baselinePath = path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
  const paths = resolvePaths(options);
  const stopLossPct = options.stopLossPct !== undefined
    ? options.stopLossPct
    : DEFAULT_SHORT_TERM_CONFIG.riskControl.stopLossPct;
  const useRawExecutionPrice = options.useRawExecutionPrice !== undefined
    ? Boolean(options.useRawExecutionPrice)
    : true;

  console.log('[开始执行每日短线前向影子跟踪单步推进]', { stopLossPct, useRawExecutionPrice });

  // 1. 基线核验
  const audit = verifyProtectedHashes(baselinePath, rootDir);
  if (!audit.noOriginalDataMutation) {
    throw new Error('受保护基线发生篡改');
  }

  // 2. 调度执行 20:00 截断（带自动 hfq+raw 增量拉数、断层回补与 st_jobs 幂等锁）
  const tradeDate = options.tradeDate || getShanghaiDateStr();
  const tickRes = await runSchedulerTick({
    ...paths,
    collectionEnabled: true,
    tradeDate,
    forceRun: true,
    forceFetch: Boolean(options.forceFetch),
    backfillLimit: Number(options.backfillLimit) || 60,
  });

  console.log('[20:00 截断调度执行结果]:', {
    ok: tickRes.ok,
    skipped: tickRes.skipped,
    quality: tickRes.quality,
    tradeDate: tickRes.tradeDate,
    snapshots: tickRes.snapshots,
  });

  // 3. 推进前向影子账户跟踪（透传单笔止损与 raw 原价撮合，区间延伸至最新 tradeDate）
  const forwardStartDate = options.startDate || '2026-10-09';
  const simC = await runPaperSimulation(paths.stDbPath, paths.marketDbPath, {
    variantId: 'STRAT_C_REBOUND',
    horizon: 5,
    enableMa20Filter: true,
    stopLossPct,
    useRawExecutionPrice,
    phase: 'forward_pilot',
    startDate: forwardStartDate,
    endDate: tradeDate,
    runId: `forward_shadow_strat_c_h5_${tradeDate.replace(/-/g, '')}`,
  });

  const simH1 = await runPaperSimulation(paths.stDbPath, paths.marketDbPath, {
    variantId: 'H1_MOMENTUM',
    horizon: 1,
    enableMa20Filter: true,
    stopLossPct,
    useRawExecutionPrice,
    phase: 'forward_pilot',
    startDate: forwardStartDate,
    endDate: tradeDate,
    runId: `forward_shadow_h1_h1_${tradeDate.replace(/-/g, '')}`,
  });

  const result = {
    ok: true,
    tradeDate,
    stopLossPct,
    useRawExecutionPrice,
    schedulerTick: tickRes,
    forwardShadow: {
      stratC: {
        runId: simC.runId,
        totalTrades: simC.totalTrades,
        winRatePct: simC.winRatePct,
        netPnlYuan: simC.totalNetPnlYuan,
        maxDrawdownPct: simC.maxDrawdownPct,
        paused: simC.paused,
      },
      h1: {
        runId: simH1.runId,
        totalTrades: simH1.totalTrades,
        winRatePct: simH1.winRatePct,
        netPnlYuan: simH1.totalNetPnlYuan,
        maxDrawdownPct: simH1.maxDrawdownPct,
        paused: simH1.paused,
      },
    },
    protectedDataZeroMutation: audit.noOriginalDataMutation,
  };

  console.log('[前向影子跟踪单步推进完成]:', result);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDailyShadowTick({
    tradeDate: process.argv[2] || getShanghaiDateStr(),
    forceFetch: process.argv.includes('--force-fetch'),
  })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[前向影子跟踪推进失败]', err);
      process.exit(1);
    });
}
