/**
 * 盘中量价异动检测（观察层，设计方案_盘中量价异动监测 §3）
 * 与 BS 信号体系完全隔离：只产生「该看一眼了」的通知事件，永不作为信号/协议规则输入。
 * 判据全部来自交易所现算字段（量比 f10 / 涨跌幅 f3 / 五分钟涨速 f22），无跨轮状态、无自建基线。
 * - 检测：evaluateSurgeAlerts 纯函数（三档初筛 + 四类抑制），AlertEngine 5s 轮询内调用
 * - 留痕：surgeMarkOfTrade 查表纯函数（交易 × 异动事件归因分层，渲染时调用，零 schema 改动）
 */
import { limitDownPctOf } from './indicators';

/** 异动检测参数（独立可调表；调优只动此处，不侵入任何信号/协议逻辑） */
export const SURGE_PARAMS = {
  vrNormal: 5,      // 量比阈值（常规档）
  vrExtreme: 8,     // 量比阈值（极端档）
  chgNormal: 3,     // 涨跌幅阈值 %（常规档配套）
  chgExtreme: 2,    // 涨跌幅阈值 %（极端档配套，量比更极端时放宽）
  vel5m: 0.8,       // 五分钟涨速阈值 %（f22，交易所现算）
  idxSuppress: 2,   // 指数同向涨跌幅抑制阈值 %
  openBoost: 1.5,   // 开盘 30 分钟量比阈值上浮系数
};

/** 异动检测输入行情（LiveQuote 结构子集 + code 由调用方以键承载；vel5m 全球品种缺省 0） */
export interface SurgeQuote {
  name: string;
  price: number;
  changePct: number;
  volumeRatio: number;
  vel5m?: number;
}

/** S 观察窗注记（要点⑤：只注记不调制，懒加载自 /api/sell-protocol） */
export interface WatchWindow {
  day: number;  // 观察窗第 N 日（daysSince + 1）
  win: number;  // 窗长
}

export interface SurgeAlert {
  key: string;                 // surge|{code}|{dir}|{today}（服务端当日同股同向去重）
  code: string;
  name: string;
  dir: 'up' | 'down';
  level: 'info' | 'warn';
  message: string;
}

/** 涨跌停幅度 %：股票复用 limitDownPctOf（ST 5/创业科创 20/主板 10，对称）；
 *  ETF 无法从代码判跟踪市场，按名称含创业板/科创 → 20、其余 10 启发式（封板抑制仅防误报） */
function limitPctOfSurge(code: string, name: string): number {
  const ld = limitDownPctOf(code, name);
  if (ld != null) return ld;
  return /创业板|科创/.test(String(name ?? '')) ? 20 : 10;
}

/**
 * 异动事件检测（纯函数，每轮 5s 调用）
 * @param quotes 自选 ∪ 持仓的 A 股行情（键 = 代码；全球品种/指数由调用方先行排除）
 * @param idxChangePct 上证指数当日涨跌幅 %（null = 缺失，不启用系统性抑制）
 * @param holdings 持仓股代码集（急跌文案差异化：「持仓请立即核查消息面」）
 * @param watchWindows S 观察窗映射（命中则文案追加「（卖出观察窗第 N/窗长 日）」）
 * @param now 当前时间（开盘 30 分钟阈值上浮判定）
 * @param today YYYY-MM-DD（事件 key 用）
 */
export function evaluateSurgeAlerts(
  quotes: Record<string, SurgeQuote>,
  idxChangePct: number | null,
  holdings: ReadonlySet<string>,
  watchWindows: Record<string, WatchWindow>,
  now: Date,
  today: string,
): SurgeAlert[] {
  const alerts: SurgeAlert[] = [];
  const mins = now.getHours() * 60 + now.getMinutes();
  const boost = mins >= 570 && mins < 600 ? SURGE_PARAMS.openBoost : 1; // 9:30~10:00 天然放量
  for (const [code, q] of Object.entries(quotes)) {
    if (!(q.price > 0)) continue; // 停牌/无效报价
    const chg = Math.abs(q.changePct);
    const dir: 'up' | 'down' = q.changePct >= 0 ? 'up' : 'down';
    // 三档初筛：极端脉冲（更早触发）/ 量价共振 / 五分钟涨速（f22 现算，缺省 0 不触发）
    const hit = (q.volumeRatio >= SURGE_PARAMS.vrExtreme && chg >= SURGE_PARAMS.chgExtreme)
      || (q.volumeRatio >= SURGE_PARAMS.vrNormal * boost && chg >= SURGE_PARAMS.chgNormal)
      || Math.abs(q.vel5m ?? 0) >= SURGE_PARAMS.vel5m;
    if (!hit) continue;
    // 系统性抑制：指数同向 ≥2%（全池同向是环境噪声）不产生；同向 1~2% 降级注明系统性行情成分
    let idxNote = '，指数平稳';
    if (idxChangePct != null && (idxChangePct >= 0) === (dir === 'up')) {
      if (Math.abs(idxChangePct) >= SURGE_PARAMS.idxSuppress) continue;
      if (Math.abs(idxChangePct) >= 1) idxNote = `，指数同向 ${idxChangePct > 0 ? '+' : ''}${idxChangePct.toFixed(1)}%（系统性行情成分较高）`;
    }
    // 涨跌停封板抑制：封板后量比失真且行动无意义（买不进/卖不出）
    if (chg >= limitPctOfSurge(code, q.name) - 0.2) continue;
    const win = watchWindows[code];
    const winNote = win ? `（卖出观察窗第 ${win.day}/${win.win} 日）` : '';
    const holdNote = holdings.has(code) && dir === 'down'
      ? '持仓请立即核查消息面'
      : '疑似个股驱动，请关注';
    alerts.push({
      key: `surge|${code}|${dir}|${today}`,
      code,
      name: q.name,
      dir,
      level: dir === 'down' ? 'warn' : 'info',
      message: `【异动·${dir === 'up' ? '急涨' : '急跌'}】${q.name} 量比 ${q.volumeRatio.toFixed(1)}，现价 ${q.price.toFixed(2)}（${q.changePct > 0 ? '+' : ''}${q.changePct.toFixed(1)}%）${idxNote}，${holdNote}${winNote}`,
    });
  }
  return alerts;
}

