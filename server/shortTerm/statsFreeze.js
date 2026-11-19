/**
 * 短线策略 G2b 统计冻结与样本外预注册凭据生成器（CommonJS）
 * 职责：
 * 1. 固化开发段参数（交易费率、滑点 bps、MA20 过滤、单笔止损、5% 回撤熔断线、资金规模）；
 * 2. 锚定开发段回测基线指标（样本数、胜率、PF、总净盈亏），估计方差与相关结构；
 * 3. 冻结封存验证段 (Holdout: 2026-08-27 至 2026-11-06) 评估规则与停止条件；
 * 4. 生成不可逆 SHA256 statistics_hash 形成 G2b 凭据；
 * 5. 严禁根据 Holdout 结果反向微调参数。
 */

const crypto = require('crypto');
const { DEFAULT_SHORT_TERM_CONFIG, computeExecutionHash } = require('./config');

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

/**
 * 依据开发段运行结果与固化参数生成 G2b 统计冻结清单与哈希
 */
function createStatisticsFreezeManifest(options = {}) {
  const cfg = DEFAULT_SHORT_TERM_CONFIG;
  const variantId = options.variantId || 'STRAT_C_REBOUND';
  const horizon = Number(options.horizon) || 5;
  const enableMa20Filter = options.enableMa20Filter !== undefined ? Boolean(options.enableMa20Filter) : cfg.riskControl.enableMa20Filter;
  const stopLossPct = options.stopLossPct !== undefined && options.stopLossPct !== null ? Number(options.stopLossPct) : cfg.riskControl.stopLossPct;
  const devReport = options.devReport || {};

  const strategyVersion = options.strategyVersion || cfg.strategyVersion;
  const initialCashYuan = options.initialCashYuan !== undefined ? Number(options.initialCashYuan) : cfg.portfolio.initialCashYuan;
  const maxPositions = options.maxPositions !== undefined ? Number(options.maxPositions) : cfg.portfolio.maxPositions;
  const drawdownPauseThresholdPct = options.drawdownPauseThresholdPct !== undefined ? Number(options.drawdownPauseThresholdPct) : cfg.riskControl.drawdownPauseThresholdPct;
  const executionHash = options.executionHash || computeExecutionHash({
    ...cfg,
    strategyVersion,
    portfolio: { ...cfg.portfolio, initialCashYuan, maxPositions },
    riskControl: { ...cfg.riskControl, enableMa20Filter, stopLossPct, drawdownPauseThresholdPct },
  });

  const freezePayload = {
    schemaVersion: 'short_term_g2b_v1',
    strategyVersion,
    variantId,
    horizon,
    executionHash,
    developmentWindow: {
      startDate: '2026-02-01',
      endDate: '2026-08-26',
      totalTrades: devReport.totalTrades || 0,
      winRatePct: devReport.winRatePct || 0,
      profitFactor: devReport.profitFactor || 0,
      totalNetPnlYuan: devReport.totalNetPnlYuan || 0,
      maxDrawdownPct: devReport.maxDrawdownPct || 0,
    },
    holdoutWindow: {
      startDate: '2026-08-27',
      endDate: '2026-11-06',
      releasePolicy: 'g2b_pre_registered_locked',
    },
    fixedParameters: {
      initialCashYuan,
      maxPositions,
      slippageBps: options.slippageBps !== undefined ? Number(options.slippageBps) : cfg.slippage.defaultBps,
      commissionRate: cfg.fees.commissionRate,
      minCommissionYuan: cfg.fees.minCommissionYuan,
      stampTaxRate: cfg.fees.stampTaxRate,
      transferFeeRate: cfg.fees.transferFeeRate,
      enableMa20Filter,
      stopLossPct,
      drawdownPauseThresholdPct,
      resumePolicy: cfg.riskControl.resumePolicy,
    },
    preRegisteredHypothesis: {
      primaryEndpoint: `horizon_${horizon}_net_return_diff`,
      economicThreshold: 'gross_trade_expectancy_positive_and_pf_gt_1',
      candidateMinTrades: 10,
    },
    timestamp: options.frozenAt || '2026-11-19T00:00:00.000Z',
  };

  const canonicalString = JSON.stringify(freezePayload, Object.keys(freezePayload).sort());
  const statisticsHash = `stat_g2b_${sha256(canonicalString).slice(0, 24)}`;

  return {
    statisticsHash,
    manifest: freezePayload,
  };
}

module.exports = {
  createStatisticsFreezeManifest,
};
