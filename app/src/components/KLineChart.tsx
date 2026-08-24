import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Chart, register } from '@antv/g2';
import { path as d3path } from 'd3-path';
import type { KLineItem, Period, SignalPoint } from '../mock/data';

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

/** 可见窗口：数据切片索引 [start, end) */
interface Win {
  start: number;
  end: number;
}

const MIN_BARS = 20; // 缩放下限：最少同时显示根数
const INIT_BARS = 90; // 初始只显示最近根数（约一个季度，避免过密）

/** 窗口钳制：起点与大小都限制在 [0, len] 内，不越界 */
const clampWin = (len: number, start: number, size: number): Win => {
  const s = Math.max(0, Math.min(len - size, Math.round(start)));
  return { start: s, end: s + size };
};
/** 根数钳制：不小于下限、不超过总量 */
const clampSize = (size: number, len: number) => Math.max(MIN_BARS, Math.min(len, Math.round(size)));

/** 同花顺风格时间刻度：日K/周K 按月、月K/年K 按年；过密时均匀抽样 */
function computeTicks(items: KLineItem[], period: Period): string[] {
  if (items.length === 0) return [];
  const out = [items[0].date];
  let last = items[0].date;
  const byYear = period === 'month' || period === 'year';
  for (let i = 1; i < items.length; i++) {
    const d = items[i].date;
    if (d.slice(0, byYear ? 4 : 7) !== last.slice(0, byYear ? 4 : 7)) {
      out.push(d);
      last = d;
    }
  }
  if (out.length > 12) {
    const step = Math.ceil(out.length / 12);
    return out.filter((_, i) => i % step === 0);
  }
  return out;
}

/** 刻度文案：日K/周K → YY/MM；月K/年K → YYYY */
const fmtTick = (d: string, period: Period) =>
  period === 'month' || period === 'year' ? d.slice(0, 4) : d.slice(2, 7).replace('-', '/');

interface Props {
  data: KLineItem[];
  signals?: SignalPoint[];
  height?: number;
  /** 叠加的水平参考线（均线/压力线等） */
  lines?: { name: string; value: number; color: string }[];
  /** K 线周期，决定底部时间刻度粒度 */
  period?: Period;
}

/**
 * K 线蜡烛图（AntV G2 · box mark + 自定义 candle shape）
 * 同花顺式交互：初始最近 90 根，滚轮缩放可见数量、按住左右拖动平移
 * 时间轴仅在底部副图显示一次（日K/周K按月、月K/年K按年刻度）
 */
