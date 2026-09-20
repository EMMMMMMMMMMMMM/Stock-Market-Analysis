/**
 * 技术指标计算与 BS 信号引擎（前端纯函数；2026-08-28 由 mock/indicators.ts 迁移，服务端 engine.mjs 同构加载本文件）
 */
import type { IntradayItem, KLineItem, Period, SignalPoint, SignalSource } from './types';

/** 类型再导出（types.ts 定义，供调用方从 indicators 统一引入；signals/stopWatch 计算与类型同源） */
export type { SignalPoint, SignalSource } from './types';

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

/** MACD（12,26,9）：返回 dif/dea/柱 最近值（空序列返回中性零值，行情加载占位期安全调用） */
export function MACD(closes: number[]) {
  const last = closes.length - 1;
  if (last < 0) return { dif: 0, dea: 0, hist: 0, goldenCross: false, deadCross: false };
  const dif = EMA(closes, 12).map((v, i) => v - EMA(closes, 26)[i]);
  const dea = EMA(dif, 9);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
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

/** 压力/支撑参考线（供 K 线图叠加与勾选）；均线带 series（与计算源等长的逐根序列）图上画跟随走势的曲线，其余仅现值画水平虚线 */
export interface RefLine {
  key: string;
  name: string;
  value: number;
  color: string;
  series?: (number | null)[];
}

/** 参考线配色：全部高亮高饱和，深底虚线上清晰可辨（high20 用白色避免与阳线红色撞色） */
const LINE_COLORS: Record<string, string> = {
  ma5: '#ffd54d', ma10: '#ff9f43', ma20: '#c084fc', ma30: '#5aa9ff',
  ma60: '#2ee6c8', ma120: '#ff7eb3', high20: '#ffffff', high60: '#ffe14d',
};

/**
 * 计算近期压力/支撑参考线：MA5/10/20/30/60(季线)/120(半年线) + 近N期高点（单位随周期：日/周/月/年）。
 * 与传入 items（当前展示周期 K 线）同源计算：均线带 series 逐根取值，图上画跟随走势的曲线；
 * 20/60 高点是价格水位（压力性质），仅给现值不带 series，图上画水平虚线。
 * MA 不足 N 期不生成（暖机段为 null），高点线不足 N 期取全部可得
 */
export function refLines(items: KLineItem[], period: Period = 'day'): RefLine[] {
  const closes = items.map((i) => i.close);
  const ma = (n: number): (number | null)[] => MA(closes, n);
  /** 近 N 期最高现值（取最后 N 根，不足取全部） */
  const highOf = (n: number) => Math.max(...items.slice(-n).map((i) => i.high));
  const hiUnit = period === 'week' ? '周' : period === 'month' ? '月' : period === 'year' ? '年' : '日';
  const maDefs: { key: string; name: string; series: (number | null)[] }[] = [
    { key: 'ma5', name: 'MA5', series: ma(5) },
    { key: 'ma10', name: 'MA10', series: ma(10) },
    { key: 'ma20', name: 'MA20', series: ma(20) },
    { key: 'ma30', name: 'MA30', series: ma(30) },
    { key: 'ma60', name: period === 'day' ? 'MA60（季线）' : 'MA60', series: ma(60) },
    { key: 'ma120', name: period === 'day' ? 'MA120（半年线）' : 'MA120', series: ma(120) },
  ];
  const hiDefs: { key: string; name: string; value: number | null }[] = [
    { key: 'high20', name: `近20${hiUnit}高点`, value: items.length >= 5 ? highOf(20) : null },
    { key: 'high60', name: `近60${hiUnit}高点`, value: items.length >= 10 ? highOf(60) : null },
  ];
  const out: RefLine[] = [];
  for (const d of maDefs) {
    const last = d.series.at(-1);
    if (last == null || last <= 0) continue;
    out.push({ key: d.key, name: d.name, value: +last.toFixed(2), color: LINE_COLORS[d.key], series: d.series });
  }
  for (const d of hiDefs) {
    if (d.value == null || d.value <= 0) continue;
    out.push({ key: d.key, name: d.name, value: +d.value.toFixed(2), color: LINE_COLORS[d.key] });
  }
  return out;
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

/** MACD(12,26,9) 全序列（供金叉/死叉逐根检测；导出供回放变体脚本参数化复算） */
export function macdSeries(closes: number[]): { dif: number[]; dea: number[] } {
  const dif = EMA(closes, 12).map((v, i) => v - EMA(closes, 26)[i]);
  return { dif, dea: EMA(dif, 9) };
}

/** KDJ(9,3,3) 全序列（导出供回放变体脚本参数化复算） */
export function kdjSeries(items: KLineItem[]): { k: number[]; d: number[] } {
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

/** RSI 全序列（n 期简单均值法，暖机段为 null；导出供回放变体脚本参数化复算） */
export function rsiSeries(closes: number[], n = 14): (number | null)[] {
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
    const bSrc: SignalSource[] = [], sSrc: SignalSource[] = [];
    const bDet: string[] = [], sDet: string[] = [];
    // MACD 暖机段（EMA26 尚未收敛）跳过，避免起步期虚假交叉
    if (i >= 33) {
      if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) { b.push('MACD 金叉'); bSrc.push('MACD'); bDet.push(`DIF ${dif[i - 1].toFixed(3)}→${dif[i].toFixed(3)} 上穿 DEA ${dea[i].toFixed(3)}`); }
      if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) { s.push('MACD 死叉'); sSrc.push('MACD'); sDet.push(`DIF ${dif[i - 1].toFixed(3)}→${dif[i].toFixed(3)} 跌破 DEA ${dea[i].toFixed(3)}`); }
    }
    if (k[i] > d[i] && k[i - 1] <= d[i - 1] && k[i - 1] < 35) { b.push('KDJ 低位金叉'); bSrc.push('KDJ'); bDet.push(`K ${k[i - 1].toFixed(1)}→${k[i].toFixed(1)} 上穿 D ${d[i].toFixed(1)}（前 K<35）`); }
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) { s.push('KDJ 高位死叉'); sSrc.push('KDJ'); sDet.push(`K ${k[i - 1].toFixed(1)}→${k[i].toFixed(1)} 跌破 D ${d[i].toFixed(1)}（前 K>65）`); }
    const prev = rsi[i - 1], cur = rsi[i];
    if (prev != null && cur != null) {
      if (cur > 30 && prev <= 30) { b.push('RSI 超卖回升'); bSrc.push('RSI'); bDet.push(`RSI ${prev.toFixed(1)}→${cur.toFixed(1)} 上穿 30`); }
      if (cur < 70 && prev >= 70) { s.push('RSI 超买回落'); sSrc.push('RSI'); sDet.push(`RSI ${prev.toFixed(1)}→${cur.toFixed(1)} 跌破 70`); }
    }
    if (b.length > 0 && s.length > 0) continue; // 多空同现，中性不标注
    if (b.length > 0) {
      if (i - lastB < COOLDOWN) continue;
      lastB = i;
      pts.push({ date: items[i].date, type: 'B', price: +(items[i].low * 0.995).toFixed(2), reason: b.join(' + '), detail: bDet.join('；'), sources: bSrc });
    } else if (s.length > 0) {
      if (i - lastS < COOLDOWN) continue;
      lastS = i;
      pts.push({ date: items[i].date, type: 'S', price: +(items[i].high * 1.005).toFixed(2), reason: s.join(' + '), detail: sDet.join('；'), sources: sSrc });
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
  detail?: string;                          // 触发数值明细（与 SignalPoint 同构，tooltip 审计用）
  provisional?: boolean;                    // 信号落在形成中分钟上（未收盘，渲染层空心预备样式）
  sources?: SignalSource[];                 // 结构化触发源，供 KDJ-only 弱化展示判定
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
    const bSrc: SignalSource[] = [], sSrc: SignalSource[] = [];
    const bDet: string[] = [], sDet: string[] = [];
    // MACD 暖机段（EMA26 尚未收敛）跳过，避免开盘初虚假交叉
    if (i >= 33) {
      if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) { b.push('MACD 金叉'); bSrc.push('MACD'); bDet.push(`DIF ${dif[i - 1].toFixed(3)}→${dif[i].toFixed(3)} 上穿 DEA ${dea[i].toFixed(3)}`); }
      if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) { s.push('MACD 死叉'); sSrc.push('MACD'); sDet.push(`DIF ${dif[i - 1].toFixed(3)}→${dif[i].toFixed(3)} 跌破 DEA ${dea[i].toFixed(3)}`); }
    }
    if (k[i] > d[i] && k[i - 1] <= d[i - 1] && k[i - 1] < 35) { b.push('KDJ 低位金叉'); bSrc.push('KDJ'); bDet.push(`K ${k[i - 1].toFixed(1)}→${k[i].toFixed(1)} 上穿 D ${d[i].toFixed(1)}（前 K<35）`); }
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) { s.push('KDJ 高位死叉'); sSrc.push('KDJ'); sDet.push(`K ${k[i - 1].toFixed(1)}→${k[i].toFixed(1)} 跌破 D ${d[i].toFixed(1)}（前 K>65）`); }
    const prev = rsi[i - 1], cur = rsi[i];
    if (prev != null && cur != null) {
      if (cur > 30 && prev <= 30) { b.push('RSI 超卖回升'); bSrc.push('RSI'); bDet.push(`RSI ${prev.toFixed(1)}→${cur.toFixed(1)} 上穿 30`); }
      if (cur < 70 && prev >= 70) { s.push('RSI 超买回落'); sSrc.push('RSI'); sDet.push(`RSI ${prev.toFixed(1)}→${cur.toFixed(1)} 跌破 70`); }
    }
    if (b.length > 0 && s.length > 0) continue; // 多空同现，中性不标注
    if (b.length > 0) {
      if (i - lastB < COOLDOWN) continue;
      lastB = i;
      pts.push({ time: items[i].time, type: 'B', price: items[i].price, reason: b.join(' + '), detail: bDet.join('；'), sources: bSrc });
    } else if (s.length > 0) {
      if (i - lastS < COOLDOWN) continue;
      lastS = i;
      pts.push({ time: items[i].time, type: 'S', price: items[i].price, reason: s.join(' + '), detail: sDet.join('；'), sources: sSrc });
    }
  }
  return pts;
}

