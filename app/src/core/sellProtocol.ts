/**
 * S 信号卖出协议（五轮回测结论的统一落点，前端面板与引擎事件同构单一实现源）
 * 背景：日K S 信号（MACD/KDJ/RSI 死叉类）长期胜率仅 ~49%，全仓卖出为负期望操作。
 * 三层结构（按信息价值排序）：
 * 1. 资金流熔断（事后判别）：信号后 2 个交易日内单日主力净占比 >5% → 判定卖飞，
 *    停止剩余卖出保留底仓（不回补——回补三变体回测均负期望）；交互格误报率 12%↔69%（120 天样本）
 * 2. 轮动门控（事前过滤）：银行×科技 20 日动量差标记资金所在侧，轮动在本股所属侧时 S 降级观察（只卖 1/3）；
 *    15 年 49 股回测：科技股 S 卖出成本 −0.80%→−0.06%、胜率 +4.7pp，镜像结构在银行侧反转
 * 3. 事件门控（财报披露窗口）缺历史披露日历数据，尚未落地，本模块不包含
 * 协议默认动作：S 触发先卖 1/3，余仓 2 个交易日观察主力回流，无回流再清仓
 * 本模块只做纯计算（无 I/O、无 value 导入）；日K 信号由调用方经 indicators.realSignals 生成后传入，
 * 保持仅 import type，可被 Node 原生 TS 剥离与服务端引擎直接加载
 */
import type { FundFlowDay, KLineItem, SignalPoint, SignalSource } from './types';

/** 银行轮动篮子（15 年回测验证口径：3 只，改动需重新回测） */
export const BANK_BASKET = ['601288', '601398', '600036'];
/** 科技轮动篮子（15 年回测验证口径：9 只，跨半导体/软件/通信/消费电子/新能源） */
export const TECH_BASKET = ['688981', '002049', '002230', '000063', '002415', '000725', '300750', '600438', '601012'];

/** 轮动强弱判定阈值：|动量差| > 3% 才认定资金明确在一侧（回测分组口径） */
export const ROT_STRONG = 3;
/** 主力回流熔断阈值：单日主力净占比 > 5%（阈值扫描 3%~15% 方向一致，5% 为样本量与区分度的平衡点） */
export const REFLOW_PCT = 5;
/** 信号后观察窗口：2 个交易日 */
export const PROTO_WINDOW = 2;
/** 协议回看的信号窗口：近 10 个交易日内的 S 信号才展示协议 */
export const SIGNAL_LOOKBACK = 10;

/** 个股轮动侧分类（篮子成分 + 常见同类代表；未收录返回 null，走通用协议不套轮动门控） */
const SIDE_MAP: Record<string, 'bank' | 'tech'> = {
  // 银行：四大行 / 邮储 / 股份行 / 城农商行代表
  '601288': 'bank', '601398': 'bank', '600036': 'bank', '601658': 'bank', '601988': 'bank', '601939': 'bank',
  '601328': 'bank', '601818': 'bank', '600000': 'bank', '601166': 'bank', '600016': 'bank', '601998': 'bank',
  '601009': 'bank', '600919': 'bank', '601229': 'bank', '601838': 'bank', '600926': 'bank', '002936': 'bank',
  // 科技：半导体 / 软件 / 通信设备 / 消费电子 / 电池 / 光伏
  '688981': 'tech', '002049': 'tech', '002230': 'tech', '000063': 'tech', '002415': 'tech', '000725': 'tech',
  '300750': 'tech', '600438': 'tech', '601012': 'tech', '002371': 'tech', '688111': 'tech', '600584': 'tech',
  '603986': 'tech', '000977': 'tech', '603019': 'tech', '688041': 'tech', '002241': 'tech', '300124': 'tech',
};

/** 个股轮动侧（银行/科技/未分类——未分类走通用协议） */
export function sellSideOf(code: string): 'bank' | 'tech' | null {
  return SIDE_MAP[code] ?? null;
}

