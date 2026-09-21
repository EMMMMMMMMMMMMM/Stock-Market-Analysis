import type { IntradayItem } from './types';

export interface InsightMark { kind: string; point: IntradayItem; summary: string }
export interface IntradayMetrics { marks: InsightMark[]; summary: string[] }

export function canPlayIntradayAfterClose(now: Date, points: IntradayItem[]): boolean {
  const marketDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const weekday = new Date(`${marketDate}T00:00:00Z`).getUTCDay();
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  return weekday !== 0 && weekday !== 6 && hhmm >= '15:00' && points.some((p) => p.time >= '14:55');
}

export function calcVWAP(points: IntradayItem[]): number {
  const volume = points.reduce((s, p) => s + Math.max(0, p.volume), 0);
  return volume > 0 ? points.reduce((s, p) => s + p.price * Math.max(0, p.volume), 0) / volume : (points.at(-1)?.price ?? 0);
}

export function computeIntradayMetrics(points: IntradayItem[]): IntradayMetrics {
  const valid = points.filter((p) => Number.isFinite(p.price) && p.price > 0);
  if (!valid.length) return { marks: [], summary: ['暂无有效分时数据'] };
  const prev = valid[0].prevClose || valid[0].price;
  const fallbackVWAP = calcVWAP(valid);
  const pct = (p: IntradayItem) => `${((p.price / prev - 1) * 100).toFixed(2)}%`;
  const high = valid.reduce((a, b) => b.price > a.price ? b : a);
  const low = valid.reduce((a, b) => b.price < a.price ? b : a);
  const peak = valid.reduce((a, b) => b.volume > a.volume ? b : a);
  const marks: InsightMark[] = [
    { kind: '最高点', point: high, summary: `${high.time} 最高 ${high.price.toFixed(2)}（${pct(high)}）` },
    { kind: '最低点', point: low, summary: `${low.time} 最低 ${low.price.toFixed(2)}（${pct(low)}）` },
    { kind: '量能峰值', point: peak, summary: `${peak.time} 量能峰值 ${peak.volume.toFixed(0)} 手` },
  ];
  let lastSide = 0;
  for (const p of valid) {
    const side = Math.sign(p.price - (p.avg > 0 ? p.avg : fallbackVWAP));
    if (lastSide > 0 && side < 0) marks.push({ kind: '跌破均价线', point: p, summary: `${p.time} 跌破均价线` });
    if (lastSide < 0 && side > 0) marks.push({ kind: '收回均价线', point: p, summary: `${p.time} 收回均价线` });
    if (side) lastSide = side;
  }
  const first = valid[0];
  const tail = valid.at(-1)!;
  const tailStart = valid.find((p) => p.time >= '14:30') ?? tail;
  const tailPct = (tail.price / tailStart.price - 1) * 100;
  if (Math.abs(tailPct) >= 1) marks.push({ kind: '尾盘异动', point: tail, summary: `尾盘${tailPct >= 0 ? '拉升' : '回落'} ${Math.abs(tailPct).toFixed(2)}%` });
  return { marks, summary: [
    `开盘至最高点 ${((high.price / first.price - 1) * 100).toFixed(2)}%`,
    marks[0].summary, marks[1].summary, marks[2].summary,
    `收盘${tail.price >= (tail.avg || fallbackVWAP) ? '位于均价线上方' : '位于均价线下方'}`,
    ...(Math.abs(tailPct) >= 1 ? [marks.at(-1)!.summary] : []),
  ] };
}