/* ============ 盘中 live 注入与止损盯守（3O 落地：docs/已实现的计划/设计方案_分时级预备信号徽章与止损线盘中监控.md） ============ */

/** 本地时区 YYYY-MM-DD（engine.mjs / 前端共用口径） */
export function dateStrLocal(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 日期串所在周的周一（YYYY-MM-DD，周K 形成中根判定用） */
export function mondayOf(ds: string): string {
  const d = new Date(`${ds}T00:00:00`);
  const day = d.getDay();
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
  return dateStrLocal(d);
}

/**
 * 周K live 注入：末根为本周形成中周K 时，以现价修正 high/low/close（high/low 取并集极值），
 * 重算引擎即得"若本周以现价定型"的 openTrade 与止损线——与周五 15:05 记账同一回放逻辑，零口径漂移；
 * 末根非本周（已定型/跨周）或现价无效时原样返回
 */
export function injectLiveWeek(items: KLineItem[], price: number, today?: string): KLineItem[] {
  if (items.length === 0 || !(price > 0)) return items;
  const t = today ?? dateStrLocal();
  const last = items[items.length - 1];
  if (mondayOf(last.date) !== mondayOf(t)) return items;
  return [...items.slice(0, -1), {
    ...last,
    high: Math.max(last.high, price),
    low: Math.min(last.low, price),
    close: price,
  }];
}

/**
 * 盘中预备信号（日K 口径）：现价充当当日未收盘K线，预演 realSignals 的触发。
 * 复用 realSignals 原函数（含冷却、多空同现中性、暖机段的全部既有逻辑），零口径漂移；
 * 末根即当日形成中K线时替换而非追加，避免重复；返回信号 date 恒为 liveBar.date（当日）
 */
export function pendingDailySignal(daily: KLineItem[], liveBar: KLineItem): SignalPoint[] {
  const base = daily.length > 0 && daily[daily.length - 1].date === liveBar.date
    ? daily.slice(0, -1) : daily;
  return realSignals([...base, liveBar]).filter((p) => p.date === liveBar.date);
}

/** 引擎止损类退出原因（触发止损线的全部变体：初始止损/跳空/保本/追踪） */
export const STOP_EXIT_REASONS = ['止损', '跳空止损', '保本退出', '追踪止盈'] as const;

/** 止损盯守跨周期状态（棘轮：lastStop 只升不降，触及瞬间回放平仓后保留"触线前"的值） */
export interface StopWatchState {
  entryDate: string;
  lastStop: number;
}

export interface StopWatchCtx {
  open: EngineTrade | null;    // live 注入回放后的引擎持仓（触及后回放即平仓 → null）
  trades: EngineTrade[];       // 引擎回放交易序列（open 为空时看末笔判定退出原因）
  price: number;               // 现价
  today: string;               // YYYY-MM-DD
  nearPct?: number;            // 接近预警阈值 %（默认 2）
  todayOpen?: number | null;   // 当日开盘价（跳空判定；缺省按触及处理）
}

export type StopWatchAction =
  | { kind: 'watch'; stop: number; distPct: number }                 // 持仓盯守（距止损尚远）
  | { kind: 'near'; stop: number; distPct: number }                  // 接近预警（≤ nearPct）
  | { kind: 'hit'; stop: number; replay?: boolean }                  // 触及（replay=回放识别：本周期/停机期间已发生）
  | { kind: 'gap'; stop: number; open: number }                      // 跳空破线（开盘价即 ≤ 止损线）
  | { kind: 'clear' }                                                // 清除状态（时间退出/跨周重建）
  | { kind: 'none' };                                                // 无持仓无状态

/**
 * 止损盯守状态机单步（服务端 60s / 详情页 3s 每周期调用一次）：
 * open 非空 → 棘轮更新 lastStop（live 重算值含本周新高上移）→ 跳空/触及/接近/盯守判定（跳空优先，同引擎回放顺序）；
 * open 为空且状态存在 → 看 trades 末笔：本周止损类退出 = 触及（跳空止损映射 gap 按开盘价，其余 replay hit 供停机补记）；
 *   本周时间退出 = 第 20 周，冻结 lastStop 继续盯守（引擎同周止损检查优先于时间退出记账）；其余 = 清状态
 */
export function stopWatchStep(prev: StopWatchState | null, ctx: StopWatchCtx): { state: StopWatchState | null; action: StopWatchAction } {
  const nearPct = ctx.nearPct ?? 2;
  if (ctx.open) {
    const st: StopWatchState = prev && prev.entryDate === ctx.open.entryDate
      ? { entryDate: prev.entryDate, lastStop: Math.max(prev.lastStop, ctx.open.stop) }
      : { entryDate: ctx.open.entryDate, lastStop: ctx.open.stop };
    const stop = st.lastStop;
    if (ctx.todayOpen != null && ctx.todayOpen <= stop) return { state: st, action: { kind: 'gap', stop, open: ctx.todayOpen } };
    if (ctx.price <= stop) return { state: st, action: { kind: 'hit', stop } };
    const distPct = +(((ctx.price - stop) / ctx.price) * 100).toFixed(2);
    if (distPct <= nearPct) return { state: st, action: { kind: 'near', stop, distPct } };
    return { state: st, action: { kind: 'watch', stop, distPct } };
  }
  if (prev) {
    const last = ctx.trades[ctx.trades.length - 1];
    if (last?.exitDate != null && mondayOf(last.exitDate) === mondayOf(ctx.today)) {
      if ((STOP_EXIT_REASONS as readonly string[]).includes(last.exitReason)) {
        // 回放已记账本周出场：跳空止损（引擎按开盘价执行）映射为 gap 事件；
        // 其余止损类退出（周内低点已触及）为 replay hit——无 key 仅补记（停机补扫/跨 tick 场景）
        if (last.exitReason === '跳空止损' && typeof last.exitPrice === 'number') {
          return { state: null, action: { kind: 'gap', stop: prev.lastStop, open: last.exitPrice } };
        }
        return { state: null, action: { kind: 'hit', stop: prev.lastStop, replay: true } };
      }
      if (last.exitReason === '时间退出') {
        // 第 20 周（时间退出周）：官方记账在周五收盘扫描，而引擎同周止损检查优先于时间退出记账
        // （b.low ≤ stop 先于 exitIdx=-1 的时间退出分支）——本周内冻结 lastStop（= 引擎本周检查用的
        // stop(上周定型值)）继续盯守，周末后由下方 clear 分支清理
        const stop = prev.lastStop;
        if (ctx.todayOpen != null && ctx.todayOpen <= stop) return { state: prev, action: { kind: 'gap', stop, open: ctx.todayOpen } };
        if (ctx.price <= stop) return { state: prev, action: { kind: 'hit', stop } };
        const distPct = +(((ctx.price - stop) / ctx.price) * 100).toFixed(2);
        if (distPct <= nearPct) return { state: prev, action: { kind: 'near', stop, distPct } };
        return { state: prev, action: { kind: 'watch', stop, distPct } };
      }
    }
    return { state: null, action: { kind: 'clear' } };
  }
  return { state: null, action: { kind: 'none' } };
}

/* ============ V4.1 分级体系与做T叠加（docs/BS信号计算逻辑.md 3D/3E 节，15 年已验证） ============ */

/** 个股池分级阈值（51 股池 354 笔三分位标定）；ETF 载体 ATR 分布整体更低，阈值不可搬运 */
const T41_STOCK: [number, number] = [0.053, 0.069];
const T41_ETF: [number, number] = [0.035, 0.049];

/** 最终生产口径（3AA）：账户同时持仓上限 N=8，正 T 半仓 w=0.5，B 入场需沪深300周线收盘站上 MA40 */
export const PRODUCTION_MAX_POSITIONS = 8;
export const PRODUCTION_T_WEIGHT = 0.5;
export const PRODUCTION_MARKET_MA_WEEKS = 40;
export const PRODUCTION_MARKET_INDEX_CODE = 'sh000300';

/** 沪深300 MA40 生产过滤状态（B 入场前置门控；失败时只暂缓计划，不改变单股信号回放） */
export interface MarketMaGate {
  ok: boolean;
  date: string | null;
  close: number | null;
  ma: number | null;
  reason: string;
}

/** 6 位代码是否为场内 ETF（5 开头沪市、15/16/18 开头深市）——切换分级阈值用 */
export function isEtfCode(code: string): boolean {
  return /^5\d{5}$/.test(code) || /^1[568]\d{4}$/.test(code);
}

/** 跌停限价幅度 %（创业板/科创板 20、主板 10、ST 5；ETF 品种繁杂不附注返回 null）——服务端引擎与前端 AlertEngine 共用 */
export function limitDownPctOf(code: string, name: string): number | null {
  if (isEtfCode(code)) return null;
  if (/^(30|68)/.test(code)) return 20;
  if (/ST/i.test(String(name ?? ''))) return 5;
  return 10;
}

/** ATR(n) 全序列（Wilder 平滑），前 n 根暖机为 null */
export function atrSeries(items: KLineItem[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(items.length).fill(null);
  if (items.length <= n) return out;
  const tr: number[] = new Array(items.length).fill(0);
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1].close;
    tr[i] = Math.max(
      items[i].high - items[i].low,
      Math.abs(items[i].high - prev),
      Math.abs(items[i].low - prev),
    );
  }
  let atr = 0;
  for (let i = 1; i <= n; i++) atr += tr[i];
  atr /= n;
  out[n] = atr;
  for (let i = n + 1; i < items.length; i++) {
    atr = (atr * (n - 1) + tr[i]) / n;
    out[i] = atr;
  }
  return out;
}

