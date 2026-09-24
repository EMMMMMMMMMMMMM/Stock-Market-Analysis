/**
 * 月度收益兑现与执行纪律摘要纯逻辑 (monthlyRealization.ts)
 * 供前端总控面板与服务端 15:05 自动日报月初摘要同构复用
 * 
 * 核心红线：
 * 1. 纯逻辑函数，不依赖 React，不发起网络请求；
 * 2. 待复盘残差仅输出清单记录，严禁输出金额与算法成败结论；
 * 3. pending 计划不计入残差，严格进入 pendingClosure。
 */

import type {
  ExecPlanLike,
  ExecPlanStatus,
  ExecRow,
  ExecTradeLike,
} from './executionLedger.ts';
import { isStructuredBsPlan } from './executionLedger.ts';
import { classifyControlSignal } from './controlSignals.ts';
import {
  classifyExecutionLeak,
  isRiskReviewCurrent,
  type LeakType,
} from './profitRealization.ts';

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
      // 严格互斥：仅未被前四类漏损主归因解释的非成交闭环记录，归入待复盘残差（已解释漏损如 blocked/missed 严禁重复计入）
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
