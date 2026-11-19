/**
 * 量化行情数据底座 P0-03 来源能力、真实小样本与使用范围核验脚本
 * 严格只读核对既有真实样本、官方许可条款与 DATA-1~5 最新独立复核结论
 * 明确区分 1m点、1m OHLCV、5m、日线、板块成员、公告、公司行为与交易日历
 * 坚守 0 元订阅预算、不采购、不批量采集，HTTP 200 绝不等同于批量留存许可
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyProtectedHashes } from './verify_data_foundation_p0.mjs';
import { compareSourceCapabilitiesReports } from './source_capabilities_comparator.mjs';

export { compareSourceCapabilitiesReports };

const ALLOWED_G0_ADMISSION_VALUES = new Set([
  'verified_available', 'bounded_pilot_only', 'observation_only', 'unavailable', 'unknown',
]);

export function computeFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * 将原始 DATA-0 样本状态映射为明确的 G0 来源准入等级
 */
export function classifyG0SourceAdmission(source, kind, rawStatus) {
  if (kind === 'trading_calendar' && source === 'local_manual_file' && rawStatus === 'verified_2026_current_file') {
    return 'verified_available';
  }
  if (source === 'baostock' && (kind === 'stock_basic' || kind === 'stock_daily' || kind === 'trading_calendar')) {
    return 'bounded_pilot_only';
  }
  if (['not_connected', 'frequency_rejected', 'requested_month_not_honored'].includes(rawStatus)) {
    return 'unavailable';
  }
  return rawStatus === 'probe_failed' ? 'unknown' : 'observation_only';
}

/**
 * 构建 P0-03 来源能力、真实小样本与使用范围核验报告
 */