/** 最近一根 K 线的 ATR14 ÷ 收盘价（V4.1 分级因子），数据不足返回 null */
export function atrRatioOf(items: KLineItem[], n = 14): number | null {
  const atr = atrSeries(items, n).at(-1);
  const close = items.at(-1)?.close;
  if (atr == null || !close) return null;
  return +(atr / close).toFixed(4);
}

/** V4.1 分级结果：A 满仓开T / B 标准仓开T / C 半仓免T */
export interface Tier41 {
  level: 'A' | 'B' | 'C';
  atrRatio: number | null;
  size: number;   // 建议仓位：A 1.0 / B 0.7 / C 0.4
  tOn: boolean;   // 做T 开关：A/B 开，C 免
  t1: number;     // A 级阈值（≤）
  t2: number;     // B 级阈值（≤，超过为 C）
}

/** V4.1 分级判定：atrRatio ≤ t1 → A；≤ t2 → B；> t2 → C（ETF 传 etf=true 用 ETF 池阈值） */
export function tier41(atrRatio: number | null, etf = false): Tier41 {
  const [t1, t2] = etf ? T41_ETF : T41_STOCK;
  if (atrRatio == null) return { level: 'B', atrRatio: null, size: 0.7, tOn: true, t1, t2 };
  if (atrRatio <= t1) return { level: 'A', atrRatio, size: 1.0, tOn: true, t1, t2 };
  if (atrRatio <= t2) return { level: 'B', atrRatio, size: 0.7, tOn: true, t1, t2 };
  return { level: 'C', atrRatio, size: 0.4, tOn: false, t1, t2 };
}

