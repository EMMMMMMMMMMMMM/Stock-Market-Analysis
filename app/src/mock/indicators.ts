/**
 * 技术指标计算（前端纯函数，供个股详情页指标解读）
 */
import type { IntradayItem, KLineItem, SignalPoint } from './data';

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

/** 压力/支撑参考线（供 K 线图叠加与勾选） */
export interface RefLine {
  key: string;
  name: string;
  value: number;
  color: string;
}

/** 参考线配色：全部高亮高饱和，深底虚线上清晰可辨（high20 用白色避免与阳线红色撞色） */
const LINE_COLORS: Record<string, string> = {
  ma5: '#ffd54d', ma10: '#ff9f43', ma20: '#c084fc', ma30: '#5aa9ff',
  ma60: '#2ee6c8', ma120: '#ff7eb3', high20: '#ffffff', high60: '#ffe14d',
};

/**
 * 计算近期压力/支撑参考线：MA5/10/20/30/60(月)/120(季) + 近20日/近60日高点
 */
export function refLines(items: KLineItem[]): RefLine[] {
  const closes = items.map((i) => i.close);
  const ma = (n: number) => {
    const arr = MA(closes, n);
    return arr.at(-1);
  };
  const highOf = (n: number) => Math.max(...items.slice(-n).map((i) => i.high));
  const defs: [string, string, number | null | undefined][] = [
    ['ma5', 'MA5', ma(5)],
    ['ma10', 'MA10', ma(10)],
    ['ma20', 'MA20', ma(20)],
    ['ma30', 'MA30', ma(30)],
    ['ma60', '月线(MA60)', ma(60)],
    ['ma120', '季线(MA120)', ma(120)],
    ['high20', '近20日高点', items.length >= 5 ? highOf(20) : null],
    ['high60', '近60日高点', items.length >= 10 ? highOf(60) : null],
  ];
  return defs
    .filter(([, , v]) => v != null && v > 0)
    .map(([key, name, v]) => ({ key, name, value: +(v as number).toFixed(2), color: LINE_COLORS[key] }));
}

/**
 * 找出与现价最接近的一条压力线（仅统计在现价上方的线，全部在下方则取最近的支撑）
 */
export function nearestRefLine(lines: RefLine[], price: number): { line: RefLine; distPct: number; isPressure: boolean } | null {
  if (lines.length === 0 || !price) return null;
  const above = lines.filter((l) => l.value >= price);
  const isPressure = above.length > 0;
  const pool = isPressure ? above : lines;
  let best = pool[0];
  let bestDist = Math.abs(pool[0].value - price);
  for (const l of pool) {
    const d = Math.abs(l.value - price);
    if (d < bestDist) { best = l; bestDist = d; }
  }
  return { line: best, distPct: +((bestDist / price) * 100).toFixed(2), isPressure };
}

/** 金叉信号汇总（MACD / KDJ / 均线 / 布林带 最近状态与关键日期） */
export interface CrossSignal {
  key: string;
  name: string;
  state: string;           // 当前状态文案
  golden: boolean;         // 当前是否金叉后多头
  lastCrossDate?: string;  // 最近一次金叉日期
  /** 中间信息行自定义文案（缺省时按 lastCrossDate 显示「最近金叉 xx/近期无金叉」） */
  hint?: string;
  tone: 'bull' | 'bear' | 'neutral';
}

/** 检测最近一次 DIF 上穿 DEA 的日期 */
function lastMacdGoldenCross(items: KLineItem[]): string | undefined {
  const { dif, dea } = macdSeries(items.map((i) => i.close));
  for (let i = items.length - 1; i > 0; i--) {
    if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) return items[i].date;
  }
  return undefined;
}

/** 检测最近一次 K 上穿 D 的日期 */
function lastKdjGoldenCross(items: KLineItem[]): string | undefined {
  const { k, d } = kdjSeries(items);
  for (let i = items.length - 1; i > 0; i--) {
    if (k[i] > d[i] && k[i - 1] <= d[i - 1]) return items[i].date;
  }
  return undefined;
}

/** 检测最近一次均线多头排列形成日（前一根非多头、当前根 MA5>MA10>MA20） */
function lastMaBullStart(items: KLineItem[]): string | undefined {
  const closes = items.map((i) => i.close);
  const ma5 = MA(closes, 5), ma10 = MA(closes, 10), ma20 = MA(closes, 20);
  const isBull = (i: number) =>
    (ma5[i] ?? 0) > (ma10[i] ?? 0) && (ma10[i] ?? 0) > (ma20[i] ?? 0);
  for (let i = items.length - 1; i >= 20; i--) {
    if (ma20[i] == null) break; // MA20 未暖机，更早的都无效
    if (isBull(i) && !isBull(i - 1)) return items[i].date;
  }
  return undefined;
}

