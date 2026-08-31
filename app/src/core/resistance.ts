/**
 * 压力位计算（V4.2 P0，纯函数，无副作用）
 * 三类来源：
 * - 静态：前高聚类（摆动高点聚合）、整数关口
 * - 动态：均线压力（仅价格在均线下方时计入）
 * - 量价：成交密集区（典型价 × 成交量分布，套牢盘集中带）
 * 输出统一 ResLevel：按与现价距离排序，强度 0~100，仅返回现价上方的压力位
 * 输入须为复权 K 线（与图表同口径），函数只读不持有状态
 */
import type { KLineItem } from './types';
import { MA } from './indicators';

/** 压力位等级 */
export interface ResLevel {
  key: string;          // 唯一键（类型+参数）
  name: string;         // 中文名（图表标签用）
  value: number;        // 压力价位（两位小数）
  type: 'static' | 'dynamic' | 'volume';
  /** 强度 0~100：由触及次数 / 量能集中度 / 均线周期等归一化而来，用于排序与视觉权重 */
  strength: number;
  /** 触及次数：该价位被 high/low 穿越或触碰的根数（整数关口与均线无触及概念，为 0） */
  touches: number;
  /** 最近触及日期（最多 3 个，配合 touches 做 tooltip 详情；整数关口/均线为空） */
  touchDates?: string[];
  /** 与现价的距离百分比（正数，现价上方） */
  distPct: number;
}

const RES_COLOR = '#ff8a4c';       // 压力线统一橙色（区别于蓝紫参考线与黄色止损线）

/** 摆动高点检测窗口 */
const SWING_L = 3;                 // 左侧根数
const SWING_R = 3;                 // 右侧根数

/**
 * 摆动高点：比左右各 SWING_L/R 根都高的 high（近似 zigzag 极值）
 * 输出索引数组；末尾 SWING_R 根不参与（右侧未确认，避免把进行中的高点当历史高点）
 */
function swingHighs(items: KLineItem[]): number[] {
  const out: number[] = [];
  for (let i = SWING_L; i < items.length - SWING_R; i++) {
    const h = items[i].high;
    let is = true;
    for (let j = i - SWING_L; j <= i + SWING_R; j++) {
      if (j !== i && items[j].high > h) { is = false; break; }
    }
    if (is) out.push(i);
  }
  return out;
}

/**
 * 前高聚类：摆动高点按价格 1.5% 容差聚簇，簇值 = 高点成交量加权均价，
 * 触及次数 = 簇内高点数 + 期间 K 线 high 触碰该价带（±1%）的根数
 */
function prevHighClusters(items: KLineItem[], price: number): ResLevel[] {
  const highs = swingHighs(items);
  if (highs.length === 0) return [];
  // 簇：价格相邻且都在现价上方（历史低点簇不是压力）
  const above = highs.map((i) => items[i]).filter((b) => b.high >= price * 1.005);
  if (above.length === 0) return [];
  const clusters: { bars: typeof above }[] = [];
  for (const b of above) {
    const hit = clusters.find((c) => Math.abs(c.bars[0].high - b.high) / c.bars[0].high < 0.015);
    if (hit) hit.bars.push(b);
    else clusters.push({ bars: [b] });
  }
  const volSumOf = (bars: typeof above) => bars.reduce((a, b) => a + Math.max(1, b.volume), 0);
  const maxVol = Math.max(...clusters.map((c) => volSumOf(c.bars)));
  return clusters.map((c, idx) => {
    const vSum = volSumOf(c.bars);
    const value = +(c.bars.reduce((a, b) => a + b.high * Math.max(1, b.volume), 0) / vSum).toFixed(2);
    // 触碰计数：簇价 ±1% 带内被 high 穿越的根数（含簇内高点本身），并记最近 3 次日期
    const bandLo = value * 0.99, bandHi = value * 1.01;
    let touches = 0;
    const touchDates: string[] = [];
    for (const b of items) {
      if (b.high >= bandLo && b.high <= bandHi) {
        touches++;
        touchDates.push(b.date);
      }
    }
    const strength = Math.round(
      Math.min(100, 25 + (touches / 10) * 40 + (c.bars.length / 3) * 15 + (vSum / maxVol) * 20),
    );
    return {
      key: `hh-${idx}-${value}`,
      name: `前高密集区${c.bars.length > 1 ? `(${c.bars.length}次)` : ''}`,
      value,
      type: 'static' as const,
      strength,
      touches,
      touchDates: touchDates.slice(-3).reverse(),
      distPct: +(((value - price) / price) * 100).toFixed(2),
    };
  });
}

/**
 * 整数关口：现价上方最近的 10 的幂次阶梯价位（如 60 → 65/70/80/100，500 → 550/600/800/1000）
 * 阶梯 = 价格数量级的一半与整十；仅取距现价 15% 内的档位（太远的心理价位无交易意义）
 */