/**
 * 沪深300周线 MA40 生产入场过滤：取 signalDate 当日及以前最近一根指数周K，
 * 收盘 > MA40 才允许 B 计划；等于 MA40 不算通过，与最终审计脚本同口径。
 */
export function marketMa40Gate(indexWeekly: KLineItem[], signalDate?: string, maWeeks = PRODUCTION_MARKET_MA_WEEKS): MarketMaGate {
  if (!Array.isArray(indexWeekly) || indexWeekly.length < maWeeks) {
    return { ok: false, date: null, close: null, ma: null, reason: `沪深300周线不足 ${maWeeks} 根，生产 MA${maWeeks} 过滤暂不可用` };
  }
  const idx = signalDate
    ? (() => {
        const firstAfter = indexWeekly.findIndex((b) => b.date > signalDate);
        return (firstAfter === -1 ? indexWeekly.length : firstAfter) - 1;
      })()
    : indexWeekly.length - 1;
  if (idx < maWeeks - 1) {
    return { ok: false, date: null, close: null, ma: null, reason: `信号日前沪深300周线不足 ${maWeeks} 根，生产 MA${maWeeks} 过滤暂不可用` };
  }
  const bar = indexWeekly[idx];
  const ma = smaExact(indexWeekly.map((b) => b.close), maWeeks)[idx];
  if (ma == null) {
    return { ok: false, date: bar.date, close: bar.close, ma: null, reason: `沪深300 MA${maWeeks} 尚未形成，B 计划暂缓` };
  }
  const ok = bar.close > ma;
  return {
    ok,
    date: bar.date,
    close: bar.close,
    ma,
    reason: `沪深300 ${bar.date} 收盘 ${bar.close.toFixed(2)} ${ok ? '站上' : '低于'} MA${maWeeks} ${ma.toFixed(2)}`,
  };
}

