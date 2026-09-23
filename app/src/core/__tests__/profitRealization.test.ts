/**
 * 实盘收益兑现总控与执行纪律闭环纯逻辑单元测试 (profitRealization.test.ts)
 * 覆盖：
 * 1. 空数据与服务不可用兜底
 * 2. 引擎完整性总结（收盘扫描、分钟落盘、卖出协议、分钟巡检、交易日与非交易日边界）
 * 3. AI 复核版本匹配（有效、过期、快照缺失）与统计
 * 4. 漏损多标签与主漏损归因（优先级：manualOverride > executionLeak > riskReview > pendingClosure > normal）
 * 5. 运营红黄绿信号分类与最高颜色优先级
 * 6. 处置动作建议（时限、闭环条件、三组分桶：today / pending / archived）
 * 7. 每日总控看板数据组装（含冲突状态）
 * 8. 月度收益兑现摘要（待落定清单、待复盘残差仅输出清单/数量，不输出金额与算法裁定）
 */

import { describe, expect, test } from 'vitest';
import {
  isRiskReviewCurrent,
  summarizeEngineCompleteness,
  classifyExecutionLeak,
  summarizeAiReview,
  classifyControlSignal,
  suggestControlAction,
  buildDailyDisciplineSummary,
  buildMonthlyRealizationSummary,
} from '../profitRealization';
import type { ExecPlanLike, ExecRow, ExecTradeLike } from '../executionLedger';

const makePlan = (over: Partial<ExecPlanLike> & { id: string }): ExecPlanLike => ({
  source: 'engine',
  signalType: 'B',
  code: '600519',
  codeName: '贵州茅台',
  date: '2026-09-23',
  execDate: '2026-09-23',
  sigClose: 1600,
  ...over,
});

const makeRow = (over: Partial<ExecRow> & { planId: string }): ExecRow => ({
  orphan: false,
  code: '600519',
  signalType: 'B',
  sigDate: '2026-09-22',
  execDate: '2026-09-23',
  sigClose: 1600,
  execOpen: 1610,
  planPrice: 1600,
  planQty: 1000,
  basePrice: 1600,
  baseSource: 'plan',
  fillPrice: 1605,
  fillQty: 1000,
  fillAmount: 1605000,
  slipBp: 31.25,
  fillRate: 1,
  delayDays: 0,
  status: 'filled',
  suspectMissed: false,
  tradeIds: ['t1'],
  month: '2026-09',
  ...over,
});

describe('isRiskReviewCurrent · AI 人工复核快照版本判定', () => {
  test('快照 ID 一致时返回 true', () => {
    const p = makePlan({
      id: 'p1',
      aiSnapshotId: 'snp_001',
      riskReviewSnapshotId: 'snp_001',
    });
    expect(isRiskReviewCurrent(p)).toBe(true);
  });

  test('快照 ID 不一致或缺失时返回 false', () => {
    expect(isRiskReviewCurrent(makePlan({ id: 'p1', aiSnapshotId: 'snp_001', riskReviewSnapshotId: 'snp_002' }))).toBe(false);
    expect(isRiskReviewCurrent(makePlan({ id: 'p1', aiSnapshotId: 'snp_001' }))).toBe(false);
    expect(isRiskReviewCurrent(makePlan({ id: 'p1', riskReviewSnapshotId: 'snp_001' }))).toBe(false);
    expect(isRiskReviewCurrent(null)).toBe(false);
  });
});

