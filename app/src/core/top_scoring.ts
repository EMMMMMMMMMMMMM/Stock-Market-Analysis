/**
 * 登顶概率评分模型（V4.2 P2，纯函数）：五因子加权
 * - 形态识别 30%：M顶/头肩顶/钻石顶，已确认满分贡献、形成中按 6 折
 * - 压力位密集度 20%：现价近 8% 内压力位条数 + 平均强度 + 贴近度
 * - 顶背离 20%：MACD/RSI/量价背离，已验证满分贡献、观察中按 5.5 折
 * - 动量衰竭 15%：RSI 超买/回落 + MACD 红柱收缩 + KDJ 高位钝化
 * - 量能异常 15%：缩量新高 / 巨量滞涨 / 连续缩量上涨
 * 输出 0~100 概率 + 四档等级 + 因子分解 + 操作建议
 * 定位：持仓风险预警（辅助观察），非做空指令——与 V4.1 信号系统不互斥，多头信号可共存
 */
import type { KLineItem } from './types';
import type { ResLevel } from './resistance';
import type { TopPattern } from './patterns';
import type { DivergenceSignal } from './divergence';
import { RSI, KDJ } from './indicators';

/** 评分因子 */
export interface TopFactor {
  key: 'pattern' | 'resistance' | 'divergence' | 'momentum' | 'volume';
  name: string;
  /** 该因子在总分中的权重（0~1，五因子合计 1） */
  weight: number;
  /** 因子得分 0~100（已乘权重前的原始分） */
  score: number;
  /** 因子命中详情（面板展示） */
  detail: string;
}

/** 登顶概率信号 */
export interface TopSignal {
  /** 登顶概率 0~100 */
  probability: number;
  grade: '低' | '中' | '高' | '极高';
  factors: TopFactor[];
  /** 检测到的顶部形态（引用 P1 结果） */
  patterns: TopPattern[];
  /** 现价上方压力位（引用 P0 结果） */
  resistances: ResLevel[];
  /** 检测到的顶背离（引用 P1 结果） */
  divergences: DivergenceSignal[];
  /** 动量状态描述 */
  momentum: string;
  /** 操作建议（按概率档位映射，辅助观察性质） */
  suggestion: string;
}

/** 权重表：与需求文档 2.4.1 一致，P3 回测后再调优 */
const W = { pattern: 0.30, resistance: 0.20, divergence: 0.20, momentum: 0.15, volume: 0.15 } as const;

/** EMA 序列（与 divergence.ts 私有实现同式，独立维护避免改动共享模块） */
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

/** MACD 红柱序列（(DIF−DEA)×2），用于红柱收缩判定 */
function histSeries(closes: number[]): number[] {
  const e12 = emaSeries(closes, 12);
  const e26 = emaSeries(closes, 26);
  const dif = e12.map((v, i) => v - e26[i]);
  const dea = emaSeries(dif, 9);
  return dif.map((v, i) => (v - dea[i]) * 2);
}

/** 形态因子：Σ strength×(确认 1 / 形成 0.6)，封顶 100 */
function patternFactor(patterns: TopPattern[]): { score: number; detail: string } {
  if (patterns.length === 0) return { score: 0, detail: '未检出顶部形态' };
  let score = 0;
  const names: string[] = [];
  for (const p of patterns) {
    score += p.strength * (p.status === 'confirmed' ? 1 : 0.6);
    names.push(`${p.name}${p.status === 'confirmed' ? '(已确认)' : '(形成中)'}`);
  }
  return { score: Math.round(Math.min(100, score)), detail: names.join(' + ') };
}

/** 压力位因子：近 8% 内条数(50) + 平均强度(30) + 最近距离(20)，无压力位为 0（上方畅通） */
function resistanceFactor(levels: ResLevel[]): { score: number; detail: string } {
  const near = levels.filter((l) => l.distPct <= 8);
  if (near.length === 0) {
    return { score: 0, detail: levels.length === 0 ? '上方无显著压力位' : '近 8% 内无压力位' };
  }
  const countPart = Math.min(50, near.length * 17);
  const avgStrength = near.reduce((a, l) => a + l.strength, 0) / near.length;
  const strengthPart = avgStrength * 0.3;
  const closest = Math.min(...near.map((l) => l.distPct));
  const nearPart = closest <= 2 ? 20 : closest <= 4 ? 12 : closest <= 6 ? 6 : 0;
  const score = Math.round(Math.min(100, countPart + strengthPart + nearPart));
  const strongest = near.reduce((a, l) => (l.strength > a.strength ? l : a), near[0]);
  return { score, detail: `近8%内${near.length}条 · 最强${strongest.name}强度${strongest.strength} · 最近距${closest.toFixed(1)}%` };
}

/** 背离因子：Σ strength×(已验证 1 / 观察 0.55)，封顶 100 */
function divergenceFactor(divs: DivergenceSignal[]): { score: number; detail: string } {
  if (divs.length === 0) return { score: 0, detail: '未检出顶背离' };
  let score = 0;
  const names: string[] = [];
  for (const d of divs) {
    score += d.strength * (d.status === 'verified' ? 1 : 0.55);
    names.push(`${d.name}${d.status === 'verified' ? '(已验证)' : '(观察中)'}`);
  }
  return { score: Math.round(Math.min(100, score)), detail: names.join(' + ') };
}

/** 动量因子：RSI 超买(40/20) + RSI 自 5 日前回落(15) + MACD 红柱连续收缩(25/12) + KDJ 高位(20/10)；
 *  MACD/KDJ 的衰竭判定须有上涨背景（近 20 根涨幅 >3%），横盘的指标自然衰减不算衰竭 */