/** 做T 叠加当前状态（3D 节：锚B = 入场价与持仓期最高收盘取高、随新高上移；回撤 3% 买、反弹 5% 卖、次日开盘成交——k3/j5 为 2026-09-01 起 V4.1 正式方案，3N 采纳；锚初始 = 入场日开盘，与回测引擎逐行同构） */
export interface TOverlay {
  anchor: number;             // 锚B：入场日开盘与入场以来最高收盘取高
  triggerPrice: number;       // T 买入触发价 = 锚 × (1 - 3%)
  buyPrice: number | null;    // 当前 T 单位买价（未持有为 null）
  targetPrice: number | null; // T 卖出目标价 = 买价 × (1 + 5%)
  state: 'idle' | 'buy-signal' | 'holding' | 'sell-signal';
  doneCount: number;          // 持仓期内已完成的 T 往返次数
  truncated: boolean;         // 入场日早于日线窗口，锚定按可见数据近似
}

/**
 * 做T 状态回放（与回测 research_t_overlay.mjs 同构，仅展示用）：
 * 从入场日起逐日推进，收盘 ≤ 锚×(1-k) 挂买单、收盘 ≥ 买价×(1+j) 挂卖单，次日开盘成交；
 * 每笔主仓同时至多 1 个 T 单位
 */
