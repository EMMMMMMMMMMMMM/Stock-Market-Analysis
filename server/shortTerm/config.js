/**
 * 1～5 日短线研究与模拟账本统一配置中心（CommonJS）
 * 严格按照实施细则 §一、§七 P0-03/P1-01 设计：
 * 1. 集中定义交易日历、入场时窗、到期时窗、费率滑点、风控熔断线与主次终点；
 * 2. 导出确定性 collectionHash 与 executionHash 计算纯函数；
 * 3. 实现 validateConfig() 全项参数校验，严禁静默缺省隐性参数；
 * 4. 纯中文注释，单文件行数严格控制在 400 行以内。
 */

const crypto = require('crypto');

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

const DEFAULT_SHORT_TERM_CONFIG = {
  schemaVersion: 'short_term_v1.1',
  strategyVersion: 'short_term_v1.1',
  universe: {
    market: 'CN_MAINBOARD',
    excludeSt: true,
    minListingDays: 60,
    minMedianTurnoverYuan: 100000000,
  },
  decisionTime: '20:00:00+08:00',
  entryWindow: {
    generateOrderTime: '09:35:00+08:00',
    observeStart: '09:36:00+08:00',
    expireTime: '09:40:00+08:00',
  },
  exitRule: {
    primaryHorizon: 3,
    supportedHorizons: [1, 3, 5],
    exitOrderTime: '14:55:00+08:00',
    exitFillTime: '15:00:00+08:00',
  },
  fees: {
    commissionRate: 0.00025,
    minCommissionYuan: 5,
    stampTaxRate: 0.0005,
    transferFeeRate: 0.00001,
  },
  slippage: {
    defaultBps: 15,
    stressBpsLevels: [0, 10, 20],
  },
  capacity: {
    maxMinuteVolumeSharePct: 1.0,
  },
  portfolio: {
    initialCashYuan: 30000,
    maxPositions: 2,
    targetPositionBudgetYuan: 15000,
  },
  riskControl: {
    enableMa20Filter: true,
    stopLossPct: 6.0,
    drawdownPauseThresholdPct: 10.0,
    resumePolicy: 'neverWithinRun',
  },
  sourcePolicy: {
    timeZone: 'Asia/Shanghai',
    clockSemantics: 'shanghai_timestamp_seconds',
    volumeUnit: 'share_integer',
  },
  resultReleasePolicy: {
    development: 'open_read',
    validation: 'g2b_pre_registered',
    holdout: 'g2b_pre_registered_locked',
  },
  researchBudget: {
    maxRunsPerDay: 50,
    maxHoldoutRuns: 5,
  },
};

/**
 * 计算仅与数据源、日历和采集范围相关的 collectionHash
 */
function computeCollectionHash(cfg = DEFAULT_SHORT_TERM_CONFIG) {
  const payload = {
    schemaVersion: cfg.schemaVersion,
    universe: cfg.universe,
    decisionTime: cfg.decisionTime,
    sourcePolicy: cfg.sourcePolicy,
  };
  return `col_${sha256(JSON.stringify(payload)).slice(0, 20)}`;
}

/**
 * 计算覆盖交易规则、费率、滑点、风控与切分的 executionHash
 */
function computeExecutionHash(cfg = DEFAULT_SHORT_TERM_CONFIG) {
  const payload = {
    strategyVersion: cfg.strategyVersion,
    entryWindow: cfg.entryWindow,
    exitRule: cfg.exitRule,
    fees: cfg.fees,
    slippage: cfg.slippage,
    capacity: cfg.capacity,
    portfolio: cfg.portfolio,
    riskControl: cfg.riskControl,
    resultReleasePolicy: cfg.resultReleasePolicy,
  };
  return `exec_${sha256(JSON.stringify(payload)).slice(0, 20)}`;
}

/**
 * 校验短线研究与模拟配置完整性，严禁隐式缺少关键交易参数
 */
function validateConfig(cfg = {}) {
  const errors = [];
  if (!cfg.strategyVersion) errors.push('缺失 strategyVersion');
  if (!cfg.decisionTime) errors.push('缺失 decisionTime 截断时点');
  if (!cfg.entryWindow?.generateOrderTime) errors.push('缺失 entryWindow.generateOrderTime');
  if (!cfg.exitRule?.supportedHorizons || !Array.isArray(cfg.exitRule.supportedHorizons)) {
    errors.push('缺失 exitRule.supportedHorizons');
  }
  if (!cfg.fees?.commissionRate || !cfg.fees?.stampTaxRate) errors.push('缺失完整费用费率');
  if (cfg.slippage?.defaultBps === undefined) errors.push('缺失滑点基点参数');
  if (!cfg.portfolio?.initialCashYuan || !cfg.portfolio?.maxPositions) errors.push('缺失组合资金与持仓限额');
  if (!cfg.riskControl?.drawdownPauseThresholdPct) errors.push('缺失回撤熔断参数');

  const valid = errors.length === 0;
  return {
    valid,
    errors,
    collectionHash: valid ? computeCollectionHash(cfg) : null,
    executionHash: valid ? computeExecutionHash(cfg) : null,
  };
}

module.exports = {
  DEFAULT_SHORT_TERM_CONFIG,
  computeCollectionHash,
  computeExecutionHash,
  validateConfig,
};