describe('summarizeEngineCompleteness · 引擎完整性总结', () => {
  const TODAY = '2026-09-23';

  test('服务不可用时输出 red 级离线告警', () => {
    const res = summarizeEngineCompleteness(null, TODAY);
    expect(res.available).toBe(false);
    expect(res.level).toBe('red');
    expect(res.laggedItems).toContain('引擎服务离线');
  });

  test('非交易日即使无落盘也不误报红警', () => {
    const nonTradingStatus = {
      available: true,
      tradingDay: false,
      persisted: {},
    };
    const now1600 = new Date(`${TODAY}T16:00:00`);
    const res = summarizeEngineCompleteness(nonTradingStatus, TODAY, now1600);
    expect(res.tradingDay).toBe(false);
    expect(res.isLagged).toBe(false);
    expect(res.level).toBe('green');
  });

  test('交易日 15:15 后收盘扫描未落盘触发 red 告警', () => {
    const laggedStatus = {
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-22',
        lastMinutesDate: TODAY,
      },
    };
    const now1520 = new Date(`${TODAY}T15:20:00`);
    const res = summarizeEngineCompleteness(laggedStatus, TODAY, now1520);
    expect(res.closeScanOk).toBe(false);
    expect(res.isLagged).toBe(true);
    expect(res.level).toBe('red');
    expect(res.laggedItems[0]).toContain('收盘扫描未落盘');
  });

  test('交易日 15:15 后分钟巡检未过或 15:20 后卖出协议未跑触发 red 告警', () => {
    const auditLagged = {
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: TODAY,
        lastMinutesDate: TODAY,
        lastMinutesAuditDate: '2026-09-22', // 巡检未通过
      },
    };
    const now1516 = new Date(`${TODAY}T15:16:00`);
    const resAudit = summarizeEngineCompleteness(auditLagged, TODAY, now1516);
    expect(resAudit.level).toBe('red');
    expect(resAudit.laggedItems).toContain('15:15分钟巡检未通过');

    const sellProtoLagged = {
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: TODAY,
        lastMinutesDate: TODAY,
        lastMinutesAuditDate: TODAY,
        lastSellProtoDate: '2026-09-22', // 卖出协议未跑
      },
    };
    const now1525 = new Date(`${TODAY}T15:25:00`);
    const resSell = summarizeEngineCompleteness(sellProtoLagged, TODAY, now1525);
    expect(resSell.level).toBe('red');
    expect(resSell.laggedItems).toContain('15:20卖出协议未运行');
  });

  test('交易日全部按时完成输出 green 正常', () => {
    const okStatus = {
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: TODAY,
        lastMinutesDate: TODAY,
        lastMinutesAuditDate: TODAY,
        lastSellProtoDate: TODAY,
      },
    };
    const now1530 = new Date(`${TODAY}T15:30:00`);
    const res = summarizeEngineCompleteness(okStatus, TODAY, now1530);
    expect(res.isLagged).toBe(false);
    expect(res.level).toBe('green');
  });
});

describe('classifyExecutionLeak · 漏损多标签与主归因优先级', () => {
  test('优先级 manualOverride > executionLeak > riskReview > pendingClosure > normal', () => {
    // 同时满足人工跳过、高滑点、未复核风险
    const plan = makePlan({
      id: 'p1',
      riskReviewDecision: 'manual-skip',
      aiReviewStatus: 'red',
      aiSnapshotId: 'snp1',
      // 未复核
    });
    const row = makeRow({
      planId: 'p1',
      status: 'missed',
      slipBp: 200,
    });
    const leak = classifyExecutionLeak({ row, plan });
    expect(leak.leakTags).toContain('manualOverride');
    expect(leak.leakTags).toContain('executionLeak');
    expect(leak.leakTags).toContain('riskReview');
    expect(leak.primaryLeak).toBe('manualOverride');
  });

  test('无人工跳过但有未成交时，主归因为 executionLeak', () => {
    const plan = makePlan({ id: 'p2', aiReviewStatus: 'green' });
    const row = makeRow({ planId: 'p2', status: 'missed', missReason: 'price' });
    const leak = classifyExecutionLeak({ row, plan });
    expect(leak.primaryLeak).toBe('executionLeak');
  });

  test('正常闭环且无风险时，主归因为 normal', () => {
    const plan = makePlan({ id: 'p3', aiReviewStatus: 'green' });
    const row = makeRow({ planId: 'p3', status: 'filled', slipBp: 20 });
    const leak = classifyExecutionLeak({ row, plan });
    expect(leak.primaryLeak).toBe('normal');
  });
});

