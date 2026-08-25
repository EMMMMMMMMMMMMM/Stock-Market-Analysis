import { useEffect, useRef } from 'react';
import { Chart } from '@antv/g2';
import type { IntradayItem } from '../mock/data';
import { UP_COLOR, DOWN_COLOR } from './KLineChart';

const AVG_COLOR = '#f5c518'; // 均价线（黄）

/** 交易分钟索引：09:30→0、11:30/13:00→120、15:00→240（午休压缩，越界钳制） */
const tIdx = (time: string): number => {
  const h = +time.slice(0, 2);
  const m = +time.slice(3, 5);
  const v = h * 60 + m;
  if (v < 750) return Math.max(0, v - 570);        // 上午段（9:30 前 clamp 到 0）
  return Math.min(240, 120 + (v - 780));           // 下午段（13:00 起，15:00 后 clamp 到 240）
};

/** 固定全交易日时间轴：x 用 band 比例尺铺满 241 个分钟槽位（09:30~15:00，午休压缩）
 *  band 比例尺下 G2 的 seriesTooltip 会吸附最近数据点（closest 语义）：
 *  盘中右侧留白区悬停时，十字星钉在最后一根已成交分钟而非消失；量柱也天然获得柱间隙 */
const X_SCALE = { type: 'band' as const, domain: Array.from({ length: 241 }, (_, i) => i) };

/** 固定五个时间刻度（同花顺分时布局）：开盘 / 10:30 / 午休分界 / 14:00 / 收盘 */
const FIXED_TICKS = [
  { text: '09:30', left: 0, tf: 'none' },
  { text: '10:30', left: 25, tf: 'translateX(-50%)' },
  { text: '11:30/13:00', left: 50, tf: 'translateX(-50%)' },
  { text: '14:00', left: 75, tf: 'translateX(-50%)' },
  { text: '15:00', left: 100, tf: 'translateX(-100%)' },
];

const AXIS_BASE = {
  y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
};

interface Props {
  data: IntradayItem[];
  height?: number;
}

/** 哨兵 item 名：隐形吸附柱注册交互用，由交互级 filter 从 tooltip 中滤除 */
const SNAP_ITEM = '__snap__';
/** 交互级 filter：滤掉隐形吸附柱的哨兵 item，保证 tooltip 只显示真实行情 */
const snapFilter = (d: { name?: string }) => d.name !== SNAP_ITEM;

/**
 * 分时图（AntV G2）：分时价格线 + 均价线 + 昨收基准虚线，副图分钟成交量
 * x 轴固定为整个交易日（09:30~15:00，午休压缩为同一位置）：盘中曲线只画已成交部分，
 * 右侧留白随时间推进被填满；时间轴只在最底部显示一次，固定五个刻度
 * 十字星吸附：G2 的 closest 语义要求 band 比例尺 + 存在 itemElement（独立图元），
 * 故主图藏一根零高度柱、副图量柱挂哨兵 item——鼠标移出数据范围时十字星钉在最近分钟而非消失
 */
