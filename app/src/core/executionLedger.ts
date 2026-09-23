/**
 * 实盘执行偏差台账纯逻辑（P2 执行题 · 设计方案_实盘执行偏差台账）
 * - 输入为 workbench.json plans（引擎 B/S 计划）与 account.json trades（实际成交）的最小结构投影，
 *   core 层不依赖 api/stores、不做网络请求、不用实时行情回算历史开盘价（开盘价闭环约束）
 * - 基准价三级回退：手填 planPrice → 执行日开盘快照 execOpen → 信号K线收盘 sigClose 兜底；
 *   成交记录已锁定 basePrice 时以锁定值为准（防计划删除/字段变更后口径漂移）
 * - 滑点正方向 = 不利（买贵/卖贱），单位 bp；filled/partial 由关联成交派生，missed/blocked 为人工终态
 * - 月度归属：有成交按首笔成交日；未成交按 execDate；均缺失按计划归属日
 * - 台账属观察层：输出不构成任何买卖规则依据
 */

/** 计划执行状态（missed/blocked 为人工确认终态，filled/partial 由成交派生） */
export type ExecPlanStatus = 'pending' | 'filled' | 'partial' | 'missed' | 'blocked';

/** 未成交原因（涨跌停/价格放弃/流动性/主动放弃）；null=撤销落定时显式清除 */
export type ExecMissReason = 'limit' | 'price' | 'liquidity' | 'gaveup';

/** 计划来源细分：周K正式 B/S、卖出协议日K S、止损类 S */
export type ExecSignalScope = 'weekly' | 'daily-protocol' | 'stop';

/** 基准价来源（月报与台账展示必须显式标注） */
export type BaseSource = 'plan' | 'open' | 'close';

/** 台账计划输入（PlanItem 的最小结构投影，含增量可选字段） */
export interface ExecPlanLike {
  id: string;
  code?: string;
  codeName?: string;
  source?: 'manual' | 'engine';
  signalType?: 'B' | 'S' | 'T-buy' | 'T-sell';
  date?: string;             // 计划创建日 YYYY-MM-DD（非信号日）
  signalDate?: string;       // 信号K线归属日（周K=信号周收盘日/协议日K=信号日；引擎补跑等场景可晚于信号日创建）
  sigClose?: number;         // 信号K线收盘价（引擎写入）
  execDate?: string;         // 预期执行日（交易日历口径）
  execOpen?: number;         // 执行日开盘价快照
  planPrice?: number;        // 手填挂单价
  planQty?: number;          // 手填计划数量
  execStatus?: ExecPlanStatus;
  missReason?: ExecMissReason | null;  // null=撤销落定时显式清除（HTTP JSON 传输会丢弃 undefined，清字段必须传 null）
  signalScope?: ExecSignalScope;
  done?: boolean;
  // —— AI 人工复核与排雷字段最小投影 ——
  aiSnapshotId?: string;
  aiReviewStatus?: 'green' | 'yellow' | 'red' | 'unknown';
  aiReviewedAt?: string;
  riskReviewedAt?: string;
  riskReviewDecision?: 'execute' | 'watch' | 'manual-skip';
  riskReviewNote?: string;
  riskReviewSnapshotId?: string;
}

/** 台账成交输入（TradeRecord 的最小结构投影） */
export interface ExecTradeLike {
  id: string;
  code: string;
  direction: 'buy' | 'sell';
  price: number;
  qty: number;
  time: string;              // "YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm"
  planId?: string;
  basePrice?: number;        // 关联成交时锁定的基准价
  baseSource?: BaseSource;
  baseDate?: string;
}