export function tOverlay(daily: KLineItem[], entryDate: string, k = 0.03, j = 0.05): TOverlay | null {
  if (daily.length < 2 || !entryDate) return null;
  const di = daily.findIndex((b) => b.date >= entryDate);
  if (di < 0) return null;
  const truncated = daily[0].date > entryDate;
  let peak = daily[di].open;
  let pending: 'buy' | 'sell' | null = null;
  let buyPrice: number | null = null;
  let done = 0;
  for (let d = di; d < daily.length; d++) {
    const bar = daily[d];
    peak = Math.max(peak, bar.close);
    if (pending === 'buy' && buyPrice == null) buyPrice = bar.open;
    else if (pending === 'sell' && buyPrice != null) { done++; buyPrice = null; }
    pending = null;
    if (buyPrice == null) {
      if (bar.close <= peak * (1 - k)) pending = 'buy';
    } else if (bar.close >= buyPrice * (1 + j)) {
      pending = 'sell';
    }
  }
  const state: TOverlay['state'] =
    pending === 'buy' ? 'buy-signal'
      : pending === 'sell' ? 'sell-signal'
        : buyPrice != null ? 'holding' : 'idle';
  return {
    anchor: +peak.toFixed(2),
    triggerPrice: +(peak * (1 - k)).toFixed(2),
    buyPrice: buyPrice != null ? +buyPrice.toFixed(2) : null,
    targetPrice: buyPrice != null ? +(buyPrice * (1 + j)).toFixed(2) : null,
    state,
    doneCount: done,
    truncated,
  };
}

/** 引擎单笔交易回放：B 信号 → 次周开盘入场 → 20 周时间退出 / 2.5 ATR 止损（含保本与追踪上移） */
export interface EngineTrade {
  signalDate: string;        // 信号周（金叉当周）
  entryDate: string;         // 入场周（次周）
  entryPrice: number;        // 入场价（次周开盘）
  exitDate: string | null;   // 出场周（持仓中为 null）
  exitPrice: number | null;  // 出场价
  exitReason: '跳空止损' | '止损' | '保本退出' | '追踪止盈' | '时间退出' | '持仓中';
  stop: number;              // 当前/最终止损线（保本与追踪上移后的值）
  weeksHeld: number;         // 已持有周数（含入场周，上限 20）
  netReturn: number | null;  // 净收益率（含滑点与费用口径；持仓中为 null）
  level: 'strong' | 'mid';   // 入场信号级别（引擎 level，非 V4.1 分级）
  atrRatio: number | null;   // 信号周 ATR14 ÷ 收盘（与分级卡片同因子）
}

/** 引擎被拒金叉（展示诊断用）：金叉候选未转化为入场信号的原因（周K 决策层信号稀疏的自解释） */
export interface EngineRejection {
  date: string;              // 金叉周
  note: string;              // 未入场原因（零轴下方/弱信号/冷却期/持仓重叠/待次周确认）
}

/** Wilder RSI（引擎口径，确认分的震荡事件用） */
function rsiWilder(closes: number[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  let ag = g / n, al = l / n;
  out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (n - 1) + Math.max(d, 0)) / n;
    al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/** 真实波幅序列（TR，引擎口径） */
function trSeries(items: KLineItem[]): number[] {
  return items.map((b, i) => i === 0
    ? b.high - b.low
    : Math.max(b.high - b.low, Math.abs(b.high - items[i - 1].close), Math.abs(b.low - items[i - 1].close)));
}

/** Wilder ADX14（引擎口径，强信号门槛 adx ≥ 20 用） */
function adxWilder(items: KLineItem[], n = 14): (number | null)[] {
  const len = items.length;
  const out: (number | null)[] = new Array(len).fill(null);
  if (len < 2 * n + 1) return out;
  const tr = trSeries(items);
  const pdm = [0], ndm = [0];
  for (let i = 1; i < len; i++) {
    const up = items[i].high - items[i - 1].high;
    const dn = items[i - 1].low - items[i].low;
    pdm.push(up > dn && up > 0 ? up : 0);
    ndm.push(dn > up && dn > 0 ? dn : 0);
  }
  let str = 0, sp = 0, sn = 0;
  for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; }
  const dxs: number[] = [];
  const pushDx = () => {
    const dip = str === 0 ? 0 : (100 * sp) / str;
    const din = str === 0 ? 0 : (100 * sn) / str;
    const sum = dip + din;
    dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum);
  };
  pushDx();
  for (let i = n + 1; i < len; i++) {
    str = str - str / n + tr[i];
    sp = sp - sp / n + pdm[i];
    sn = sn - sn / n + ndm[i];
    pushDx();
  }
  let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[2 * n - 1] = adx;
  for (let i = n; i < dxs.length; i++) {
    adx = (adx * (n - 1) + dxs[i]) / n;
    out[n + i - 1] = adx;
  }
  return out;
}

/** 前 5 根均量（不含当根，引擎确认分量能项用） */
function volMa5Prev(volumes: number[]): (number | null)[] {
  const out: (number | null)[] = new Array(volumes.length).fill(null);
  for (let t = 5; t < volumes.length; t++) {
    let s = 0;
    for (let j = t - 5; j < t; j++) s += volumes[j];
    out[t] = s / 5;
  }
  return out;
}

