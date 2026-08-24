/**
 * 技术指标计算（前端纯函数，供个股详情页指标解读）
 */
import type { KLineItem } from './data';

/** 简单移动平均：返回最近 n 期均值数组（与输入等长，不足为 null） */
export function MA(closes: number[], n: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= n) sum -= closes[i - n];
    out.push(i >= n - 1 ? +(sum / n).toFixed(2) : null);
  }
  return out;
}

/** RSI（默认 14 期） */
export function RSI(closes: number[], n = 14): number {
  if (closes.length < n + 1) return 50;
  let gain = 0, loss = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return +(100 - 100 / (1 + rs)).toFixed(2);
}

/** EMA 单序列 */
function EMA(values: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let prev = values[0];
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** MACD（12,26,9）：返回 dif/dea/柱 最近值 */
export function MACD(closes: number[]) {
  const dif = EMA(closes, 12).map((v, i) => v - EMA(closes, 26)[i]);
  const dea = EMA(dif, 9);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
  const last = closes.length - 1;
  return {
    dif: +dif[last].toFixed(3),
    dea: +dea[last].toFixed(3),
    hist: +hist[last].toFixed(3),
    goldenCross: dif[last] > dea[last] && dif[last - 1] <= dea[last - 1],
    deadCross: dif[last] < dea[last] && dif[last - 1] >= dea[last - 1],
  };
}

/** KDJ（9,3,3）最近值 */
export function KDJ(items: KLineItem[]) {
  let k = 50, d = 50;
  const start = Math.max(0, items.length - 9);
  for (let i = start; i < items.length; i++) {
    const slice = items.slice(Math.max(0, i - 8), i + 1);
    const hn = Math.max(...slice.map((s) => s.high));
    const ln = Math.min(...slice.map((s) => s.low));
    const rsv = hn === ln ? 50 : ((items[i].close - ln) / (hn - ln)) * 100;
    k = (2 / 3) * k + (1 / 3) * rsv;
    d = (2 / 3) * d + (1 / 3) * k;
  }
  const j = 3 * k - 2 * d;
  return { k: +k.toFixed(2), d: +d.toFixed(2), j: +j.toFixed(2) };
}

/** 布林带（20 期）位置百分比 */
export function BOLL(closes: number[], n = 20): { upper: number; mid: number; lower: number; posPct: number } {
  const slice = closes.slice(-n);
  const mid = slice.reduce((a, b) => a + b, 0) / slice.length;
  const std = Math.sqrt(slice.reduce((a, b) => a + (b - mid) ** 2, 0) / slice.length);
  const upper = mid + 2 * std;
  const lower = mid - 2 * std;
  const last = closes[closes.length - 1];
  const posPct = upper === lower ? 50 : ((last - lower) / (upper - lower)) * 100;
  return { upper: +upper.toFixed(2), mid: +mid.toFixed(2), lower: +lower.toFixed(2), posPct: +posPct.toFixed(1) };
}

export interface IndicatorReadout {
  key: string;
  name: string;
  value: string;
  state: string;
  tone: 'bull' | 'bear' | 'neutral';
}

/** 汇总指标解读面板数据 */
export function indicatorReadouts(items: KLineItem[]): IndicatorReadout[] {
  const closes = items.map((i) => i.close);
  const ma5 = MA(closes, 5), ma10 = MA(closes, 10), ma20 = MA(closes, 20);
  const last = closes[closes.length - 1];
  const maState =
    (ma5.at(-1) ?? 0) > (ma10.at(-1) ?? 0) && (ma10.at(-1) ?? 0) > (ma20.at(-1) ?? 0)
      ? '多头排列'
      : (ma5.at(-1) ?? 0) < (ma10.at(-1) ?? 0) && (ma10.at(-1) ?? 0) < (ma20.at(-1) ?? 0)
        ? '空头排列'
        : '均线纠缠';
  const macd = MACD(closes);
  const rsi = RSI(closes);
  const kdj = KDJ(items);
  const boll = BOLL(closes);

  return [
    {
      key: 'ma', name: '均线系统', value: `MA5 ${ma5.at(-1)} / MA10 ${ma10.at(-1)} / MA20 ${ma20.at(-1)}`,
      state: maState,
      tone: maState === '多头排列' ? 'bull' : maState === '空头排列' ? 'bear' : 'neutral',
    },
    {
      key: 'macd', name: 'MACD',
      value: `DIF ${macd.dif} / DEA ${macd.dea}`,
      state: macd.goldenCross ? '金叉' : macd.deadCross ? '死叉' : macd.dif > macd.dea ? 'DIF 在 DEA 上方' : 'DIF 在 DEA 下方',
      tone: macd.dif > macd.dea ? 'bull' : 'bear',
    },
    {
      key: 'rsi', name: 'RSI(14)', value: String(rsi),
      state: rsi > 70 ? '超买' : rsi < 30 ? '超卖' : rsi > 50 ? '偏强' : '偏弱',
      tone: rsi > 70 ? 'bear' : rsi < 30 ? 'bull' : rsi > 50 ? 'bull' : 'bear',
    },
    {
      key: 'kdj', name: 'KDJ', value: `K ${kdj.k} / D ${kdj.d} / J ${kdj.j}`,
      state: kdj.j > 100 ? '超买' : kdj.j < 0 ? '超卖' : kdj.k > kdj.d ? 'K 上穿 D' : 'K 下穿 D',
      tone: kdj.k > kdj.d ? 'bull' : 'bear',
    },
    {
      key: 'boll', name: '布林带', value: `${boll.lower} ~ ${boll.upper}`,
      state: `位于带内 ${boll.posPct}%`,
      tone: boll.posPct > 80 ? 'bear' : boll.posPct < 20 ? 'bull' : 'neutral',
    },
    {
      key: 'price', name: '现价位置', value: String(last),
      state: last > (ma20.at(-1) ?? last) ? '站上 MA20' : '跌破 MA20',
      tone: last > (ma20.at(-1) ?? last) ? 'bull' : 'bear',
    },
  ];
}