describe('summarizeAiReview · AI 复核统计', () => {
  test('统计黄/红/未知风险数、已复核数与过期数', () => {
    const plans = [
      makePlan({ id: 'p1', aiReviewStatus: 'green' }),
      makePlan({ id: 'p2', aiReviewStatus: 'red', aiSnapshotId: 's1', riskReviewSnapshotId: 's1' }), // 已复核
      makePlan({ id: 'p3', aiReviewStatus: 'yellow', aiSnapshotId: 's2' }), // 未复核
      makePlan({ id: 'p4', aiReviewStatus: 'unknown', aiSnapshotId: 's3', riskReviewSnapshotId: 'old' }), // 过期
      makePlan({ id: 'p5', source: 'manual', aiReviewStatus: 'red' }), // 手写计划不计入
    ];
    const stat = summarizeAiReview(plans);
    expect(stat.totalRisks).toBe(3);
    expect(stat.reviewed).toBe(1);
    expect(stat.unreviewed).toBe(2);
    expect(stat.expired).toBe(1);
  });
});

describe('classifyControlSignal & suggestControlAction · 运营信号与动作建议', () => {
  test('状态冲突（人工跳过又有成交）触发 red 且归入 today 桶', () => {
    const plan = makePlan({ id: 'p1', riskReviewDecision: 'manual-skip' });
    const row = makeRow({ planId: 'p1', status: 'filled', tradeIds: ['t1'] });
    const signal = classifyControlSignal({ plan, row, hasConflict: true });
    expect(signal.level).toBe('red');
    expect(signal.primarySignal).toBe('计划状态冲突');

    const action = suggestControlAction({ plan, row, hasConflict: true });
    expect(action).not.toBeNull();
    expect(action?.level).toBe('red');
    expect(action?.bucket).toBe('today');
    expect(action?.actionCode).toBe('fix-conflict');
  });

  test('AI 红色未复核触发 red 且归入 today 桶', () => {
    const plan = makePlan({ id: 'p2', aiReviewStatus: 'red', aiSnapshotId: 'snp1' });
    const row = makeRow({ planId: 'p2', status: 'pending' });
    const action = suggestControlAction({ plan, row });
    expect(action?.level).toBe('red');
    expect(action?.bucket).toBe('today');
    expect(action?.actionCode).toBe('risk-review');
  });

  test('AI 黄色未复核触发 yellow 且归入 pending 桶', () => {
    const plan = makePlan({ id: 'p3', aiReviewStatus: 'yellow', aiSnapshotId: 'snp2' });
    const action = suggestControlAction({ plan });
    expect(action?.level).toBe('yellow');
    expect(action?.bucket).toBe('pending');
    expect(action?.actionCode).toBe('risk-review');
  });

  test('正常闭环归入 archived 桶', () => {
    const plan = makePlan({ id: 'p4' });
    const row = makeRow({ planId: 'p4', status: 'filled' });
    const action = suggestControlAction({ plan, row });
    expect(action?.level).toBe('green');
    expect(action?.bucket).toBe('archived');
  });
});

describe('buildDailyDisciplineSummary · 每日总控看板数据组装', () => {
  const TODAY = '2026-09-23';

  test('组装今日闭环进度与动作分类', () => {
    const plans = [
      makePlan({ id: 'p1', date: TODAY, aiReviewStatus: 'red', aiSnapshotId: 's1' }),
      makePlan({ id: 'p2', date: TODAY, riskReviewDecision: 'manual-skip' }),
      makePlan({ id: 'p3', date: TODAY, done: true }),
    ];
    const rows = [
      makeRow({ planId: 'p1', status: 'pending', tradeIds: [] }),
      makeRow({ planId: 'p2', status: 'missed', missReason: 'gaveup', tradeIds: [] }),
      makeRow({ planId: 'p3', status: 'filled', tradeIds: ['t1'] }),
    ];
    const trades: ExecTradeLike[] = [
      { id: 't1', planId: 'p3', code: '600519', direction: 'buy', price: 1600, qty: 100, time: `${TODAY} 09:35` },
    ];

    const summary = buildDailyDisciplineSummary({
      plans,
      trades,
      rows,
      today: TODAY,
      engineStatus: { available: true, tradingDay: true, persisted: { closeScanDate: TODAY } },
    });

    expect(summary.plans.total).toBe(3);
    expect(summary.plans.filled).toBe(1);
    expect(summary.plans.manualSkip).toBe(1);
    expect(summary.plans.pending).toBe(1);
    expect(summary.actions.length).toBeGreaterThan(0);
    // 红色信号排在最前
    expect(summary.actions[0].level).toBe('red');
  });
});

