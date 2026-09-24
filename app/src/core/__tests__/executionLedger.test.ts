/**
 * 执行偏差台账纯逻辑单元测试（P2 执行题 · 设计方案_实盘执行偏差台账）
 * 覆盖：滑点买卖双向口径、基准价三级回退与成交锁定优先、signalDate 信号日口径、部分成交、
 * 无 planQty、跨月归属、suspect 超时标记（含长窗不截断）、交易日窗拉取根数、旧数据兼容、
 * 计划删除孤儿行、多笔成交加权、人工终态与派生状态优先级、月度聚合
 * （byStatus/分方向/未成交率分子分母/延迟/Top1 成本）
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  computeExecLedger, execWindowBars, resolveBase, summarizeExecMonthly,
  isStructuredBsPlan, buildStructuredPlanClosurePatch,
  type ExecPlanLike, type ExecTradeLike,
} from '../executionLedger';

/** 构造计划（默认引擎周K B 计划：信号日 09-04 收盘 100，次周首交易日 09-07 执行） */
const plan = (over: Partial<ExecPlanLike> & { id: string }): ExecPlanLike => ({
  source: 'engine', signalType: 'B', code: '600519', codeName: '贵州茅台',
  date: '2026-09-04', sigClose: 100, execDate: '2026-09-07', ...over,
});

/** 构造成交（默认买入 1000 股@100） */
const trade = (over: Partial<ExecTradeLike> & { id: string }): ExecTradeLike => ({
  code: '600519', direction: 'buy', price: 100, qty: 1000, time: '2026-09-07 09:30', ...over,
});

/** 近两周交易日序列（升序，09-07 起执行） */
const T_DAYS = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15'];