/** 轮动状态（引擎每日 15:12 落盘 data/rotation.json，前端经 /api/rotation 读取） */
export interface RotationState {
  date: string;    // 计算日 YYYY-MM-DD
  rot: number;     // 银行篮子 20 日动量 − 科技篮子 20 日动量（百分点）
  bankMom: number; // 银行篮子 20 日动量 %
  techMom: number; // 科技篮子 20 日动量 %
  side: 'bank' | 'tech' | 'neutral';
}

/** 动量差 → 轮动侧（|差|>3% 才算明确一侧） */
export function rotationSideOf(rot: number): 'bank' | 'tech' | 'neutral' {
  if (rot > ROT_STRONG) return 'bank';
  if (rot < -ROT_STRONG) return 'tech';
  return 'neutral';
}

/** 主力回流事件（信号后窗口内单日主力净占比 >5%） */
export interface ReflowEvent {
  date: string;
  pct: number;
}

/** 吸筹形态判定（信号前 5 日，净占比合计口径——份额口径的可行近似，无需成交额数据） */
export interface AccState {
  mainPctSum: number;  // 主力净占比 5 日合计（百分点）
  smallPctSum: number; // 小单净占比 5 日合计（百分点）
  acc: boolean;        // true=吸筹形态（主力净流入 + 散户净流出）
}

/** 协议动作分级：熔断停卖 > 轮动降级观察 > 轮动侧正常执行 > 通用协议 */
export type AdviceLevel = 'halt' | 'watch' | 'exec' | 'normal';

/** 协议视图（前端面板与引擎事件文案共用） */
export interface SellProtocolView {
  sigDate: string;
  reason: string;
  sources?: SignalSource[];
  daysSince: number;  // 信号后已过交易日数（0=信号当日，按日K日期计数）
  phase: 'trigger' | 'watch' | 'halt' | 'passed' | 'passed-halt';
  phaseText: string;
  reflow: ReflowEvent | null;
  /** 观察窗口内有资金流数据的天数（非触发日且为 0 = 数据缺失，回流判定不可信需明示） */
  windowFfDays: number;
  acc: AccState | null;
  side: 'bank' | 'tech' | null;
  rotation: RotationState | null;
  advice: { level: AdviceLevel; title: string; detail: string };
}

/**
 * 构建卖出协议视图（纯函数）
 * - daily：日K（仅含已收盘 K 线；盘中实时 bar 由调用方排除，避免未确认信号提前触发协议）
 * - sigs：indicators.realSignals(daily) 的信号点（含 B/S，本函数只取 S）
 * - ffDays：资金流日史（含主力/小单净占比，按日期升序；今日盘中数值为实时口径）
 * - rotation：当前轮动状态（null=服务未启动或未计算，走通用协议分支）
 * 返回 null 表示近 10 个交易日内无 S 信号，调用方不渲染协议
 */
