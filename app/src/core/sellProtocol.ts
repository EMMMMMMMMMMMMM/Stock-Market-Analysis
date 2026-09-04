/**
 * S 信号卖出协议（五轮回测结论的统一落点，前端面板与引擎事件同构单一实现源）
 * 背景：日K S 信号（MACD/KDJ/RSI 死叉类）长期胜率仅 ~49%，全仓卖出为负期望操作。
 * 三层结构（按信息价值排序）：
 * 1. 资金流熔断（事后判别）：信号后 2 个交易日内单日主力净占比 >5% → 判定卖飞，
 *    停止剩余卖出保留底仓（不回补——回补三变体回测均负期望）；交互格误报率 12%↔69%（120 天样本）
 * 2. 轮动门控（事前过滤）：银行×科技 20 日动量差标记资金所在侧，轮动在本股所属侧时 S 降级观察（只卖 1/3）；
 *    15 年 49 股回测：科技股 S 卖出成本 −0.80%→−0.06%、胜率 +4.7pp，镜像结构在银行侧反转
 *    侧别判定为四级分类链（ETF 映射 → 代表表 → 行业归类 → 未分类，见 sellSideOf），
 *    industry 参数全链路可选：板块数据缺失时回退代表表现状，协议永不中断
 * 3. 事件门控（财报披露窗口）缺历史披露日历数据，尚未落地，本模块不包含
 * 协议默认动作：S 触发先卖 1/3，余仓 2 个交易日观察主力回流，无回流再清仓
 * R1 事件顺延（3R 决策记录 2026-09-04 采纳）：观察窗（T+1..T+2）内撞 FOMC/非农 A 股反应日时，
 *   观察窗延长 1 个交易日（T+1..T+3），事件日仍计入回流判定，无回流清仓顺延至 T+3 收盘；
 *   T+3 资金流数据缺失时退化为现行 T=2 口径（机制：事件日资金流受系统性冲击污染，全跳过式
 *   顺延败于纯时点效应 −0.35pp，R1 为顺延幅度最小的折中）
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

/**
 * R1 事件顺延日历（3R 决策记录；观察窗撞事件反应日时延长 1 个交易日）
 * FOMC：决议北京时间周四凌晨公布（会议次日 14:00 ET）→ A 股反应日 = 当周四；
 *   来源 Chicago Fed 2026 官方会议日历（1/27-28、3/17-18、4/28-29、6/16-17、7/28-29、9/15-16、10/27-28、12/8-9）
 * 非农：北京时间发布日当晚 20:30（夏令时）/21:30（冬令时）公布，A 股已收盘 → 反应日 = 下一交易日；
 *   来源 BLS 2026 发布日历（2026 年非固定第一个周五：5/8 顺延一周、7/2 因独立日提前，9/4、10/2、11/6、12/4 已核实）
 * 跨年需按官方日历更新（chicagofed.org / bls.gov），日历过期时事件不再命中、协议自动退回 T=2 现行口径（安全失效）
 */
export const FOMC_REACTION_DAYS = ['2026-01-29', '2026-03-19', '2026-04-30', '2026-06-18', '2026-07-30', '2026-09-17', '2026-10-29', '2026-12-10'];
export const NFP_RELEASE_DAYS = ['2026-01-02', '2026-02-06', '2026-03-06', '2026-04-03', '2026-05-08', '2026-06-05', '2026-07-02', '2026-08-07', '2026-09-04', '2026-10-02', '2026-11-06', '2026-12-04'];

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

/**
 * ETF/LOF → 轮动侧映射（跟踪标的语义归类；未收录返回 null 走通用协议）
 * ETF 无行业概念（东财 f127 对 ETF 无意义），代码映射是唯一可靠口径，不走行业链；
 * 证券/券商类 ETF 不收录（3B 节：证券 ETF PF 0.21 全场最差，且不属于轮动篮子口径）；
 * 清单增删需评审（外推透明：UI 会标注「ETF 映射」来源）
 */
export const ETF_SIDE_MAP: Record<string, 'bank' | 'tech'> = {
  // 银行侧
  '512800': 'bank',
  // 科技侧
  '159915': 'tech', '159242': 'tech', '159142': 'tech', '515000': 'tech', '512480': 'tech', '512760': 'tech',
  '515790': 'tech', '515030': 'tech', '512720': 'tech', '515880': 'tech', '515050': 'tech', '515070': 'tech',
};