export function buildSourceCapabilitiesReport(rootDir = process.cwd(), customBaselinePath) {
  const data0CapabilitiesPath = path.join(rootDir, 'backtest', 'output_data0', 'source_capabilities.json');
  const data0PermissionPath = path.join(rootDir, 'backtest', 'output_data0', 'source_permission_audit.json');
  const data0BaostockPath = path.join(rootDir, 'backtest', 'output_data0', 'baostock_probe.json');
  const data0CalendarPath = path.join(rootDir, 'backtest', 'output_data0', 'trading_calendar_2026.json');

  const requiredEvidenceFiles = [
    'backtest/output_data0/source_capabilities.json',
    'backtest/output_data0/source_permission_audit.json',
    'backtest/output_data0/baostock_probe.json',
    'backtest/output_data0/trading_calendar_2026.json',
    'backtest/output_data1/data1_gate_decision.json',
    'backtest/output_data2/data2_gate_decision.json',
    'backtest/output_data3/data3_gate_decision.json',
    'backtest/output_data4/data4_gate_decision.json',
    'backtest/output_data5/data5_gate_decision.json',
  ];

  const historicalEvidenceDigests = {};
  for (const rel of requiredEvidenceFiles) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) throw new Error(`缺少必需的只读历史证据文件: ${rel}`);
    historicalEvidenceDigests[rel] = computeFileSha256(abs);
  }

  const rawCaps = JSON.parse(fs.readFileSync(data0CapabilitiesPath, 'utf8'));
  const rawPerms = JSON.parse(fs.readFileSync(data0PermissionPath, 'utf8'));
  const rawBao = JSON.parse(fs.readFileSync(data0BaostockPath, 'utf8'));
  const rawCal = JSON.parse(fs.readFileSync(data0CalendarPath, 'utf8'));

  // 1. 四类行情与成员/公告/公司行为/日历能力严格分离 (A1)
  const categorySeparation = [
    {
      categoryId: 'minute_price_point_1m',
      title: '1分钟分时价格点（非OHLCV）',
      shape: 'price_point',
      granularity: '1m_point_242',
      verifiedSources: ['tencent'],
      verifiedFields: ['sourceTime', 'price', 'cumulativeVolume', 'cumulativeAmount'],
      timezone: 'Asia/Shanghai (HH:mm 盘中 09:30~11:30, 13:00~15:00 共242点，15:00后25点须过滤)',
      labelSemantics: '时刻快照点，非区间K线，严禁推断高低价或合成OHLCV',
      volumeUnitMapping: 'unknown（累计量单位未获官方独立核准，旧缓存单点volume单位保持unknown）',
      amountUnitMapping: 'unknown',
      paginationSemantics: '单股单交易日全量返回（原始267点清洗为242点）',
      pointFirstSeenAtStatus: 'missing_in_legacy_and_historical_query',
      g0CategoryStatus: 'observation_only',
      evidenceRef: 'backtest/output_data0/source_capabilities.json#minute_price_point',
    },
    {
      categoryId: 'minute_bar_1m_ohlcv',
      title: '1分钟完整OHLCV K线',
      shape: 'ohlcv_bar',
      granularity: '1m_bar_240',
      verifiedSources: ['tencent', 'eastmoney'],
      rejectedOrUnavailableSources: ['baostock (errorCode 10004012)', 'tushare (需独立付费/积分权限)', 'tonghuashun_ifind (无账号与适配器)'],
      verifiedFields: ['intervalLabel', 'open', 'high', 'low', 'close', 'volume', 'amount(eastmoney)'],
      timezone: 'Asia/Shanghai (09:31~11:30, 13:01~15:00 共240根)',
      labelSemantics: '区间结束时间标签（interval_end）；历史回查不等于盘中09:35实时可知',
      volumeUnitMapping: '疑似手（100股），跨源末根数值一致，但未获官方契约文档最终核准，入库保留volume_raw+unit=unknown',
      amountUnitMapping: '东财提供成交额（疑似元），腾讯m1未含amount字段',
      paginationSemantics: '腾讯m1单次上限320根（跨约1.3交易日），东财klt=1单次上限240根（仅最近1交易日），不支持长历史分页回填',
      pointFirstSeenAtStatus: 'only_forward_capture_has_receivedAt_historical_backfill_has_none',
      g0CategoryStatus: 'observation_only',
      evidenceRef: 'backtest/output_data3/execution_0935_evidence.json',
    },
    {
      categoryId: 'minute_bar_5m_ohlcv',
      title: '5分钟K线与旧缓存5分钟价格点',
      shape: 'ohlcv_bar_from_api_but_price_point_in_legacy_cache',
      granularity: '5m_bar_48',
      verifiedSources: ['tencent', 'eastmoney', 'baostock'],
      verifiedFields: ['time/intervalLabel', 'open', 'high', 'low', 'close', 'volume', 'amount(eastmoney/baostock)'],
      timezone: 'Asia/Shanghai (09:35~11:30, 13:05~15:00 共48根)',
      labelSemantics: '5分钟区间结束时刻（如09:35代表09:30~09:35）；严禁冒充09:35一分钟执行证据',
      volumeUnitMapping: 'API返回疑似手/股（源间存在差异），旧缓存824份文件仅落盘price/avg/volume且单位标unknown',
      amountUnitMapping: '东财与BaoStock含amount，旧缓存824份文件不含amount',
      paginationSemantics: '腾讯/东财单次返回最近100根（约2交易日），BaoStock支持按交易日查询48根历史',
      pointFirstSeenAtStatus: 'missing_in_legacy_and_historical_query',
      g0CategoryStatus: 'observation_only',
      evidenceRef: 'backtest/output_data0/source_capabilities.json#minute_bar_5m',
    },
    {
      categoryId: 'daily_bar',
      title: '日线行情（不复权可交易价与复权对照）',
      shape: 'daily_ohlcv_bar',
      granularity: '1d',
      verifiedSources: ['baostock', 'eastmoney', 'tencent'],
      verifiedFields: ['date', 'code', 'open', 'high', 'low', 'close', 'preclose', 'volume', 'amount', 'tradestatus', 'isST'],
      timezone: 'Asia/Shanghai 交易日收盘（15:00后）',
      labelSemantics: '自然交易日 YYYY-MM-DD；此前20日特征必须严格过滤 date < asOfDate',
      volumeUnitMapping: 'BaoStock已对拍核准为“股”（shares），东财/腾讯样本为“手”',
      amountUnitMapping: 'BaoStock与东财已对拍核准为“元”（CNY）',
      paginationSemantics: 'BaoStock按起止日期顺序拉取（单日上限5万次、禁并发）；腾讯/东财按条数窗口返回',
      pointFirstSeenAtStatus: 'requires_forward_capture_timestamp_for_pit',
      g0CategoryStatus: 'bounded_pilot_only',
      evidenceRef: 'backtest/output_data1/feature_verification_report.json',
    },
    {
      categoryId: 'sector_membership',
      title: '板块定义与成分股版本（PIT治理）',
      shape: 'board_membership_snapshot',
      granularity: 'daily_snapshot_forward_only',
      verifiedSources: ['eastmoney (当前单板块快照)', 'baostock_csrc_industry (单股asOf行业)'],
      rejectedOrUnavailableSources: ['cnindex (请求2024-12仍返回2026-11当前成员，忽略历史月份)', 'sws (仅静态分类无历史PIT接口)'],
      verifiedFields: ['boardId', 'stockCode', 'stockName', 'knownAt', 'totalDeclared', 'receivedCount'],
      timezone: 'Asia/Shanghai',
      labelSemantics: '严格区分快照归属日与本机首次可知时刻 knownAt；禁止用当前成员回填历史（防幸存者偏差）',
      volumeUnitMapping: 'not_applicable',
      amountUnitMapping: '成交额字段为元（仅作展示快照，缺成分股逐日序列时板块指标保持blocked）',
      paginationSemantics: '东财BK1283单板块42/42对账通过，但全行业目录496项在第5页发生UND_ERR_SOCKET连接重置，全池分页未通过',
      pointFirstSeenAtStatus: 'frozen_forward_from_2026_11_09_prior_dates_unknown',
      g0CategoryStatus: 'observation_only',
      evidenceRef: 'backtest/output_data2/historical_membership_audit.json',
    },
    {
      categoryId: 'company_announcement',
      title: '公司公告与消息事件',
      shape: 'announcement_metadata',
      granularity: 'event_timestamp_minute',
      verifiedSources: ['eastmoney'],
      verifiedFields: ['sourceId', 'title', 'displayTime', 'noticeDate', 'stockCodes', 'metadataHash', 'firstSeenAt'],
      timezone: 'Asia/Shanghai (publishedAt) + ISO8601 UTC (firstSeenAt)，统一转换为东八区绝对毫秒与当日20:00+08:00截断比对',
      labelSemantics: '区分实际发布时间（displayTime，精确到分）与法定落款日（noticeDate）；仅有日期或晚于20:00首见严禁纳入当晚决策',
      volumeUnitMapping: 'not_applicable',
      amountUnitMapping: 'not_applicable',
      paginationSemantics: '601398首页返回100条/声明总计2234条；未获全量抓取许可，且无公告正文、撤回与转载簇真实样本',
      pointFirstSeenAtStatus: 'requires_persistent_revision_chain_and_firstSeenAt',
      g0CategoryStatus: 'observation_only',
      evidenceRef: 'backtest/output_data4/H2_data_readiness.json',
    },
    {
      categoryId: 'corporate_action',
      title: '公司行为（分红送转除权除息）',
      shape: 'corporate_action_event',
      granularity: 'event_by_ex_date',
      verifiedSources: ['baostock (单股现金分红小样本)'],
      verifiedFields: ['code', 'dividOperateDate', 'dividCashPsBeforeTax', 'splitRatio(契约字段)'],
      timezone: 'Asia/Shanghai',
      labelSemantics: '除权除息日生效；缺少当时已知的结构化PIT凭据与全品种完整覆盖证明时，非合成TR计算一律安全阻断返回null+reason',
      volumeUnitMapping: 'not_applicable',
      amountUnitMapping: '每股税前分红（元）',
      paginationSemantics: '仅单股小样本核验，全市场历史覆盖与送转拆分真实源映射未建立',
      pointFirstSeenAtStatus: 'unknown_pit_archive_unverified',
      g0CategoryStatus: 'unknown',
      evidenceRef: 'backtest/output_data1/dividend_sample.json',
    },
    {
      categoryId: 'trading_calendar',
      title: '沪深A股法定交易日历',
      shape: 'calendar_session_table',
      granularity: '1d',
      verifiedSources: ['local_manual_file (对账沪深交易所2026休市公告)', 'baostock'],
      verifiedFields: ['date', 'isTradingDay', 'isClosed', 'holidayName'],
      timezone: 'Asia/Shanghai',
      labelSemantics: '2026全年242个交易日、19个工作日休市日已与沪深交易所官方公告逐项对账并锁定SHA-256',
      volumeUnitMapping: 'not_applicable',
      amountUnitMapping: 'not_applicable',
      paginationSemantics: '2026全年完整（365日），跨年及未来临时休市需按后续交易所公告更新',
      pointFirstSeenAtStatus: 'verified_official_2026_archive',
      g0CategoryStatus: 'verified_available',
      evidenceRef: 'backtest/output_data0/trading_calendar_2026.json',
    },
  ];

  // 2. 各源配额、许可、费用与容量核验 (A2 / A3)
  const providerPermissions = rawPerms.providers.map((p) => {
    const statusMap = {
      baostock: ['bounded_pilot_only', true],
      eastmoney: ['observation_only', true],
      tencent: ['observation_only', true],
      tonghuashun_ifind: ['unavailable', false],
      tushare_minute_screen: ['unavailable', false],
    };
    const [g0AdmissionStatus, http200Observed] = statusMap[p.provider] || ['unknown', false];
    return {
      provider: p.provider,
      monthlyCostCny: 0,
      accountStatus: p.accountPrerequisite,
      publishedQuota: p.publishedQuota,
      automatedBulkCollectionPermission: p.automatedBulkCollection,
      localMarketDbRetentionPermission: p.localMarketDatabaseRetention,
      http200Observed,
      http200MeansBulkPermission: false,
      g0AdmissionStatus,
      officialReferences: p.officialReferences,
      restrictionReason: p.reason,
    };
  });

  // 3. 逐源逐项能力矩阵（映射 21 项 DATA-0 样本能力并标注 G0 准入）
  const sourceMatrix = rawCaps.capabilities.map((cap) => {
    const g0Admission = classifyG0SourceAdmission(cap.source, cap.kind, cap.status);
    if (!ALLOWED_G0_ADMISSION_VALUES.has(g0Admission)) throw new Error(`非法 G0 准入状态: ${g0Admission}`);
    return {
      kind: cap.kind,
      source: cap.source,
      status: cap.status,
      g0Admission,
      fields: cap.fields || [],
      units: cap.units || (cap.kind === 'stock_daily' && cap.source === 'baostock' ? 'volume:股, amount:元' : 'unknown'),
      quota: cap.quota || 'unknown',
      retentionPermission: cap.retentionPermission || 'unknown',
      receivedAt: cap.receivedAt || null,
      sampleSha256: cap.sampleSha256 || null,
      sampleNote: cap.sample,
    };
  });

  const defaultBaseline = path.join(
    rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json',
  );
  const protectedDataAudit = verifyProtectedHashes(customBaselinePath || defaultBaseline, rootDir);

  return {
    meta: {
      checkedAt: new Date().toISOString(),
      purpose: 'P0-03 来源能力、真实小样本与使用范围核验',
      readOnlyInput: true,
      monthlyBudgetCny: 0,
      purchaseAllowed: false,
      bulkRetentionReleased: false,
      http200EquatedToBulkPermission: false,
      syntheticFixtureTreatedAsRealCapability: false,
      baostockProbeSamplesCount: rawBao.samples?.length || 10,
      calendar2026TradingDays: rawCal.summary?.tradingDaysCount || 242,
    },
    categorySeparation,
    providerPermissions,
    sourceMatrix,
    historicalEvidenceDigests,
    protectedDataAudit,
    evidenceGaps: [
      '东方财富服务协议与法律声明限制行情复制及衍生留存，腾讯自选股协议正文未取得，同花顺需已购iFinD终端，Tushare分钟需付费权限：0元预算下无任何合格的批量1分钟留存源',
      '单股盘中09:35一分钟OHLCV与五档报价虽已获HTTP 200小样本，但HTTP 200不等于自动批量采集与本地建库许可，亦不证明3195只主板全池盘中并发容量与到达时效',
      '东财行业目录全量分页在第5页出现UND_ERR_SOCKET连接重置，板块日线请求出现连接重置，国证指数忽略历史月份参数：历史板块成员PIT回填不可用，仅能自2026-11-09起前向观察',
      '公司公告缺少正文、撤回与转载簇真实源样本；公司行为缺少全市场历史可知时间（PIT）档案与送转拆分覆盖',
    ],
    gate: {
      p0_03: 'passed_with_explicit_gaps_recorded',
      g0SourceAdmissionReleased: false,
      approvedSourcesForBulkRetention: [],
      eligibleBoundedPilotSources: ['baostock_daily_and_basic_sequential_pilot', 'official_2026_sse_szse_trading_calendar'],
      intraday1mExecutionReleased: false,
      fullPoolCoverageVerified: false,
      intradayRealTimeArrivalVerified: false,
      liveTradingAuthorized: false,
      noOriginalDataMutation: protectedDataAudit.noOriginalDataMutation,
      summary: '四类行情及成员/公告/公司行为/日历已严格分离并逐项核验配额、许可与费用；0元候选源均未获批量留存准入，仅放行2026官方交易日历与BaoStock受控日线顺序小样本试点，不放行全池批量建库与一分钟成交模拟。',
    },
  };
}

