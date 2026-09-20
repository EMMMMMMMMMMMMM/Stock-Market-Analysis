/**
 * 筹码松动代理预警 V1（纯函数，无副作用）
 * 依据《docs/已实现的计划/筹码松动代理预警/设计方案_上篇_方案与冻结口径.md》§4~§5 冻结定义实现：
 * - 术语边界：仅 OHLCV 推算的成交成本代理，不代表真实账户筹码或主力行为；
 * - 高位门控（120 根窗口 position120 / distHigh120）只定语义不计分；
 * - 五代理因子 A~E 合计 100 分，阈值冻结，只允许验证期邻域敏感性检查；
 * - 事件状态机（升级 / 消失去抖 / 确认 10 日保留）由逐日原始状态序列的纯函数驱动；
 * - 无未来函数：任意日 t 只用 date<=t 数据；页面按 320 根从第 120 根起逐前缀重放；
 * - 与 B/S 信号层、卖出协议层完全隔离：只产生观察信息，永不调制交易动作。
 */
import type { KLineItem } from './types';

/** 参数版本（研究脚本锁定口径；改动因子/阈值/状态机必须递增并同步设计文档） */
export const CHIP_LOOSENING_VERSION = 'chip-loosening-v1';

export type ChipLooseningState = 'none' | 'watch' | 'warning' | 'confirmed';

/** 状态等级序（事件内升级比较用） */
const LEVEL: Record<ChipLooseningState, number> = { none: 0, watch: 1, warning: 2, confirmed: 3 };

/** 因子明细（tooltip 审计：原始值 + 得分 + 人读明细） */
export interface ChipLooseningFactor {
  key: 'A' | 'B' | 'C' | 'D' | 'E';
  name: string;
  score: number;
  maxScore: number;
  values: Record<string, number | boolean | null>;
  detail: string;
}

export interface ChipLooseningDataQuality {
  quality: 'ok' | 'limited' | 'insufficient' | 'invalid';
  sampleBars: number;
  priceMode: string;
  volumeValid: boolean;
  reason?: string;
}

/** 单日原始计算结果（重放原子单元，可独立调用） */
export interface ChipLooseningDay {
  asOf: string;
  quality: ChipLooseningDataQuality['quality'];
  reason?: string;
  highZone: boolean;
  position120: number | null;
  distHigh120: number | null;
  score: number;
  rawState: ChipLooseningState;
  factors: ChipLooseningFactor[];
  costBand?: { low: number; high: number; center: number };
  dataQuality: ChipLooseningDataQuality;
}

export interface ChipLooseningSignal {
  asOf: string;                 // YYYY-MM-DD，最后一根完整日 K
  timeframe: 'daily';
  proxy: true;
  score: number;                // asOf 当天原始分（0~100）
  rawState: ChipLooseningState; // 当天原始状态
  state: ChipLooseningState;    // 应用持续规则后的展示状态
  highZone: boolean;
  confirmed: boolean;           // 等价 rawState === 'confirmed'
  confirmationHeld: boolean;    // 展示态来自确认保留记忆而当日原始未确认
  pendingRelease: boolean;      // 展示态来自消失去抖记忆（待解除）
  detectedAt?: string;
  confirmedAt?: string;
  historyTruncated: boolean;    // 当前事件始于首个可计算日（无法确知真实首检日）
  factors: ChipLooseningFactor[];
  costBand?: { low: number; high: number; center: number };
  dataQuality: ChipLooseningDataQuality;
}

/** 事件台账条目（研究样本单元：同一连续事件只计一次） */
export interface ChipLooseningEvent {
  detectedAt: string;
  /** 首次非空状态日在 K 线序列中的索引（研究重放定位用） */
  detectedIdx: number;
  confirmedAt: string | null;
  /** 事件达到的最高原始等级（watch/warning/confirmed 互斥计数用） */
  maxRawState: 'watch' | 'warning' | 'confirmed';
  endedAt: string | null;
  /** 截至序列末尾是否仍未结束 */
  open: boolean;
}

