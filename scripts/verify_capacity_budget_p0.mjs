/**
 * 量化行情数据底座 P0-04 研究池、容量预算、本机隔离 SQLite 压测与 G0 准入裁定脚本
 * 严格遵守：0元订阅预算、主板普通A股与H1/B0/B1同池分母、建议值不冒充实测、快速SQL不冒充行情高时效
 * 核对G0准入：因0元源缺批量留存许可、3210实际运行路径未知、全池盘中1m到达未证，明确裁定G0未通过并阻断P1批量入库
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { collectThreePaths, verifyProtectedHashes } from './verify_data_foundation_p0.mjs';
import { BENCHMARK_SCHEMA_SQL, compareCapacityBudgetReports } from './capacity_budget_comparator.mjs';

export { compareCapacityBudgetReports };

export function computeFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * 在系统临时目录运行本机 SQLite 容量与查询延迟隔离压测（零生产写入，测后立即销毁临时目录）
 */
export function runIsolatedSqliteBenchmark(options = {}) {
  const stocks = options.stocks ?? 10;
  const pointsPerStock = options.pointsPerStock ?? 242;
  const queryIterations = options.queryIterations ?? 20;
  const totalRows = stocks * pointsPerStock;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foundation-p004-sqlite-bench-'));
  const dbPath = path.join(tempDir, 'bench_market.db');
  const sqlFile = path.join(tempDir, 'batch_insert.sql');

  let insertBatchMs = 0, dbFileBytes = 0, walFileBytes = 0;
  let journalMode = 'unknown', integrityCheck = 'unknown', foreignKeyCheck = 'unknown';
  const queryLatenciesMs = [];

  try {
    execFileSync('sqlite3', [dbPath, BENCHMARK_SCHEMA_SQL], { encoding: 'utf8' });
    journalMode = execFileSync('sqlite3', [dbPath, 'PRAGMA journal_mode;'], { encoding: 'utf8' }).trim().toLowerCase();

    const lines = ['BEGIN TRANSACTION;'];
    const baseTimeMs = 1794187800000;
    for (let s = 0; s < stocks; s++) {
      const code = `SH.${String(600000 + s)}`;
      const capId = `cap_${s}`;
      lines.push(
        `INSERT INTO md_capture VALUES ('${capId}','tencent','minute/query','ph_${s}',${baseTimeMs},${baseTimeMs},${baseTimeMs + 50},'ch_${s}','raw/${code}.json','price_point',60,'validated');`,
      );
      for (let p = 0; p < pointsPerStock; p++) {
        const intervalEnd = baseTimeMs + p * 60000;
        const firstSeen = intervalEnd + 200;
        lines.push(
          `INSERT INTO md_price_point VALUES ('${code}','2026-11-09',${intervalEnd},'tencent_1m_point',1,${100000 + p * 10},${100000 + p * 5},${1000 + p},'unknown',${firstSeen},${firstSeen + 30},'${capId}');`,
        );
      }
    }
    lines.push('COMMIT;');
    fs.writeFileSync(sqlFile, lines.join('\n'), 'utf8');

    const t0 = performance.now();
    execFileSync('sqlite3', [dbPath, `.read ${sqlFile}`], { encoding: 'utf8' });
    insertBatchMs = Number((performance.now() - t0).toFixed(3));

    for (let i = 0; i < queryIterations; i++) {
      const targetCode = `SH.${String(600000 + (i % stocks))}`;
      const cutoff = baseTimeMs + 120 * 60000;
      const qStart = performance.now();
      execFileSync(
        'sqlite3',
        [dbPath, `SELECT count(*), max(price_u) FROM md_price_point WHERE trade_date='2026-11-09' AND available_at<=${cutoff} AND instrument_id='${targetCode}';`],
        { encoding: 'utf8' },
      );
      queryLatenciesMs.push(Number((performance.now() - qStart).toFixed(3)));
    }

    execFileSync('sqlite3', [dbPath, 'PRAGMA wal_checkpoint(TRUNCATE);'], { encoding: 'utf8' });
    integrityCheck = execFileSync('sqlite3', [dbPath, 'PRAGMA integrity_check;'], { encoding: 'utf8' }).trim();
    const fkOut = execFileSync('sqlite3', [dbPath, 'PRAGMA foreign_key_check;'], { encoding: 'utf8' }).trim();
    foreignKeyCheck = fkOut === '' ? 'ok' : fkOut;

    dbFileBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    walFileBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const sorted = [...queryLatenciesMs].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

  return {
    isolatedInTempDir: true,
    tempDirCleanedUp: !fs.existsSync(tempDir),
    productionWriteCount: 0,
    sqlSpeedProvesMarketTimeliness: false,
    machineSpec: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuCount: os.cpus()?.length || 0,
      cpuModel: os.cpus()?.[0]?.model || 'unknown',
    },
    journalMode,
    tablesTested: ['md_capture', 'md_price_point'],
    sampleCaptureCount: stocks,
    samplePricePointRows: totalRows,
    queryIterations,
    insertBatchMs,
    pointQueryP50Ms: percentile(0.5),
    pointQueryP95Ms: percentile(0.95),
    pointQueryP99Ms: percentile(0.99),
    dbFileBytes,
    walFileBytes,
    estimatedBytesPerPointRow: Math.round(dbFileBytes / totalRows),
    integrityCheck,
    foreignKeyCheck,
    measurementNote:
      '本机隔离SQLite单事务写入2420行分时价格点与按asOf索引查询耗时仅为本地存储引擎微基准；快速SQL绝不证明外部行情盘中09:35真实到达时效或全池供应能力。',
  };
}

