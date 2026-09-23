/**
 * 实盘收益兑现总控与执行纪律闭环纯逻辑 (profitRealization)
 * 依据 docs/待实现的计划/设计方案_实盘收益兑现总控与执行纪律闭环.md
 * 
 * 核心红线与架构隔离：
 * 1. 纯逻辑层：不依赖 React、不直接读 store、不发起网络请求、不读写本地文件；
 * 2. 绝对不 import indicators.ts、sellProtocol.ts 等底层 B/S 信号与协议规则；
 * 3. 绝不修改 B/S 买卖信号，不新增交易过滤器；
 * 4. 月度收益归因优先识别：系统漏损、执行漏损、人工跳过、AI 复核风险；
 *    未解释差额仅输出「待复盘残差」计划清单与数量，第一版绝对不裁定算法本身、不输出金额与胜负结论。
 */

import type {
  ExecPlanLike,
  ExecRow,
  ExecTradeLike,
  ExecPlanStatus,
} from './executionLedger.ts';
import { isStructuredBsPlan } from './executionLedger.ts';

export type LeakType =
  | 'manualOverride'
  | 'executionLeak'
  | 'riskReview'
  | 'pendingClosure'
  | 'normal';

export interface LeakClassification {
  leakTags: LeakType[];
  primaryLeak: LeakType;
}

export type ControlSignalLevel = 'red' | 'yellow' | 'green';

export type ControlBucket = 'today' | 'pending' | 'archived';

export interface ControlActionSuggestion {
  signalCode: string;
  signalName: string;
  level: ControlSignalLevel;
  bucket: ControlBucket;
  deadline: string;
  condition: string;
  actionCode: string;
  actionLabel: string;
  detail?: string;
  code?: string;
  planId?: string;
}

export interface EngineCompletenessSummary {
  available: boolean;
  tradingDay: boolean;
  today: string;
  closeScanOk: boolean;
  minutesOk: boolean;
  minutesAuditOk: boolean;
  sellProtocolOk: boolean;
  isLagged: boolean;
  laggedItems: string[];
  level: ControlSignalLevel;
}

export interface AiReviewSummary {
  totalRisks: number;
  unreviewed: number;
  expired: number;
  reviewed: number;
  details: {
    green: number;
    yellow: number;
    red: number;
    unknown: number;
  };
}

export interface DailyDisciplineSummary {
  date: string;
  engine: EngineCompletenessSummary;
  plans: {
    total: number;
    pending: number;
    filled: number;
    partial: number;
    missed: number;
    blocked: number;
    manualSkip: number;
    needsFix: number;
  };
  ai: AiReviewSummary;
  actions: ControlActionSuggestion[];
}

export interface MonthlyRealizationSummary {
  month: string;
  totalPlans: number;
  byStatus: Record<ExecPlanStatus, number>;
  manualSkipCount: number;
  unreviewedRiskCount: number;
  pendingClosureCount: number;
  missRate: number | null;
  slipMean: number | null;
  slipMedian: number | null;
  slipP90: number | null;
  costYuan: number | null;
  topSlip: { code: string; slipBp: number; costYuan: number } | null;
  primaryLeakCounts: Record<LeakType, number>;
  pendingClosureList: Array<{ planId: string; code: string; codeName?: string }>;
  residualList: Array<{ planId: string; code: string; codeName?: string; note: string }>;
  unresolvedAttentionList: Array<{ planId: string; code: string; codeName?: string; level: 'red' | 'yellow'; reason: string }>;
}

/** 检查 AI 人工复核是否有效且匹配当前快照版本 */
export function isRiskReviewCurrent(plan: ExecPlanLike | null | undefined): boolean {
  if (!plan) return false;
  if (!plan.riskReviewSnapshotId || !plan.aiSnapshotId) return false;
  return plan.riskReviewSnapshotId === plan.aiSnapshotId;
}