function integerLevels(price: number): ResLevel[] {
  if (!(price > 0)) return [];
  const mag = Math.pow(10, Math.floor(Math.log10(price)));   // 数量级（60→10，600→100）
  const step = mag / 2;                                       // 半数量级阶梯（60→5）
  const out: ResLevel[] = [];
  const maxDist = price * 0.15;
  const start = Math.ceil(price / step) * step;
  for (let v = start; v <= price + maxDist; v += step) {
    // 只保留“整十/整百”观感价位（半阶梯中 mag 整数倍的），如 65/70/80/100 中的 70/80/100
    if (Math.abs((v / mag) % 1) > 1e-9 && Math.abs(((v / mag) % 1) - 0.5) > 1e-9) continue;
    out.push({
      key: `int-${v}`,
      name: '整数关口',
      value: +v.toFixed(2),
      type: 'static',
      strength: 20,                 // 心理价位，固定低强度
      touches: 0,
      distPct: +(((v - price) / price) * 100).toFixed(2),
    });
  }
  return out;
}

/**
 * 均线压力：MA5/10/20/30/60/120，仅价格在均线下方时计入（上方则是支撑，不属压力位范畴）；
 * 强度随周期增大（长期均线压力更有效），近 3% 内的贴身均线加权
 */
function maLevels(items: KLineItem[], price: number): ResLevel[] {
  const closes = items.map((i) => i.close);
  const defs: [number, number][] = [
    [5, 30], [10, 40], [20, 50],
    [30, 60], [60, 75], [120, 85],
  ];
  const out: ResLevel[] = [];
  for (const [n, base] of defs) {
    if (closes.length < n) continue;
    const v = MA(closes, n).at(-1);
    if (v == null || v <= price) continue;                    // 只取上方的
    const distPct = ((v - price) / price) * 100;
    const near = distPct <= 3 ? 15 : 0;
    out.push({
      key: `ma-${n}`,
      name: `MA${n}压力`,
      value: +v.toFixed(2),
      type: 'dynamic',
      strength: Math.min(100, base + near),
      touches: 0,
      distPct: +distPct.toFixed(2),
    });
  }
  return out;
}

/**
 * 成交密集区：近 120 根（约半年）按典型价（(H+L+C)/3）×成交量做直方图，
 * 分成 12 个价格带，取量能占比最高的带中价——套牢盘/换手最密集的价格区。
 * 仅当该带在现价上方且量能占比 ≥ 12%（1.5 倍均匀基线 8.3%）才计入
 */
function volumeProfile(items: KLineItem[], price: number): ResLevel[] {
  const win = items.slice(-120);
  if (win.length < 30) return [];
  let lo = Infinity, hi = -Infinity;
  for (const b of win) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  if (!(hi > lo)) return [];
  const N = 12;
  const step = (hi - lo) / N;
  const bins = new Array(N).fill(0);
  for (const b of win) {
    const tp = (b.high + b.low + b.close) / 3;
    const idx = Math.min(N - 1, Math.max(0, Math.floor((tp - lo) / step)));
    bins[idx] += Math.max(1, b.volume);
  }
  const total = bins.reduce((a, v) => a + v, 0);
  const out: ResLevel[] = [];
  const maxShare = Math.max(...bins);
  bins.forEach((vol, idx) => {
    const share = vol / total;
    const mid = +(lo + (idx + 0.5) * step).toFixed(2);
    if (mid <= price * 1.005 || share < 0.12) return;         // 只取现价上方且显著密集的带
    out.push({
      key: `vp-${idx}`,
      name: `成交密集区(${Math.round(share * 100)}%量)`,
      value: mid,
      type: 'volume',
      strength: Math.round(Math.min(100, 30 + (share / maxShare) * 50)),
      touches: 0,
      distPct: +(((mid - price) / price) * 100).toFixed(2),
    });
  });
  return out;
}

/**
 * 压力位总入口：现价取最后一根收盘（调用方也可传实时价覆盖）。
 * 聚合四路来源 → 剔除远端（普通压力 15%、量价密集区 25%——套牢盘带即使较远仍是有效压力）→
 * 同价位 1% 内合并保强度最高者 → 按距离升序输出（最多 8 条，避免视觉噪音）
 */
export function resistanceLevels(items: KLineItem[], livePrice?: number): ResLevel[] {
  if (items.length < 25) return [];                            // 均线/密集区最小样本保护
  const price = livePrice && livePrice > 0 ? livePrice : items[items.length - 1].close;
  const all = [
    ...prevHighClusters(items, price),
    ...integerLevels(price),
    ...maLevels(items, price),
    ...volumeProfile(items, price),
  ];
  const near = all.filter((l) => l.distPct <= (l.type === 'volume' ? 25 : 15));
  // 同价位合并：1% 内视为一条线，保留强度更高/距离更近的
  const merged: ResLevel[] = [];
  for (const l of near.sort((a, b) => a.value - b.value)) {
    const hit = merged.find((m) => Math.abs(m.value - l.value) / m.value < 0.01);
    if (hit) {
      if (l.strength > hit.strength) Object.assign(hit, l, { key: hit.key });
    } else {
      merged.push(l);
    }
  }
  return merged
    .sort((a, b) => a.value - b.value)
    .slice(0, 8);
}

/** 压力线统一颜色（KLineChartSVG lines 叠加用） */
export const RESISTANCE_COLOR = RES_COLOR;

/** ResLevel → KLineChartSVG 参考线（悬停 tooltip 显示类型/触及次数与日期/强度/距离） */
export function resToRefLine(l: ResLevel) {
  return {
    key: l.key,
    name: `${l.name}${l.touches > 0 ? `·触及${l.touches}次${l.touchDates?.length ? `(${l.touchDates[0]})` : ''}` : ''}·强度${l.strength}·距${l.distPct}%`,
    value: l.value,
    color: RES_COLOR,
  };
}