/**
 * 构建 P0-04 容量预算与 G0 准入裁定报告
 */
export function buildCapacityBudgetAndG0Report(rootDir = process.cwd(), customBaselinePath) {
  const data0ScopePath = path.join(rootDir, 'backtest', 'output_data0', 'budget_and_scope.json');
  const requiredUpstreams = {
    p0_01_inventory: 'backtest/output_foundation_p0_r3/inventory_foundation_p0_r3.json',
    p0_02_legacy_mapping: 'backtest/output_foundation_p0_t002_r2/legacy_mapping_foundation_p0_r2.json',
    p0_03_source_capabilities: 'backtest/output_foundation_p0_t003/source_capabilities_foundation_p0.json',
    data0_budget_and_scope: 'backtest/output_data0/budget_and_scope.json',
  };

  const upstreamDigests = {};
  for (const [key, rel] of Object.entries(requiredUpstreams)) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) throw new Error(`缺少前置节点只读报告: ${rel}`);
    upstreamDigests[key] = { file: rel, sha256: computeFileSha256(abs) };
  }

  const scopeData = JSON.parse(fs.readFileSync(data0ScopePath, 'utf8'));
  const paths = collectThreePaths(process.env, rootDir);
  const sqliteBenchmark = runIsolatedSqliteBenchmark();
  const defaultBaseline = path.join(
    rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json',
  );
  const protectedDataAudit = verifyProtectedHashes(customBaselinePath || defaultBaseline, rootDir);

  const universeAndScope = {
    version: 'p0_04_frozen_v1',
    confirmedUniverse: scopeData.confirmedUserInputs.universe,
    mainboardPrefixSnapshotCount: 3195,
    mainboardNormalCountInSnapshot: 3050,
    decisionCutoffShanghai: scopeData.collectionScope.decisionCutoffShanghai,
    eligibilityRule: scopeData.collectionScope.eligibilityBase,
    candidateH1DenominatorRule: scopeData.collectionScope.candidateH1,
    controlB0DenominatorRule: scopeData.collectionScope.controlB0,
    controlB1DenominatorRule: scopeData.collectionScope.controlB1,
    minuteCollectionDenominatorRule: scopeData.collectionScope.minuteDenominator,
    freezeBeforeNextDayRule: scopeData.collectionScope.freezeRule,
    unconfirmedUserParameters: {
      capitalRange: 'unknown',
      brokerCommissionRate: 'unknown (仅已知最低收费5元/笔)',
      personalDrawdownLimit: 'unknown (研究情景不代表用户实盘风险授权)',
      personalPerTradeLimit: 'unknown',
      personalPositionLimit: 'unknown',
      manualExecutionAt0935: 'unknown',
    },
    liveRiskAuthorizationGranted: false,
  };

  const operationalParameters = {
    subscriptionBudgetMonthlyCny: 0,
    purchaseAllowed: false,
    samplingFrequency: {
      proposedInitialProbeSeconds: 60,
      status: 'proposal_only_not_measured_in_full_pool',
      note: '60秒巡检仅为初始设计提案，未获0元合规源全池实测验证，严禁冒充实测已达标',
    },
    acceptableLatency: {
      targetWindowShanghai: '09:35~09:40 决策与执行观察窗口',
      singleStockQuoteRttSampleMs: 67,
      fullPoolIngestionLatencyStatus: 'unknown_unverified',
      note: '单股盘中报价RTT=67ms仅为单次网络请求耗时，不等于全池行情发生到入库可查询的端到端延迟',
    },
    retentionPolicy: {
      singleGitRawJsonLimitBytes: 2 * 1024 * 1024,
      csvAllowed: false,
      formatContract: 'compact JSON (meta + fields + rows)',
      localMarketDbRetentionStatus: 'blocked_pending_source_license_and_g0',
    },
    isolatedPaths: {
      dataDir: paths.dataDir.effectiveDir,
      quantDbPath: paths.quantDb.codeDefaultPath,
      proposedMarketDbPath: paths.marketDbProposed.proposedPath,
      marketDbExistsNow: paths.marketDbProposed.actualFileExists,
      productionServiceRunningPath: 'unknown_no_running_service',
    },
    stopConditions: [
      '供应源自动采集或本地留存许可不符/未核准时，立即停止批量入库与扩池，仅保留只读诊断',
      '单日API请求接近源配额上限（如BaoStock每日5万次）或出现连续UND_ERR_SOCKET/限流时停止扩池',
      '单文件超过2MB或试图写入CSV时拒绝落盘',
      'G0准入存在任何未决阻塞项时，在P0-04(T004)停止执行链，严禁进入P1(T005~T008)建库或批量导入',
    ],
  };

  const capacityModel = {
    dailyBarsFullMainboardPerYear: {
      stocks: 3195, tradingDaysPerYear: 242, rowsPerYear: 3195 * 242,
      baostockSequentialRequestsPerDay: 3195, baostockDailyQuota: 50000,
      status: 'bounded_pilot_feasible_but_bulk_retention_terms_unverified',
    },
    intraday1mFullMainboardPerDay: {
      stocks: 3195, barsPerStockPerDay: 240, rowsPerDay: 3195 * 240, rowsPerYear242Days: 3195 * 240 * 242,
      approvedZeroYuanSourceCount: 0, status: 'blocked_no_licensed_zero_yuan_1m_source',
    },
    legacyMinutesExistingSet: {
      stocks: 25, files: 923, totalPoints: 718 * 48 + 106 * 48 + 99 * 242,
      status: 'read_only_audited_in_p0_02_import_blocked_until_g0',
    },
  };

  const blockingGaps = [
    {
      gapId: 'G0-GAP-01', dimension: '来源批量留存与再利用许可', status: 'blocked',
      detail: '0元预算下，东方财富服务协议限制行情复制与衍生留存，腾讯自选股协议正文未取得，同花顺无已购iFinD终端账号，Tushare无分钟权限；BaoStock仅支持个人研究日K受控顺序小样本试点且拒绝1分钟线（10004012）。',
    },
    {
      gapId: 'G0-GAP-02', dimension: '候选与B0/B1对照全池覆盖与分页稳定性', status: 'blocked',
      detail: '东财行业目录全量分页在第5页发生UND_ERR_SOCKET连接重置，板块日线请求连接重置，国证指数忽略历史月份参数；全池板块成员与历史PIT公司行为覆盖未达标。',
    },
    {
      gapId: 'G0-GAP-03', dimension: '盘中09:35真实首次到达与可查询时效', status: 'blocked',
      detail: '现有09:35一分钟样本系09:55回查所得，尚无事前冻结完整候选与对照池在09:35实时到达并落库可查的实测证据。',
    },
    {
      gapId: 'G0-GAP-04', dimension: '生产服务运行态实际路径可观测性', status: 'blocked',
      detail: '本机3210端口未见运行服务监听（unknown_no_running_service），实际运行进程的配置路径与在线窗口尚未在运行态核实。',
    },
  ];

  const g0GateDecision = {
    gateId: 'G0',
    g0Passed: false,
    status: 'BLOCKED_AT_G0',
    allowEnterP1BulkIngest: false,
    canSubmitP0PassToEnterP1: false,
    executionChainAction: 'STOP_AT_T004_G0_BLOCKER',
    blockedDownstreamNodes: ['T005', 'T006', 'T007', 'T008'],
    permittedScope: [
      'P0-01~P0-04 只读路径盘点、旧分钟文件核验、源能力审计与隔离临时目录SQLite微基准',
      '2026年官方沪深交易所节假日基准只读核验',
      'BaoStock受控小样本日线与证券资料顺序试点（不建全市场生产库）',
    ],
    blockingGaps,
    rulingSummary:
      '经核对原G0标准与最新P0限制，当前0元数据源缺少批量自动采集与本地建库许可、全池分页与历史PIT成员未就绪、09:35全池实时到达未验证、3210运行态路径未知。裁定G0未通过（BLOCKED_AT_G0），在本节点（T004）停止执行链，严禁进入P1（T005~T008）创建独立市场库或批量导入数据。',
  };

  const p1NodeBlockers = [
    {
      taskId: 'T005', planNode: 'P1-01 隔离市场库迁移与回滚', status: 'BLOCKED_BY_G0', marketDbCreated: false,
      reason: '前置P0-04裁定G0未通过（g0Passed=false），按T005契约返回BLOCKED缺口清单，禁止创建server/data/market/market.db或执行建表迁移。',
    },
    {
      taskId: 'T006', planNode: 'P1-02 源适配、时间单位校验与事务落库', status: 'BLOCKED_BY_G0', bulkIngestExecuted: false,
      reason: '前置G0未放行任何批量留存行情源，且T005未建库，禁止执行批量原始JSON落盘与事务落库。',
    },
    {
      taskId: 'T007', planNode: 'P1-03 旧文件只读导入隔离库', status: 'BLOCKED_BY_G0', legacyFilesImported: 0,
      reason: '前置G0与T005/T006未放行，923份旧分钟文件保持只读原状，不导入隔离市场库。',
    },
    {
      taskId: 'T008', planNode: 'P1-04 板块与事件公司行为版本适配', status: 'BLOCKED_BY_G0', g1GateEvaluated: false,
      reason: '前置G0未放行且板块全量分页、公告正文与公司行为PIT覆盖存在缺口，禁止进入P1-04与G1。',
    },
  ];

  return {
    meta: {
      checkedAt: new Date().toISOString(),
      purpose: 'P0-04 研究池、容量预算与 G0 准入裁定',
      readOnlyInput: true,
      monthlySubscriptionBudgetCny: 0,
      purchaseAllowed: false,
      liveTradingAuthorized: false,
      personalRiskAuthorized: false,
      proposalTreatedAsMeasured: false,
      sqlSpeedEquatedToMarketTimeliness: false,
    },
    universeAndScope,
    operationalParameters,
    capacityModel,
    sqliteBenchmark,
    g0GateDecision,
    p1NodeBlockers,
    upstreamDigests,
    protectedDataAudit,
  };
}

