import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Chart, register } from '@antv/g2';
import { path as d3path } from 'd3-path';
import type { KLineItem, Period, SignalPoint } from '../core/types';
import { alignTicksToPlot, markRenderError } from './plotAlign';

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

/** 成交量格式：大手数折算为万手 */
const fmtVol = (v: number) => (v >= 10000 ? `${(v / 10000).toFixed(2)}万手` : `${v}手`);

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
  const ticksRef = useRef<HTMLDivElement>(null);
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

    // 主/副图绘图区统一左内边距：手动数字 paddingLeft 替代 G2 的 axis 自动占位，
    // 主图（价格轴）与副图（量柱，无 y 轴）共用同值后绘图区左缘对齐（与分时图一致）
    const PLOT_PAD_LEFT = 52;
    // K 线 box 五通道 y~y4 运行时有效但 G2 类型定义未收录 y2/y3/y4，
    // 提为常量传入以绕过字面量的多余属性检查
    const boxEncode = { x: 'date', y: 'low', y1: 'open', y2: 'close', y3: 'close', y4: 'high', color: 'dir' };
    // tooltip 用的前收盘价：窗口首根取窗口外一根，再无则退化为开盘价
    const prevCloseOf = (i: number, d: KLineItem) =>
      i > 0 ? candles[i - 1].close : view.start > 0 ? data[view.start - 1].close : d.open;
    // 按日期查 B/S 信号（无信号返回 null，G2 会过滤掉该 tooltip 行）
    const signalOf = (date: string) => winSignals.find((s) => s.date === date);
    // 十字星样式：浅灰虚线，深色背景下清晰可见（默认主题白色 25% 透明度太淡）
    const CROSSHAIR_STYLE = {
      crosshairsStroke: 'rgba(170,180,200,0.85)',
      crosshairsLineWidth: 1,
      crosshairsLineDash: [4, 4],
    };

    const chart = new Chart({ container: ref.current, autoFit: true, height });

    chart.options({
      type: 'spaceFlex',
      direction: 'col',
      ratio: [0.7, 0.3],
      // 关闭自动图例：dir/shape 通道会产生 buy、triangle-down 等无意义的英文图例
      legend: false,
      children: [
        {
          type: 'view',
          data: candles,
          theme: 'dark',
          // 与副图共用 PLOT_PAD_LEFT，保证上下绘图区左缘对齐
          paddingLeft: PLOT_PAD_LEFT,
          // 十字星辅助：series 模式贴近最近 K 线，绘制横竖两条辅助线
          // filter：item 回调返回 null/undefined（如无信号日）时 G2 会包装成空行，需过滤；
          // 同时拦截 series tooltip 从 box mark 的 color 通道（'up'/'down'）渗入的空分组头
          interaction: {
            tooltip: {
              series: true,
              crosshairs: true,
              marker: false,
              ...CROSSHAIR_STYLE,
              filter: (d) => d.value !== null && d.value !== undefined && d.value !== '' && d.value !== 'undefined',
            },
          },
          children: [
            {
              // K 线：y=low y1=open y2/y3=close y4=high（box 五通道）
              type: 'box',
              encode: boxEncode,
              scale: { color: UPDOWN_SCALE },
              style: { shape: 'candle' },
              // 红绿蜡烛自解释，关闭 dir 通道生成的英文图例
              legend: false,
              // 主图不显示时间标签，时间轴统一在底部副图（同花顺布局）；
              // tick:false 去掉 band 轴默认的刻度小竖线（与分时图一致）
              axis: {
                x: { title: false, label: false, tick: false, line: true, lineStroke: '#232b3d' },
                y: { title: false, labelFill: '#8b93a7', grid: true, gridStroke: '#1c2436' },
              },
              // 行情信息由下方透明线承载（box 无 series 交互标志，tooltip 关闭避免重复）
              tooltip: false,
            },
            {
              // 透明收盘价线：仅作十字星与中文行情 tooltip 的载体
              // G2 的 seriesTooltip/crosshairs 标志固化在 line mark 上，box mark 不支持
              type: 'line',
              data: candles,
              encode: { x: 'date', y: 'close' },
              style: { stroke: 'transparent', lineWidth: 0.1 },
              // 不能写 axis:{x:false,y:false}：G2 同视图标记共享比例尺，axis:false 会把
              // 整个 guide 置 null，连蜡烛图的 x/y 轴一起干掉；不设 axis 即不参与轴配置
              tooltip: {
                title: (d: KLineItem) => d.date,
                items: [
                  (d: KLineItem) => ({ name: '开盘', value: d.open.toFixed(2) }),
                  (d: KLineItem) => ({ name: '收盘', value: d.close.toFixed(2) }),
                  (d: KLineItem) => ({ name: '最高', value: d.high.toFixed(2) }),
                  (d: KLineItem) => ({ name: '最低', value: d.low.toFixed(2) }),
                  (d: KLineItem, i?: number) => {
                    const diff = d.close - prevCloseOf(i ?? 0, d);
                    return { name: '涨跌额', value: `${diff >= 0 ? '+' : ''}${diff.toFixed(2)}` };
                  },
                  (d: KLineItem, i?: number) => {
                    const pct = ((d.close - prevCloseOf(i ?? 0, d)) / prevCloseOf(i ?? 0, d)) * 100;
                    return { name: '涨跌幅', value: `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` };
                  },
                  (d: KLineItem) => ({ name: '成交量', value: fmtVol(d.volume) }),
                  // B/S 信号随行展示：与行情同一标题，避免多 mark 标题拼接出现双日期
                  // 无信号日运行时返回 undefined 并由 tooltip.filter 过滤，G2 类型未收录该约定故断言
                  ((d: KLineItem) => {
                    const sg = signalOf(d.date);
                    return sg
                      ? { name: sg.type === 'B' ? '买入信号' : '卖出信号', value: sg.reason }
                      : undefined;
                  }) as (d: KLineItem) => { name: string; value: string },
                ],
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
              // 不能写 axis:{x:false,y:false}：共享比例尺下 axis:false 会杀掉主图 x/y 轴
              // shape/color 通道会生成 triangle、buy 等英文图例，显式关闭
              legend: false,
              labels: [
                {
                  // 信号点文字标签用中文（买/卖），B/S 与类型推断仅内部使用
                  text: (d: SignalPoint) => (d.type === 'B' ? '买' : '卖'),
                  fill: '#e6eaf2',
                  fontSize: 10,
                  dy: (d: SignalPoint) => (d.type === 'B' ? 14 : -14),
                },
              ],
              // 信号说明已并入主 tooltip（随行展示），此处关闭避免标题拼接出双日期
              tooltip: false,
            },
            // 叠加的压力/支撑参考线：加粗虚线 + 右端名称/数值小标签（深色描边保证叠图可读）
            ...lines.map((ln) => ({
              type: 'lineY',
              data: [ln.value],
              encode: { y: (d: number) => d },
              // 参考线已有右端标签，tooltip 不再重复展示
              tooltip: false,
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
          theme: 'dark',
          // 与主图共用 PLOT_PAD_LEFT：两图 plot 左缘一致，量柱与主图网格线视觉对齐
          paddingLeft: PLOT_PAD_LEFT,
          // 副图同样开启十字星辅助，与主图行为一致；
          // filter 拦截量柱 mark 的 color 通道（'up'/'down'）渗入 series tooltip 的空分组头
          interaction: {
            tooltip: { series: true, crosshairs: true, marker: false, ...CROSSHAIR_STYLE,
              filter: (d) => d.value !== null && d.value !== undefined && d.value !== '' && d.value !== 'undefined' },
          },
          children: [
            {
              type: 'interval',
              encode: {
                x: 'date',
                y: 'volume',
                color: 'dir',
              },
              scale: { color: UPDOWN_SCALE },
              // inset 两侧像素内缩留柱间隙（直角坐标用 inset，n 仅极坐标生效）；红绿柱自解释，关闭英文图例
              style: { fillOpacity: 0.75, inset: 1 },
              legend: false,
              axis: {
                // tick:false 去掉刻度小竖线；y:false 量柱区整个 y 轴不渲染（无数值、无网格，同花顺纯量柱区）
                x: { title: false, label: false, tick: false, line: true, lineStroke: '#232b3d' },
                y: false,
              },
              // 量能信息由下方透明线承载
              tooltip: false,
            },
            {
              // 透明成交量线：仅作副图十字星与中文 tooltip 的载体；
              // 不设 axis（axis:false 会杀掉量柱区 x 轴底线），y 轴由量柱 mark 的 y:false 关闭
              type: 'line',
              data: candles,
              encode: { x: 'date', y: 'volume' },
              style: { stroke: 'transparent', lineWidth: 0.1 },
              tooltip: {
                title: (d: KLineItem) => d.date,
                items: [
                  (d: KLineItem) => ({ name: '成交量', value: fmtVol(d.volume) }),
                  (d: KLineItem) => ({ name: '收盘', value: d.close.toFixed(2) }),
                ],
              },
            },
          ],
        },
      ],
    });

    // render/forceFit 为异步，布局完成后把底部 HTML 刻度层对齐到绘图区左右缘
    const align = () => alignTicksToPlot(chart, ref.current, ticksRef.current, PLOT_PAD_LEFT);
    const fail = (e: unknown) => markRenderError(ticksRef.current, e);
    chart.render().then(align).catch(fail);
    const onResize = () => { chart.forceFit().then(align).catch(() => {}); };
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
      <div className="chart-ticks" ref={ticksRef}>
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