/** 逐笔台账行 */
export interface ExecRow {
  planId: string;
  orphan: boolean;           // 计划已删，凭成交记录冗余字段复算
  code: string;
  codeName?: string;
  signalType: 'B' | 'S';
  signalScope?: ExecSignalScope;
  sigDate: string | null;    // 信号日（signalDate，缺省回退计划创建日；孤儿行为 null）
  execDate: string | null;
  sigClose: number | null;
  execOpen: number | null;   // 执行日开盘价快照（透传自 plan.execOpen）
  planPrice: number | null;
  planQty: number | null;
  basePrice: number | null;
  baseSource: BaseSource | null;
  fillPrice: number | null;  // 关联成交加权价
  fillQty: number | null;
  fillAmount: number | null;
  slipBp: number | null;     // 正=不利；基准缺失为 null
  fillRate: number | null;   // 完成度；无 planQty 为 null
  delayDays: number | null;  // 首笔成交日 − execDate（自然日）
  status: ExecPlanStatus;
  suspectMissed: boolean;    // execDate 后 5 个交易日无成交，待人工确认
  missReason?: ExecMissReason | null;
  tradeIds: string[];
  month: string;             // 月度归属 YYYY-MM
}

/** 月度聚合行 */
export interface ExecMonthly {
  month: string;
  total: number;
  byStatus: Record<ExecPlanStatus, number>;
  buy: ExecSlipStat;
  sell: ExecSlipStat;
  merged: ExecSlipStat;      // 合并口径仅用于总成本展示
  missRate: number | null;   // 未成交率（有 planQty 且状态非 pending 口径）
  delayMean: number | null;
  topSlip: { code: string; slipBp: number; costYuan: number } | null;
}

/** 分方向滑点统计 */
export interface ExecSlipStat {
  n: number;
  slipMean: number | null;
  slipMedian: number | null;
  slipP90: number | null;
  costYuan: number | null;   // 滑点成本（元），正=损耗
}

const ymd = (t: string) => String(t ?? '').slice(0, 10);
const dayDiff = (a: string | null | undefined, b: string | null | undefined): number | null =>
  a && b ? Math.round((new Date(`${a}T00:00:00`).getTime() - new Date(`${b}T00:00:00`).getTime()) / 86_400_000) : null;

/**
 * 疑未成交判定所需的沪深300日K拉取根数：
 * 按「最早待执行 execDate → 今天」自然日 ×5/7 折算交易日并留 10 根缓冲（吸收节假日偏差），
 * 下限 40 根（近期计划常态窗）——固定 40 根会截断久未执行计划，导致其永远不触发 suspectMissed
 */
export function execWindowBars(earliestExecDate: string | undefined, today = new Date()): number {
  const MIN_BARS = 40;
  if (!earliestExecDate) return MIN_BARS;
  const natural = Math.round((today.getTime() - new Date(`${earliestExecDate}T00:00:00`).getTime()) / 86_400_000);
  if (natural <= 0) return MIN_BARS;
  return Math.max(MIN_BARS, Math.ceil((natural * 5) / 7) + 10);
}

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

/**
 * 基准价三级回退（录入成交关联计划时锁定用）：
 * planPrice → execOpen → liveOpen（仅执行日当天的当前行情，防历史回算）→ sigClose 兜底
 */
export function resolveBase(
  plan: ExecPlanLike,
  opts?: { liveOpen?: number | null; liveDate?: string },
): { basePrice: number; baseSource: BaseSource; baseDate: string } | null {
  if (plan.planPrice != null && plan.planPrice > 0) {
    return { basePrice: plan.planPrice, baseSource: 'plan', baseDate: plan.date ?? '' };
  }
  if (plan.execOpen != null && plan.execOpen > 0) {
    return { basePrice: plan.execOpen, baseSource: 'open', baseDate: plan.execDate ?? plan.date ?? '' };
  }
  if (opts?.liveOpen != null && opts.liveOpen > 0 && opts.liveDate) {
    return { basePrice: opts.liveOpen, baseSource: 'open', baseDate: opts.liveDate };
  }
  if (plan.sigClose != null && plan.sigClose > 0) {
    return { basePrice: plan.sigClose, baseSource: 'close', baseDate: plan.signalDate ?? plan.date ?? '' };
  }
  return null;
}

/**
 * 逐笔台账：只纳入带结构化字段的引擎 B/S 计划（上线日前向积累，旧计划无字段不入账）；
 * 关联成交按同 code + 方向匹配合并；计划已删的关联成交生成孤儿行（凭冗余字段复算）
 */