export function buildSellProtocol(
  daily: KLineItem[],
  sigs: SignalPoint[],
  ffDays: FundFlowDay[],
  rotation: RotationState | null,
  code: string,
): SellProtocolView | null {
  if (daily.length < 2) return null;
  // 取近 10 个交易日内最新的一个 S 信号（无则不展示协议）
  const dates = daily.map((d) => d.date);
  let latest: { sig: SignalPoint; daysSince: number } | null = null;
  for (const sig of sigs) {
    if (sig.type !== 'S') continue;
    const daysSince = dates.filter((d) => d > sig.date).length;
    if (daysSince <= SIGNAL_LOOKBACK && (!latest || sig.date > latest.sig.date)) latest = { sig, daysSince };
  }
  if (!latest) return null;
  const { sig, daysSince } = latest;

  // 回流观察窗口：信号后前 2 个交易日（按日K交易日历，与回测口径一致）
  const windowDates = new Set(dates.filter((d) => d > sig.date).slice(0, PROTO_WINDOW));

  // 主力回流：窗口内单日主力净占比 > 5%
  let reflow: ReflowEvent | null = null;
  let windowFfDays = 0;
  for (const d of ffDays) {
    if (!windowDates.has(d.date)) continue;
    windowFfDays++;
    if (d.mainPct != null && d.mainPct > REFLOW_PCT && !reflow) reflow = { date: d.date, pct: d.mainPct };
  }

  // 吸筹形态：信号前 5 日（含信号日）主力/小单净占比合计（字段缺失或不足 5 日则不判定）
  const preDays = ffDays.filter((d) => d.date <= sig.date).slice(-5);
  let acc: AccState | null = null;
  if (preDays.length === 5 && preDays.every((d) => d.mainPct != null && d.smallPct != null)) {
    const mainPctSum = preDays.reduce((a, d) => a + (d.mainPct ?? 0), 0);
    const smallPctSum = preDays.reduce((a, d) => a + (d.smallPct ?? 0), 0);
    acc = { mainPctSum: +mainPctSum.toFixed(2), smallPctSum: +smallPctSum.toFixed(2), acc: mainPctSum > 0 && smallPctSum < 0 };
  }

  const side = sellSideOf(code);
  const advice = adviceOf(side, rotation, reflow);
  const inWindow = daysSince <= PROTO_WINDOW;

  let phase: SellProtocolView['phase'];
  let phaseText: string;
  if (reflow) {
    phase = inWindow ? 'halt' : 'passed-halt';
    phaseText = inWindow ? `观察期 · 已熔断（第 ${daysSince}/${PROTO_WINDOW} 日）` : '窗口已过 · 曾熔断';
  } else if (daysSince === 0) {
    phase = 'trigger';
    phaseText = '触发日';
  } else if (inWindow) {
    phase = 'watch';
    phaseText = `观察期 第 ${daysSince}/${PROTO_WINDOW} 日`;
  } else {
    phase = 'passed';
    phaseText = windowFfDays > 0 ? '窗口已过 · 无回流' : '窗口已过 · 数据缺失';
  }

  return {
    sigDate: sig.date, reason: sig.reason, sources: sig.sources,
    daysSince, phase, phaseText, reflow, windowFfDays, acc, side, rotation, advice,
  };
}

/** 协议动作判定（优先级：熔断 > 轮动降级 > 轮动侧正常执行 > 通用协议） */
function adviceOf(side: 'bank' | 'tech' | null, rotation: RotationState | null, reflow: ReflowEvent | null): SellProtocolView['advice'] {
  if (reflow) {
    return {
      level: 'halt',
      title: '熔断 · 停止剩余卖出',
      detail: `信号后主力回流（${reflow.date.slice(5)} 净占比 +${reflow.pct.toFixed(1)}%），S 大概率为误报，保留底仓且不回补（回补三变体回测均负期望）`,
    };
  }
  const rot = rotation?.rot;
  if (side === 'bank' && rot != null && rot > ROT_STRONG) {
    return { level: 'watch', title: '降级观察 · 只卖 1/3', detail: `轮动在银行侧（动量差 +${rot.toFixed(1)}%），银行股 S 误报率 54%（15 年回测），余仓观察主力回流` };
  }
  if (side === 'tech' && rot != null && rot < -ROT_STRONG) {
    return { level: 'watch', title: '降级观察 · 只卖 1/3', detail: `轮动在科技侧（动量差 ${rot.toFixed(1)}%），科技股 S 卖后平均 +1.19%（15 年回测）` };
  }
  if (side === 'tech' && rot != null && rot > ROT_STRONG) {
    return { level: 'exec', title: '正常执行 · 卖 1/3', detail: `轮动在银行侧（动量差 +${rot.toFixed(1)}%），科技股卖点处于回测最干净分组（卖后 5 日均值 +0.06%）` };
  }
  if (side === 'bank' && rot != null && rot < -ROT_STRONG) {
    return { level: 'exec', title: '正常执行 · 卖 1/3', detail: `轮动在科技侧（动量差 ${rot.toFixed(1)}%），银行股卖点较可靠（误报率 45%）` };
  }
  const rotNote = rotation == null ? '' : `当前轮动均衡（动量差 ${rotation.rot.toFixed(1)}%），`;
  return { level: 'normal', title: '常规协议 · 卖 1/3', detail: `${rotNote}余仓 2 个交易日观察主力回流（净占比 >5% 熔断停卖），无回流再清仓` };
}
