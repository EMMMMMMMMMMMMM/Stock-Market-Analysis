import { useEffect, useRef } from 'react';
import { Chart } from '@antv/g2';
import type { IntradayItem } from '../mock/data';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';

const AVG_COLOR = '#f5c518'; // 均价线（黄）

/** 固定三个时间刻度（同花顺分时布局）：开盘 / 午休分界 / 收盘 */
const FIXED_TICKS = ['09:30', '13:00', '14:59'];
const fmtTick = (t: string) => (t === '13:00' ? '11:30/13:00' : t === '14:59' ? '15:00' : t);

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

    // 成交量涨跌色：与前一分钟比较
    const volData = data.map((d, i) => ({
      time: d.time,
      volume: d.volume,
      up: i === 0 ? d.price >= prevClose : d.price >= data[i - 1].price,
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
          // 副图：分钟成交量（红涨绿跌），底部固定三刻度时间轴
          type: 'view',
          data: volData,
          scale: { x: { tickMethod: () => FIXED_TICKS } },
          children: [
            {
              type: 'interval',
              encode: {
                x: 'time',
                y: 'volume',
                color: (d: { up: boolean }) => (d.up ? UP_COLOR : DOWN_COLOR),
              },
              style: { fillOpacity: 0.75 },
              axis: {
                x: { title: false, labelFill: '#8b93a7', line: true, lineStroke: '#232b3d', labelFormatter: fmtTick },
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

  return <div ref={ref} style={{ width: '100%', height }} />;
}