export function computeExecLedger(
  plans: ExecPlanLike[],
  trades: ExecTradeLike[],
  opts: { tradingDays?: string[] } = {},
): ExecRow[] {
  const tDays = opts.tradingDays ?? [];
  const rows: ExecRow[] = [];
  const planIds = new Set(plans.map((p) => p.id));

  for (const plan of plans) {
    if (plan.source === 'manual') continue;
    const sigType = plan.signalType;
    if (sigType !== 'B' && sigType !== 'S') continue;  // T 计划第二期
    if (plan.execDate == null && plan.sigClose == null && plan.planPrice == null) continue; // 旧结构计划不入账
    const related = trades.filter(
      (t) => t.planId === plan.id && t.code === plan.code && t.direction === (sigType === 'B' ? 'buy' : 'sell'),
    );
    rows.push(buildRow(plan, sigType, related, tDays));
  }

  // 孤儿行：关联计划已删除的成交按 planId 分组，凭冗余锁定字段复算（防台账失联）
  const orphans = new Map<string, ExecTradeLike[]>();
  for (const t of trades) {
    if (!t.planId || planIds.has(t.planId)) continue;
    let g = orphans.get(t.planId);
    if (!g) { g = []; orphans.set(t.planId, g); }
    g.push(t);
  }
  for (const [pid, ts] of orphans) rows.push(buildOrphanRow(pid, ts));
  return rows;
}

/** signalType 以独立参数收窄传入（'B' | 'S'，computeExecLedger 白名单过滤后可达，T 计划不可达此处） */
function buildRow(plan: ExecPlanLike, signalType: 'B' | 'S', related: ExecTradeLike[], tDays: string[]): ExecRow {
  const fillQty = related.reduce((a, t) => a + t.qty, 0);
  const fillAmount = related.reduce((a, t) => a + t.price * t.qty, 0);
  const fillPrice = fillQty > 0 ? fillAmount / fillQty : null;
  const firstFillDate = related.length ? ymd(related.reduce((a, t) => (ymd(t.time) < a ? ymd(t.time) : a), ymd(related[0].time))) : null;
  const locked = related.find((t) => t.basePrice != null && t.basePrice > 0);
  const base = locked
    ? { basePrice: locked.basePrice!, baseSource: locked.baseSource ?? 'plan', baseDate: locked.baseDate ?? '' }
    : resolveBase(plan);
  const rawSlip = (fill: number, base: number): number =>
    signalType === 'B' ? (fill / base - 1) * 10_000 : (1 - fill / base) * 10_000;
  const slipBp = base && fillPrice != null && base.basePrice > 0
    ? +rawSlip(fillPrice, base.basePrice).toFixed(2)
    : null;
  const manual = plan.execStatus === 'missed' || plan.execStatus === 'blocked' ? plan.execStatus : null;
  const status: ExecPlanStatus = related.length > 0
    ? (plan.planQty == null ? 'filled' : fillQty >= plan.planQty * 0.99 ? 'filled' : 'partial')
    : (manual ?? 'pending');
  const after = plan.execDate ? tDays.filter((d) => d > plan.execDate!).length : 0;
  const settleDate = related.length ? firstFillDate : plan.execDate ?? plan.date ?? null;
  return {
    planId: plan.id,
    orphan: false,
    code: plan.code ?? '',
    codeName: plan.codeName,
    signalType,
    signalScope: plan.signalScope,
    sigDate: plan.signalDate ?? plan.date ?? null,
    execDate: plan.execDate ?? null,
    sigClose: plan.sigClose ?? null,
    execOpen: plan.execOpen ?? null,
    planPrice: plan.planPrice ?? null,
    planQty: plan.planQty ?? null,
    basePrice: base?.basePrice ?? null,
    baseSource: base?.baseSource ?? null,
    fillPrice,
    fillQty: related.length ? fillQty : null,
    fillAmount: related.length ? fillAmount : null,
    slipBp,
    fillRate: plan.planQty != null && related.length ? +(fillQty / plan.planQty).toFixed(4) : null,
    delayDays: dayDiff(firstFillDate, plan.execDate),
    status,
    suspectMissed: related.length === 0 && plan.execDate != null && after >= 5 && !manual,
    missReason: plan.missReason,
    tradeIds: related.map((t) => t.id),
    month: settleDate ? settleDate.slice(0, 7) : '',
  };
}