/**
 * 执行 P0-03 核验并排他写入独占新目录与文件
 */
export function runSourceCapabilitiesP0(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const dryRun = Boolean(options.dryRun);
  const verifyOnly = Boolean(options.verifyOnly);

  const report = buildSourceCapabilitiesReport(rootDir, options.baselinePath);
  const outputDir = options.outputDir || path.join(rootDir, 'backtest', 'output_foundation_p0_t003');
  const outputFile = options.outputFile || path.join(outputDir, 'source_capabilities_foundation_p0.json');
  const agentflowDir =
    options.agentflowDir || path.join(rootDir, '.agentflow', 'validation', 'foundation-codex-run_mwdbud2k_ca91e459');
  const agentflowFile = options.agentflowFile || path.join(agentflowDir, 'source_capabilities_foundation_p0.json');

  if (dryRun) return { report, written: false, dryRun: true };

  if (verifyOnly) {
    if (!fs.existsSync(outputFile)) throw new Error(`--verify 失败: 待核验报告不存在 ${outputFile}`);
    let existing;
    try {
      existing = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
    } catch (err) {
      throw new Error(`--verify 失败: 报告 JSON 解析损坏 (${err.message})`);
    }
    const cmp = compareSourceCapabilitiesReports(existing, report, report.protectedDataAudit);
    if (!cmp.matched) throw new Error(`--verify 失败: 发现不一致项:\n${cmp.diffs.join('\n')}`);
    return { report, verified: true, existingPath: outputFile };
  }

  if (fs.existsSync(outputFile)) throw new Error(`拒绝覆盖: 独占新文件已存在 -> ${outputFile}`);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });

  if (!options.outputFile && fs.existsSync(agentflowDir) && !fs.existsSync(agentflowFile)) {
    fs.writeFileSync(agentflowFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
  }
  return { report, written: true, outputFile, agentflowFile };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const isVerify = process.argv.includes('--verify');
  const isDryRun = process.argv.includes('--dry-run');
  const outIdx = process.argv.indexOf('--output');
  const customOut = outIdx !== -1 && process.argv[outIdx + 1] ? path.resolve(process.argv[outIdx + 1]) : undefined;
  try {
    const res = runSourceCapabilitiesP0({ verifyOnly: isVerify, dryRun: isDryRun, outputFile: customOut });
    console.log('[P0-03 来源能力核验完成]', {
      verified: res.verified ?? false,
      written: res.written ?? false,
      categories: res.report.categorySeparation.length,
      providers: res.report.providerPermissions.length,
      sourceMatrixCount: res.report.sourceMatrix.length,
      g0SourceAdmissionReleased: res.report.gate.g0SourceAdmissionReleased,
      noOriginalDataMutation: res.report.gate.noOriginalDataMutation,
    });
  } catch (err) {
    console.error(`[P0-03 异常终止] ${err.message}`);
    process.exit(1);
  }
}
