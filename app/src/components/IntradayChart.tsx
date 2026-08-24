import { useEffect, useRef } from 'react';
import { Chart } from '@antv/g2';
import type { IntradayItem } from '../mock/data';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';

const AVG_COLOR = '#f5c518'; // 均价线（黄）
const axisCommon = {
  x: { title: false, labelFill: '#8b93a7', line: true, lineStroke: '#232b3d' },
  y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
};

interface Props {
  data: IntradayItem[];
  height?: number;
}

/**
 * 分时图（AntV G2）：分时价格线 + 均价线 + 昨收基准虚线，副图分钟成交量
 * 分时线颜色按收盘相对昨收红涨绿跌，成交量按分钟涨跌着色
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
          // 主图：分时线 + 均价线 + 昨收虚线
          type: 'view',
          data,
          children: [
            {
              type: 'line',
              encode: { x: 'time', y: 'price' },
              style: { stroke: lineColor, lineWidth: 1.4 },
              axis: axisCommon,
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
          // 副图：分钟成交量（红涨绿跌）
          type: 'view',
          data: volData,
          children: [
            {
              type: 'interval',
              encode: {
                x: 'time',
                y: 'volume',
                color: (d: { up: boolean }) => (d.up ? UP_COLOR : DOWN_COLOR),
              },
              style: { fillOpacity: 0.75 },
              axis: { ...axisCommon, x: { ...axisCommon.x, labelAutoHide: true } },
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