function buildOrphanRow(planId: string, related: ExecTradeLike[]): ExecRow {
  const first = related.reduce((a, t) => (ymd(t.time) < ymd(a.time) ? t : a), related[0]);
  const fillQty = related.reduce((a, t) => a + t.qty, 0);
  const fillAmount = related.reduce((a, t) => a + t.price * t.qty, 0);
  const fillPrice = fillQty > 0 ? fillAmount / fillQty : null;
  const base = first.basePrice != null && first.basePrice > 0 ? first.basePrice : null;
  const buy = first.direction === 'buy';
  return {
    planId,
    orphan: true,
    code: first.code,
    signalType: buy ? 'B' : 'S',
    sigDate: null,
    execDate: null,
    sigClose: null,
    execOpen: null,
    planPrice: null,
    planQty: null,
    basePrice: base,
    baseSource: first.baseSource ?? null,
    fillPrice,
    fillQty,
    fillAmount,
    slipBp: base != null && fillPrice != null
      ? +(buy ? (fillPrice / base - 1) * 10_000 : (1 - fillPrice / base) * 10_000).toFixed(2)
      : null,
    fillRate: null,
    delayDays: null,
    status: 'filled',
    suspectMissed: false,
    tradeIds: related.map((t) => t.id),
    month: ymd(first.time).slice(0, 7),
  };
}

/** 行级滑点成本（元）：正=损耗（买贵/卖贱） */
function rowCost(r: ExecRow): number | null {
  if (r.basePrice == null || r.fillPrice == null || r.fillQty == null) return null;
  const cost = r.signalType === 'B'
    ? (r.fillPrice - r.basePrice) * r.fillQty
    : (r.basePrice - r.fillPrice) * r.fillQty;
  return +cost.toFixed(2);
}