/** 逐前缀重放产出（页面取 signal/events；研究另取逐日等级与十分位） */
export interface ChipLooseningReplay {
  signal: ChipLooseningSignal;
  events: ChipLooseningEvent[];
  /** 首个 quality=ok 的重放日索引（≥119）；输入非 ok 或全部重放日不可计算时为 -1 */
  firstComputableIdx: number;
  /** 逐日原始等级 0~3；255 = 当日不可计算（数据质量非 ok） */
  rawLevel: Uint8Array;
  /** 逐日 position120 十分位 0~9；255 = 不可计算日（研究对照日匹配用） */
  decile: Uint8Array;
}

/* ==================== 标的适用性（§4.1） ==================== */

const GLOBAL_ROUTE_RE = /^\d+\.[A-Za-z0-9]+$/;
const BARE_RE = /^\d{6}$/;
/** 沪深 A 股 + 北交所允许前缀；ETF/LOF、转债、B 股、指数等不在表内自动排除 */
const A_STOCK_PREFIXES = ['000', '001', '002', '003', '300', '301', '600', '601', '603', '605', '688', '689', '43', '83', '87', '88', '92'];

/**
 * 筹码松动是否适用于该代码（纯分类函数，不散落页面）：
 * 排除全球品种路由代码（东财 secid 原样）、带 sh 前缀的上证指数族（sh000001 与 sz000001 同码异类）
 * 及东财板块指数段（sh880~889，沪市个股无 88 开头；北交所 88 段仅 bj 前缀与裸码保留）
 */
export function supportsChipLooseningCode(code: string): boolean {
  if (!code) return false;
  if (GLOBAL_ROUTE_RE.test(code)) return false;
  const m = /^(sh|sz|bj)(\d{6})$/.exec(code);
  const bare = m ? m[2] : code;
  if (!BARE_RE.test(bare)) return false;
  if (m && m[1] === 'sh' && /^(000|001|002|003|88)/.test(bare)) return false;
  return A_STOCK_PREFIXES.some((p) => bare.startsWith(p));
}

/* ==================== 数据质量（§4.3） ==================== */

/** 单根 K 线合法性：价格有限正数、low<=min(oc)<=max(oc)<=high、量为有限非负 */
function barOk(b: KLineItem): boolean {
  return [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0)
    && b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close)
    && Number.isFinite(b.volume) && b.volume >= 0;
}

/** 整序列校验：少于 120 根 insufficient；日期非严格升序唯一或非法 K 线 invalid；否则 ok */
export function chipInputQuality(bars: readonly KLineItem[]): { quality: 'ok' | 'insufficient' | 'invalid'; reason?: string; volumeValid: boolean } {
  const n = bars.length;
  if (n < 120) return { quality: 'insufficient', reason: `至少需要 120 根日K（当前 ${n} 根）`, volumeValid: false };
  let volumeValid = false;
  for (let i = 0; i < n; i++) {
    if (!barOk(bars[i])) return { quality: 'invalid', reason: `第 ${i} 根 K 线 OHLC/成交量非法`, volumeValid: false };
    if (i > 0 && bars[i].date <= bars[i - 1].date) return { quality: 'invalid', reason: '日期必须严格升序且唯一', volumeValid: false };
    if (i >= n - 120 && bars[i].volume > 0) volumeValid = true;
  }
  return { quality: 'ok', volumeValid };
}

/* ==================== 单日五因子计算（§5.3~§5.5） ==================== */