export default function KLineChart({ data, signals = [], height = 420, lines = [], period = 'day' }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  // 窗口状态与其归属的 data 绑定存储；data 变化（周期切换）时在渲染阶段重置（derived-state 模式）
  const [state, setState] = useState<{ data: KLineItem[]; win: Win }>(() => ({
    data,
    win: { start: Math.max(0, data.length - INIT_BARS), end: data.length },
  }));
  if (state.data !== data) {
    setState({ data, win: { start: Math.max(0, data.length - INIT_BARS), end: data.length } });
  }
  const view = state.win;

  // 窗口镜像 ref：仅事件回调内读写（render 期不访问）
  const winRef = useRef(view);
  const pendingRef = useRef(view);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    winRef.current = view;
  }, [view]);

  const len = data.length;
  const curSize = view.end - view.start;
  /** 控制条按钮：左右平移（每次移动可见根数的 1/4），与拖拽同逻辑 */
  const shiftBy = (dir: number) => {
    const step = Math.max(1, Math.round(curSize * 0.25));
    setState((s) => ({ ...s, win: clampWin(len, view.start + dir * step, curSize) }));
  };
  /** 控制条按钮：缩放（与滚轮同系数），+ 放大 - 缩小 */
  const zoomBy = (factor: number) => {
    const size = clampSize(curSize * factor, len);
    const center = (view.start + view.end) / 2;
    setState((s) => ({ ...s, win: clampWin(len, center - size / 2, size) }));
  };
  /** 重置为默认窗口（最近 INIT_BARS 根） */
  const resetWin = () => {
    const size = clampSize(INIT_BARS, len);
    setState((s) => ({ ...s, win: clampWin(len, len - size, size) }));
  };

  // 滚轮缩放 + 拖拽平移（setTimeout 节流：不依赖 rAF，后台/无头环境同样生效）
  useEffect(() => {
    const el = ref.current;
    if (!el || data.length === 0) return;

    const applyWin = (w: Win) => {
      pendingRef.current = w;
      if (timerRef.current === undefined) {
        timerRef.current = setTimeout(() => {
          timerRef.current = undefined;
          setState((s) => ({ ...s, win: pendingRef.current }));
        }, 16);
      }
    };
    const clamp = (start: number, size: number): Win => {
      const s = Math.max(0, Math.min(data.length - size, Math.round(start)));
      return { start: s, end: s + size };
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const cur = winRef.current;
      // 滚轮向下 = 缩小（显示更多根数），向上 = 放大（显示更少）
      const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2;
      const size = Math.max(MIN_BARS, Math.min(data.length, Math.round((cur.end - cur.start) * factor)));
      const center = (cur.start + cur.end) / 2;
      applyWin(clamp(center - size / 2, size));
    };

    let dragging = false;
    let lastX = 0;
    const onDown = (e: PointerEvent) => {
      dragging = true;
      lastX = e.clientX;
      // 合成/异常环境下 setPointerCapture 可能抛错，不影响拖拽主流程
      try { el.setPointerCapture?.(e.pointerId); } catch { /* 忽略 */ }
      el.style.cursor = 'grabbing';
    };
    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      lastX = e.clientX;
      if (dx === 0) return;
      const cur = winRef.current;
      // 容器宽度为 0 时兜底每像素 0.2 根，避免除零
      const pxPerBar = el.clientWidth / (cur.end - cur.start) || 5;
      const dIdx = Math.round(dx / pxPerBar);
      if (dIdx === 0) return;
      // 向右拖 → 查看更早历史
      applyWin(clamp(cur.start - dIdx, cur.end - cur.start));
    };
    const onUp = () => {
      dragging = false;
      el.style.cursor = 'grab';
    };

    el.style.cursor = 'grab';
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      timerRef.current = undefined;
      el.style.cursor = '';
    };
  }, [data]);

  useEffect(() => {
    if (!ref.current) return;
    const winData = data.slice(view.start, view.end);
    if (winData.length === 0) return;
    const first = winData[0].date;
    const lastDate = winData[winData.length - 1].date;
    // 红绿用 dir 字段 + 显式色板映射（color encode 直接返回色串会被 G2 当作分类值套默认调色板）
    const candles = winData.map((d) => ({ ...d, dir: d.close >= d.open ? 'up' : 'down' }));
    const winSignals = signals
      .filter((sg) => sg.date >= first && sg.date <= lastDate)
      .map((sg) => ({ ...sg, dir: sg.type === 'B' ? 'buy' : 'sell' }));
    const UPDOWN_SCALE = { domain: ['up', 'down'], range: [UP_COLOR, DOWN_COLOR] };

    const chart = new Chart({ container: ref.current, autoFit: true, height });

    chart.options({
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.7, 0.3],
      children: [
        {
          type: 'view',
          data: candles,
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
                color: 'dir',
              },
              scale: { color: UPDOWN_SCALE },
              style: { shape: 'candle' },
              // 主图不显示时间标签，时间轴统一在底部副图（同花顺布局）
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
              },
            },
            {
              // B/S 信号点
              type: 'point',
              data: winSignals,
              encode: {
                x: 'date',
                y: 'price',
                color: 'dir',
                shape: (d: SignalPoint) => (d.type === 'B' ? 'triangle' : 'triangle-down'),
                size: 8,
              },
              scale: { color: { domain: ['buy', 'sell'], range: [DOWN_COLOR, UP_COLOR] } },
              labels: [
                {
                  text: (d: SignalPoint) => d.type,
                  fill: '#e6eaf2',
                  fontSize: 10,
                  dy: (d: SignalPoint) => (d.type === 'B' ? 14 : -14),
                },
              ],
            },
            // 叠加的压力/支撑参考线：加粗虚线 + 右端名称/数值小标签（深色描边保证叠图可读）
            ...lines.map((ln) => ({
              type: 'lineY',
              data: [ln.value],
              encode: { y: (d: number) => d },
              style: { stroke: ln.color, lineWidth: 1.6, lineDash: [6, 4] },
              labels: [
                {
                  text: () => `${ln.name} ${ln.value}`,
                  fill: ln.color,
                  fontSize: 10,
                  fontWeight: 600,
                  position: 'right',
                  dx: 4,
                  stroke: '#0b0e14',
                  lineWidth: 3,
                },
              ],
            })),
          ],
        },
        {
          // 成交量副图；时间刻度由组件底部 HTML 层渲染（同花顺风格月/年刻度）
          type: 'view',
          data: candles,
          children: [
            {
              type: 'interval',
              encode: {
                x: 'date',
                y: 'volume',
                color: 'dir',
              },
              scale: { color: UPDOWN_SCALE },
              style: { fillOpacity: 0.75 },
              axis: {
                x: { title: false, label: false, line: true, lineStroke: '#232b3d' },
                y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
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
  }, [data, signals, lines, height, period, view.start, view.end]);

  // HTML 刻度行：窗口内月/年边界刻度及其在绘图区中的位置百分比
  const winItems = data.slice(view.start, view.end);
  const tickEls = computeTicks(winItems, period).map((d) => {
    const idx = winItems.findIndex((it) => it.date === d);
    return { text: fmtTick(d, period), left: ((idx + 0.5) / winItems.length) * 100 };
  });
  const tickStyle = (left: number): CSSProperties =>
    left < 6 ? { left: 0, transform: 'none' }
    : left > 94 ? { left: '100%', transform: 'translateX(-100%)' }
    : { left: `${left}%` };

  return (
    <div>
      <div ref={ref} style={{ width: '100%', height }} />
      <div className="chart-ticks">
        {tickEls.map((t) => (
          <span key={`${t.text}-${t.left.toFixed(1)}`} className="num" style={tickStyle(t.left)}>{t.text}</span>
        ))}
      </div>
      <div className="k-ctrl-bar">
        <div className="k-ctrl">
          <button type="button" title="向左查看更早" aria-label="向左平移" onClick={() => shiftBy(-1)}>◀</button>
          <button type="button" title="缩小（显示更多）" aria-label="缩小" onClick={() => zoomBy(1.25)}>−</button>
          <span className="k-ctrl-count num">{curSize}/{len}</span>
          <button type="button" title="放大（显示更少）" aria-label="放大" onClick={() => zoomBy(0.8)}>＋</button>
          <button type="button" title="向右查看更新" aria-label="向右平移" onClick={() => shiftBy(1)}>▶</button>
          <button type="button" className="k-ctrl-reset" title="恢复默认（最近 90 根）" onClick={resetWin}>重置</button>
        </div>
        <span className="k-chart-tip">滚轮缩放 · 按住拖动查看历史 · 当前显示 {curSize}/{len} 根</span>
      </div>
    </div>
  );
}