/** 检测最近一次 MA5 上穿 MA20 的日期 */
function lastMa5UpCross20(items: KLineItem[]): string | undefined {
  const closes = items.map((i) => i.close);
  const ma5 = MA(closes, 5), ma20 = MA(closes, 20);
  for (let i = items.length - 1; i >= 20; i--) {
    if (ma20[i] == null) break;
    if ((ma5[i] ?? 0) > (ma20[i] ?? 0) && (ma5[i - 1] ?? 0) <= (ma20[i - 1] ?? 0)) return items[i].date;
  }
  return undefined;
}

/** 汇总金叉信号面板数据（MACD / KDJ 金叉 + 均线排列 / MA5×MA20 / 布林带位置） */
export function crossSignals(items: KLineItem[]): CrossSignal[] {
  const closes = items.map((i) => i.close);
  const macd = MACD(closes);
  const macdDate = lastMacdGoldenCross(items);
  const kdjDate = lastKdjGoldenCross(items);
  const kdj = KDJ(items);

  const ma5 = MA(closes, 5).at(-1) ?? 0;
  const ma10 = MA(closes, 10).at(-1) ?? 0;
  const ma20 = MA(closes, 20).at(-1) ?? 0;
  const maBull = ma5 > ma10 && ma10 > ma20;
  const maBear = ma5 < ma10 && ma10 < ma20;
  const maBullDate = maBull ? lastMaBullStart(items) : undefined;
  const up20 = ma5 > ma20;
  const up20Date = up20 ? lastMa5UpCross20(items) : undefined;

  const boll = BOLL(closes);
  const bollState =
    boll.posPct > 100 ? '突破上轨' : boll.posPct < 0 ? '跌破下轨' : `位于带内 ${boll.posPct}%`;

  return [
    {
      key: 'macd',
      name: 'MACD 金叉',
      state: macd.goldenCross ? '今日金叉' : macd.dif > macd.dea ? '金叉后多头运行' : '死叉空头运行',
      golden: macd.dif > macd.dea,
      lastCrossDate: macdDate,
      tone: macd.dif > macd.dea ? 'bull' : 'bear',
    },
    {
      key: 'kdj',
      name: 'KDJ 金叉',
      state: kdj.k > kdj.d ? '金叉后多头运行' : '死叉空头运行',
      golden: kdj.k > kdj.d,
      lastCrossDate: kdjDate,
      tone: kdj.k > kdj.d ? 'bull' : 'bear',
    },
    {
      key: 'ma-trend',
      name: '均线排列',
      state: maBull ? '多头排列' : maBear ? '空头排列' : '均线纠缠',
      golden: maBull,
      lastCrossDate: maBullDate,
      hint: maBull && maBullDate ? `多头形成 ${maBullDate}` : maBear ? 'MA5 < MA10 < MA20' : 'MA5/MA10/MA20 交错',
      tone: maBull ? 'bull' : maBear ? 'bear' : 'neutral',
    },
    {
      key: 'ma5-20',
      name: 'MA5×MA20',
      state: up20 ? '运行在 MA20 上方' : '跌破 MA20 下方',
      golden: up20,
      lastCrossDate: up20Date,
      hint: up20 && up20Date ? `最近上穿 ${up20Date}` : '近期未上穿',
      tone: up20 ? 'bull' : 'bear',
    },
    {
      key: 'boll',
      name: '布林带位置',
      state: bollState,
      golden: false,
      hint: `上轨 ${boll.upper} · 下轨 ${boll.lower}`,
      tone: boll.posPct > 80 ? 'bear' : boll.posPct < 20 ? 'bull' : 'neutral',
    },
  ];
}

/** MACD(12,26,9) 全序列（供金叉/死叉逐根检测） */
function macdSeries(closes: number[]): { dif: number[]; dea: number[] } {
  const dif = EMA(closes, 12).map((v, i) => v - EMA(closes, 26)[i]);
  return { dif, dea: EMA(dif, 9) };
}

/** KDJ(9,3,3) 全序列 */
function kdjSeries(items: KLineItem[]): { k: number[]; d: number[] } {
  const k: number[] = [], d: number[] = [];
  let ck = 50, cd = 50;
  for (let i = 0; i < items.length; i++) {
    const slice = items.slice(Math.max(0, i - 8), i + 1);
    const hn = Math.max(...slice.map((s) => s.high));
    const ln = Math.min(...slice.map((s) => s.low));
    const rsv = hn === ln ? 50 : ((items[i].close - ln) / (hn - ln)) * 100;
    ck = (2 / 3) * ck + (1 / 3) * rsv;
    cd = (2 / 3) * cd + (1 / 3) * ck;
    k.push(ck); d.push(cd);
  }
  return { k, d };
}

/** RSI 全序列（n 期简单均值法，暖机段为 null） */
function rsiSeries(closes: number[], n = 14): (number | null)[] {
  const out: (number | null)[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < n) { out.push(null); continue; }
    let gain = 0, loss = 0;
    for (let j = i - n + 1; j <= i; j++) {
      const diff = closes[j] - closes[j - 1];
      if (diff >= 0) gain += diff; else loss -= diff;
    }
    out.push(loss === 0 ? 100 : +(100 - 100 / (1 + gain / loss)).toFixed(2));
  }
  return out;
}