/** 交易 × 异动关联标记（归因分层：纯事实不推断因果；零 schema 改动，渲染时查表） */
export interface SurgeMark {
  rel: 'after' | 'before' | 'same-day' | 'next-day';  // 归因档位（L2 时刻级 / L1 日级 / T+1 窗口）
  dir: 'up' | 'down';      // 锚点事件方向
  time: string;            // 锚点事件时刻（HH:mm）
  count: number;           // 关联窗口内事件总数
  summary: string;         // 锚点事件摘要（悬浮展示，如「10:23 急涨 量比6.2 +4.5%」）
}

/** 异动事件最小形状（AlertEvent 结构子集；core 不依赖 stores 层） */
export interface SurgeEventLike {
  id: string;
  time: string;    // YYYY-MM-DD HH:mm
  code: string;
  message: string;
}

/** 通知文案模板解析（量比/涨跌幅/急涨急跌），模板改版必须同步单测锁定 */
const MSG_RE = /【异动·(急涨|急跌)】.+?量比 ([\d.]+)，现价 [\d.]+（([+-][\d.]+)%）/;

/** 事件摘要：HH:mm 急涨 量比6.2 +4.5%（模板解析失败退化为仅时刻+方向） */
function summaryOf(ev: SurgeEventLike): string {
  const hm = ev.time.slice(11, 16);
  const m = MSG_RE.exec(ev.message);
  return m ? `${hm} ${m[1]} 量比${m[2]} ${m[3]}%` : `${hm} 异动`;
}

const dirOf = (ev: SurgeEventLike): 'up' | 'down' =>
  ev.id.includes('_surge_') && ev.id.endsWith('_down') ? 'down' : 'up';

/** 日期差（自然日）：b - a */
const dayDiff = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/**
 * 单笔交易的异动关联标记（查表纯函数）
 * - 同日有事件：交易带时刻 → L2（事件 ≤ 交易时刻为「异动后」，全部晚于交易为「异动前」）；
 *   无时刻 → L1「当日异动」
 * - 无同日事件：交易日之前最近事件日在 3 自然日内（覆盖周末跨日）→ T+1「昨异动」；
 *   长假跨日超出窗口按无标记处理（降档诚实，不误标）
 */
export function surgeMarkOfTrade(
  events: SurgeEventLike[],
  trade: { code: string; time: string },
): SurgeMark | null {
  const mine = events
    .filter((e) => e.code === trade.code && e.id.includes('_surge_'))
    .slice()
    .sort((a, b) => a.time.localeCompare(b.time));
  if (mine.length === 0) return null;
  const [tradeDate, tradeHM] = String(trade.time).split(' ');
  const sameDay = mine.filter((e) => e.time.slice(0, 10) === tradeDate);
  if (sameDay.length > 0) {
    // L2 时刻级：锚点取交易时刻之前最近一条（可能是「看到异动后操作」的那条）
    if (tradeHM) {
      const before = sameDay.filter((e) => e.time.slice(11) <= tradeHM);
      if (before.length > 0) {
        const a = before[before.length - 1];
        return { rel: 'after', dir: dirOf(a), time: a.time.slice(11, 16), count: before.length, summary: summaryOf(a) };
      }
      const a = sameDay[0]; // 全部晚于交易时刻：明确排除归因，锚点取交易后最近一条
      return { rel: 'before', dir: dirOf(a), time: a.time.slice(11, 16), count: sameDay.length, summary: summaryOf(a) };
    }
    const a = sameDay[sameDay.length - 1]; // L1 日级：先后不可辨，锚点取当日最近一条
    return { rel: 'same-day', dir: dirOf(a), time: a.time.slice(11, 16), count: sameDay.length, summary: summaryOf(a) };
  }
  // T+1 窗口：交易日之前最近事件日（≤3 自然日覆盖周五异动周一操作；更久视为无关联）
  let prev: SurgeEventLike | null = null;
  for (const e of mine) {
    const d = dayDiff(e.time.slice(0, 10), tradeDate);
    if (d > 0 && d <= 3) prev = e; // 升序遍历取最近一日
  }
  if (!prev) return null;
  const prevDate = prev.time.slice(0, 10);
  const samePrev = mine.filter((e) => e.time.slice(0, 10) === prevDate);
  return { rel: 'next-day', dir: dirOf(prev), time: prev.time.slice(11, 16), count: samePrev.length, summary: summaryOf(prev) };
}
