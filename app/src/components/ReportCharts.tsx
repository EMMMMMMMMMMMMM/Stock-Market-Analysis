import { useEffect, useRef } from 'react';
import { Chart } from '@antv/g2';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';

/** 累计收益曲线数据点 */
export interface EquityPoint {
  date: string; // YYYY-MM-DD
  cum: number;  // 累计已实现盈亏
}

/** 阶段收益曲线：累计已实现盈亏面积图（红涨绿跌，按曲线终值取色） */
export function EquityCurve({ data, height = 260 }: { data: EquityPoint[]; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || data.length === 0) return;
    const color = data[data.length - 1].cum >= 0 ? UP_COLOR : DOWN_COLOR;
    const chart = new Chart({ container: ref.current, autoFit: true, height });
    chart.options({
      type: 'view',
      data,
      theme: 'dark',
      children: [
        {
          type: 'area',
          encode: { x: 'date', y: 'cum' },
          scale: { x: { type: 'time' }, y: { nice: true } },
          style: { fill: color, fillOpacity: 0.14 },
          axis: {
            x: { title: false, line: true, lineStroke: '#232b3d', tick: false },
            y: { title: false, labelFormatter: (v: number) => (v >= 10000 || v <= -10000 ? `${(v / 10000).toFixed(1)}万` : `${v}`) },
          },
          tooltip: {
            title: (d: EquityPoint) => d.date,
            items: [(d: EquityPoint) => ({ name: '累计已实现盈亏', value: `${d.cum.toFixed(2)} 元`, color })],
          },
        },
        {
          type: 'line',
          encode: { x: 'date', y: 'cum' },
          scale: { x: { type: 'time' }, y: { nice: true } },
          style: { stroke: color, lineWidth: 1.6 },
          tooltip: false,
        },
      ],
    });
    chart.render().catch(() => {/* 渲染失败静默，页面仍有统计数字 */ });
    return () => { chart.destroy(); };
  }, [data, height]);

  if (data.length === 0) return null;
  return <div ref={ref} style={{ height }} />;
}

/** 月度盈亏柱：正收益红柱、亏损绿柱，y 轴单位元 */
export function MonthlyBars({ data, height = 220 }: { data: { month: string; pnl: number; sign: '盈' | '亏' }[]; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || data.length === 0) return;
    const chart = new Chart({ container: ref.current, autoFit: true, height });
    chart.options({
      type: 'view',
      data,
      theme: 'dark',
      children: [
        {
          type: 'interval',
          encode: { x: 'month', y: 'pnl', color: 'sign' },
          scale: { color: { domain: ['盈', '亏'], range: [UP_COLOR, DOWN_COLOR] } },
          style: { maxWidth: 26, radiusTopLeft: 2, radiusTopRight: 2 },
          axis: {
            x: { title: false, line: true, lineStroke: '#232b3d', tick: false, labelAutoRotate: true },
            y: { title: false, labelFormatter: (v: number) => (Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(1)}万` : `${v}`) },
          },
          tooltip: {
            title: (d: { month: string }) => d.month,
            items: [(d: { pnl: number }) => ({ name: '当月已实现盈亏', value: `${d.pnl.toFixed(2)} 元` })],
          },
        },
      ],
    });
    chart.render().catch(() => {/* 渲染失败静默 */ });
    return () => { chart.destroy(); };
  }, [data, height]);

  if (data.length === 0) return null;
  return <div ref={ref} style={{ height }} />;
}
