import type { InsightMark } from '../core/intradayInsight';

export default function IntradayInsightOverlay({ marks, x, y }: { marks: InsightMark[]; x: (time: string) => number; y: (price: number) => number }) {
  const selected = marks.filter((m) => ['最高点', '最低点', '量能峰值', '尾盘异动'].includes(m.kind));
  for (const kind of ['跌破均价线', '收回均价线']) {
    const last = marks.filter((m) => m.kind === kind).at(-1);
    if (last) selected.push(last);
  }
  return <g>{selected.map((m, i) => <g key={`${m.kind}-${m.point.time}`}>
    <circle cx={x(m.point.time)} cy={y(m.point.price)} r={5} fill={i === 0 ? '#f6465d' : '#9f7aea'} stroke="#fff" strokeWidth={1}>
      <title>{m.summary} · 量 {m.point.volume.toFixed(0)} · 较昨收 {((m.point.price / m.point.prevClose - 1) * 100).toFixed(2)}% · 腾讯1分钟</title>
    </circle>
  </g>)}</g>;
}
