/**
 * 压力位计算（V4.2 P0/P2 扩展，纯函数，无副作用）
 * 十路来源分三类：
 * - 静态：前高聚类（摆动高点聚合）、整数关口、未回补缺口（向上跳空磁力位）
 * - 动态：均线压力（仅价格在均线下方时计入）、布林带上轨、斐波那契回撤位、下降趋势线
 * - 量价：成交密集区（典型价 × 成交量分布）、巨量K线高点、持仓成本线（VWAP）
 * 输出统一 ResLevel：按与现价距离排序，强度 0~100，仅返回现价上方的压力位
 * 强度校准（V4.2 P3，backtest/res_research15.mjs）：49 股 × 15 年走前回测 5.3 万条
 * 压力位样本（触及后先回落 ≥2% 为"守住"，总体守住率 60.4%）——各来源基准强度
 * 对齐实测守住率，来源内再按量能占比/贴近度修正。校准要点：均线周期梯度被证伪
 * （实测 MA5 55.4% ↔ MA120 57.8%，长周期不更可靠）、整数关口与斐波同级（62.2%）、
 * 前高多触不更强（多触 59.3% < 少触 61.0%）、成本线/密集区为最可靠来源（66.9%/65.4%）
 * 输入须为复权 K 线（与图表同口径），函数只读不持有状态
 */
import type { KLineItem } from './types';
import { MA, BOLL } from './indicators';

/** 压力位等级 */
export interface ResLevel {
  key: string;          // 唯一键（类型+参数）
  name: string;         // 中文名（图表标签用）
  value: number;        // 压力价位（两位小数）
  type: 'static' | 'dynamic' | 'volume';
  /** 强度 0~100：基准对齐 15 年回测实测守住率（触及后先回落≥2% 的概率），来源内按量能/贴近度修正 */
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
    // 强度：基准 50（实测守住率 61.0%）+ 量能占比 30 + 簇内高点数小加分 20。
    // 触及次数加分项已移除——回测证伪"多触更强"（多触 59.3% 反而略低于少触 61.0%）
    const strength = Math.round(
      Math.min(100, 50 + (vSum / maxVol) * 30 + Math.min(20, c.bars.length * 4)),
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
      strength: 60,                 // 实测守住率 62.2%，与斐波/布林同级（原 20 严重低估）
      touches: 0,
      distPct: +(((v - price) / price) * 100).toFixed(2),
    });
  }
  return out;
}

/**
 * 均线压力：MA5/10/20/30/60/120，仅价格在均线下方时计入（上方则是支撑，不属压力位范畴）。
 * 强度基准经回测校准：周期梯度实测平缓（MA5 55.4% … MA30 59.4% … MA120 57.8%），
 * 长周期均线并不更可靠（原 30→85 递增梯度被证伪）；近 3% 内贴身均线加权表达即时性
 */
function maLevels(items: KLineItem[], price: number): ResLevel[] {
  const closes = items.map((i) => i.close);
  const defs: [number, number][] = [
    [5, 55], [10, 57], [20, 59],
    [30, 60], [60, 59], [120, 58],
  ];
  const out: ResLevel[] = [];
  for (const [n, base] of defs) {
    if (closes.length < n) continue;
    const v = MA(closes, n).at(-1);
    if (v == null || v <= price) continue;                    // 只取上方的
    const distPct = ((v - price) / price) * 100;
    const near = distPct <= 3 ? 15 : 0;                       // 贴身即时性加权（非可靠性）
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
      strength: Math.round(Math.min(100, 50 + (share / maxShare) * 30)),  // 实测守住率 65.4%（次高可靠来源）
      touches: 0,
      distPct: +(((mid - price) / price) * 100).toFixed(2),
    });
  });
  return out;
}

/**
 * 未回补缺口（静态）：向上跳空（昨 high < 今 low）且幅度 ≥1% 的缺口，
 * 此后任何 low 都未跌破缺口下沿（经典回补口径：跌破下沿才失效；价格进入
 * 缺口区但守住下沿属于部分回补，磁力仍在）——压力位即缺口上沿，回补目标。
 * 价格已站上缺口上沿的转为支撑不输出；强度随缺口幅度与存续交易日数增大
 */