/** 全局引擎运行完整性检查（仅针对当天交易日状态） */
export function summarizeEngineCompleteness(
  engineStatus?: {
    available?: boolean;
    tradingDay?: boolean;
    persisted?: {
      closeScanDate?: string | null;
      lastMinutesDate?: string | null;
      lastMinutesAuditDate?: string | null;
      lastMinutesAuditOk?: boolean | null;
      lastSellProtoDate?: string | null;
    };
    lastMinutesAudit?: {
      date?: string | null;
      ok?: boolean | null;
    };
  } | null,
  today: string = new Date().toISOString().slice(0, 10),
  now: Date = new Date(),
): EngineCompletenessSummary {
  if (!engineStatus || !engineStatus.available) {
    return {
      available: false,
      tradingDay: false,
      today,
      closeScanOk: false,
      minutesOk: false,
      minutesAuditOk: false,
      sellProtocolOk: false,
      isLagged: false,
      laggedItems: ['引擎服务离线'],
      level: 'red',
    };
  }

  const isTradingDay = Boolean(engineStatus.tradingDay);
  const p = engineStatus.persisted || {};
  const closeScanOk = p.closeScanDate === today;
  const minutesOk = p.lastMinutesDate === today;
  // 巡检通过条件：不仅日期是今天，且结果必须显式为通过（未发生缺陷未修复）
  const minutesAuditPassed = p.lastMinutesAuditOk ?? engineStatus.lastMinutesAudit?.ok ?? (p.lastMinutesAuditDate === today);
  const minutesAuditOk = p.lastMinutesAuditDate === today && minutesAuditPassed === true;
  const sellProtocolOk = p.lastSellProtoDate === today;

  // 15:15 / 15:20 之后进入收盘完整性检查窗
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const isPost1515 = currentMinutes >= 15 * 60 + 15;
  const isPost1520 = currentMinutes >= 15 * 60 + 20;

  const laggedItems: string[] = [];
  if (isTradingDay && isPost1515 && !closeScanOk) laggedItems.push('15:05收盘扫描未落盘');
  if (isTradingDay && isPost1515 && !minutesOk) laggedItems.push('15:10分钟数据未落盘');
  if (isTradingDay && (isPost1515 ? !minutesAuditOk : (p.lastMinutesAuditDate === today && !minutesAuditPassed))) {
    laggedItems.push('15:15分钟巡检未通过');
  }
  if (isTradingDay && isPost1520 && !sellProtocolOk) laggedItems.push('15:20卖出协议未运行');

  const isLagged = laggedItems.length > 0;
  // 方案 4.9 严格判定：交易日 15:15 后收盘扫描未落盘、分钟巡检未过（或已检出失败），或 15:20 后卖出协议未运行均属必须当天处理的红色信号
  const isRed = isTradingDay && (
    (isPost1515 && !closeScanOk) ||
    (isPost1515 ? !minutesAuditOk : (p.lastMinutesAuditDate === today && !minutesAuditPassed)) ||
    (isPost1520 && !sellProtocolOk)
  );

  let level: ControlSignalLevel = 'green';
  if (isRed) level = 'red';
  else if (isLagged) level = 'yellow';

  return {
    available: true,
    tradingDay: isTradingDay,
    today,
    closeScanOk,
    minutesOk,
    minutesAuditOk,
    sellProtocolOk,
    isLagged,
    laggedItems,
    level,
  };
}