/** 单日计算核心（重放热路径：只产数值不产对象） */
interface DayCore {
  quality: 'ok' | 'limited' | 'insufficient' | 'invalid';
  reason?: string;
  highZone: boolean;
  position120: number | null;
  distHigh120: number | null;
  /** §4.3：量为有限非负（barOk 已保证）且窗口内存在正量日；与质量档正交，limited 日也可能为 true */
  volumeValid: boolean;
  decile: number;
  score: number;
  rawState: ChipLooseningState;
  a: { volRatio5: number | null; score: number };
  b: { ret5: number | null; range5: number | null; efficiency5: number | null; bearish5: number; lastBear: boolean; base: boolean; score: number };
  c: { weakCloseDays: number; shadowDays: number; score: number };
  d: { centerOld: number | null; centerRecent: number | null; centerShift: number | null; topShare: number | null; valid: boolean; score: number };
  e: { breakClose10: boolean; dropFromHigh20: boolean; score: number };
  costBand: { low: number; high: number; center: number } | null;
}

function computeDayCore(bars: readonly KLineItem[], t: number): DayCore {
  const bad = (reason: string): DayCore => ({
    quality: 'invalid', reason, highZone: false, position120: null, distHigh120: null, decile: 255,
    volumeValid: false,
    score: 0, rawState: 'none',
    a: { volRatio5: null, score: 0 }, b: { ret5: null, range5: null, efficiency5: null, bearish5: 0, lastBear: false, base: false, score: 0 },
    c: { weakCloseDays: 0, shadowDays: 0, score: 0 },
    d: { centerOld: null, centerRecent: null, centerShift: null, topShare: null, valid: false, score: 0 },
    e: { breakClose10: false, dropFromHigh20: false, score: 0 }, costBand: null,
  });
  const limited = (reason: string, volumeValid = false): DayCore => ({ ...bad(reason), quality: 'limited', volumeValid });
  if (t < 119) return { ...bad(`至少需要 120 根日K（当前 ${t + 1} 根）`), quality: 'insufficient' };

  const s = t - 119;
  // 一遍完成：窗口校验 + 高低位扫描 + 间隔/量检查（§4.3 limited、§5.3 门控输入）
  let high120 = -Infinity, low120 = Infinity, posVolDays = 0, prevMs = NaN, gapOver = false;
  for (let i = s; i <= t; i++) {
    const b = bars[i];
    if (!barOk(b)) return bad(`窗口内第 ${i} 根 K 线非法`);
    const ms = Date.parse(b.date);
    if (!Number.isFinite(ms)) return bad('日期无法解析');
    if (i > s) {
      if (ms <= prevMs) return bad('窗口内日期非严格升序');
      if (Math.round((ms - prevMs) / 86_400_000) > 20) gapOver = true;
    }
    prevMs = ms;
    if (b.high > high120) high120 = b.high;
    if (b.low < low120) low120 = b.low;
    if (b.volume > 0) posVolDays++;
  }
  if (gapOver) return limited('近 120 根内相邻交易日间隔超过 20 个自然日', posVolDays > 0);
  if (posVolDays < 100) return limited(`正成交量交易日不足 100 根（当前 ${posVolDays}）`, posVolDays > 0);
  if (high120 <= low120) return bad('120 根窗口价格退化（high≤low）');

  const close = bars[t].close;

  // A 高位交换加速（≤25）：5 日均量 / 前 20 日均量
  let sum5 = 0; for (let i = t - 4; i <= t; i++) sum5 += bars[i].volume;
  let sum20 = 0; for (let i = t - 24; i <= t - 5; i++) sum20 += bars[i].volume;
  const aBase = sum20 / 20;
  const volRatio5 = aBase > 0 ? sum5 / 5 / aBase : null;
  const aScore = volRatio5 == null ? 0 : volRatio5 >= 2 ? 25 : volRatio5 >= 1.5 ? 15 : 0;

  // B 放量但价格效率下降（≤25）：A≥15 前提下，5 日净涨幅小且效率低；阴线加成
  const c5 = bars[t - 5].close;
  const ret5 = close / c5 - 1;
  let hi5 = -Infinity, lo5 = Infinity;
  for (let i = t - 4; i <= t; i++) {
    if (bars[i].high > hi5) hi5 = bars[i].high;
    if (bars[i].low < lo5) lo5 = bars[i].low;
  }
  const range5 = (hi5 - lo5) / c5;
  const efficiency5 = Math.abs(ret5) / Math.max(range5, 0.001);
  let bearish5 = 0;
  for (let i = t - 4; i <= t; i++) if (bars[i].close < bars[i].open) bearish5++;
  const lastBear = bars[t].close < bars[t].open;
  const bBase = aScore >= 15 && ret5 <= 0.02 && efficiency5 <= 0.35;
  const bScore = bBase ? 15 + ((bearish5 >= 2 || lastBear) ? 10 : 0) : 0;

  // C 弱收盘与上影压力（≤20）：一字板不计入
  let weakCloseDays = 0, shadowDays = 0;
  for (let i = t - 4; i <= t; i++) {
    const b = bars[i];
    if (b.high === b.low) continue;
    if ((b.close - b.low) / Math.max(b.high - b.low, 0.01) <= 0.35) weakCloseDays++;
    const upper = b.high - Math.max(b.open, b.close);
    if (upper > Math.abs(b.close - b.open) && upper / (b.high - b.low) >= 0.35) shadowDays++;
  }
  const cScore = (weakCloseDays >= 2 ? 10 : 0) + (shadowDays >= 2 ? 10 : 0);

  // D 成交成本重心上移（≤20）：120 根 12 价格带，前 100 日 vs 近 20 日
  const bw = (high120 - low120) / 12;
  const topZone = low120 + 0.75 * (high120 - low120);
  let oldVW = 0, oldV = 0, recVW = 0, recV = 0, recTopV = 0;
  const bandVol = new Float64Array(12);
  for (let i = s; i <= t; i++) {
    const b = bars[i];
    const tp = (b.high + b.low + b.close) / 3;
    const band = Math.min(11, Math.floor((tp - low120) / bw));
    if (i <= t - 20) { oldVW += tp * b.volume; oldV += b.volume; }
    else {
      recVW += tp * b.volume; recV += b.volume;
      bandVol[band] += b.volume;
      if (tp >= topZone) recTopV += b.volume;
    }
  }
  const dValid = oldV > 0 && recV > 0;
  const centerOld = dValid ? oldVW / oldV : null;
  const centerRecent = recV > 0 ? recVW / recV : null;
  const centerShift = dValid ? centerRecent! / centerOld! - 1 : null;
  const topShare = recV > 0 ? recTopV / recV : null;
  const dScore = dValid ? ((centerShift! >= 0.05 ? 10 : 0) + (topShare! >= 0.35 ? 10 : 0)) : 0;
  // 展示用成本代理带：近 20 日量最大带（并列取更低带），center 为近段重心
  let costBand: DayCore['costBand'] = null;
  if (dValid) {
    let bi = 0;
    for (let i = 1; i < 12; i++) if (bandVol[i] > bandVol[bi]) bi = i;
    costBand = { low: low120 + bw * bi, high: low120 + bw * (bi + 1), center: centerRecent! };
  }

  // E 转弱确认（≤10）：收盘口径，盘中跌破收盘收回不确认（§5.4E）
  let minClose10 = Infinity;
  for (let i = t - 10; i <= t - 1; i++) if (bars[i].close < minClose10) minClose10 = bars[i].close;
  let maxClose20 = -Infinity;
  for (let i = t - 19; i <= t; i++) if (bars[i].close > maxClose20) maxClose20 = bars[i].close;
  const breakClose10 = close < minClose10;
  const dropFromHigh20 = close / maxClose20 - 1 <= -0.03;
  const eScore = breakClose10 || dropFromHigh20 ? 10 : 0;

  const score = aScore + bScore + cScore + dScore + eScore;

  // 高位门控（§5.3）：只定语义不计分
  const position120 = (close - low120) / (high120 - low120);
  const distHigh120 = close / high120 - 1;
  const highZone = position120 >= 0.8 || distHigh120 >= -0.12;

  // 原始状态（§5.5）：非高位区一律 none；≥80 须 E 命中才 confirmed
  let rawState: ChipLooseningState = 'none';
  if (highZone) {
    if (score >= 80 && eScore > 0) rawState = 'confirmed';
    else if (score >= 60) rawState = 'warning';
    else if (score >= 40) rawState = 'watch';
  }

  return {
    quality: 'ok', highZone, position120, distHigh120,
    volumeValid: true, // ok 档已保证正量日 ≥100
    decile: Math.min(9, Math.floor(position120 * 10)),
    score, rawState,
    a: { volRatio5, score: aScore },
    b: { ret5, range5, efficiency5, bearish5, lastBear, base: bBase, score: bScore },
    c: { weakCloseDays, shadowDays, score: cScore },
    d: { centerOld, centerRecent, centerShift, topShare, valid: dValid, score: dScore },
    e: { breakClose10, dropFromHigh20, score: eScore },
    costBand,
  };
}