function gapLevels(items: KLineItem[], price: number): ResLevel[] {
  const out: ResLevel[] = [];
  const n = items.length;
  // 从近到远找：最远回看一年（250 根），旧的缺口长期未回补意义仍在
  for (let i = n - 1; i >= Math.max(1, n - 250); i--) {
    const gapLo = items[i - 1].high;        // 缺口下沿（昨 high）
    const gapHi = items[i].low;             // 缺口上沿（今 low）
    const gapPct = (gapHi - gapLo) / gapLo;
    if (gapPct < 0.01) continue;            // 小于 1% 的跳空无磁力意义
    // 未回补：缺口之后任何 low 都未跌破缺口下沿（部分回补允许）
    let intact = true;
    for (let j = i + 1; j < n; j++) {
      if (items[j].low <= gapLo) { intact = false; break; }
    }
    if (!intact) continue;
    if (gapHi < price * 1.005) continue;    // 缺口上沿须在现价上方（已站上则转支撑）
    const survived = n - 1 - i;             // 缺口存续交易日数
    out.push({
      key: `gap-${items[i].date}`,
      name: `未回补缺口(${(gapPct * 100).toFixed(1)}%)`,
      value: +gapHi.toFixed(2),
      type: 'static',
      // 强度封顶 80：缺口是磁力目标位而非密集成交压力，过强会在同价位合并时
      // 吞并前高聚类/巨量K线等更高信息量的来源（大跳空公式天然冲高）
      strength: Math.round(Math.min(80, 25 + gapPct * 500 + Math.min(30, survived * 0.3))),
      touches: 0,
      distPct: +(((gapHi - price) / price) * 100).toFixed(2),
    });
    if (out.length >= 2) break;             // 最多 2 条，避免多缺口刷屏
  }
  return out;
}

/** 缺口强度未校准说明：后复权历史数据中"现价上方未回补上缺口"极罕见（15 年 49 股
 *  仅 32 条样本），无统计意义；公式沿用幅度+存续时长的先验，待前复权口径回测后校准 */

/** 布林带上轨（动态）：BOLL(20) 上沿，价格在带内/带下方时的通道压力 */
function bollLevel(items: KLineItem[], price: number): ResLevel[] {
  if (items.length < 20) return [];
  const { upper } = BOLL(items.map((b) => b.close), 20);
  if (!(upper > price * 1.005)) return [];  // 已突破上沿（超强）则不构成压力
  const distPct = ((upper - price) / price) * 100;
  return [{
    key: 'boll-20-upper',
    name: '布林上轨(20)',
    value: +upper.toFixed(2),
    type: 'dynamic',
    strength: Math.round(Math.min(100, 62 + (distPct <= 3 ? 15 : 0))),  // 实测守住率 61.1%，贴身加权表达即时性
    touches: 0,
    distPct: +distPct.toFixed(2),
  }];
}

/**
 * 斐波那契回撤位（动态）：近 120 根的最低→最高区间，回撤位 = 高 − 区间×比例。
 * 价格自高位回调后再上行时，上方未及的回撤位是反弹目标压力/解套压力；
 * 价格已创新高时全部回撤位都在下方，自然无输出
 */
function fibLevels(items: KLineItem[], price: number): ResLevel[] {
  const win = items.slice(-120);
  if (win.length < 30) return [];
  const hi = Math.max(...win.map((b) => b.high));
  const lo = Math.min(...win.map((b) => b.low));
  const range = hi - lo;
  if (!(range > lo * 0.08)) return [];      // 区间太窄（<8%）无回撤意义
  const out: ResLevel[] = [];
  const defs: [number, number][] = [        // [回撤比例, 强度]：各比例实测守住率 62~66%，梯度平缓
    [0.382, 60], [0.5, 63], [0.618, 61], [0.786, 58],
  ];
  for (const [r, strength] of defs) {
    const v = +(hi - range * r).toFixed(2);
    if (v <= price * 1.005) continue;
    out.push({
      key: `fib-${r}`,
      name: `斐波那契${r}回撤位`,
      value: v,
      type: 'dynamic',
      strength,
      touches: 0,
      distPct: +(((v - price) / price) * 100).toFixed(2),
    });
  }
  return out;
}

/**
 * 巨量K线高点（量价）：近 120 根量最大的 K 线的 high——主力集中出货/建仓的
 * 成本区上界，量能相对均量的倍数越高压力越有效
 */
function giantVolLevels(items: KLineItem[], price: number): ResLevel[] {
  const win = items.slice(-120);
  if (win.length < 30) return [];
  const avgVol = win.reduce((a, b) => a + Math.max(1, b.volume), 0) / win.length;
  let giant: KLineItem | null = null;
  for (const b of win) {
    if (!giant || b.volume > giant.volume) giant = b;
  }
  if (!giant || giant.high < price * 1.005) return [];
  const ratio = giant.volume / Math.max(1, avgVol);
  if (ratio < 2) return [];                 // 不足 2 倍均量不算巨量
  return [{
    key: `gv-${giant.date}`,
    name: `巨量K线高点(${ratio.toFixed(1)}倍量)`,
    value: +giant.high.toFixed(2),
    type: 'volume',
    strength: Math.round(Math.min(100, 52 + (ratio - 2) * 10)),  // 实测 2-3x 58.9% / 3x+ 61.7%，倍数梯度保留
    touches: 0,
    distPct: +(((giant.high - price) / price) * 100).toFixed(2),
  }];
}