/** 生成本地时区安全日期串（toISOString 在东八区会回退一天，禁用） */
const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 生成 n 个连续工作日（升序，从 start 起，跳过周末） */
const weekdays = (start: string, n: number): string[] => {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00`);
  while (out.length < n) {
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) out.push(fmt(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
};

describe('computeExecLedger · 滑点双向口径（正=不利）', () => {
  test('B 计划买贵 1% → +100bp；S 计划卖贱 0.5% → +50bp', () => {
    const rows = computeExecLedger([
      plan({ id: 'p1', planPrice: 100 }),
      plan({ id: 'p2', signalType: 'S', execDate: '2026-09-08', sigClose: 50 }),
    ], [
      trade({ id: 't1', planId: 'p1', price: 101 }),
      trade({ id: 't2', planId: 'p2', direction: 'sell', price: 49.75 }),
    ]);
    const b = rows.find((r) => r.planId === 'p1')!;
    const s = rows.find((r) => r.planId === 'p2')!;
    expect(b.slipBp).toBeCloseTo(100, 5);
    expect(s.slipBp).toBeCloseTo(50, 5);
    expect(b.status).toBe('filled');  // 有 planPrice 无 planQty：有关联成交即 filled
  });

  test('买便宜为负滑点（有利），成本为负数', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planPrice: 100 })], [trade({ id: 't1', planId: 'p1', price: 99 })]);
    expect(rows[0].slipBp).toBeCloseTo(-100, 5);
  });
});

describe('computeExecLedger · 基准价三级回退与锁定优先', () => {
  test('planPrice 优先于 execOpen 与 sigClose', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planPrice: 98, execOpen: 99, sigClose: 100 })], [trade({ id: 't1', planId: 'p1', price: 99 })]);
    expect(rows[0].baseSource).toBe('plan');
    expect(rows[0].basePrice).toBe(98);
    expect(rows[0].slipBp).toBeCloseTo(102.04, 1);
  });

  test('无 planPrice 用 execOpen，再无则 sigClose 兜底', () => {
    const rows = computeExecLedger([plan({ id: 'p1', execOpen: 99 }), plan({ id: 'p2' })], [trade({ id: 't1', planId: 'p1', price: 99 }), trade({ id: 't2', planId: 'p2', price: 100 })]);
    expect(rows.find((r) => r.planId === 'p1')!.baseSource).toBe('open');
    expect(rows.find((r) => r.planId === 'p1')!.basePrice).toBe(99);
    expect(rows.find((r) => r.planId === 'p2')!.baseSource).toBe('close');
    expect(rows.find((r) => r.planId === 'p2')!.slipBp).toBeCloseTo(0, 5);
  });

  test('成交时锁定的 basePrice 优先（计划后续手改 planPrice 不影响口径）', () => {
    const rows = computeExecLedger(
      [plan({ id: 'p1', planPrice: 105, execOpen: 100 })],
      [trade({ id: 't1', planId: 'p1', price: 101, basePrice: 100, baseSource: 'open', baseDate: '2026-09-07' })],
    );
    expect(rows[0].basePrice).toBe(100);
    expect(rows[0].baseSource).toBe('open');
    expect(rows[0].slipBp).toBeCloseTo(100, 5);
  });

  test('三级全缺 → 滑点为 null 不失算', () => {
    const rows = computeExecLedger([plan({ id: 'p1', sigClose: undefined, execDate: '2026-09-07' })], [trade({ id: 't1', planId: 'p1' })]);
    expect(rows[0].basePrice).toBeNull();
    expect(rows[0].slipBp).toBeNull();
  });
});

describe('resolveBase · liveOpen 仅执行日当天可用（防历史回算）', () => {
  test('有 planPrice 时不看 liveOpen', () => {
    expect(resolveBase(plan({ id: 'p', planPrice: 100 }), { liveOpen: 101, liveDate: '2026-09-07' })!.baseSource).toBe('plan');
  });
  test('无 planPrice 无 execOpen：liveOpen 当日可锁定为 open', () => {
    const r = resolveBase(plan({ id: 'p', planPrice: undefined, execOpen: undefined }), { liveOpen: 101.5, liveDate: '2026-09-07' });
    expect(r).toEqual({ basePrice: 101.5, baseSource: 'open', baseDate: '2026-09-07' });
  });
  test('liveOpen 缺失回退 sigClose（base=close）', () => {
    expect(resolveBase(plan({ id: 'p' }), {})!.baseSource).toBe('close');
  });
});

describe('computeExecLedger · 状态派生与完成度', () => {
  test('部分成交：fillQty/planQty < 99% → partial', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planQty: 1000 })], [trade({ id: 't1', planId: 'p1', qty: 600 })]);
    expect(rows[0].status).toBe('partial');
    expect(rows[0].fillRate).toBe(0.6);
  });

  test('完成度 ≥99% 视为 filled（零股容差）', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planQty: 1000 })], [trade({ id: 't1', planId: 'p1', qty: 995 })]);
    expect(rows[0].status).toBe('filled');
    expect(rows[0].fillRate).toBe(0.995);
  });

  test('人工 missed 终态被后来补录的成交覆盖（事实数据优先）', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planQty: 1000, execStatus: 'missed' })], [trade({ id: 't1', planId: 'p1' })]);
    expect(rows[0].status).toBe('filled');
  });

  test('人工 missed 无成交 → 状态保留且不带 suspect 标记', () => {
    const rows = computeExecLedger([plan({ id: 'p1', execStatus: 'missed', missReason: 'limit' })], [], { tradingDays: T_DAYS });
    const r = rows[0];
    expect(r.status).toBe('missed');
    expect(r.suspectMissed).toBe(false);
    expect(r.missReason).toBe('limit');
  });

  test('多笔成交合并：加权价 + 合计数量 + 首笔日期算延迟', () => {
    const rows = computeExecLedger([plan({ id: 'p1', planQty: 2000 })], [
      trade({ id: 't1', planId: 'p1', price: 100, qty: 1000, time: '2026-09-07 09:31' }),
      trade({ id: 't2', planId: 'p1', price: 102, qty: 1000, time: '2026-09-09 14:00' }),
    ]);
    expect(rows[0].fillPrice).toBe(101);
    expect(rows[0].fillQty).toBe(2000);
    expect(rows[0].delayDays).toBe(0);   // 首笔 09-07 = execDate
    expect(rows[0].status).toBe('filled');
  });

  test('延迟天数：首笔成交晚于 execDate 2 个自然日', () => {
    const rows = computeExecLedger([plan({ id: 'p1' })], [trade({ id: 't1', planId: 'p1', time: '2026-09-09 10:00' })]);
    expect(rows[0].delayDays).toBe(2);
  });
});

describe('computeExecLedger · suspect 超时与旧数据兼容', () => {
  test('execDate 后 ≥5 个交易日无成交 → suspectMissed 提示人工确认', () => {
    const rows = computeExecLedger([plan({ id: 'p1' })], [], { tradingDays: T_DAYS });
    expect(rows[0].status).toBe('pending');
    expect(rows[0].suspectMissed).toBe(true);
  });

  test('execDate 后仅 4 个交易日 → 不标记', () => {
    const rows = computeExecLedger([plan({ id: 'p1' })], [], { tradingDays: T_DAYS.slice(0, 5) });
    expect(rows[0].suspectMissed).toBe(false);
  });

  test('execDate 早于 40 个交易日前仍能触发（长窗覆盖，防 40 根拉取截断）', () => {
    const days = weekdays('2026-05-11', 100);   // 100 个连续交易日，execDate 取首日
    const rows = computeExecLedger([plan({ id: 'p1', execDate: days[0] })], [], { tradingDays: days });
    expect(rows[0].suspectMissed).toBe(true);   // 其后 99 个交易日 ≥ 5
  });

  test('旧结构计划（无 sigClose/execDate/planPrice）不入账，旧成交不受影响', () => {
    const rows = computeExecLedger(
      [plan({ id: 'old', sigClose: undefined, execDate: undefined }), plan({ id: 'p1' })],
      [trade({ id: 't1', planId: 'old' }), trade({ id: 't2', planId: 'p1' })],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].planId).toBe('p1');
  });

  test('手写计划与 T 计划不入账；方向/代码不匹配的关联成交忽略', () => {
    const rows = computeExecLedger([
      plan({ id: 'pm', source: 'manual' }),
      plan({ id: 'pt', signalType: 'T-buy' }),
      plan({ id: 'p1' }),
    ], [
      trade({ id: 't1', planId: 'p1', direction: 'sell' }),   // B 计划配卖出成交 → 不关联
      trade({ id: 't2', planId: 'p1', code: '000001' }),       // 代码不匹配 → 不关联
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].planId).toBe('p1');
    expect(rows[0].status).toBe('pending');
    expect(rows[0].fillQty).toBeNull();
  });
});

describe('execWindowBars · 疑未成交判定窗拉取根数（动态拉足）', () => {
  const TODAY = new Date('2026-09-10T12:00:00');
  test('无 execDate / execDate 在未来 → 下限 40 根', () => {
    expect(execWindowBars(undefined, TODAY)).toBe(40);
    expect(execWindowBars('2026-09-20', TODAY)).toBe(40);
  });
  test('近期 execDate（自然日内）→ 仍取下限 40', () => {
    expect(execWindowBars('2026-09-08', TODAY)).toBe(40);
  });
  test('久远 execDate 按自然日 ×5/7 折算 +10 根缓冲拉足长窗', () => {
    // 100 自然日前（2026-06-02 → 09-10）→ ceil(100×5/7)+10 = 82 根，覆盖 ~70 个真实交易日
    expect(execWindowBars('2026-06-02', TODAY)).toBeGreaterThanOrEqual(82);
    // 一年前 → ≥ 271 根，覆盖全年 ~244 个交易日
    expect(execWindowBars('2025-09-10', TODAY)).toBeGreaterThanOrEqual(271);
  });
});

describe('signalDate · 信号日口径（不冒用计划创建日）', () => {
  test('sigDate 取 signalDate；旧数据无 signalDate 回退计划创建日', () => {
    const rows = computeExecLedger([
      plan({ id: 'p1', date: '2026-09-09', signalDate: '2026-09-04' }),   // tick 补跑：创建晚于信号
      plan({ id: 'p2', date: '2026-09-04' }),                              // 旧数据无 signalDate
    ], []);
    expect(rows[0].sigDate).toBe('2026-09-04');
    expect(rows[1].sigDate).toBe('2026-09-04');
  });

  test('close 兜底档 baseDate 取 signalDate（非计划创建日）', () => {
    expect(resolveBase(plan({ id: 'p', date: '2026-09-09', signalDate: '2026-09-04' })))
      .toEqual({ basePrice: 100, baseSource: 'close', baseDate: '2026-09-04' });
  });
});

describe('computeExecLedger · 计划删除后的孤儿行', () => {
  test('关联计划已删：凭成交冗余锁定字段复算滑点', () => {
    const rows = computeExecLedger([], [
      trade({ id: 't1', planId: 'pGone', price: 101, basePrice: 100, baseSource: 'open', baseDate: '2026-09-07' }),
      trade({ id: 't2', planId: 'pGone', price: 102, qty: 500, time: '2026-09-08 10:00' }),
    ]);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r.orphan).toBe(true);
    expect(r.planId).toBe('pGone');
    expect(r.signalType).toBe('B');
    expect(r.fillPrice).toBeCloseTo(101.333, 2);   // (101×1000 + 102×500) / 1500
    expect(r.basePrice).toBe(100);
    expect(r.slipBp).toBeCloseTo(133.33, 1);
    expect(r.status).toBe('filled');
    expect(r.month).toBe('2026-09');
  });

  test('孤儿成交无锁定基准且无计划可回退 → 滑点 null', () => {
    const rows = computeExecLedger([], [trade({ id: 't1', planId: 'pGone' })]);
    expect(rows[0].slipBp).toBeNull();
  });
});

describe('computeExecLedger · 月度归属', () => {
  test('有成交按首笔成交日归属；missed 按 execDate 归属', () => {
    const rows = computeExecLedger([
      plan({ id: 'p1', execDate: '2026-08-31', execStatus: 'missed' }),
      plan({ id: 'p2', execDate: '2026-08-31' }),
    ], [
      trade({ id: 't2', planId: 'p2', time: '2026-09-01 09:30' }),
    ]);
    expect(rows.find((r) => r.planId === 'p1')!.month).toBe('2026-08');
    expect(rows.find((r) => r.planId === 'p2')!.month).toBe('2026-09');
  });

  test('execDate 缺失的未成交按计划归属日兜底', () => {
    const rows = computeExecLedger([plan({ id: 'p1', execDate: undefined })], []);
    expect(rows[0].month).toBe('2026-09');
  });
});

describe('summarizeExecMonthly · 月度聚合', () => {
  const rows = computeExecLedger([
    plan({ id: 'p1', planQty: 1000, planPrice: 100 }),                                        // B 买贵 1% 成本 +1000 元
    plan({ id: 'p2', signalType: 'S', execDate: '2026-09-07', sigClose: 50, planQty: 2000, planPrice: 50 }), // S 卖贱 2% 成本 +2000 元
    plan({ id: 'p3', execDate: '2026-09-07', planQty: 800, execStatus: 'missed' }),           // 人工确认未成交
    plan({ id: 'p4', execDate: '2026-09-07' }),                                               // pending 不进未成交率分母
  ], [
    trade({ id: 't1', planId: 'p1', price: 101, qty: 1000 }),
    trade({ id: 't2', planId: 'p2', direction: 'sell', price: 49, qty: 2000, time: '2026-09-09 14:00' }),
  ]);
  const ms = summarizeExecMonthly(rows);

  test('单月聚合：状态计数 + 分方向滑点 + 合并口径', () => {
    expect(ms).toHaveLength(1);
    const m = ms[0];
    expect(m.month).toBe('2026-09');
    expect(m.total).toBe(4);
    expect(m.byStatus).toEqual({ pending: 1, filled: 2, partial: 0, missed: 1, blocked: 0 });
    expect(m.buy).toMatchObject({ n: 1, slipMean: 100, slipMedian: 100, slipP90: 100, costYuan: 1000 });
    expect(m.sell).toMatchObject({ n: 1, slipMean: 200, costYuan: 2000 });
    expect(m.merged).toMatchObject({ n: 2, costYuan: 3000 });
    expect(m.merged.slipMean).toBeCloseTo(150, 5);
  });

  test('未成交率 = missed/(非 pending 且有 planQty)；延迟均值只计有成交行', () => {
    const m = ms[0];
    expect(m.missRate).toBeCloseTo(33.3, 1);   // 1 missed / (p1 p2 p3 三行有 planQty 非 pending)
    expect(m.delayMean).toBe(1);               // p1 延迟 0 天、p2 延迟 2 天 → 均值 1
  });

  test('无 planQty 的 missed 不进分子也不进分母（分子仅取 settled 集合）', () => {
    const rows = computeExecLedger([
      plan({ id: 'p1', planQty: 1000, planPrice: 100 }),                              // filled，有 planQty
      plan({ id: 'p2', execDate: '2026-09-07', planQty: 800, execStatus: 'missed' }), // missed，有 planQty
      plan({ id: 'p3', execDate: '2026-09-07', execStatus: 'missed' }),               // missed，无 planQty
    ], [trade({ id: 't1', planId: 'p1', price: 101, qty: 1000 })]);
    const m = summarizeExecMonthly(rows)[0];
    expect(m.missRate).toBeCloseTo(50, 1);   // 1/2，而非把 p3 混进分子的 2/2
  });

  test('滑点成本 Top1 单：S 计划 2000 元', () => {
    expect(ms[0].topSlip).toEqual({ code: '600519', slipBp: 200, costYuan: 2000 });
  });

  test('空台账与无滑点月份均输出 null 而非 NaN', () => {
    expect(summarizeExecMonthly([])).toEqual([]);
    const onlyPending = summarizeExecMonthly(computeExecLedger([plan({ id: 'p1' })], []));
    expect(onlyPending[0].buy.slipMean).toBeNull();
    expect(onlyPending[0].missRate).toBeNull();
    expect(onlyPending[0].topSlip).toBeNull();
  });
});

describe('isStructuredBsPlan · 结构化引擎 B/S 计划统一判定', () => {
  test('引擎周K与日K B/S 计划返回 true', () => {
    expect(isStructuredBsPlan({ source: 'engine', signalType: 'B' })).toBe(true);
    expect(isStructuredBsPlan({ source: 'engine', signalType: 'S' })).toBe(true);
  });

  test('手写计划、T 操作计划与空对象返回 false', () => {
    expect(isStructuredBsPlan({ source: 'manual', signalType: 'B' })).toBe(false);
    expect(isStructuredBsPlan({ source: 'engine', signalType: 'T-buy' })).toBe(false);
    expect(isStructuredBsPlan({ source: 'engine', signalType: 'T-sell' })).toBe(false);
    expect(isStructuredBsPlan(null)).toBe(false);
    expect(isStructuredBsPlan(undefined)).toBe(false);
    expect(isStructuredBsPlan({ source: 'engine' } as any)).toBe(false);
  });
});

describe('buildStructuredPlanClosurePatch · 闭环 patch 纯函数', () => {
  let origStorage: any;
  const mockStore: Record<string, string> = {};

  beforeEach(() => {
    origStorage = (globalThis as any).localStorage;
    mockStore.SR_ROLLOUT_STAGE = '3';
    (globalThis as any).localStorage = {
      getItem: (k: string) => mockStore[k] ?? null,
      setItem: (k: string, v: string) => { mockStore[k] = v; },
      removeItem: (k: string) => { delete mockStore[k]; },
      clear: () => { Object.keys(mockStore).forEach((k) => delete mockStore[k]); },
    };
  });

  afterEach(() => {
    (globalThis as any).localStorage = origStorage;
  });

  test('filled: 生成 execStatus=filled 与 done=true，在阶段 3 支持回写开盘价 (P1)', () => {
    const p1 = buildStructuredPlanClosurePatch('filled');
    expect(p1).toEqual({ execStatus: 'filled', done: true });

    const p2 = buildStructuredPlanClosurePatch('filled', { liveOpen: 105.1234 });
    expect(p2).toEqual({ execStatus: 'filled', done: true, execOpen: 105.123 });
  });

  test('missed: 生成 execStatus=missed、指定原因与 done=true', () => {
    const p = buildStructuredPlanClosurePatch('missed', { reason: 'liquidity' });
    expect(p).toEqual({ execStatus: 'missed', missReason: 'liquidity', done: true });

    const defaultP = buildStructuredPlanClosurePatch('missed');
    expect(defaultP).toEqual({ execStatus: 'missed', missReason: 'gaveup', done: true });
  });

  test('blocked: 生成 execStatus=blocked、missReason=limit 与 done=true', () => {
    const p = buildStructuredPlanClosurePatch('blocked');
    expect(p).toEqual({ execStatus: 'blocked', missReason: 'limit', done: true });
  });

  test('manual-skip: 生成人工跳过完整审计字段与 done=true', () => {
    const p = buildStructuredPlanClosurePatch('manual-skip', {
      aiSnapshotId: 'snp_001',
      note: '重大基本面暴雷跳过',
    });
    expect(p).toMatchObject({
      riskReviewDecision: 'manual-skip',
      riskReviewSnapshotId: 'snp_001',
      riskReviewNote: '重大基本面暴雷跳过',
      execStatus: 'missed',
      missReason: 'gaveup',
      done: true,
    });
    expect(typeof (p as any).riskReviewedAt).toBe('string');
  });

  test('reopen: 无成交时可撤销为未闭环；有成交时禁止撤销', () => {
    const pNoTrade = buildStructuredPlanClosurePatch('reopen', { hasTrades: false });
    expect(pNoTrade).toEqual({ execStatus: 'pending', missReason: null, done: false });

    const pWithTrade = buildStructuredPlanClosurePatch('reopen', { hasTrades: true });
    expect(pWithTrade).toEqual({});
  });

  test('降级模式（SR_STRUCTURED_PATCH_ENABLED=false）下仍保持 execStatus 与 done 一致，且剥离扩展字段', () => {
    const store: Record<string, string> = { SR_STRUCTURED_PATCH_ENABLED: 'false' };
    const origStorage = globalThis.localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    };
    try {
      const pFilled = buildStructuredPlanClosurePatch('filled', { liveOpen: 105.2 });
      expect(pFilled).toEqual({ execStatus: 'filled', done: true });
      expect((pFilled as any).execOpen).toBeUndefined();

      const pMissed = buildStructuredPlanClosurePatch('missed', { reason: 'gaveup' });
      expect(pMissed).toEqual({ execStatus: 'missed', missReason: 'gaveup', done: true });

      const pSkip = buildStructuredPlanClosurePatch('manual-skip', { aiSnapshotId: 'snp', note: '跳过' });
      expect(pSkip.execStatus).toBe('missed');
      expect(pSkip.missReason).toBe('gaveup');
      expect(pSkip.done).toBe(true);
      expect(pSkip.riskReviewDecision).toBe('manual-skip');
      expect(pSkip.riskReviewSnapshotId).toBe('snp');
      expect(pSkip.riskReviewedAt).toBeDefined();

      const pReopen = buildStructuredPlanClosurePatch('reopen', { hasTrades: false });
      expect(pReopen).toEqual({ execStatus: 'pending', missReason: null, done: false });
    } finally {
      (globalThis as any).localStorage = origStorage;
    }
  });
});

describe('computeExecLedger · execOpen 透传', () => {
  test('透传 plan.execOpen 到 ExecRow，孤儿行 execOpen 为 null', () => {
    const rows = computeExecLedger([
      plan({ id: 'p1', execOpen: 99.5 }),
      plan({ id: 'p2' }),
    ], [
      trade({ id: 'tOrphan', planId: 'pGone', price: 10 }),
    ]);
    const r1 = rows.find((r) => r.planId === 'p1')!;
    const r2 = rows.find((r) => r.planId === 'p2')!;
    const rOrphan = rows.find((r) => r.planId === 'pGone')!;

    expect(r1.execOpen).toBe(99.5);
    expect(r2.execOpen).toBeNull();
    expect(rOrphan.execOpen).toBeNull();
  });
});