/** 因子明细组装（§6.2 tooltip 审计：原始值 + 阈值说明） */
function buildFactors(c: DayCore): ChipLooseningFactor[] {
  const pct = (v: number | null) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
  return [
    {
      key: 'A', name: '高位交换加速', score: c.a.score, maxScore: 25,
      values: { volRatio5: c.a.volRatio5 },
      detail: `5/20日量比 ${c.a.volRatio5 == null ? '—' : c.a.volRatio5.toFixed(2)}（阈值 1.5/2.0）`,
    },
    {
      key: 'B', name: '价格效率下降', score: c.b.score, maxScore: 25,
      values: { ret5: c.b.ret5, range5: c.b.range5, efficiency5: c.b.efficiency5, bearish5: c.b.bearish5, lastBear: c.b.lastBear },
      detail: c.b.base
        ? `5日涨幅 ${pct(c.b.ret5)}、效率 ${c.b.efficiency5!.toFixed(2)}（阈值 2%/0.35），近5日阴线 ${c.b.bearish5} 根`
        : `未触发（需 A≥15 且 5日涨幅 ${pct(c.b.ret5)}≤2% 与效率 ${c.b.efficiency5!.toFixed(2)}≤0.35 同时成立）`,
    },
    {
      key: 'C', name: '弱收盘与上影', score: c.c.score, maxScore: 20,
      values: { weakCloseDays: c.c.weakCloseDays, shadowDays: c.c.shadowDays },
      detail: `近5日弱收盘 ${c.c.weakCloseDays} 天、长上影 ${c.c.shadowDays} 天（各需 ≥2 天）`,
    },
    {
      key: 'D', name: '成本重心上移', score: c.d.score, maxScore: 20,
      values: { centerShift: c.d.centerShift, topShare: c.d.topShare, centerRecent: c.d.centerRecent },
      detail: c.d.valid
        ? `成本重心迁移 ${pct(c.d.centerShift)}（阈值 5%）、高位带量占比 ${pct(c.d.topShare)}（阈值 35%）`
        : '无效（成交量分母为零）',
    },
    {
      key: 'E', name: '转弱确认', score: c.e.score, maxScore: 10,
      values: { breakClose10: c.e.breakClose10, dropFromHigh20: c.e.dropFromHigh20 },
      detail: c.e.score > 0
        ? `命中（${c.e.breakClose10 ? '收盘破前10日最低收盘' : ''}${c.e.breakClose10 && c.e.dropFromHigh20 ? '；' : ''}${c.e.dropFromHigh20 ? '自20日高点回落≥3%' : ''}）`
        : '未命中（收盘未破前10日低且距20日高点回撤<3%）',
    },
  ];
}