/**
 * P1 节点（T005~T008）前置 G0 门禁守卫：无真实 G0 放行证据时一律返回 BLOCKED 缺口清单，绝不建库或导入
 */
export function checkP1G0GateGuard(taskId, capacityReport, rootDir = process.cwd()) {
  const report = capacityReport || buildCapacityBudgetAndG0Report(rootDir);
  const g0 = report?.g0GateDecision;
  const proposedMarketDb =
    report?.operationalParameters?.isolatedPaths?.proposedMarketDbPath ||
    path.join(rootDir, 'server', 'data', 'market', 'market.db');

  if (!g0 || g0.g0Passed !== true || g0.allowEnterP1BulkIngest !== true) {
    return {
      taskId, allowed: false, status: 'BLOCKED', gateReason: 'G0_NOT_PASSED',
      marketDbExists: fs.existsSync(proposedMarketDb),
      marketDbCreatedByThisTask: false, bulkImportExecuted: false,
      blockingGaps: g0?.blockingGaps || [
        { gapId: 'G0-MISSING', dimension: 'G0放行证据缺失', status: 'blocked', detail: '未找到有效的P0-04 G0放行证据' },
      ],
      nodeBlocker: report?.p1NodeBlockers?.find((n) => n.taskId === taskId) || {
        taskId, status: 'BLOCKED_BY_G0', reason: '缺少P0-04真实G0放行证据，禁止建库或批量导入',
      },
    };
  }
  return { taskId, allowed: true, status: 'READY', gateReason: null, blockingGaps: [] };
}