/** 精确简单均值（不取整，引擎口径；区别于展示用 MA 的 2 位小数） */
function smaExact(values: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/**
 * V4.1 周K 引擎信号（与 backtest/pool_weekly15.mjs 主配置「零轴上 20周/2.5ATR」逐行同构，仅展示用途）：
 * 入场 = 周K MACD 金叉且 DEA>0（零轴上）、level≠weak、冷却通过、与前笔不重叠 → 次周开盘入场；
 * 退出 = 20 周时间退出 / 2.5 ATR 止损（浮盈 1R 后止损上移保本，2R 后按高点追踪）；
 * 冷却分位阈值用 V4.1 固定档（0.053/0.069，引擎为全池分位，前端单股近似）
 */
export function engineWeeklySignals(items: KLineItem[]): { points: SignalPoint[]; trades: EngineTrade[]; openTrade: EngineTrade | null; rejected: EngineRejection[] } {
  const points: SignalPoint[] = [];
  const trades: EngineTrade[] = [];
  const rejected: EngineRejection[] = [];
  let openTrade: EngineTrade | null = null;
  const WARMUP = 64, STOP_ATR = 2.5, TIME_EXIT = 20, CONFIRM_WIN = 6, STRONG_ADX = 20;
  if (items.length <= WARMUP) return { points, trades, openTrade, rejected };
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiWilder(closes);
  const ma60 = smaExact(closes, 60);
  const atr = atrSeries(items, 14);
  const adx = adxWilder(items, 14);
  const vma5 = volMa5Prev(items.map((i) => i.volume));
  // 震荡确认事件：KDJ 20/80 区交叉 + RSI 25/75 穿越（引擎阈值，与 V3.0 展示信号的 35/65、30/70 不同）
  const osc: { i: number; dir: 'B' | 'S'; used: boolean }[] = [];
  for (let i = 1; i < items.length; i++) {
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) osc.push({ i, dir: 'B', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) osc.push({ i, dir: 'S', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1]! <= 25 && rsi[i]! > 25) osc.push({ i, dir: 'B', used: false });
      if (rsi[i - 1]! >= 75 && rsi[i]! < 75) osc.push({ i, dir: 'S', used: false });
    }
  }
  // 候选与级别（引擎 buildAll 同构；confirm/dea 为被拒诊断展示字段，不参与引擎判定）
  const cands: { i: number; side: 'B' | 'S'; level: 'strong' | 'mid' | 'weak'; atrRatio: number | null; zeroAbove: boolean; confirm: number; dea: number }[] = [];
  for (let t = WARMUP; t < items.length; t++) {
    const golden = dif[t] > dea[t] && dif[t - 1] <= dea[t - 1];
    const dead = dif[t] < dea[t] && dif[t - 1] >= dea[t - 1];
    if (!golden && !dead) continue;
    const side: 'B' | 'S' = golden ? 'B' : 'S';
    const bar = items[t];
    const m = ma60[t]!;
    const prevM = ma60[t - 5] as number;
    const slopeUp = m > prevM;
    const slopeDown = m < prevM;
    const trendOk = side === 'B' ? (bar.close > m || slopeUp) : (bar.close < m || slopeDown);
    const atrRatio = atr[t] != null && bar.close > 0 ? atr[t]! / bar.close : null;
    const win = osc.filter((e) => !e.used && e.dir === side && e.i >= t - (CONFIRM_WIN - 1) && e.i <= t);
    if (win.length > 0) win.forEach((e) => { e.used = true; });
    const volScore = vma5[t] != null && bar.volume > vma5[t]! ? 1 : 0;
    const confirm = (trendOk ? 1 : 0) + (win.length > 0 ? 1 : 0) + volScore;
    const zeroAbove = golden && dea[t] > 0;
    const zeroBelow = dead && dea[t] < 0;
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;
    let level: 'strong' | 'mid' | 'weak';
    if (counterTrend) level = confirm >= 3 ? 'mid' : 'weak';
    else if (side === 'B') {
      if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t]! >= STRONG_ADX) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (zeroBelow && trendOk && confirm >= 2 && adx[t] != null && adx[t]! >= STRONG_ADX) level = 'strong';
      else if (zeroBelow && confirm === 1) level = 'mid';
      else if (!zeroBelow && confirm >= 2) level = 'mid';
      else level = 'weak';
    }
    cands.push({ i: t, side, level, atrRatio, zeroAbove, confirm, dea: +dea[t].toFixed(3) });
  }
  // 被拒金叉诊断（展示用）：B 候选未转化为入场信号的原因，近 104 周内的记入 rejected
  const REJ_WIN = 104;
  const rejBase = (c: typeof cands[number]): string | null =>
    c.side !== 'B' ? null
      : !c.zeroAbove ? `DEA ${c.dea} 零轴下方（确认分 ${c.confirm}/3）`
        : c.level === 'weak' ? `弱信号（确认分 ${c.confirm}/3）`
          : null;
  const rejAdd = (c: typeof cands[number], note: string) => {
    if (c.side === 'B' && c.i >= items.length - REJ_WIN) rejected.push({ date: items[c.i].date, note });
  };
  // 冷却（引擎 applyCooldown 同构）：低/中/高波动档同向 6/8/10 周、反向 2/3/4 周，强信号豁免同向冷却
  const CD = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired: typeof cands = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= T41_STOCK[0] ? 'low' : c.atrRatio <= T41_STOCK[1] ? 'mid' : 'high';
    const r = CD[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) { rejAdd(c, `冷却期内（距上次 S ${c.i - lastS} 周 < ${r.rev}）`); continue; }
    if (c.side === 'S' && c.i - lastB < r.rev) continue;
    if (c.side === 'B' && c.i - lastB < r.same && c.level !== 'strong') { rejAdd(c, `同向冷却（距上次 B ${c.i - lastB} 周 < ${r.same}，非强信号）`); continue; }
    if (c.side === 'S' && c.i - lastS < r.same && c.level !== 'strong') continue;
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  // 交易回放（引擎 run(2.5, 20, zeroOnly=true) 同构）：仅 B 零轴上且非 weak，次周开盘入场
  let lastExitI = -Infinity;
  const SLIP = 0.001, BUY_COST = 0.00025 + 0.00001, SELL_COST = 0.00025 + 0.0005 + 0.00001;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') { if (sig.side === 'B') rejAdd(sig, rejBase(sig) ?? '弱信号'); continue; }
    if (sig.i <= lastExitI) { rejAdd(sig, '与前笔持仓重叠'); continue; }
    if (!sig.zeroAbove) { rejAdd(sig, rejBase(sig) ?? 'DEA 零轴下方'); continue; }
    if (sig.i + 1 >= items.length) { rejAdd(sig, '金叉在最新一根，待次周收盘确认'); continue; } // 信号在最后一根，尚无次周可入场
    const entryIdx = sig.i + 1;
    const entryRaw = items[entryIdx].open;
    const R = STOP_ATR * atr[sig.i]!;
    let stop = entryRaw - R;
    let exitIdx = -1, exitRaw = 0;
    let reason: EngineTrade['exitReason'] = '持仓中';
    let hi = entryRaw, beDone = false;
    for (let j = entryIdx; j < Math.min(items.length, entryIdx + TIME_EXIT); j++) {
      const b = items[j];
      if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '跳空止损'; break; }
      if (b.low <= stop) {
        exitIdx = j; exitRaw = stop;
        reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出');
        break;
      }
      hi = Math.max(hi, b.high);
      if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
      if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
    }
    const trade: EngineTrade = {
      signalDate: items[sig.i].date,
      entryDate: items[entryIdx].date,
      entryPrice: +entryRaw.toFixed(2),
      exitDate: null,
      exitPrice: null,
      exitReason: '持仓中',
      stop: +stop.toFixed(2),
      weeksHeld: Math.min(items.length - entryIdx, TIME_EXIT),
      netReturn: null,
      level: sig.level,
      atrRatio: sig.atrRatio,
    };
    if (exitIdx < 0) {
      const last = entryIdx + TIME_EXIT - 1;
      if (last >= items.length) {
        // 未满 20 周且数据用尽：引擎不计入统计；前端标注为持仓中并展示当前止损线
        // 数据边缘在持仓：单持仓约束下该仓位占据至数据末端，阻塞同股后续信号（pool_weekly15 3I 节同股去重同构；
        // 截断回放/live 注入场景下避免重叠幽灵仓覆盖 openTrade，保证止损盯守口径与全量记账一致）
        openTrade = trade;
        lastExitI = items.length - 1;
      } else {
        exitIdx = last; exitRaw = items[last].close; reason = '时间退出';
      }
    }
    if (exitIdx >= 0) {
      trade.exitDate = items[exitIdx].date;
      trade.exitPrice = +exitRaw.toFixed(2);
      trade.exitReason = reason;
      trade.weeksHeld = exitIdx - entryIdx + 1;
      trade.netReturn = +((exitRaw * (1 - SLIP) * (1 - SELL_COST)) / (entryRaw * (1 + SLIP) * (1 + BUY_COST)) - 1).toFixed(4);
      lastExitI = exitIdx;
    }
    trades.push(trade);
    points.push({
      date: items[sig.i].date,
      type: 'B',
      price: +(items[sig.i].low * 0.995).toFixed(2),
      reason: `零轴上金叉 · ${sig.level === 'strong' ? '强' : '中'}信号${sig.atrRatio != null ? ` · ${tier41(sig.atrRatio).level} 级仓` : ''}`,
    });
    if (trade.exitDate) {
      points.push({
        date: trade.exitDate,
        type: 'S',
        price: +(items[exitIdx].high * 1.005).toFixed(2),
        reason: trade.exitReason === '时间退出' ? '时间退出（满 20 周）' : trade.exitReason,
      });
    }
  }
  rejected.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { points, trades, openTrade, rejected: rejected.slice(-3) };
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