/** 单日完整结果（页面末交易日 + 研究事件日快照用；仅 ok 日给分明细） */
export function chipLooseningDay(bars: readonly KLineItem[], t: number, priceMode = '未声明'): ChipLooseningDay {
  const core = computeDayCore(bars, t);
  const base: ChipLooseningDay = {
    asOf: bars[t]?.date ?? '',
    quality: core.quality,
    reason: core.reason,
    highZone: core.quality === 'ok' ? core.highZone : false,
    position120: core.position120,
    distHigh120: core.distHigh120,
    score: core.score,
    rawState: core.rawState,
    factors: core.quality === 'ok' ? buildFactors(core) : [],
    costBand: core.costBand ?? undefined,
    dataQuality: { quality: core.quality, sampleBars: t + 1, priceMode, volumeValid: core.volumeValid },
  };
  if (core.quality === 'ok') return base;
  return { ...base, score: 0, rawState: 'none' };
}

/* ==================== 事件状态机（§5.6） ==================== */

/** 状态机步输入：raw=null 表示当日不可计算（透明穿越：不计数、不建事件、不结束事件） */
export interface ChipMachineStep {
  asOf: string;
  raw: ChipLooseningState | null;
  /** 当日在 K 线序列中的索引（事件台账定位；缺省用步序号） */
  idx?: number;
}

