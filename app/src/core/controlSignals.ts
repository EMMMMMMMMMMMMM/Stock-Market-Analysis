/**
 * 运营红黄绿信号与处置建议模块 (controlSignals.ts)
 * 纯逻辑层：负责收益兑现总控运营信号字典判定与处置建议生成
 * 
 * 核心原则：
 * 1. 纯逻辑层，绝不调用 React、不发请求、不读写本地文件；
 * 2. 运营信号仅影响展示优先级与提醒，绝不自动下单或修改底层 B/S 信号规则。
 */

import type { ExecPlanLike, ExecRow } from './executionLedger.ts';
import { isRiskReviewCurrent } from './profitRealization.ts';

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
  closureCondition?: string;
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
      closureCondition: '已进入终态',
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
      closureCondition: '修正关联成交或清除人工跳过标记',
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
      closureCondition: '写入当前快照版本的人工复核决策',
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
      closureCondition: '写入当前快照版本的人工复核决策',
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
      closureCondition: '执行台账中落定为未成交或补录成交',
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
    closureCondition: '进入明确终态或完成排查',
  };
}