/** 漏损多标签与主漏损归因分类（优先级：manualOverride > executionLeak > riskReview > pendingClosure > normal） */
export function classifyExecutionLeak(input: {
  row?: ExecRow | null;
  plan?: ExecPlanLike | null;
}): LeakClassification {
  const { row, plan } = input;
  const tags: LeakType[] = [];

  const isManualSkip = plan?.riskReviewDecision === 'manual-skip' || row?.missReason === 'gaveup';
  if (isManualSkip) {
    tags.push('manualOverride');
  }

  const isExecutionLeak =
    row?.status === 'missed' ||
    row?.status === 'blocked' ||
    row?.status === 'partial' ||
    (row?.slipBp != null && row.slipBp >= 150) ||
    (row?.delayDays != null && row.delayDays >= 2);
  if (isExecutionLeak) {
    tags.push('executionLeak');
  }

  const hasAiRisk = plan?.aiReviewStatus && ['yellow', 'red', 'unknown'].includes(plan.aiReviewStatus);
  const isAiReviewed = isRiskReviewCurrent(plan);
  if (hasAiRisk && !isAiReviewed) {
    tags.push('riskReview');
  }

  const isPendingClosure =
    !row ||
    row.status === 'pending' ||
    (row.status === 'filled' && (!row.tradeIds || row.tradeIds.length === 0));
  if (isPendingClosure) {
    tags.push('pendingClosure');
  }

  if (tags.length === 0) {
    tags.push('normal');
  }

  // 优先级选择 primaryLeak
  const priorityOrder: LeakType[] = [
    'manualOverride',
    'executionLeak',
    'riskReview',
    'pendingClosure',
    'normal',
  ];
  const primaryLeak = priorityOrder.find((p) => tags.includes(p)) ?? 'normal';

  return { leakTags: tags, primaryLeak };
}

/** AI 诊断与复核统计汇总 */
export function summarizeAiReview(plans: ExecPlanLike[]): AiReviewSummary {
  let unreviewed = 0;
  let expired = 0;
  let reviewed = 0;
  const details = { green: 0, yellow: 0, red: 0, unknown: 0 };

  for (const p of plans) {
    if (!isStructuredBsPlan(p)) continue;
    const status = p.aiReviewStatus;
    if (!status) continue;
    if (status in details) details[status as keyof typeof details]++;

    if (['yellow', 'red', 'unknown'].includes(status)) {
      if (isRiskReviewCurrent(p)) {
        reviewed++;
      } else if (p.riskReviewSnapshotId && p.riskReviewSnapshotId !== p.aiSnapshotId) {
        expired++;
        unreviewed++;
      } else {
        unreviewed++;
      }
    }
  }

  const totalRisks = details.yellow + details.red + details.unknown;
  return { totalRisks, unreviewed, expired, reviewed, details };
}

/** 运营红黄绿信号与处置建议生成 */
export function classifyControlSignal(input: {
  plan?: ExecPlanLike | null;
  row?: ExecRow | null;
  hasConflict?: boolean;
}): { level: ControlSignalLevel; signals: string[]; primarySignal: string } {
  const { plan, row, hasConflict } = input;
  const redSignals: string[] = [];
  const yellowSignals: string[] = [];
  const greenSignals: string[] = [];

  // 红色运营信号：必须当天处理
  if (hasConflict) redSignals.push('计划状态冲突');
  if (row?.status === 'filled' && (!row.tradeIds || row.tradeIds.length === 0)) redSignals.push('伪闭环');
  if (plan?.aiReviewStatus === 'red' && !isRiskReviewCurrent(plan)) redSignals.push('AI 红色风险待人工复核');

  // 黄色运营信号：尽快处理，月末前落定
  if (plan?.aiReviewStatus && ['yellow', 'unknown'].includes(plan.aiReviewStatus) && !isRiskReviewCurrent(plan)) {
    yellowSignals.push('AI 风险待人工复核');
  }
  if (plan?.riskReviewSnapshotId && plan?.aiSnapshotId && plan.riskReviewSnapshotId !== plan.aiSnapshotId) {
    yellowSignals.push('AI 复核已过期');
  }
  if (row && row.execOpen == null) {
    yellowSignals.push('开盘价缺失，无法预算');
  }
  if (row?.status === 'partial') {
    yellowSignals.push('部分成交待确认');
  }
  if (row?.slipBp != null && row.slipBp >= 150) {
    yellowSignals.push(`实际滑点偏大 (+${row.slipBp}bp)`);
  }
  if (plan?.done === true && row?.status === 'pending' && (!row?.tradeIds || row.tradeIds.length === 0)) {
    yellowSignals.push('普通 checkbox 遗留待落定');
  }
  if (row?.status === 'pending' || !row) {
    yellowSignals.push('计划待落定');
  }

  // 绿色运营信号：闭环归档
  if (row && (row.status === 'filled' || row.status === 'missed' || row.status === 'blocked')) {
    greenSignals.push('计划已闭环');
  }
  if (isRiskReviewCurrent(plan)) {
    greenSignals.push('AI 风险已人工复核');
  }

  if (redSignals.length > 0) {
    return { level: 'red', signals: redSignals, primarySignal: redSignals[0] };
  }
  if (yellowSignals.length > 0) {
    return { level: 'yellow', signals: yellowSignals, primarySignal: yellowSignals[0] };
  }
  return { level: 'green', signals: greenSignals, primarySignal: greenSignals[0] || '正常' };
}

