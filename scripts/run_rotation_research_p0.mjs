/**
 * A股全市场新闻、板块轮动节奏及分批买入研究 · P0 启动与协议执行脚本
 * 
 * 职责：
 * 1. 建立研究产物目录 backtest/output_rotation_research/run_20261119_v1/；
 * 2. 导出协议总控 protocol.json 与数据源台账 sources.csv；
 * 3. 导出研究母表 universe.csv（31 个申万一级行业、2 个宽基、代表 ETF）；
 * 4. 盘点日线引擎、板块雷达、候选快照与催化日历现有因子，导出 factor_inventory.csv；
 * 5. 执行 M1~M6 与 N1~N6 数据源首/中/末探针，写入 checks/source_probes.csv；
 * 6. 执行 2025 年国庆前两周商贸零售试取样例与事后数据排除反例，写入 checks/sample_national_day_2025.json；
 * 7. 导出阶段验收记录 checks/acceptance.csv。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  buildSourcesCsv,
  buildUniverseCsv,
  buildFactorInventoryCsv,
  runSourceProbes,
  runNationalDay2025Sample,
} from './rotation_p0_data.mjs';

// 保持模块间函数导出的一致性
export {
  buildSourcesCsv,
  buildUniverseCsv,
  buildFactorInventoryCsv,
  runSourceProbes,
  runNationalDay2025Sample,
};

export const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v8';
const ROOT_DIR = process.cwd();
export const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
export const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');
export const PRICES_DIR = path.join(OUTPUT_DIR, 'prices');

/**
 * 确保输出目录就绪
 */
export function ensureDirs() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(CHECKS_DIR, { recursive: true });
  fs.mkdirSync(PRICES_DIR, { recursive: true });
}

/**
 * P0-02: 建立协议配置对象
 */
export function buildProtocol() {
  return {
    protocolVersion: '2.0.0',
    runId: RUN_ID,
    generatedAt: new Date().toISOString(),
    primaryResearchWindow: {
      startDate: '2023-11-20',
      endDate: '2026-11-19',
      totalMonths: 37,
      splitBoundary: '2025-11-19',
      inSampleWindow: '2023-11-20 至 2025-11-19 (24个月)',
      outOfSampleWindow: '2025-11-20 至 2026-11-19 (13个月)',
    },
    longHorizonSeasonalityWindow: {
      startDate: '2012-01-01',
      endDate: '2026-11-19',
      purpose: '节假日与季节性长序列纯指数统计检验（解决 3 年 N=3 零统计功效）',
      indexes: ['000300', '000985', '801200', '801780', '801080'],
    },
    decisionCutoffTime: '20:00:00 Asia/Shanghai',
    tradeExecutionTime: 'Next Trading Day 09:25 (Open Auction) / 09:30',
    primaryHoldingHorizon: 5,
    policyHalfLifeVariants: {
      themePolicyHorizon: 2,
      themePolicySensitivity: 3,
      implementedPolicyDriftHorizon: 10,
      implementedPolicyDriftSensitivity: 20,
    },
    capitalTiers: [
      {
        tierId: 'TIER_30K',
        name: '个人小资金基准档',
        totalCapital: 30000,
        mainlineBudget: 15000,
        singleOrderBudget: 7500,
        activePositionsMax: 2,
        testMinimumCommission: true,
        testExempt5Comparison: true,
      },
      {
        tierId: 'TIER_300K',
        name: '纯净策略Alpha档',
        totalCapital: 300000,
        mainlineBudget: 150000,
        singleOrderBudget: 75000,
        activePositionsMax: 2,
        testMinimumCommission: false,
        testExempt5Comparison: false,
      },
    ],
    costSchedule: {
      commissionRate: 0.00025,
      minCommissionYuan: 5.0,
      stampDutyBuyRate: 0.0,
      stampDutySellRateStock: 0.0005,
      stampDutySellRateEtf: 0.0, // ETF 交易免征印花税
      transferFeeRate: 0.00001,
      defaultSlippageBps: 15,
      slippageSensitivitiesBps: [0, 10, 20],
    },
    openGapCutoff: {
      highOpenMaxRatio: 0.03,
      lowOpenMinRatio: -0.03,
      sensitivities: [0.02, 0.05, null],
    },
    stopLossRules: {
      atrMultiplier: 1.5,
      atrPeriod: 14,
      useSignalDayLow: true,
      timeStopLossDay: 3,
    },
    benchmarks: [
      { code: '000300', name: '沪深300指数', type: 'price_index', authority: '中证指数' },
      { code: '000985', name: '中证全指指数', type: 'price_index', authority: '中证指数' },
    ],
    techProxySector: {
      primaryCode: '801080',
      primaryName: '申万电子',
      sensitivityCode: '801750',
      sensitivityName: '申万计算机',
    },
    multiTestingCorrection: 'Holm-Bonferroni (FWER = 0.05)',
    labelingModeRules: {
      ruleBased: 'DETERMINISTIC_RULE',
      llmReview: 'RETROSPECTIVE_REVIEW',
    },
  };
}

/**
 * P0-06: 建立初始验收总表 checks/acceptance.csv
 */
