import { useEffect, useRef } from 'react';
import { Chart } from '@antv/g2';
import type { IntradayItem } from '../mock/data';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';

const AVG_COLOR = '#f5c518'; // 均价线（黄）

/** 固定三个时间刻度（同花顺分时布局）：开盘 / 午休分界 / 收盘 */
const FIXED_TICKS = [
  { text: '09:30', left: 0 },
  { text: '11:30/13:00', left: 50 },
  { text: '15:00', left: 100 },
];

const AXIS_BASE = {
  y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
};

interface Props {
  data: IntradayItem[];
  height?: number;
}

/**
 * 分时图（AntV G2）：分时价格线 + 均价线 + 昨收基准虚线，副图分钟成交量
 * 时间轴只在最底部显示一次，固定 09:30 / 11:30/13:00 / 15:00 三个刻度
 */
export default function IntradayChart({ data, height = 360 }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || data.length === 0) return;
    const last = data[data.length - 1];
    const prevClose = data[0].prevClose;
    // 分时线整体颜色：现价相对昨收 红/绿
    const lineColor = last.price >= prevClose ? UP_COLOR : DOWN_COLOR;

    // 成交量涨跌色：与分时线同基准（相对昨收）；用 dir 字段 + 显式色板映射（color encode 返回色串会被 G2 套默认调色板）
    const volData = data.map((d) => ({
      time: d.time,
      volume: d.volume,
      dir: d.price >= prevClose ? 'up' : 'down',
    }));

    const chart = new Chart({ container: ref.current, autoFit: true, height });

    chart.options({
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.68, 0.32],
      children: [
        {
          // 主图：分时线 + 均价线 + 昨收虚线（不显示时间标签，时间轴统一在底部）
          type: 'view',
          data,
          children: [
            {
              type: 'line',
              encode: { x: 'time', y: 'price' },
              style: { stroke: lineColor, lineWidth: 1.4 },
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                ...AXIS_BASE,
              },
            },
            {
              type: 'line',
              encode: { x: 'time', y: 'avg' },
              style: { stroke: AVG_COLOR, lineWidth: 1.2 },
            },
            {
              // 昨收基准虚线
              type: 'lineY',
              data: [prevClose],
              encode: { y: (d: number) => d },
              style: { stroke: '#8b93a7', lineWidth: 1, lineDash: [4, 4], label: false },
            },
          ],
        },
        {
          // 副图：分钟成交量（红涨绿跌，相对昨收）；时间刻度由组件底部 HTML 层渲染
          type: 'view',
          data: volData,
          children: [
            {
              type: 'interval',
              encode: {
                x: 'time',
                y: 'volume',
                color: 'dir',
              },
              scale: { color: { domain: ['up', 'down'], range: [UP_COLOR, DOWN_COLOR] } },
              style: { fillOpacity: 0.95 },
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                ...AXIS_BASE,
              },
            },
          ],
        },
      ],
    });

    chart.render();
    const onResize = () => chart.forceFit();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      chart.destroy();
    };
  }, [data, height]);

  return (
    <div>
      <div ref={ref} style={{ width: '100%', height }} />
      {/* 固定三刻度时间轴（HTML 层渲染，与绘图区左右对齐） */}
      <div className="chart-ticks">
        {FIXED_TICKS.map((t) => (
          <span key={t.text} style={{ left: `${t.left}%` }}>{t.text}</span>
        ))}
      </div>
    </div>
  );
}