/** 给出单条计划的建议处置动作 */
export function suggestControlAction(input: {
  plan: ExecPlanLike;
  row?: ExecRow | null;
  hasConflict?: boolean;
}): ControlActionSuggestion | null {
  const { plan, row, hasConflict } = input;
  const classification = classifyControlSignal({ plan, row, hasConflict });

  if (classification.level === 'green') {
    return {
      signalCode: 'NORMAL',
      signalName: '已归档',
      level: 'green',
      bucket: 'archived',
      deadline: '已闭环',
      condition: '正常闭环归档',
      actionCode: 'none',
      actionLabel: '无',
      code: plan.code,
      planId: plan.id,
    };
  }

  if (hasConflict) {
    return {
      signalCode: 'CONFLICT',
      signalName: '状态冲突',
      level: 'red',
      bucket: 'today',
      deadline: '当日收盘前',
      condition: '人工解除成交与跳过状态互斥',
      actionCode: 'fix-conflict',
      actionLabel: '人工修正',
      detail: '该计划同时存在成交记录与人工跳过标记',
      code: plan.code,
      planId: plan.id,
    };
  }

  if (plan.aiReviewStatus === 'red' && !isRiskReviewCurrent(plan)) {
    return {
      signalCode: 'AI_RED',
      signalName: 'AI 红色风险',
      level: 'red',
      bucket: 'today',
      deadline: '当日执行前或收盘前',
      condition: '完成人工复核并记录执行/观察/跳过',
      actionCode: 'risk-review',
      actionLabel: '人工复核',
      detail: '排雷模型标记为高风险，请人工决断',
      code: plan.code,
      planId: plan.id,
    };
  }

  if (plan.aiReviewStatus && ['yellow', 'unknown'].includes(plan.aiReviewStatus) && !isRiskReviewCurrent(plan)) {
    return {
      signalCode: 'AI_YELLOW',
      signalName: 'AI 黄色待复核',
      level: 'yellow',
      bucket: 'pending',
      deadline: '次日收盘前',
      condition: '人工复核为执行、观察或跳过',
      actionCode: 'risk-review',
      actionLabel: '人工复核',
      detail: '存在排雷提示，建议核对个股基本面与舆情',
      code: plan.code,
      planId: plan.id,
    };
  }

  if (row?.suspectMissed) {
    return {
      signalCode: 'SUSPECT_MISSED',
      signalName: '疑未成交',
      level: 'yellow',
      bucket: 'pending',
      deadline: '月末前落定',
      condition: '选择未成交原因或补录成交',
      actionCode: 'mark-missed',
      actionLabel: '前往执行台账落定',
      detail: `计划执行日 ${row.execDate} 已超 5 个交易日未成交，请人工落定`,
      code: plan.code,
      planId: plan.id,
    };
  }

  return {
    signalCode: 'ATTENTION',
    signalName: classification.primarySignal,
    level: classification.level,
    bucket: classification.level === 'red' ? 'today' : 'pending',
    deadline: '次日收盘前',
    condition: '检查计划与成交执行状态',
    actionCode: 'view-ledger',
    actionLabel: '查看台账',
    detail: classification.signals.join('；'),
    code: plan.code,
    planId: plan.id,
  };
}

