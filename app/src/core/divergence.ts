/**
 * 顶背离检测（V4.2 P1，纯函数）：MACD（DIF）/ RSI / 量价（缩量新高）
 * 定义：价格摆动高点创新高，而指标/量能未同步新高 → 上涨动能衰减预警
 * 指标序列为本模块自建（indicators.ts 的 MACD/RSI 是末值快照，无序列输出）
 */
import type { KLineItem } from './types';
import { swingPivots } from './patterns';

/** 顶背离信号 */
export interface DivergenceSignal {
  key: string;
  kind: 'macd' | 'rsi' | 'volume';
  name: string;                 // MACD顶背离 / RSI顶背离 / 量价背离
  /** 背离确认点（第二高点）日期 */
  date: string;
  p1: { date: string; price: number };   // 第一个高点
  p2: { date: string; price: number };   // 第二个高点（价格新高）
  v1: number;                   // 指标/量值（第一点）
  v2: number;                   // 指标/量值（第二点，未同步新高）
  strength: number;             // 0~100
  /** verified=价格已自第二高点回落 ≥3%（背离已验证）；watching=观察中 */
  status: 'watching' | 'verified';
}

/** EMA 单序列（与 indicators.ts 私有实现同式，独立维护避免改动共享模块） */
function emaSeries(vals: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let prev = vals[0] ?? 0;
  for (let i = 0; i < vals.length; i++) {
    prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** DIF 序列（EMA12 − EMA26） */
function difSeries(closes: number[]): number[] {
  const e12 = emaSeries(closes, 12);
  const e26 = emaSeries(closes, 26);
  return e12.map((v, i) => v - e26[i]);
}

/** RSI 序列（滚动 n 期简单 RSI，与 indicators.RSI 同口径） */
function rsiSeries(closes: number[], n = 14): number[] {
  const out: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < n) { out.push(50); continue; }
    let gain = 0, loss = 0;
    for (let j = i - n + 1; j <= i; j++) {
      const d = closes[j] - closes[j - 1];
      if (d >= 0) gain += d; else loss -= d;
    }
    out.push(loss === 0 ? 100 : +(100 - 100 / (1 + gain / loss)).toFixed(2));
  }
  return out;
}

/**
 * 指标背离通用骨架：近 win 根内的摆动高点对（间距 8~60 根），
 * 价格第二点更高（≥1%）而指标更低 → 背离；RSI 要求两点均 ≥55（超买区背离更有效，
 * 低位"背离"多为噪音）；MACD DIF 无区位硬性要求（零轴上下背离都计入，强度按幅度）
 */
function detectDivergence(
  items: KLineItem[],
  series: number[],
  kind: DivergenceSignal['kind'],
  name: string,
  cond: (v1: number, v2: number) => boolean,
): DivergenceSignal[] {
  const out: DivergenceSignal[] = [];
  const pivots = swingPivots(items).filter((p) => p.kind === 'H');
  const n = items.length;
  for (let k = Math.max(1, pivots.length - 4); k < pivots.length; k++) {
    const h2 = pivots[k];
    const h1 = pivots[k - 1];
    const span = h2.idx - h1.idx;
    if (span < 8 || span > 60) continue;
    if (h2.idx < n - 50) continue;                        // 第二高点须在近 50 根内
    const priceUp = h2.price > h1.price * 1.01;
    if (!priceUp) continue;
    const v1 = series[h1.idx] ?? 0;
    const v2 = series[h2.idx] ?? 0;
    if (!cond(v1, v2)) continue;
    // 已验证：第二高点后收盘回落 ≥3%
    let minClose = Infinity;
    for (let i = h2.idx + 1; i < n; i++) {
      if (items[i].close < minClose) minClose = items[i].close;
    }
    const verified = minClose < h2.price * 0.97;
    const priceGain = (h2.price / h1.price - 1) * 100;    // 新高幅度
    const vDrop = v1 !== 0 ? (1 - v2 / v1) * 100 : 0;     // 指标回落幅度（%）
    const strength = Math.round(
      Math.min(100, 30 + Math.min(40, priceGain * 12) + Math.min(30, Math.max(0, vDrop) * 1.5) + (verified ? 10 : 0)),
    );
    out.push({
      key: `${kind}-${h1.date}-${h2.date}`,
      kind, name,
      date: h2.date,
      p1: { date: h1.date, price: +h1.price.toFixed(2) },
      p2: { date: h2.date, price: +h2.price.toFixed(2) },
      v1: +v1.toFixed(2),
      v2: +v2.toFixed(2),
      strength,
      status: verified ? 'verified' : 'watching',
    });
  }
  return out;
}

/**
 * 顶背离总入口：近 120 根检测窗口，MACD/RSI/量价三路各扫最近 4 对摆动高点；
 * 样本不足 40 根返回空（EMA26 + 间距 8 根的最小可用规模）
 */
export function topDivergences(items: KLineItem[]): DivergenceSignal[] {
  if (items.length < 40) return [];
  const closes = items.map((i) => i.close);
  const vols = items.map((i) => i.volume);
  const dif = difSeries(closes);
  const rsi = rsiSeries(closes);
  const all = [
    ...detectDivergence(items, dif, 'macd', 'MACD顶背离', (a, b) => b < a),
    ...detectDivergence(items, rsi, 'rsi', 'RSI顶背离', (a, b) => a >= 55 && b < a - 1),
    ...detectDivergence(items, vols, 'volume', '量价背离', (a, b) => b < a * 0.85),
  ];
  return all.sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 6);
}
