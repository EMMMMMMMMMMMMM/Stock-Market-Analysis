/**
 * V4.2 组合层引擎 · 单笔模拟共享模块
 * 从 research_dormancy_rule.mjs 零逻辑改动抽取
 * 包含：simulateWeekly（2.5ATR/20周退出）+ tOverlay（k3/j5 T 层）+ V4.1 基线组合规则
 */
import { BASE } from './signals.mjs';

export const T_K = 0.03;
export const T_J = 0.05;

export function simulateWeekly(bars, sig, entryIdx, entryRaw, stopAtr, timeExit) {
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, lo = entryRaw, beDone = false, touchedAtIdx = null;
  const last = entryIdx + timeExit - 1;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + timeExit); j++) {
    const b = bars[j];
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '跳空止损'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    lo = Math.min(lo, b.low);
    if (!beDone && hi >= entryRaw + R) {
      stop = Math.max(stop, entryRaw * 1.001);
      beDone = true;
      touchedAtIdx = j;
    }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return {
    status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason,
    touched1R: hi >= entryRaw + R,
    // 诊断字段只复用模拟路径中的已计算极值，不参与任何交易决策。
    mfeR: R > 0 ? (hi - entryRaw) / R : null,
    maeR: R > 0 ? (entryRaw - lo) / R : null,
    weeksTo1R: touchedAtIdx == null ? null : touchedAtIdx - entryIdx + 1,
  };
}

export function tOverlay(trade) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return [];
  const anchor0 = s.daily[di].open;
  const results = [];
  const settle = (sellRaw, buyRaw) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    results.push(sellNet / buyNet - 1);
  };
  let held = null, pending = null, peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    if (pending === 'buy' && held == null) { held = { raw: bar.open }; pending = null; }
    else if (pending === 'sell' && held != null) { settle(bar.open, held.raw); held = null; pending = null; }
    if (held == null) {
      if (bar.close <= peak * (1 - T_K)) pending = 'buy';
    } else if (bar.close >= held.raw * (1 + T_J)) pending = 'sell';
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}

/**
 * T 层现金流明细版：与 tOverlay 同一状态机，额外返回逐事件现金流（日期 + 价格）
 * 模式 B 资金调度专用；轮收益率序列与 tOverlay 逐位一致（run_baseline 自检）
 * P5 起 tBuy 事件附触发日健康度 dd20（1 − 触发日收盘 / 近 20 根日K 最高价高点，3M 持仓健康度口径，
 * 窗口含当日与入场前日K；触发日收盘已知、次日开盘才执行，无未来函数）
 */
export function tOverlayDetail(trade) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return { rounds: [], events: [] };
  const anchor0 = s.daily[di].open;
  const rounds = [], events = [];
  const settle = (sellRaw, buyRaw, sellDate) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    rounds.push(sellNet / buyNet - 1);
    events.push({ type: 'tSell', date: sellDate, price: sellRaw });
  };
  // 近 20 根日K（含当日）最高价高点的滚动窗口，供触发日 dd20 计算
  const hi20At = (d) => {
    let hi = -Infinity;
    for (let k = Math.max(0, d - 19); k <= d; k++) hi = Math.max(hi, s.daily[k].high);
    return hi;
  };
  let held = null, pending = null, peak = anchor0, trigDd20 = 0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    if (pending === 'buy' && held == null) {
      held = { raw: bar.open }; pending = null;
      events.push({ type: 'tBuy', date: bar.date, price: bar.open, dd20: trigDd20 });
    }
    else if (pending === 'sell' && held != null) { settle(bar.open, held.raw, bar.date); held = null; pending = null; }
    if (held == null) {
      if (bar.close <= peak * (1 - T_K)) { pending = 'buy'; trigDd20 = 1 - bar.close / hi20At(d); }
    } else if (bar.close >= held.raw * (1 + T_J)) pending = 'sell';
  }
  if (held != null) settle(s.daily[dj].close, held.raw, s.daily[dj].date);
  return { rounds, events };
}

export const RULE = (t) => t.atrRatio == null ? 'B' : (t.atrRatio <= 0.053 ? 'A' : t.atrRatio > 0.069 ? 'C' : 'B');
export const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
export const T_ON = { A: true, B: true, C: false };

export function combo(t) {
  const g = RULE(t);
  const tSum = T_ON[g] && t.tReturns.length ? t.tReturns.reduce((a, b) => a + b, 0) : 0;
  return t.netReturn * SIZING[g] + tSum;
}
