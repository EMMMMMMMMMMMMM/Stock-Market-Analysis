import type { KLineItem } from './types';

export interface ContrastPoint { date: string; a: number; b: number; rs: number }

export function alignNormalizedSeries(a: KLineItem[], b: KLineItem[], baseDate: string, window = 20): ContrastPoint[] {
  const byDate = new Map(b.map((bar) => [bar.date, bar]));
  const pairs = a.filter((bar) => bar.date >= baseDate && byDate.has(bar.date))
    .slice(0, window).map((bar) => [bar, byDate.get(bar.date)!] as const);
  if (pairs.length < 5 || pairs[0][0].date !== baseDate || pairs[0][0].close <= 0 || pairs[0][1].close <= 0) return [];
  const [a0, b0] = [pairs[0][0].close, pairs[0][1].close];
  return pairs.map(([x, y]) => ({ date: x.date, a: x.close / a0 * 100, b: y.close / b0 * 100, rs: (x.close / a0) / (y.close / b0) }));
}

export function computeRelativeStrength(points: ContrastPoint[]): number | null {
  return points.at(-1)?.rs ?? null;
}

function atr(bars: KLineItem[]): number | null {
  if (bars.length < 15) return null;
  const tr = bars.slice(-14).map((p, i) => Math.max(p.high - p.low, Math.abs(p.high - bars[bars.length - 15 + i].close), Math.abs(p.low - bars[bars.length - 15 + i].close)));
  return tr.reduce((s, v) => s + v, 0) / tr.length;
}

export function diagnoseContrastMetrics(bars: KLineItem[], baseDate: string) {
  const index = bars.findIndex((p) => p.date === baseDate);
  if (index < 14 || index + 5 > bars.length) return null;
  const week = bars.slice(index, index + 5);
  const before = bars.slice(index - 5, index);
  const volumeRatio = week.reduce((s, p) => s + p.volume, 0) / Math.max(1, before.reduce((s, p) => s + p.volume, 0));
  const last = week.at(-1)!;
  const range = Math.max(0.0001, last.high - last.low);
  const upperWick = (last.high - Math.max(last.open, last.close)) / range;
  const strength = (last.close / bars[index - 1].close - 1) * 100;
  const volumePriceDivergence = volumeRatio > 1.5 && strength <= 0;
  const stopDistance = atr(bars.slice(0, index + 5));
  return { volumePriceDivergence, volumeRatio, upperWick, stopDistancePct: stopDistance == null ? null : stopDistance * 2.5 / last.close * 100 };
}
