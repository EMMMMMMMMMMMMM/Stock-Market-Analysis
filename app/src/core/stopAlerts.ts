/**
 * 止损盯守事件评估（P2-① 前端 AlertEngine 用，纯函数可单测）
 * 与服务端 engine.mjs scanStops 的单股逻辑逐条同构（消息文案/key/分级一致）：
 * - ①②引擎持仓线：stopWatchStep 状态机（棘轮只升不降、跳空优先），hit/gap → critical、near → warn
 * - ③静态初始线兜底：引擎线缺失且用户实际持仓 → 入场均价 − 2.5×周ATR14（无棘轮，每轮重算）
 * - 事件 key `stop|{code}|{kind}|{today}` 与服务端同模式：双引擎当日只推一次（emitEvent 当日去重）
 * - 回放补记（openTrade 已平仓且末笔为本周止损类退出）前端跳过：服务端持持久棘轮状态为补记权威，
 *   前端内存态刷新即失，跳过可避免双份补记记录（时间退出周的保线盯守仍正常触发）
 */
import {
  atrRatioOf, limitDownPctOf, mondayOf, stopWatchStep, STOP_EXIT_REASONS,
  type EngineTrade, type StopWatchState,
} from './indicators';
import type { KLineItem } from './types';

/** 引擎 live 回放视图的最小形状（测试可注入 mock，不必构造真实周K） */
export interface StopEngineView {
  openTrade: EngineTrade | null;
  trades: EngineTrade[];
}

export interface StopAlertInput {
  code: string;
  name: string;
  avgCost: number;        // 用户入场均价（静态初始线用）
  price: number;          // 现价
  open: number | null;    // 当日开盘价（跳空判定；缺失按触及处理，与服务端一致）
  changePct: number;      // 当日涨跌幅 %（跌停附注）
  eng: StopEngineView;    // live 注入回放后的引擎视图
  weekLive: KLineItem[];  // live 注入后的周K（静态线 ATR 用）
  prev: StopWatchState | null;
  today: string;
}

export interface StopAlert {
  key: string;
  kind: 'near' | 'hit' | 'gap';
  level: 'warn' | 'critical';
  message: string;
}

export function evaluateStopAlerts(input: StopAlertInput): { state: StopWatchState | null; alerts: StopAlert[] } {
  const { code, name, avgCost, price, open, changePct, eng, weekLive, prev, today } = input;
  const alerts: StopAlert[] = [];

  const limitNote = (() => {
    const ld = limitDownPctOf(code, name);
    return ld != null && changePct <= -ld + 0.02 ? '｜已跌停，止损单或无法成交，需排队卖出' : '';
  })();

  /** ③静态初始线盯守（每轮重算，无棘轮无跨周期状态；仅引擎线缺失时启用，key 与引擎线同模式当日去重） */
  const staticAlert = () => {
    const ratio = atrRatioOf(weekLive);
    if (ratio == null || !(avgCost > 0)) return;
    const stop = +(avgCost - 2.5 * ratio * price).toFixed(2);
    if (!(stop > 0)) return;
    const distPct = +(((price - stop) / price) * 100).toFixed(2);
    const kind = open != null && open <= stop ? 'gap' : price <= stop ? 'hit' : distPct <= 2 ? 'near' : null;
    if (!kind) return;
    const tag = '静态初始线，未含保本/追踪上移';
    const message = kind === 'gap'
      ? `【止损·跳空】${name} 开盘 ${open!.toFixed(2)} 跳空跌破静态止损线 ${stop}（入场均价 − 2.5×周ATR14，${tag}），请开盘离场${limitNote}`
      : kind === 'hit'
        ? `【止损】${name} 现价 ${price.toFixed(2)} 跌破静态止损线 ${stop}（入场均价 − 2.5×周ATR14，${tag}），请按纪律离场${limitNote}`
        : `【止损·接近】${name} 现价 ${price.toFixed(2)} 距静态止损线 ${stop} 仅 ${distPct}%，请预备离场挂单（${tag}）`;
    alerts.push({ key: `stop|${code}|${kind}|${today}`, kind, level: kind === 'near' ? 'warn' : 'critical', message });
  };

  if (eng.openTrade || prev) {
    const { state, action } = stopWatchStep(prev, {
      open: eng.openTrade, trades: eng.trades, price, today, nearPct: 2, todayOpen: open,
    });

    // 回放退出识别：openTrade 已平仓且末笔为本周止损类退出 → 本轮 hit/gap 属停机补记，跳过（见文件头）
    const last = eng.openTrade == null ? eng.trades[eng.trades.length - 1] : null;
    const replayExit = last?.exitDate != null
      && mondayOf(last.exitDate) === mondayOf(today)
      && (STOP_EXIT_REASONS as readonly string[]).includes(last.exitReason);

    if (action.kind === 'gap' && !replayExit) {
      alerts.push({
        key: `stop|${code}|gap|${today}`, kind: 'gap', level: 'critical',
        message: `【止损·跳空】${name} 开盘 ${action.open.toFixed(2)} 跳空跌破止损线 ${action.stop}（2.5ATR 追踪止损），引擎口径按开盘价执行，请开盘离场${limitNote}`,
      });
    } else if (action.kind === 'hit' && !replayExit) {
      alerts.push({
        key: `stop|${code}|hit|${today}`, kind: 'hit', level: 'critical',
        message: `【止损】${name} 现价 ${price.toFixed(2)} 跌破止损线 ${action.stop}（2.5ATR 追踪止损${eng.openTrade && action.stop >= eng.openTrade.entryPrice ? '，已上移至保本/追踪线' : ''}），请按纪律离场${limitNote}`,
      });
    } else if (action.kind === 'near') {
      alerts.push({
        key: `stop|${code}|near|${today}`, kind: 'near', level: 'warn',
        message: `【止损·接近】${name} 现价 ${price.toFixed(2)} 距止损线 ${action.stop} 仅 ${action.distPct}%，请预备离场挂单`,
      });
    }

    // 引擎线缺失（止损已平仓/无引擎持仓）→ ③静态线兜底；本周期已判触及的不叠加
    if (!eng.openTrade && action.kind !== 'hit') staticAlert();
    return { state, alerts };
  }

  staticAlert();
  return { state: prev, alerts };
}