/** 组装每日总控看板数据 */
export function buildDailyDisciplineSummary(input: {
  plans: ExecPlanLike[];
  trades: ExecTradeLike[];
  rows: ExecRow[];
  engineStatus?: any;
  today?: string;
  now?: Date;
}): DailyDisciplineSummary {
  const today = input.today || new Date().toISOString().slice(0, 10);
  const now = input.now || new Date();
  const engine = summarizeEngineCompleteness(input.engineStatus, today, now);

  const allStructuredPlans = input.plans.filter((p) => isStructuredBsPlan(p));
  const todayPlans = allStructuredPlans.filter((p) => p.date === today);
  const ai = summarizeAiReview(todayPlans);

  let pending = 0;
  let filled = 0;
  let partial = 0;
  let missed = 0;
  let blocked = 0;
  let manualSkip = 0;
  let needsFix = 0;

  for (const p of todayPlans) {
    const r = input.rows.find((row) => row.planId === p.id);
    const relatedTrades = input.trades.filter((t) => t.planId === p.id);
    const isSkip = p.riskReviewDecision === 'manual-skip';
    const hasTrades = relatedTrades.length > 0;
    const hasConflict = isSkip && hasTrades;

    if (hasConflict) {
      needsFix++;
    } else if (isSkip) {
      manualSkip++;
    } else if (r?.status === 'filled') {
      filled++;
    } else if (r?.status === 'partial') {
      partial++;
    } else if (r?.status === 'missed') {
      missed++;
    } else if (r?.status === 'blocked') {
      blocked++;
    } else {
      pending++;
    }
  }

  // 处置动作收集：全量扫描结构化计划（包含历史到期未落定、超5交易日未成交等跨日待办）
  const actions: ControlActionSuggestion[] = [];

  // 1. 全局引擎完整性异常动作生成（交易日 15:15 后的漏扫/滞后/离线均为全局待办）
  if (!engine.available) {
    actions.push({
      signalCode: 'ENGINE_OFFLINE',
      signalName: '引擎服务离线',
      level: 'red',
      bucket: 'today',
      deadline: '发现当日',
      condition: '启动本地 3210 引擎服务',
      actionCode: 'start-engine',
      actionLabel: '检查服务',
      detail: '本地数据服务未启动或无法连接，请在终端执行 npm start',
    });
  } else if (engine.tradingDay && engine.laggedItems.length > 0) {
    if (engine.laggedItems.includes('15:05收盘扫描未落盘')) {
      actions.push({
        signalCode: 'ENGINE_CLOSE_SCAN_LAGGED',
        signalName: '收盘扫描滞后',
        level: 'red',
        bucket: 'today',
        deadline: '当日或次日 09:20 前',
        condition: '补跑收盘扫描与生成日报',
        actionCode: 'rerun-engine',
        actionLabel: '补跑收盘扫描',
        detail: '15:05 收盘扫描未落盘，请立即补跑',
      });
    }
    if (engine.laggedItems.includes('15:15分钟巡检未通过')) {
      actions.push({
        signalCode: 'ENGINE_MINUTES_AUDIT_LAGGED',
        signalName: '分钟巡检未过',
        level: 'red',
        bucket: 'today',
        deadline: '当日收盘后',
        condition: '补写分钟或重跑巡检',
        actionCode: 'rerun-minutes-audit',
        actionLabel: '补跑分钟巡检',
        detail: '15:15 分钟巡检未通过，请检查分时行情源',
      });
    }
    if (engine.laggedItems.includes('15:20卖出协议未运行')) {
      actions.push({
        signalCode: 'ENGINE_SELL_PROTO_LAGGED',
        signalName: '卖出协议未运行',
        level: 'red',
        bucket: 'today',
        deadline: '当日或次日 09:20 前',
        condition: '补跑卖出协议并推演计划',
        actionCode: 'rerun-sell-protocol',
        actionLabel: '补跑卖出协议',
        detail: '15:20 卖出协议未运行，请立即补跑',
      });
    }
    if (engine.laggedItems.includes('15:10分钟数据未落盘')) {
      actions.push({
        signalCode: 'ENGINE_MINUTES_LAGGED',
        signalName: '分钟落盘滞后',
        level: 'yellow',
        bucket: 'pending',
        deadline: '当日或次日收盘前',
        condition: '补写分钟数据',
        actionCode: 'rerun-minutes',
        actionLabel: '补写分钟',
        detail: '15:10 分钟数据未落盘，请立即补写当日分钟',
      });
    }
  }

  // 2. 计划级处置动作收集（包含已归档记录，供前端面板折叠展示）
  for (const p of allStructuredPlans) {
    const r = input.rows.find((row) => row.planId === p.id);
    const relatedTrades = input.trades.filter((t) => t.planId === p.id);
    const isSkip = p.riskReviewDecision === 'manual-skip';
    const hasTrades = relatedTrades.length > 0;
    const hasConflict = isSkip && hasTrades;

    const action = suggestControlAction({ plan: p, row: r, hasConflict });
    if (action) {
      actions.push(action);
    }
  }

  // 排序：红色置顶，黄色次之，绿色已归档末尾
  const levelWeight: Record<ControlSignalLevel, number> = { red: 0, yellow: 1, green: 2 };
  actions.sort((a, b) => (levelWeight[a.level] ?? 2) - (levelWeight[b.level] ?? 2));

  return {
    date: today,
    engine,
    plans: {
      total: todayPlans.length,
      pending,
      filled,
      partial,
      missed,
      blocked,
      manualSkip,
      needsFix,
    },
    ai,
    actions,
  };
}