/**
 * 执行 P0-04 容量预算与 G0 准入裁定并排他写入新报告
 */
export function runCapacityBudgetP0(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dryRun = Boolean(options.dryRun);
  const verifyOnly = Boolean(options.verifyOnly);

  const report = buildCapacityBudgetAndG0Report(rootDir, options.baselinePath);
  const outputDir = options.outputDir || path.join(rootDir, 'backtest', 'output_foundation_p0_t004');
  const outputFile = options.outputFile || path.join(outputDir, 'capacity_budget_foundation_p0.json');
  const g0DecisionFile = options.g0DecisionFile || path.join(outputDir, 'g0_gate_decision_foundation_p0.json');
  const agentflowDir =
    options.agentflowDir || path.join(rootDir, '.agentflow', 'validation', 'foundation-codex-run_mwdbud2k_ca91e459');
  const agentflowFile = options.agentflowFile || path.join(agentflowDir, 'capacity_budget_foundation_p0.json');
  const agentflowG0File = options.agentflowG0File || path.join(agentflowDir, 'g0_gate_decision_foundation_p0.json');

  if (dryRun) return { report, written: false, dryRun: true };

  if (verifyOnly) {
    if (!fs.existsSync(outputFile)) throw new Error(`--verify 失败: 待核验报告不存在 ${outputFile}`);
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
    } catch (err) {
      throw new Error(`--verify 失败: 报告 JSON 解析损坏 (${err.message})`);
    }
    const cmp = compareCapacityBudgetReports(existing, report, report.protectedDataAudit);
    if (!cmp.matched) throw new Error(`--verify 失败: 发现不一致项:\n${cmp.diffs.join('\n')}`);
    return { report, verified: true, existingPath: outputFile };
  }

  if (fs.existsSync(outputFile)) throw new Error(`拒绝覆盖: 独占新文件已存在 -> ${outputFile}`);
  if (!options.outputFile && fs.existsSync(g0DecisionFile)) throw new Error(`拒绝覆盖: 独占新文件已存在 -> ${g0DecisionFile}`);

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });

  const g0Payload = {
    meta: report.meta, g0GateDecision: report.g0GateDecision, p1NodeBlockers: report.p1NodeBlockers,
    upstreamDigests: report.upstreamDigests, protectedDataZeroMutation: report.protectedDataAudit.noOriginalDataMutation,
  };

  if (!options.outputFile) {
    fs.writeFileSync(g0DecisionFile, JSON.stringify(g0Payload, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
    if (fs.existsSync(agentflowDir)) {
      if (!fs.existsSync(agentflowFile)) fs.writeFileSync(agentflowFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
      if (!fs.existsSync(agentflowG0File)) fs.writeFileSync(agentflowG0File, JSON.stringify(g0Payload, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
    }
  }
  return { report, written: true, outputFile, g0DecisionFile, agentflowFile, agentflowG0File };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const isVerify = process.argv.includes('--verify');
  const isDryRun = process.argv.includes('--dry-run');
  const outIdx = process.argv.indexOf('--output');
  const customOut = outIdx !== -1 && process.argv[outIdx + 1] ? path.resolve(process.argv[outIdx + 1]) : undefined;
  try {
    const res = runCapacityBudgetP0({ verifyOnly: isVerify, dryRun: isDryRun, outputFile: customOut });
    console.log('[P0-04 容量预算与 G0 准入裁定完成]', {
      verified: res.verified ?? false, written: res.written ?? false,
      g0Passed: res.report.g0GateDecision.g0Passed, status: res.report.g0GateDecision.status,
      executionChainAction: res.report.g0GateDecision.executionChainAction,
      sqliteBenchRows: res.report.sqliteBenchmark.samplePricePointRows,
      noOriginalDataMutation: res.report.protectedDataAudit.noOriginalDataMutation,
    });
  } catch (err) {
    console.error(`[P0-04 异常终止] ${err.message}`);
    process.exit(1);
  }
}