export interface ChipMachineResult {
  states: ChipLooseningState[];
  confirmationHeld: boolean[];
  pendingRelease: boolean[];
  events: ChipLooseningEvent[];
}

/**
 * 逐日事件状态机（纯函数）：
 * 1. none→非空建事件（detectedAt=当日），事件内升级立即生效，首次 confirmed 固定 confirmedAt；
 * 2. watch/warning 原始等级降低展示态立即降低；rawState=none 启用消失去抖（第 1~2 日保留上一非空展示态并
 *    标记待解除，第 3 日结束事件）；
 * 3. confirmed 自确认日算第 1 日，最多保留至第 10 个有效交易日；保留期内 state 恒 confirmed
 *    （confirmationHeld=当日原始未确认），再次原始确认不重置时钟；
 * 4. 保留期结束展示态回到当日 rawState；若为 none 沿用第 2 条计数，满 3 日结束事件。
 */
export function runChipStateMachine(steps: readonly ChipMachineStep[]): ChipMachineResult {
  const n = steps.length;
  const states: ChipLooseningState[] = new Array(n).fill('none');
  const held: boolean[] = new Array(n).fill(false);
  const pend: boolean[] = new Array(n).fill(false);
  const events: ChipLooseningEvent[] = [];
  let active: (ChipLooseningEvent & { retentionLeft: number }) | null = null;
  let noneCount = 0;
  let lastShown: 'watch' | 'warning' | 'confirmed' | null = null;
  let carry: ChipLooseningState = 'none';
  let carryHeld = false, carryPend = false;

  for (let i = 0; i < n; i++) {
    const { asOf, raw } = steps[i];
    if (raw == null) { // 不可计算日透明穿越
      states[i] = carry; held[i] = carryHeld; pend[i] = carryPend;
      continue;
    }
    if (raw !== 'none') noneCount = 0;
    if (!active && raw !== 'none') {
      active = { detectedAt: asOf, detectedIdx: steps[i].idx ?? i, confirmedAt: null, maxRawState: raw, endedAt: null, open: true, retentionLeft: 0 };
      events.push(active);
    }
    if (active) {
      if (raw !== 'none' && LEVEL[raw] > LEVEL[active.maxRawState]) active.maxRawState = raw;
      if (raw === 'confirmed' && active.confirmedAt == null) {
        active.confirmedAt = asOf;
        active.retentionLeft = 10; // 确认日=第1日，其后另有 9 个有效日
      }
      if (active.retentionLeft > 0) {
        carry = 'confirmed';
        carryHeld = raw !== 'confirmed';
        carryPend = false;
        active.retentionLeft -= 1;
      } else if (raw === 'none') {
        noneCount += 1;
        if (noneCount >= 3) {
          active.endedAt = asOf;
          active.open = false;
          active = null;
          carry = 'none'; carryHeld = false; carryPend = false;
          lastShown = null;
        } else {
          carry = lastShown ?? 'none';
          carryPend = true;
          carryHeld = false;
        }
      } else {
        carry = raw;
        carryHeld = false;
        carryPend = false;
      }
      if (carry !== 'none') lastShown = carry;
    } else {
      carry = 'none'; carryHeld = false; carryPend = false;
    }
    states[i] = carry; held[i] = carryHeld; pend[i] = carryPend;
  }
  return { states, confirmationHeld: held, pendingRelease: pend, events };
}