function momentumFactor(items: KLineItem[]): { score: number; detail: string } {
  const closes = items.map((i) => i.close);
  const n = items.length;
  const rsiNow = RSI(closes);
  const rsiPrev = n > 5 ? RSI(closes.slice(0, n - 5)) : rsiNow;
  const parts: string[] = [];
  let score = 0;
  const rsiPart = rsiNow >= 70 ? 40 : rsiNow >= 60 ? 20 : 0;
  if (rsiPart > 0) { score += rsiPart; parts.push(`RSI${rsiNow.toFixed(0)}${rsiNow >= 70 ? '超买' : '偏高'}`); }
  if (rsiNow <= rsiPrev - 3) { score += 15; parts.push(`RSI自${rsiPrev.toFixed(0)}回落`); }
  // 上涨背景门槛：近 20 根收盘涨幅 > 3%（横盘下 MACD 红柱/KDJ 的自然衰减是常态而非衰竭）
  const gain20 = n > 21 ? (closes[n - 1] - closes[n - 21]) / closes[n - 21] : 0;
  if (gain20 > 0.03) {
    const h = histSeries(closes).slice(-3);
    if (h.length === 3 && h.every((v) => v > 0) && h[2] < h[1] && h[1] < h[0]) {
      score += 25; parts.push('MACD红柱连续收缩');
    } else if (h.length >= 2 && h[1] > 0 && h[1] < h[0]) {
      score += 12; parts.push('MACD红柱走平收缩');
    }
    const kdj = KDJ(items);
    if (kdj.j >= 90) { score += 20; parts.push(`KDJ·J=${kdj.j.toFixed(0)}高位`); }
    else if (kdj.k < kdj.d && kdj.k > 75) { score += 10; parts.push('KDJ高位死叉'); }
  }
  const detail = parts.length > 0 ? parts.join(' + ') : '动量健康';
  return { score: Math.min(100, Math.round(score)), detail };
}

/** 量能因子：缩量新高(60) / 巨量滞涨(50) / 连续缩量上涨(40)，命中项累加封顶 100 */
function volumeFactor(items: KLineItem[]): { score: number; detail: string } {
  const n = items.length;
  if (n < 25) return { score: 0, detail: '样本不足' };
  const win = items.slice(-20);
  const avgVol = win.reduce((a, b) => a + b.volume, 0) / 20;
  const recent = items.slice(-5);
  const parts: string[] = [];
  let score = 0;
  // 缩量新高：近 5 根收盘创 20 日新高且对应量 < 均量 7 成
  const highBefore = Math.max(...items.slice(-25, -5).map((b) => b.close));
  const newHighBar = recent.find((b) => b.close > highBefore && b.volume < avgVol * 0.7);
  if (newHighBar) { score += 60; parts.push('缩量新高'); }
  // 巨量滞涨：末根量 > 均量 2 倍且涨幅 < 1% 或收阴
  const last = items[n - 1];
  const chgPct = ((last.close - items[n - 2].close) / items[n - 2].close) * 100;
  if (last.volume > avgVol * 2 && (chgPct < 1 || last.close < last.open)) { score += 50; parts.push('巨量滞涨'); }
  // 连续缩量上涨：近 5 日均量 < 前 5 日 85% 且区间收涨
  const avgR = recent.reduce((a, b) => a + b.volume, 0) / 5;
  const avgPrev = items.slice(-10, -5).reduce((a, b) => a + b.volume, 0) / 5;
  if (avgR < avgPrev * 0.85 && items[n - 1].close > items[n - 6].close) { score += 40; parts.push('连续缩量上涨'); }
  const detail = parts.length > 0 ? parts.join(' + ') : '量价配合正常';
  return { score: Math.min(100, Math.round(score)), detail };
}

/**
 * 登顶概率总入口：消费 P0 压力位 + P1 形态/背离的检测结果，五因子加权求和；
 * 样本不足 40 根（RSI/MACD 最小可用规模）返回低分信号
 */
export function topSignal(
  items: KLineItem[],
  resistances: ResLevel[],
  patterns: TopPattern[],
  divergences: DivergenceSignal[],
): TopSignal {
  if (items.length < 40) {
    return {
      probability: 0, grade: '低',
      factors: [],
      patterns, resistances, divergences,
      momentum: '样本不足',
      suggestion: '日K样本不足（需 ≥40 根），暂无法评分',
    };
  }
  const pf = patternFactor(patterns);
  const rf = resistanceFactor(resistances);
  const df = divergenceFactor(divergences);
  const mf = momentumFactor(items);
  const vf = volumeFactor(items);
  const factors: TopFactor[] = [
    { key: 'pattern', name: '形态识别', weight: W.pattern, score: pf.score, detail: pf.detail },
    { key: 'resistance', name: '压力位密集', weight: W.resistance, score: rf.score, detail: rf.detail },
    { key: 'divergence', name: '顶背离', weight: W.divergence, score: df.score, detail: df.detail },
    { key: 'momentum', name: '动量衰竭', weight: W.momentum, score: mf.score, detail: mf.detail },
    { key: 'volume', name: '量能异常', weight: W.volume, score: vf.score, detail: vf.detail },
  ];
  const probability = Math.round(
    factors.reduce((a, f) => a + f.score * f.weight, 0),
  );
  const grade: TopSignal['grade'] =
    probability >= 75 ? '极高' : probability >= 50 ? '高' : probability >= 25 ? '中' : '低';
  const suggestion =
    probability >= 75 ? '大幅减仓/清仓，等待回踩确认'
      : probability >= 50 ? '积极减仓，优先做T卖出'
        : probability >= 25 ? '关注压力位表现，考虑减仓 1/3'
          : '正常持仓，无需特别关注';
  return { probability, grade, factors, patterns, resistances, divergences, momentum: mf.detail, suggestion };
}