/**
 * 基于真实指标计算 B/S 信号点（按传入 K 线周期逐根检测）：
 * B = MACD 金叉 / KDJ 低位金叉 / RSI 超卖回升
 * S = MACD 死叉 / KDJ 高位死叉 / RSI 超买回落
 * 同一根 K 线多个同向信号合并文案；同根多空齐现视为中性；
 * 同向信号设最小间隔冷却，避免趋势中指标反复交叉导致刷屏
 */
export function realSignals(items: KLineItem[]): SignalPoint[] {
  if (items.length < 15) return [];
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);
  const COOLDOWN = 10; // 同向信号最小间隔（根）
  let lastB = -Infinity, lastS = -Infinity;
  const pts: SignalPoint[] = [];
  for (let i = 1; i < items.length; i++) {
    const b: string[] = [], s: string[] = [];
    // MACD 暖机段（EMA26 尚未收敛）跳过，避免起步期虚假交叉
    if (i >= 33) {
      if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) b.push('MACD 金叉');
      if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) s.push('MACD 死叉');
    }
    if (k[i] > d[i] && k[i - 1] <= d[i - 1] && k[i - 1] < 35) b.push('KDJ 低位金叉');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) s.push('KDJ 高位死叉');
    const prev = rsi[i - 1], cur = rsi[i];
    if (prev != null && cur != null) {
      if (cur > 30 && prev <= 30) b.push('RSI 超卖回升');
      if (cur < 70 && prev >= 70) s.push('RSI 超买回落');
    }
    if (b.length > 0 && s.length > 0) continue; // 多空同现，中性不标注
    if (b.length > 0) {
      if (i - lastB < COOLDOWN) continue;
      lastB = i;
      pts.push({ date: items[i].date, type: 'B', price: +(items[i].low * 0.995).toFixed(2), reason: b.join(' + ') });
    } else if (s.length > 0) {
      if (i - lastS < COOLDOWN) continue;
      lastS = i;
      pts.push({ date: items[i].date, type: 'S', price: +(items[i].high * 1.005).toFixed(2), reason: s.join(' + ') });
    }
  }
  return pts;
}

/** 分时 B/S 信号点：time 为分钟字符串（HH:MM），price 为该分钟现价 */
export interface IntradaySignalPoint {
  time: string;
  type: 'B' | 'S';
  price: number;
  reason: string;
}

/**
 * 分时图 B/S 信号（与日 K realSignals 同一套指标逻辑，作用于分钟级现价序列）：
 * - MACD：分钟收盘价 EMA12/26/9，金叉 B / 死叉 S（前 33 分钟暖机段跳过）
 * - KDJ：以每分钟现价同时充当 high/low/close，RSV 即现价在 9 分钟高低区间的位置；
 *   低位(<35)金叉 B / 高位(>65)死叉 S
 * - RSI(14)：分钟收盘价 14 期 RSI，上穿 30 超卖回升 B / 跌破 70 超买回落 S
 * - 同分钟多空齐现视为中性不标注；同向信号 15 分钟冷却（分钟级噪声比日 K 大，冷却略长）
 */
export function intradaySignals(items: IntradayItem[]): IntradaySignalPoint[] {
  if (items.length < 15) return [];
  const closes = items.map((i) => i.price);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items.map((i) => ({ date: i.time, open: i.price, close: i.price, high: i.price, low: i.price, volume: i.volume })));
  const rsi = rsiSeries(closes);
  const COOLDOWN = 15; // 同向信号最小间隔（分钟）
  let lastB = -Infinity, lastS = -Infinity;
  const pts: IntradaySignalPoint[] = [];
  for (let i = 1; i < items.length; i++) {
    const b: string[] = [], s: string[] = [];
    // MACD 暖机段（EMA26 尚未收敛）跳过，避免开盘初虚假交叉
    if (i >= 33) {
      if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) b.push('MACD 金叉');
      if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) s.push('MACD 死叉');
    }
    if (k[i] > d[i] && k[i - 1] <= d[i - 1] && k[i - 1] < 35) b.push('KDJ 低位金叉');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) s.push('KDJ 高位死叉');
    const prev = rsi[i - 1], cur = rsi[i];
    if (prev != null && cur != null) {
      if (cur > 30 && prev <= 30) b.push('RSI 超卖回升');
      if (cur < 70 && prev >= 70) s.push('RSI 超买回落');
    }
    if (b.length > 0 && s.length > 0) continue; // 多空同现，中性不标注
    if (b.length > 0) {
      if (i - lastB < COOLDOWN) continue;
      lastB = i;
      pts.push({ time: items[i].time, type: 'B', price: items[i].price, reason: b.join(' + ') });
    } else if (s.length > 0) {
      if (i - lastS < COOLDOWN) continue;
      lastS = i;
      pts.push({ time: items[i].time, type: 'S', price: items[i].price, reason: s.join(' + ') });
    }
  }
  return pts;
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