export default function IntradayChart({ data, height = 360 }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || data.length === 0) return;
    const last = data[data.length - 1];
    const prevClose = data[0].prevClose;
    // 分时线整体颜色：现价相对昨收 红/绿
    const lineColor = last.price >= prevClose ? UP_COLOR : DOWN_COLOR;

    // 数据挂上交易分钟索引 t：x 轴固定 [0,240]，曲线只画到当前时刻
    const pts = data.map((d) => ({ ...d, t: tIdx(d.time) }));

    // 成交量涨跌色：与分时线同基准（相对昨收）；用 dir 字段 + 显式色板映射（color encode 返回色串会被 G2 套默认调色板）
    const volData = pts.map((d) => ({
      time: d.time,
      t: d.t,
      volume: d.volume,
      price: d.price,
      dir: d.price >= prevClose ? 'up' : 'down',
    }));

    const chart = new Chart({ container: ref.current, autoFit: true, height });

    // 十字星样式：浅灰虚线，深色背景下清晰可见（默认主题白色 25% 透明度太淡）
    const CROSSHAIR_STYLE = {
      crosshairsStroke: 'rgba(170,180,200,0.85)',
      crosshairsLineWidth: 1,
      crosshairsLineDash: [4, 4],
    };

    chart.options({
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.68, 0.32],
      children: [
        {
          // 主图：分时线 + 均价线 + 昨收虚线（不显示时间标签，时间轴统一在底部）
          type: 'view',
          data: pts,
          theme: 'dark',
          // 十字星辅助：横竖辅助线跟随鼠标，贴近最近一分钟；filter 滤除隐形吸附柱的哨兵 item
          interaction: {
            tooltip: { series: true, crosshairs: true, filter: snapFilter, ...CROSSHAIR_STYLE },
          },
          children: [
            {
              type: 'line',
              encode: { x: 't', y: 'price' },
              scale: { x: X_SCALE },
              style: { stroke: lineColor, lineWidth: 1.4 },
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                ...AXIS_BASE,
              },
              // 中文行情 tooltip：时间 + 价格/均价/涨跌幅
              tooltip: {
                title: (d: IntradayItem) => d.time,
                items: [
                  (d: IntradayItem) => ({ name: '价格', value: d.price.toFixed(2), color: lineColor }),
                  (d: IntradayItem) => ({ name: '均价', value: d.avg.toFixed(2), color: AVG_COLOR }),
                  (d: IntradayItem) => {
                    const pct = ((d.price - d.prevClose) / d.prevClose) * 100;
                    return { name: '涨跌幅', value: `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` };
                  },
                ],
              },
            },
            {
              type: 'line',
              encode: { x: 't', y: 'avg' },
              scale: { x: X_SCALE },
              style: { stroke: AVG_COLOR, lineWidth: 1.2 },
              // 均价信息已并入分时线 tooltip，避免重复条目
              tooltip: false,
            },
            {
              // 昨收基准虚线
              type: 'lineY',
              data: [prevClose],
              encode: { y: (d: number) => d },
              style: { stroke: '#8b93a7', lineWidth: 1, lineDash: [4, 4], label: false },
              tooltip: false,
            },
            {
              // 隐形吸附柱（零高度，y=y1）：G2 十字星吸附(closest)要求 itemElement 存在，
              // 该柱不绘制任何可见像素，仅注册交互图元；title 与分时线一致（G2 按 title 去重拼接，
              // 避免自动推断的 t 索引混入 tooltip 标题），哨兵 item 由 view 级 filter 滤除
              type: 'interval',
              encode: { x: 't', y: 'price', y1: 'price' },
              scale: { x: X_SCALE },
              style: { fill: 'transparent', stroke: 'transparent' },
              tooltip: { title: (d: IntradayItem) => d.time, items: [() => ({ name: SNAP_ITEM, value: '' })] },
              legend: false,
            },
          ],
        },
        {
          // 副图：分钟成交量（红涨绿跌，相对昨收）；时间刻度由组件底部 HTML 层渲染
          type: 'view',
          data: volData,
          theme: 'dark',
          // 副图同样开启十字星辅助，与主图行为一致；filter 滤除量柱哨兵 item
          interaction: {
            tooltip: { series: true, crosshairs: true, marker: false, filter: snapFilter, ...CROSSHAIR_STYLE },
          },
          children: [
            {
              type: 'interval',
              encode: {
                x: 't',
                y: 'volume',
                color: 'dir',
              },
              scale: { x: X_SCALE, color: { domain: ['up', 'down'], range: [UP_COLOR, DOWN_COLOR] } },
              // band 比例尺下柱宽默认为半个带宽，间隙天然存在，无需 inset
              style: { fillOpacity: 0.95 },
              // 红绿柱自解释，关闭 dir 字段生成的英文图例
              legend: false,
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                ...AXIS_BASE,
              },
              // 挂哨兵 item 注册 itemElement（十字星吸附出界钳制用）；title 与透明线一致避免
              // 自动推断的 t 索引混入 tooltip 标题；真实量能信息仍由下方透明线承载
              tooltip: {
                title: (d: (typeof volData)[number]) => d.time,
                items: [() => ({ name: SNAP_ITEM, value: '' })],
              },
            },
            {
              // 透明成交量线：仅作副图十字星与中文 tooltip 的载体
              type: 'line',
              encode: { x: 't', y: 'volume' },
              scale: { x: X_SCALE },
              style: { stroke: 'transparent', lineWidth: 0.1 },
              tooltip: {
                title: (d: (typeof volData)[number]) => d.time,
                items: [
                  (d: (typeof volData)[number]) => ({ name: '成交量', value: `${d.volume}手` }),
                  (d: (typeof volData)[number]) => ({ name: '现价', value: d.price.toFixed(2) }),
                ],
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
      {/* 固定五刻度时间轴（HTML 层渲染，与绘图区左右对齐） */}
      <div className="chart-ticks">
        {FIXED_TICKS.map((t) => (
          <span key={t.text} style={{ left: `${t.left}%`, transform: t.tf }}>{t.text}</span>
        ))}
      </div>
    </div>
  );
}