/**
 * 东财 f127 行业名 → 轮动侧（保守起步：仅收录科技篮子 9 只成分对应的行业与明确同类；
 * 未收录行业一律落未分类走通用协议，不做猜测。首版上线后按扫描日志的未命中清单增补）
 * 不收录：保险/证券/多元金融（银行篮子仅 3 只银行股，金融其他子行业无回测支撑）；
 *         汽车零部件/家电/医药等（与科技篮子不同大类）
 */
const INDUSTRY_SIDE: Record<string, 'bank' | 'tech'> = {
  // 银行侧
  '银行': 'bank',
  // 科技侧（篮子成分直接对应的行业）
  '半导体': 'tech', '软件开发': 'tech', '通信设备': 'tech',
  '计算机设备': 'tech', '光学光电子': 'tech', '电池': 'tech', '光伏设备': 'tech',
  // 篮子同类扩展（与成分股同大类）
  '互联网服务': 'tech', 'IT服务': 'tech', '通信服务': 'tech',
  '电子元件': 'tech', '消费电子': 'tech', '电源设备': 'tech',
  '游戏': 'tech', '文化传媒': 'tech',
};

/**
 * 东财行业名规范化：f127 部分行业带罗马数字级别后缀（实测 2026-09-04：银行/证券/保险
 * 返回「银行Ⅱ」等，半导体/软件开发等无后缀），匹配前去末尾后缀再查表，
 * 避免逐个枚举后缀变体；「证券Ⅱ/保险Ⅱ」规范化后仍不在表内，保持有意不收录
 */
const normIndustry = (ind: string) => ind.replace(/[ⅠⅡⅢⅣⅤ]+$/u, '').trim();

/** 基金代码判定（沪 5 开头 / 深 15~18 开头的 ETF/LOF；与 market.ts isFundCode 同口径。
 *  本模块保持零依赖可被服务端 Node 原生加载，故不 import market.ts 而本地实现） */
const isFundCode = (code: string) => /^5/.test(code) || /^1[568]/.test(code);

/** 轮动侧分类来源（UI 透明标注外推范围：etf-map=ETF 映射 / side-map=代表表 / industry=行业归类 / null=未分类） */
export type SideSource = 'etf-map' | 'side-map' | 'industry' | null;

/**
 * 轮动侧四级分类链（优先级从高到低，industry 全链路可选、缺失时回退现状）：
 * 1. ETF/LOF → ETF_SIDE_MAP 代码映射（未命中直接 null，ETF 不走后续层级）
 * 2. 个股 → SIDE_MAP 代表表（36 只回测口径直接覆盖，保证已收录股行为不变）
 * 3. 个股且 industry 非空 → INDUSTRY_SIDE 行业映射（同类外推层）
 * 4. null → 未分类，走通用协议
 * 诚实声明：门控规则本身是 49 股池 15 年回测验证的；行业/ETF 映射把覆盖扩展到
 * 同行业个股与跟踪同侧标的，属于同类外推（SIDE_MAP 的「常见同类代表」注释本就在
 * 做同款外推，此处将其系统化）；门控动作的回测数字不因外推改变口径
 */
export function sellSideOf(code: string, industry?: string): 'bank' | 'tech' | null {
  if (isFundCode(code)) return ETF_SIDE_MAP[code] ?? null;
  if (SIDE_MAP[code] != null) return SIDE_MAP[code];
  if (industry != null && industry !== '') return INDUSTRY_SIDE[normIndustry(industry)] ?? null;
  return null;
}

