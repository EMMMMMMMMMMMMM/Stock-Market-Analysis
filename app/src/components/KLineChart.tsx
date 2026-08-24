import { useEffect, useRef } from 'react';
import { Chart, register } from '@antv/g2';
import { path as d3path } from 'd3-path';
import type { KLineItem, SignalPoint } from '../mock/data';

/** G 引擎 shape 上下文（G2 5 未导出官方类型，按实际用到的字段声明） */
interface ShapeContext {
  document: { createElement: (tag: string, style?: Record<string, unknown>) => GPath };
}
/** G 引擎 path 元素（attr 链式设样式） */
interface GPath {
  attr: (kv: Record<string, unknown>) => GPath;
}
/** shape 渲染入参（点集/取值/默认样式） */
interface ShapeValue {
  color?: string;
  transform?: string;
}

/**
 * 自定义 K 线蜡烛 shape（注册给 box mark）
 * Box mark 的 14 点布局：p2=上影线顶 p11=下影线底，p4..p7=实体四角
 * 蜡烛图实体 = open~close，影线 = high~low
 */
const Candle = (options: unknown, context: ShapeContext) => {
  const { document } = context;
  return (points: [number, number][], value: ShapeValue, defaults: { color?: string }) => {
    const { color, transform } = value;
    const path = d3path();
    path.moveTo(...points[2]);
    path.lineTo(...points[11]);
    path.moveTo(...points[4]);
    path.lineTo(...points[5]);
    path.lineTo(...points[6]);
    path.lineTo(...points[7]);
    path.closePath();
    const el = document.createElement('path', {});
    el.attr({
      d: path.toString(),
      stroke: color || defaults.color,
      fill: color || defaults.color,
      lineWidth: 1,
      ...(transform ? { transform } : {}),
      ...(options as Record<string, unknown>),
    });
    return el;
  };
};

Candle.props = { defaultEnterAnimation: 'fadeIn' };

// 只注册一次（HMR 重复执行安全）
if (!(register as unknown as { __candle?: boolean }).__candle) {
  register('shape.box.candle', Candle as never);
  (register as unknown as { __candle?: boolean }).__candle = true;
}

export const UP_COLOR = '#f6465d';
export const DOWN_COLOR = '#0ecb81';

const axisCommon = {
  x: { title: false, labelFill: '#8b93a7', line: true, lineStroke: '#232b3d' },
  y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
};

interface Props {
  data: KLineItem[];
  signals?: SignalPoint[];
  height?: number;
  /** 叠加的水平参考线（均线/压力线等） */
  lines?: { name: string; value: number; color: string }[];
}

/**
 * K 线蜡烛图（AntV G2 · box mark + 自定义 candle shape）
 * 主图蜡烛 + B/S 信号标注 + 可选压力/支撑参考线，副图成交量
 */
export default function KLineChart({ data, signals = [], height = 420, lines = [] }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    const chart = new Chart({ container: ref.current, autoFit: true, height });

    chart.options({
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.7, 0.3],
      children: [
        {
          type: 'view',
          data,
          children: [
            {
              // K 线：y=low y1=open y2/y3=close y4=high（box 五通道）
              type: 'box',
              encode: {
                x: 'date',
                y: 'low',
                y1: 'open',
                y2: 'close',
                y3: 'close',
                y4: 'high',
                color: (d: KLineItem) => (d.close >= d.open ? UP_COLOR : DOWN_COLOR),
              },
              style: { shape: 'candle' },
              axis: axisCommon,
            },
            {
              // B/S 信号点
              type: 'point',
              data: signals,
              encode: {
                x: 'date',
                y: 'price',
                color: (d: SignalPoint) => (d.type === 'B' ? DOWN_COLOR : UP_COLOR),
                shape: (d: SignalPoint) => (d.type === 'B' ? 'triangle' : 'triangle-down'),
                size: 8,
              },
              labels: [
                {
                  text: (d: SignalPoint) => d.type,
                  fill: '#e6eaf2',
                  fontSize: 10,
                  dy: (d: SignalPoint) => (d.type === 'B' ? 14 : -14),
                },
              ],
            },
            // 叠加的压力/支撑参考线（每条一条 lineY，带名称标签）
            ...lines.map((ln) => ({
              type: 'lineY',
              data: [ln.value],
              encode: { y: (d: number) => d },
              style: {
                stroke: ln.color,
                lineWidth: 1,
                lineDash: [5, 4],
                label: { text: `${ln.name} ${ln.value}`, fill: ln.color, fontSize: 10, position: 'right', textAlign: 'end' },
              },
            })),
          ],
        },
        {
          // 成交量副图
          type: 'view',
          data,
          children: [
            {
              type: 'interval',
              encode: {
                x: 'date',
                y: 'volume',
                color: (d: KLineItem) => (d.close >= d.open ? UP_COLOR : DOWN_COLOR),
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
  }, [data, signals, height, lines]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}