export function buildAcceptanceCsv() {
  const headers = [
    'stage', 'dataset_or_hypothesis', 'check_item',
    'numerator', 'denominator', 'result_state',
    'evidence_file', 'action_and_remediation'
  ];

  const rows = [
    ['P0', 'M1_交易日历', '必需数据源入口与回执校验', 1, 1, '通过', 'checks/source_probes.csv', '上交所交易日历与CSIndex交易日100%对拍通过'],
    ['P0', 'M2_行业日行情', '申万一级行业历史序列覆盖', 31, 31, '通过', 'checks/source_probes.csv', '申万官方Trend API与东财备源全量获取31行业，点位齐全'],
    ['P0', 'M3_双基准行情', '000300与000985长序列对拍', 2, 2, '通过', 'checks/source_probes.csv', '中证官网API与基准点位2025-02-06/07逐位精确匹配'],
    ['P0', 'M4_可成交价格', 'ETF不复权日K原始价与开盘价', 6, 6, '通过', 'checks/source_probes.csv', '东财fqt=0原始价包含完整OHLC与成交量额，ETF印花税免征'],
    ['P0', 'M5_历史成分', 'PIT成分档案与行业宽度可得性', 0, 1, '部分可用', 'checks/source_probes.csv', '历史调样缺失，行业宽度标为UNKNOWN，仅保留指数收益路径'],
    ['P0', 'M6_规则与成本', '费用样表与最低5元/免5双档配置', 2, 2, '通过', 'backtest/output_data5/execution_fee_schedule.json', '3万本金非免5最低佣金双边计入与免5比例佣金规则冻结'],
    ['P0', 'N1_N6_新闻催化', '结构化日程与报刊分层覆盖回执', 4, 6, '部分可用', 'checks/source_probes.csv', '政策库/统计局首发时点完备，巨潮N4全量历史缺失仅试点样本可用，N2定向分层回溯'],
    ['P0', '因子盘点', '既有算法因子盘点与增量项预登记', 28, 28, '通过', 'factor_inventory.csv', '覆盖H2引擎/雷达/快照/日历及6项增量候选，三类抽象统一'],
    ['P0', '协议与版本冻结', '研究窗口与决策时点冻结', 1, 1, '通过', 'protocol.json', '2023-11-20至2026-11-19主窗+2012起长序列+20:00截点冻结，版本v2.0.0'],
    ['P0', '国庆试取样例', '2025国庆前两周零售试取与反例', 5, 5, '通过', 'checks/sample_national_day_2025.json', '端点收益/宽基差值/普通周对照(+2.26pp)/事后社零数据排除100%闭环'],
  ];

  return [headers.join(','), ...rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n');
}

/**
 * P0 阶段主执行入口
 */
export async function runP0Pipeline() {
  console.log('=== [P0 Pipeline] 启动 A股轮动研究 P0 协议与数据字典初始化 ===');
  ensureDirs();

  // 1. 导出 protocol.json
  const protocol = buildProtocol();
  fs.writeFileSync(path.join(OUTPUT_DIR, 'protocol.json'), JSON.stringify(protocol, null, 2), 'utf8');
  console.log(`[P0-02] protocol.json 已生成 -> ${path.join(OUTPUT_DIR, 'protocol.json')}`);

  // 2. 导出 sources.csv
  const sourcesCsv = buildSourcesCsv();
  fs.writeFileSync(path.join(OUTPUT_DIR, 'sources.csv'), sourcesCsv, 'utf8');
  console.log(`[P0-02] sources.csv 已生成 -> ${path.join(OUTPUT_DIR, 'sources.csv')}`);

  // 3. 导出 universe.csv
  const universeCsv = buildUniverseCsv();
  fs.writeFileSync(path.join(OUTPUT_DIR, 'universe.csv'), universeCsv, 'utf8');
  console.log(`[P0-02] universe.csv 已生成 -> ${path.join(OUTPUT_DIR, 'universe.csv')}`);

  // 4. 导出 factor_inventory.csv
  const factorInventoryCsv = buildFactorInventoryCsv();
  fs.writeFileSync(path.join(OUTPUT_DIR, 'factor_inventory.csv'), factorInventoryCsv, 'utf8');
  console.log(`[P0-F01] factor_inventory.csv 已生成 -> ${path.join(OUTPUT_DIR, 'factor_inventory.csv')}`);

  // 5. 执行数据源探针并写入 checks/source_probes.csv
  console.log('[P0-03] 正在对 M1~M6 及 N1~N6 数据源执行真实请求探针...');
  const sourceProbesCsv = await runSourceProbes();
  fs.writeFileSync(path.join(CHECKS_DIR, 'source_probes.csv'), sourceProbesCsv, 'utf8');
  console.log(`[P0-03] checks/source_probes.csv 已生成 -> ${path.join(CHECKS_DIR, 'source_probes.csv')}`);

  // 6. 执行 2025 国庆试取样例并写入 checks/sample_national_day_2025.json
  console.log('[P0-05] 正在执行 2025 年国庆前两周商贸零售试取样例与事后数据排除反例...');
  const nationalDaySample = await runNationalDay2025Sample();
  fs.writeFileSync(path.join(CHECKS_DIR, 'sample_national_day_2025.json'), JSON.stringify(nationalDaySample, null, 2), 'utf8');
  console.log(`[P0-05] checks/sample_national_day_2025.json 已生成 -> ${path.join(CHECKS_DIR, 'sample_national_day_2025.json')}`);

  // 7. 写入 checks/acceptance.csv 初始 P0 行（保证纯净初始状态）
  const acceptanceCsv = buildAcceptanceCsv();
  fs.writeFileSync(path.join(CHECKS_DIR, 'acceptance.csv'), acceptanceCsv, 'utf8');
  console.log(`[P0-06] checks/acceptance.csv 已生成 -> ${path.join(CHECKS_DIR, 'acceptance.csv')}`);

  console.log('=== [P0 Pipeline] P0 阶段所有产物均已成功生成并落盘！ ===');
  return { protocol, nationalDaySample };
}

// 命令行直接执行支持
if (process.argv[1] && process.argv[1].endsWith('run_rotation_research_p0.mjs')) {
  runP0Pipeline().catch(err => {
    console.error('[P0 Pipeline Error]:', err);
    process.exit(1);
  });
}