/** 组装月度收益兑现摘要（纯函数，供前端总控与服务端自动日报共用） */
export function buildMonthlyRealizationSummary(input: {
  plans: ExecPlanLike[];
  trades: ExecTradeLike[];
  rows: ExecRow[];
  month: string;
}): MonthlyRealizationSummary {
  const { month } = input;
  const monthRows = input.rows.filter((r) => r.month === month && !r.orphan);
  const rowPlanIds = new Set(monthRows.map((r) => r.planId));
  const monthPlans = input.plans.filter(
    (p) => isStructuredBsPlan(p) && (rowPlanIds.has(p.id) || (p.execDate ?? p.date ?? '').slice(0, 7) === month),
  );

  const byStatus: Record<ExecPlanStatus, number> = {
    pending: 0,
    filled: 0,
    partial: 0,
    missed: 0,
    blocked: 0,
  };
  let manualSkipCount = 0;
  let unreviewedRiskCount = 0;
  let pendingClosureCount = 0;

  const primaryLeakCounts: Record<LeakType, number> = {
    manualOverride: 0,
    executionLeak: 0,
    riskReview: 0,
    pendingClosure: 0,
    normal: 0,
  };

  const pendingClosureList: Array<{ planId: string; code: string; codeName?: string }> = [];
  const residualList: Array<{ planId: string; code: string; codeName?: string; note: string }> = [];
  const unresolvedAttentionList: Array<{ planId: string; code: string; codeName?: string; level: 'red' | 'yellow'; reason: string }> = [];

  for (const p of monthPlans) {
    const r = monthRows.find((row) => row.planId === p.id);
    const relatedTrades = input.trades.filter((t) => t.planId === p.id);
    const isSkip = p.riskReviewDecision === 'manual-skip';
    const hasTrades = relatedTrades.length > 0;
    const hasConflict = isSkip && hasTrades;

    const leak = classifyExecutionLeak({ row: r, plan: p });
    primaryLeakCounts[leak.primaryLeak]++;

    if (p.riskReviewDecision === 'manual-skip') {
      manualSkipCount++;
    }

    if (p.aiReviewStatus && ['yellow', 'red', 'unknown'].includes(p.aiReviewStatus) && !isRiskReviewCurrent(p)) {
      unreviewedRiskCount++;
    }

    if (r?.status) {
      byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    } else {
      byStatus.pending++;
    }

    if (r?.status === 'pending' || !r) {
      pendingClosureCount++;
      pendingClosureList.push({ planId: p.id, code: p.code || '', codeName: p.codeName });
    } else if (!hasConflict && leak.primaryLeak === 'normal' && r.status !== 'filled') {
      // 已闭环但非成交且未被前四类漏损主归因解释的记录，归入待复盘残差（状态冲突不作为残差）
      residualList.push({
        planId: p.id,
        code: p.code || '',
        codeName: p.codeName,
        note: `状态: ${r.status}`,
      });
    }

    // 收集月报未处理红黄事项（AI 风险未复核、计划到期未落定、状态冲突等）
    const sig = classifyControlSignal({ plan: p, row: r, hasConflict });
    if (sig.level === 'red' || sig.level === 'yellow') {
      // 规则：
      // 1. 红色运营信号（含已成交但 AI 红色风险未复核、伪闭环、冲突等）一律全量纳入；
      // 2. 黄色运营信号中，凡属于 AI 风险未人工复核/已过期，或属于未完全成交/异常状态的，均纳入未处理清单
      const isUnreviewedAi = Boolean(
        p.aiReviewStatus &&
        ['red', 'yellow', 'unknown'].includes(p.aiReviewStatus) &&
        !isRiskReviewCurrent(p),
      );
      const isUnclosedOrAbnormal = r?.status !== 'filled' || sig.primarySignal.includes('冲突') || sig.primarySignal.includes('伪闭环');
      if (sig.level === 'red' || isUnreviewedAi || isUnclosedOrAbnormal) {
        unresolvedAttentionList.push({
          planId: p.id,
          code: p.code || '',
          codeName: p.codeName,
          level: sig.level,
          reason: sig.primarySignal,
        });
      }
    }
  }

  // 滑点统计
  const slips = monthRows.filter((r) => r.slipBp != null).map((r) => r.slipBp!);
  const costs = monthRows
    .map((r) => {
      if (r.basePrice == null || r.fillPrice == null || r.fillQty == null) return null;
      return r.signalType === 'B'
        ? (r.fillPrice - r.basePrice) * r.fillQty
        : (r.basePrice - r.fillPrice) * r.fillQty;
    })
    .filter((v): v is number => v != null);

  const settled = monthRows.filter((r) => r.planQty != null && r.status !== 'pending');
  const missedN = settled.filter((r) => r.status === 'missed' || r.status === 'blocked').length;
  const missRate = settled.length ? +((missedN / settled.length) * 100).toFixed(1) : null;

  const median = (a: number[]): number | null => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const p90 = (a: number[]): number | null => {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)];
  };

  const top = monthRows
    .map((r) => {
      if (r.basePrice == null || r.fillPrice == null || r.fillQty == null) return null;
      const c = r.signalType === 'B' ? (r.fillPrice - r.basePrice) * r.fillQty : (r.basePrice - r.fillPrice) * r.fillQty;
      return { code: r.code, slipBp: r.slipBp ?? 0, costYuan: +c.toFixed(2) };
    })
    .filter((v): v is { code: string; slipBp: number; costYuan: number } => v != null)
    .sort((a, b) => b.costYuan - a.costYuan)[0];

  return {
    month,
    totalPlans: monthPlans.length,
    byStatus,
    manualSkipCount,
    unreviewedRiskCount,
    pendingClosureCount,
    missRate,
    slipMean: slips.length ? +(slips.reduce((a, b) => a + b, 0) / slips.length).toFixed(2) : null,
    slipMedian: median(slips) != null ? +median(slips)!.toFixed(2) : null,
    slipP90: p90(slips) != null ? +p90(slips)!.toFixed(2) : null,
    costYuan: costs.length ? +costs.reduce((a, b) => a + b, 0).toFixed(2) : null,
    topSlip: top || null,
    primaryLeakCounts,
    pendingClosureList,
    residualList,
    unresolvedAttentionList,
  };
}