/** 分类来源标注（与 sellSideOf 同链路，供 UI 标注判定来源） */
export function sideSourceOf(code: string, industry?: string): SideSource {
  if (isFundCode(code)) return ETF_SIDE_MAP[code] != null ? 'etf-map' : null;
  if (SIDE_MAP[code] != null) return 'side-map';
  if (industry != null && industry !== '' && INDUSTRY_SIDE[normIndustry(industry)] != null) return 'industry';
  return null;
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

/** R1 事件顺延信息（观察窗撞 FOMC/非农 A 股反应日时触发；windowDays 见 SellProtocolView） */
export interface EventDefer {
  type: 'FOMC' | 'NFP'; // 撞到的事件类型
  hitDate: string;      // 命中的事件反应日（观察窗 T+1..T+2 内）
  /** true = 信号日恰为非农发布日、反应日（次一交易日）尚未到来：确定性预延（反应日必为 T+1），
   *  懒检测需等反应日 K 线出现才命中，此标记让顺延状态信号当晚即可见；反应日到来后由懒检测接管 */
  pending?: boolean;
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
  /** 生效观察窗长度（交易日）：2=现行 T=2；3=R1 事件顺延（撞 FOMC/非农反应日延长 1 日） */
  windowDays: number;
  /** R1 事件顺延命中信息（null=观察窗未撞事件反应日） */
  eventDefer: EventDefer | null;
  acc: AccState | null;
  side: 'bank' | 'tech' | null;
  /** 轮动侧分类来源（etf-map/side-map/industry/null；null 且 side 非空不可能出现） */
  sideSource: SideSource;
  rotation: RotationState | null;
  advice: { level: AdviceLevel; title: string; detail: string };
}

/** 观察窗规则文案（前端协议注脚与引擎事件消息的统一口径；windowDays=2 且 eventDefer 非空 = T+3 数据缺失退化） */
export function windowRuleText(windowDays: number, eventDefer: EventDefer | null): string {
  const base = `余仓 ${windowDays} 个交易日观察主力回流，单日净占比 >${REFLOW_PCT}% 熔断停卖保留底仓，无回流第 ${windowDays} 日收盘清仓`;
  if (!eventDefer) return `${base}；熔断后不回补（回补三变体回测均负期望）`;
  const evName = eventDefer.type === 'FOMC' ? 'FOMC' : '非农';
  if (eventDefer.pending) {
    return `信号日为非农发布日（${eventDefer.hitDate.slice(5)}），次一交易日即反应日，R1 先行顺延 1 日（事件日仍计入回流判定）：${base}；熔断后不回补`;
  }
  return windowDays === 3
    ? `观察窗撞 ${evName} 反应日（${eventDefer.hitDate.slice(5)}），R1 顺延 1 日（事件日仍计入回流判定）：${base}；熔断后不回补`
    : `观察窗撞 ${evName} 反应日（${eventDefer.hitDate.slice(5)}）但 T+3 资金流缺失，退化为现行 T=2：${base}；熔断后不回补`;
}

/**
 * 构建卖出协议视图（纯函数）
 * - daily：日K（仅含已收盘 K 线；盘中实时 bar 由调用方排除，避免未确认信号提前触发协议）
 * - sigs：indicators.realSignals(daily) 的信号点（含 B/S，本函数只取 S）
 * - ffDays：资金流日史（含主力/小单净占比，按日期升序；今日盘中数值为实时口径）
 * - rotation：当前轮动状态（null=服务未启动或未计算，走通用协议分支）
 * - industry：东财行业名（可选；传入时启用行业归类层，拉取失败传 undefined 回退现状）
 * 返回 null 表示近 10 个交易日内无 S 信号，调用方不渲染协议
 */
export function buildSellProtocol(
  daily: KLineItem[],
  sigs: SignalPoint[],
  ffDays: FundFlowDay[],
  rotation: RotationState | null,
  code: string,
  industry?: string,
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

  // 信号后交易日序列（按日K交易日历，与回测口径一致）
  const postDates = dates.filter((d) => d > sig.date);

  // R1 事件反应日集合（按本股日K日历推算：FOMC 直接取反应日；非农发布日当晚 A 股已收盘，反应日 = 下一交易日）
  const dateSet = new Set(dates);
  const eventDays = new Map<string, 'FOMC' | 'NFP'>();
  for (const d of FOMC_REACTION_DAYS) if (dateSet.has(d)) eventDays.set(d, 'FOMC');
  for (const rel of NFP_RELEASE_DAYS) {
    const r = dates.find((d) => d > rel);
    if (r && !eventDays.has(r)) eventDays.set(r, 'NFP');
  }

  // R1 事件顺延：基础观察窗（前 2 个交易日）内撞事件反应日 → 观察窗延长至 T+3；
  // T+3 已到但资金流数据缺失 → 退化为现行 T=2 口径；T+3 未到（今日 ≤ T+2）→ 先行延长，到达后按缺失规则复验
  let windowDays = PROTO_WINDOW;
  let eventDefer: EventDefer | null = null;
  const hitDate = postDates.slice(0, PROTO_WINDOW).find((d) => eventDays.has(d));
  if (hitDate != null) {
    const t3 = postDates[PROTO_WINDOW];
    const t3FfOk = t3 != null && ffDays.some((f) => f.date === t3);
    windowDays = t3 == null || t3FfOk ? PROTO_WINDOW + 1 : PROTO_WINDOW;
    eventDefer = { type: eventDays.get(hitDate)!, hitDate };
  } else if (NFP_RELEASE_DAYS.includes(sig.date)) {
    // 确定性预延：信号日恰为非农发布日 → 反应日 = 本股次一交易日（= T+1，必在基础窗内）；
    // T+0 晚间个股日历尚无未来交易日、懒检测无法命中，此分支保证顺延口径当晚即正确展示；
    // 反应日 K 线到来后上方懒检测接管（hitDate 换为真实反应日、pending 消除、退化规则生效）
    windowDays = PROTO_WINDOW + 1;
    eventDefer = { type: 'NFP', hitDate: postDates[0] ?? sig.date, pending: true };
  }

  // 回流观察窗口：生效窗口内的交易日（2=现行，3=R1 顺延）
  const windowDates = new Set(postDates.slice(0, windowDays));

  // 主力回流：窗口内单日主力净占比 > 5%（事件日仍计入判定——R1 决策口径）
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

  const side = sellSideOf(code, industry);
  const sideSource = sideSourceOf(code, industry);
  // 观察窗短语（advice 通用分支文案；顺延/退化口径随 R1 变化）
  const evName = eventDefer ? (eventDefer.type === 'FOMC' ? 'FOMC' : '非农') : '';
  const winPhrase = !eventDefer
    ? '余仓 2 个交易日观察主力回流（净占比 >5% 熔断停卖），无回流再清仓'
    : eventDefer.pending
      ? '信号日为非农发布日（次一交易日即反应日），余仓 3 个交易日观察主力回流，无回流第 3 日清仓'
      : windowDays === 3
        ? `余仓 3 个交易日观察主力回流（撞 ${evName} 反应日顺延 1 日），无回流第 3 日清仓`
        : `余仓 2 个交易日观察主力回流（撞 ${evName} 反应日但 T+3 资金流缺失，退化现行 T=2），无回流再清仓`;
  const advice = adviceOf(side, rotation, reflow, winPhrase);
  const inWindow = daysSince <= windowDays;

  let phase: SellProtocolView['phase'];
  let phaseText: string;
  const deferTag = eventDefer && windowDays === 3 ? ' · 事件顺延' : '';
  if (reflow) {
    phase = inWindow ? 'halt' : 'passed-halt';
    phaseText = inWindow ? `观察期 · 已熔断（第 ${daysSince}/${windowDays} 日${deferTag}）` : '窗口已过 · 曾熔断';
  } else if (daysSince === 0) {
    phase = 'trigger';
    phaseText = '触发日';
  } else if (inWindow) {
    phase = 'watch';
    phaseText = `观察期 第 ${daysSince}/${windowDays} 日${deferTag}`;
  } else {
    phase = 'passed';
    phaseText = windowFfDays <= 0
      ? '窗口已过 · 数据缺失'
      : eventDefer && windowDays === PROTO_WINDOW
        ? '窗口已过 · 无回流（T+3 数据缺失退化 T=2）'
        : `窗口已过 · 无回流${deferTag}`;
  }

  return {
    sigDate: sig.date, reason: sig.reason, sources: sig.sources,
    daysSince, phase, phaseText, reflow, windowFfDays, windowDays, eventDefer, acc, side, sideSource, rotation, advice,
  };
}

/** 协议动作判定（优先级：熔断 > 轮动降级 > 轮动侧正常执行 > 通用协议；winPhrase 为 R1 口径的观察窗文案） */
function adviceOf(side: 'bank' | 'tech' | null, rotation: RotationState | null, reflow: ReflowEvent | null, winPhrase: string): SellProtocolView['advice'] {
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
  const rotSide = rotation == null ? null : rotationSideOf(rotation.rot);
  const rotNote = rotation == null ? ''
    : rotSide === 'neutral' ? `当前轮动均衡（动量差 ${rotation.rot.toFixed(1)}%），`
      : `当前轮动在${rotSide === 'bank' ? '银行' : '科技'}侧（动量差 ${rotSide === 'bank' ? '+' : ''}${rotation.rot.toFixed(1)}%），本股不在轮动篮子，`;
  return { level: 'normal', title: '常规协议 · 卖 1/3', detail: `${rotNote}${winPhrase}` };
}