/* ==================== 重放入口（§5.6 / §7） ==================== */

/**
 * 逐前缀重放：从第 120 根（索引 119）起逐日计算并驱动状态机。
 * 末交易日数据质量非 ok 时只保留质量说明（§4.3 limited 不给分）；事件台账供研究取样。
 */
export function buildChipLooseningEvents(bars: readonly KLineItem[], priceMode = '未声明'): ChipLooseningReplay {
  const n = bars.length;
  const rawLevel = new Uint8Array(n).fill(255);
  const decile = new Uint8Array(n).fill(255);
  const inputQ = chipInputQuality(bars);

  const emptySignal = (quality: ChipLooseningDataQuality['quality'], reason?: string): ChipLooseningSignal => ({
    asOf: n > 0 ? bars[n - 1].date : '', timeframe: 'daily', proxy: true,
    score: 0, rawState: 'none', state: 'none', highZone: false, confirmed: false,
    confirmationHeld: false, pendingRelease: false, historyTruncated: false,
    factors: [], dataQuality: { quality, sampleBars: n, priceMode, volumeValid: inputQ.volumeValid, reason },
  });
  if (inputQ.quality !== 'ok') {
    return { signal: emptySignal(inputQ.quality, inputQ.reason), events: [], firstComputableIdx: -1, rawLevel, decile };
  }

  const steps: ChipMachineStep[] = [];
  let firstOkIdx = -1;
  for (let t = 119; t < n; t++) {
    const core = computeDayCore(bars, t);
    if (core.quality === 'ok') {
      rawLevel[t] = LEVEL[core.rawState];
      decile[t] = core.decile;
      if (firstOkIdx < 0) firstOkIdx = t;
      steps.push({ asOf: bars[t].date, raw: core.rawState, idx: t });
    } else {
      steps.push({ asOf: bars[t].date, raw: null, idx: t });
    }
  }
  const machine = runChipStateMachine(steps);
  const active = machine.events.find((e) => e.open) ?? null;
  const lastFull = chipLooseningDay(bars, n - 1, priceMode);

  let signal: ChipLooseningSignal;
  if (lastFull.quality !== 'ok') {
    signal = emptySignal(lastFull.quality, lastFull.reason);
  } else {
    const k = machine.states.length - 1;
    signal = {
      asOf: bars[n - 1].date, timeframe: 'daily', proxy: true,
      score: lastFull.score, rawState: lastFull.rawState,
      state: machine.states[k] ?? 'none',
      highZone: lastFull.highZone,
      confirmed: lastFull.rawState === 'confirmed',
      confirmationHeld: machine.confirmationHeld[k] ?? false,
      pendingRelease: machine.pendingRelease[k] ?? false,
      detectedAt: active?.detectedAt,
      confirmedAt: active?.confirmedAt ?? undefined,
      historyTruncated: !!active && active.detectedIdx === firstOkIdx,
      factors: lastFull.factors,
      costBand: lastFull.costBand,
      dataQuality: { quality: 'ok', sampleBars: n, priceMode, volumeValid: inputQ.volumeValid },
    };
  }
  return { signal, events: machine.events, firstComputableIdx: firstOkIdx, rawLevel, decile };
}