describe('buildMonthlyRealizationSummary · 月度收益兑现摘要', () => {
  const MONTH = '2026-09';

  test('月度聚合统计主归因标签，残差仅输出清单不输出金额', () => {
    const plans = [
      makePlan({ id: 'p1', date: '2026-09-10', riskReviewDecision: 'manual-skip' }),
      makePlan({ id: 'p2', date: '2026-09-11', sigClose: 100, planPrice: 100, planQty: 1000 }),
      makePlan({ id: 'p3', date: '2026-09-12' }),
    ];
    const rows = [
      makeRow({ planId: 'p1', month: MONTH, status: 'missed', missReason: 'gaveup' }),
      makeRow({ planId: 'p2', month: MONTH, status: 'filled', basePrice: 100, fillPrice: 101, fillQty: 1000, slipBp: 100 }),
      makeRow({ planId: 'p3', month: MONTH, status: 'pending', tradeIds: [] }),
    ];
    const trades: ExecTradeLike[] = [
      { id: 't1', planId: 'p2', code: '600519', direction: 'buy', price: 101, qty: 1000, time: '2026-09-11 09:30' },
    ];

    const monthly = buildMonthlyRealizationSummary({
      plans,
      trades,
      rows,
      month: MONTH,
    });

    expect(monthly.month).toBe(MONTH);
    expect(monthly.totalPlans).toBe(3);
    expect(monthly.manualSkipCount).toBe(1);
    expect(monthly.pendingClosureCount).toBe(1);
    expect(monthly.primaryLeakCounts.manualOverride).toBe(1);
    expect(monthly.primaryLeakCounts.pendingClosure).toBe(1);
    expect(monthly.pendingClosureList[0].planId).toBe('p3');

    // 验证残差列表不含有金额和收益率字段
    for (const r of monthly.residualList) {
      expect((r as any).pnl).toBeUndefined();
      expect((r as any).lossAmount).toBeUndefined();
    }

    // 验证未处理红黄事项清单输出
    expect(monthly.unresolvedAttentionList).toBeDefined();
    expect(monthly.unresolvedAttentionList.length).toBeGreaterThan(0);
    // p3 为待落定计划，应被纳入未处理事项
    expect(monthly.unresolvedAttentionList.some((x) => x.planId === 'p3')).toBe(true);
  });

  test('已成交但 AI 红色风险仍未复核的计划必须进入月报红黄事项清单', () => {
    const plans = [
      makePlan({
        id: 'p_filled_ai_red',
        code: '600000',
        codeName: '浦发银行',
        date: '2026-09-15',
        aiReviewStatus: 'red',
        aiSnapshotId: 'snap_v1',
        riskReviewDecision: undefined, // 尚未人工复核
      }),
    ];
    const rows = [
      makeRow({
        planId: 'p_filled_ai_red',
        month: MONTH,
        status: 'filled',
        tradeIds: ['t_pf'],
        basePrice: 10,
        fillPrice: 10.05,
        fillQty: 2000,
      }),
    ];
    const trades: ExecTradeLike[] = [
      { id: 't_pf', planId: 'p_filled_ai_red', code: '600000', direction: 'buy', price: 10.05, qty: 2000, time: '2026-09-15 09:35' },
    ];

    const monthly = buildMonthlyRealizationSummary({
      plans,
      trades,
      rows,
      month: MONTH,
    });

    // 严谨验证：即使 status 为 filled，由于 AI 红色风险未人工复核，必须被收录进未处理清单
    const hit = monthly.unresolvedAttentionList.find((x) => x.planId === 'p_filled_ai_red');
    expect(hit).toBeDefined();
    expect(hit?.level).toBe('red');
    expect(hit?.reason).toContain('AI 红色风险');
  });
});