/** 持仓成本线（量价）：近 120 根典型价 × 量加权均价（VWAP）——上方即套牢成本压力 */
function vwapLevel(items: KLineItem[], price: number): ResLevel[] {
  const win = items.slice(-120);
  if (win.length < 30) return [];
  let pv = 0, vv = 0;
  for (const b of win) {
    const tp = (b.high + b.low + b.close) / 3;
    const v = Math.max(1, b.volume);
    pv += tp * v;
    vv += v;
  }
  const vwap = pv / vv;
  if (vwap <= price * 1.005) return [];
  return [{
    key: 'vwap-120',
    name: '持仓成本线(120日)',
    value: +vwap.toFixed(2),
    type: 'volume',
    strength: 66,                           // 实测守住率 66.9%——十路来源中最可靠（半年平均成本共识最强）
    touches: 0,
    distPct: +(((vwap - price) / price) * 100).toFixed(2),
  }];
}

/**
 * 下降趋势线（动态）：显著顶 = 从右往左扫描时"其后无更高高点"的摆动高点
 * （右向记录高点——平台等高连排只留首个、峰间谷底的次级高点被更高后顶吸收）；
 * 从最近一对显著顶连线外推到最新一根，线在现价上方才是有效反弹压力，
 * 否则回退尝试更早一对。触及次数=2（连线两触点）
 */
function downTrendLevels(items: KLineItem[], price: number): ResLevel[] {
  const hs = swingHighs(items);
  const n = items.length;
  // 从右往左提取显著顶：只保留比"其后所有摆动高点"更高的（时间升序输出）
  const tops: number[] = [];
  let maxAfter = -Infinity;
  for (let k = hs.length - 1; k >= 0; k--) {
    const h = items[hs[k]].high;
    if (h > maxAfter) { tops.unshift(hs[k]); maxAfter = h; }
  }
  for (let k = tops.length - 1; k >= 1; k--) {
    const i1 = tops[k - 1];                 // 更早且更高（记录顶天然递增）
    const i2 = tops[k];                     // 更近且更低
    const p1 = items[i1].high;
    const p2 = items[i2].high;
    if ((p1 - p2) / p1 < 0.015) continue;   // 顶价差不显著：近乎平顶非下降趋势
    const slope = (p2 - p1) / (i2 - i1);    // 单位根数降价幅度（负）
    const trend = p2 + slope * (n - 1 - i2); // 外推到最新一根
    if (trend <= price * 1.005) continue;   // 线已落到现价下方，换更早一对试
    return [{
      key: `dt-${items[i1].date}-${items[i2].date}`,
      name: '下降趋势线',
      value: +trend.toFixed(2),
      type: 'dynamic',
      strength: 62,                         // 实测守住率 61.8%（外推线，触点少但结构性强）
      touches: 2,
      touchDates: [items[i2].date, items[i1].date],
      distPct: +(((trend - price) / price) * 100).toFixed(2),
    }];
  }
  return [];
}

/**
 * 压力位总入口：现价取最后一根收盘（调用方也可传实时价覆盖）。
 * 聚合十路来源（静态：前高聚类/整数关口/未回补缺口；动态：均线/布林上轨/
 * 斐波那契回撤/下降趋势线；量价：成交密集区/巨量K线/持仓成本线）→
 * 剔除远端（普通压力 15%、量价类 25%——套牢盘带即使较远仍是有效压力）→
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
    ...gapLevels(items, price),
    ...bollLevel(items, price),
    ...fibLevels(items, price),
    ...downTrendLevels(items, price),
    ...giantVolLevels(items, price),
    ...vwapLevel(items, price),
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

/** ResLevel → KLineChartSVG 参考线：常驻标签只留来源短名（防多线标签互挤），
 *  完整信息（触及次数与日期/强度/距离）编入 tooltip，悬浮高亮时由图表线标签全量展示 */
export function resToRefLine(l: ResLevel) {
  return {
    key: l.key,
    name: l.name,
    tooltip: `${l.name} ${l.value.toFixed(2)} · 强度${l.strength}${l.touches > 0 ? ` · 触及${l.touches}次${l.touchDates?.length ? `（${l.touchDates.join('、')}）` : ''}` : ''} · 距现价${l.distPct}%`,
    value: l.value,
    color: RES_COLOR,
  };
}