/** 月度聚合：分方向滑点统计 + 未成交率（有 planQty 且状态非 pending）+ 延迟均值 + 滑点成本 Top1 */
export function summarizeExecMonthly(rows: ExecRow[]): ExecMonthly[] {
  const byMonth = new Map<string, ExecRow[]>();
  for (const r of rows) {
    if (!r.month) continue;
    let g = byMonth.get(r.month);
    if (!g) { g = []; byMonth.set(r.month, g); }
    g.push(r);
  }
  const out: ExecMonthly[] = [];
  for (const [month, rs] of [...byMonth.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const stat = (dir: 'B' | 'S'): ExecSlipStat => {
      const dirRows = rs.filter((r) => r.signalType === dir);
      const slips = dirRows.filter((r) => r.slipBp != null).map((r) => r.slipBp!);
      const costs = dirRows.map(rowCost).filter((v): v is number => v != null);
      return {
        n: slips.length,
        slipMean: slips.length ? +(slips.reduce((a, x) => a + x, 0) / slips.length).toFixed(2) : null,
        slipMedian: median(slips) != null ? +median(slips)!.toFixed(2) : null,
        slipP90: p90(slips) != null ? +p90(slips)!.toFixed(2) : null,
        costYuan: costs.length ? +costs.reduce((a, x) => a + x, 0).toFixed(2) : null,
      };
    };
    const all = rs.filter((r) => r.slipBp != null).map((r) => r.slipBp!);
    const allCosts = rs.map(rowCost).filter((v): v is number => v != null);
    const merged: ExecSlipStat = {
      n: all.length,
      slipMean: all.length ? +(all.reduce((a, x) => a + x, 0) / all.length).toFixed(2) : null,
      slipMedian: median(all) != null ? +median(all)!.toFixed(2) : null,
      slipP90: p90(all) != null ? +p90(all)!.toFixed(2) : null,
      costYuan: allCosts.length ? +allCosts.reduce((a, x) => a + x, 0).toFixed(2) : null,
    };
    const settled = rs.filter((r) => r.planQty != null && r.status !== 'pending');
    // 分子必须取自 settled 集合：无 planQty 的 missed 不进分母，也不能混进分子虚增未成交率
    const missedN = settled.filter((r) => r.status === 'missed' || r.status === 'blocked').length;
    const delays = rs.filter((r) => r.delayDays != null).map((r) => r.delayDays!);
    const top = rs
      .map((r) => ({ r, cost: rowCost(r) }))
      .filter((x) => x.cost != null)
      .sort((a, b) => b.cost! - a.cost!)[0];
    out.push({
      month,
      total: rs.length,
      byStatus: {
        pending: rs.filter((r) => r.status === 'pending').length,
        filled: rs.filter((r) => r.status === 'filled').length,
        partial: rs.filter((r) => r.status === 'partial').length,
        missed: rs.filter((r) => r.status === 'missed').length,
        blocked: rs.filter((r) => r.status === 'blocked').length,
      },
      buy: stat('B'),
      sell: stat('S'),
      merged,
      missRate: settled.length ? +((missedN / settled.length) * 100).toFixed(1) : null,
      delayMean: delays.length ? +(delays.reduce((a, x) => a + x, 0) / delays.length).toFixed(1) : null,
      topSlip: top ? { code: top.r.code, slipBp: top.r.slipBp!, costYuan: top.cost! } : null,
    });
  }
  return out;
}

/** 闭环动作类型 */
export type StructuredPlanClosureAction =
  | 'filled'
  | 'missed'
  | 'blocked'
  | 'manual-skip'
  | 'reopen';

export interface StructuredPlanClosureContext {
  reason?: ExecMissReason | null;
  aiSnapshotId?: string;
  note?: string;
  hasTrades?: boolean;
  liveOpen?: number | null;
}

/**
 * 统一识别结构化引擎 B/S 计划：
 * 必须为引擎生成（source='engine'）且信号类型为 'B' 或 'S'（排除手写计划与 T 操作）
 */
export function isStructuredBsPlan(
  plan: ExecPlanLike | { source?: string; signalType?: string } | null | undefined,
): boolean {
  if (!plan) return false;
  return plan.source === 'engine' && (plan.signalType === 'B' || plan.signalType === 'S');
}

/**
 * 统一生成结构化计划闭环更新 patch：
 * - filled: execStatus='filled', done=true, 可选回写 execOpen
 * - missed: execStatus='missed', missReason=reason || 'gaveup', done=true
 * - blocked: execStatus='blocked', missReason='limit', done=true
 * - manual-skip: riskReviewDecision='manual-skip', riskReviewSnapshotId=aiSnapshotId, riskReviewedAt=now,
 *                riskReviewNote=note, execStatus='missed', missReason='gaveup', done=true
 * - reopen: 仅在无关联成交时写 execStatus='pending', missReason=null, done=false；有成交时返回空 patch 保持闭环
 */
export function buildStructuredPlanClosurePatch(
  action: StructuredPlanClosureAction,
  context: StructuredPlanClosureContext = {},
): Record<string, unknown> {
  // 灰度与回滚开关：默认开启。若显式设为 'false'，进入基础降级模式（仅同步核心 execStatus 与 done，不注入扩展字段与 AI 审计信息）
  const isPatchExtendedEnabled = typeof globalThis !== 'undefined' && globalThis.localStorage
    ? globalThis.localStorage.getItem('SR_STRUCTURED_PATCH_ENABLED') !== 'false'
    : true;

  const now = new Date().toISOString();
  switch (action) {
    case 'filled': {
      const patch: Record<string, unknown> = { execStatus: 'filled', done: true };
      if (isPatchExtendedEnabled && context.liveOpen != null && context.liveOpen > 0) {
        patch.execOpen = +context.liveOpen.toFixed(3);
      }
      return patch;
    }
    case 'missed':
      return {
        execStatus: 'missed',
        missReason: context.reason ?? 'gaveup',
        done: true,
      };
    case 'blocked':
      return {
        execStatus: 'blocked',
        missReason: 'limit',
        done: true,
      };
    case 'manual-skip':
      return {
        riskReviewDecision: 'manual-skip',
        riskReviewSnapshotId: context.aiSnapshotId,
        riskReviewedAt: now,
        riskReviewNote: context.note,
        execStatus: 'missed',
        missReason: 'gaveup',
        done: true,
      };
    case 'reopen':
      if (context.hasTrades) {
        // 已有关联成交的计划不得撤销为未闭环
        return {};
      }
      return {
        execStatus: 'pending',
        missReason: null,
        done: false,
      };
    default:
      return {};
  }
}
