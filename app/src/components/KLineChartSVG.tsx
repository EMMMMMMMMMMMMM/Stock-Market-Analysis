import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KLineItem, Period, SignalPoint, SurgeMarker, TradeMark } from '../core/types';
import { UP_COLOR, DOWN_COLOR } from '../core/colors';
import SurgeBadgeMark from './SurgeBadgeMark';
import { computeAnchoredZoomWindow } from '../core/chartViewport';

/** 我的交易标记配色：蓝=买入 / 橙=卖出（与信号三角红绿区分，避免混淆） */
const TRADE_BUY = '#35a0ff';
const TRADE_SELL = '#ff9f43';

/**
 * 纯 SVG K 线图（V4.2 全量 SVG 重写第一弹，先服务日 K 周期）
 * 动机：G2 5 每次窗口变化销毁重建 Chart 实例（解析 spec → 场景图 → 布局 → 渲染），
 *      拖拽/缩放开销固定且偏大；纯 SVG 由 React 直接管理 DOM 节点做增量更新，
 *      无实例重建开销，后续顶部形态标注（菱形/颈线/压力线）也可用原生 SVG 元素直接叠加
 * 平移自 G2 版（KLineChart.tsx）的全部能力：最近 90 根初始窗口、滚轮缩放、拖拽平移、
 * 控制条按钮、十字星 + 中文行情 tooltip（含 B/S 信号行）、参考线虚线 + 右端标签、
 * 月/年时间刻度、量柱副图（无 y 轴、左缘与主图对齐，同花顺风格）
 */

/** 可见窗口：数据切片索引 [start, end) */
interface Win {
  start: number;
  end: number;
}

const MIN_BARS = 20;        // 缩放下限：最少同时显示根数
const INIT_BARS = 90;       // 初始只显示最近根数（约一个季度，避免过密）
const PLOT_PAD_LEFT = 52;   // 主/副图统一左内边距：价格轴占位，量柱区左缘与主图对齐
const PLOT_PAD_RIGHT = 10;  // 右侧留白：参考线右端标签绘制在绘图区内侧
const TICK_H = 18;          // 底部时间刻度行高
const MAIN_PAD_V = 6;       // 主图上下内边距：蜡烛不顶格
const GRID = '#1c2436';     // 网格线色
const AXIS = '#232b3d';     // 轴线色
const LABEL = '#8b93a7';    // 轴标签色
const CROSS = 'rgba(170,180,200,0.85)'; // 十字星色（与 G2 版一致）

/** 窗口钳制：起点与大小都限制在 [0, len] 内，不越界 */
const clampWin = (len: number, start: number, size: number): Win => {
  const s = Math.max(0, Math.min(len - size, Math.round(start)));
  return { start: s, end: s + size };
};
/** 根数钳制：不小于下限、不超过总量 */
const clampSize = (size: number, len: number) => Math.max(MIN_BARS, Math.min(len, Math.round(size)));

/** 主图 y 轴整洁刻度：约 4~5 档，步长取 1/2/2.5/5×10^k */
function yTicks(min: number, max: number): number[] {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2.5 ? 2.5 : norm >= 2 ? 2 : 1) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(+v.toFixed(6));
  return out;
}

/** 同花顺风格时间刻度索引：日K/周K 按月、月K/年K 按年；过密时均匀抽样 */
function computeTickIdxs(items: KLineItem[], period: Period): number[] {
  if (items.length === 0) return [];
  const idxs = [0];
  let last = items[0].date;
  const byYear = period === 'month' || period === 'year';
  for (let i = 1; i < items.length; i++) {
    const d = items[i].date;
    if (d.slice(0, byYear ? 4 : 7) !== last.slice(0, byYear ? 4 : 7)) {
      idxs.push(i);
      last = d;
    }
  }
  if (idxs.length > 12) {
    const step = Math.ceil(idxs.length / 12);
    return idxs.filter((_, i) => i % step === 0);
  }
  return idxs;
}

/** 刻度文案：日K/周K → YY/MM；月K/年K → YYYY */
const fmtTick = (d: string, period: Period) =>
  period === 'month' || period === 'year' ? d.slice(0, 4) : d.slice(2, 7).replace('-', '/');

/** 成交量格式：大手数折算为万手 */
const fmtVol = (v: number) => (v >= 10000 ? `${(v / 10000).toFixed(2)}万手` : `${v}手`);

/** 仅 KDJ 触发（3O 最大噪声源：占 B 信号 63%、净贡献 −0.17%）→ 弱化展示：透明度 0.45、尺寸 ×0.8（不删除不调整口径） */
const isKdjOnly = (srcs?: SignalPoint['sources']) =>
  srcs != null && srcs.length > 0 && srcs.every((s) => s === 'KDJ');

/** 形态骨架折线（顶部形态/背离连线标注），点为日期+价格，closed 时闭合填充 */
export interface PolyLine {
  key: string;
  label?: string;
  color: string;
  points: { date: string; value: number }[];
  closed?: boolean;
}

interface Props {
  data: KLineItem[];
  signals?: SignalPoint[];
  /** 我的交易标记（账户买卖记录）：圈形 B/S 徽章，按周期归属挂到对应蜡烛 */
  tradeMarks?: TradeMark[];
  /** 盘中量价异动标记：黄系闪电徽章，归属复用交易标记几何（观察层事件，自上线日前向积累） */
  surgeMarkers?: SurgeMarker[];
  height?: number;
  /** 叠加参考线：series 与 data 等长时画跟随走势的曲线（均线），否则画现值水平虚线（20/60高点/做T/止损/压力位） */
  lines?: { name: string; value: number; color: string; key?: string; tooltip?: string; series?: (number | null)[] }[];
  /** 叠加的形态骨架折线（M顶/头肩顶/钻石顶轮廓与颈线） */
  polylines?: PolyLine[];
  /** K 线周期，决定底部时间刻度粒度（当前先服务日 K） */
  period?: Period;
  /** 高亮线 key（压力线/形态悬浮联动）：非空时其余参考线与形态骨架降半透明、命中线加亮加粗 */
  activeLineKey?: string | null;
  /** 参考线悬浮回调（key 为压力位 ResLevel key，鼠标贴线时回调高亮联动） */
  onLineHover?: (key: string | null) => void;
  onBarClick?: (bar: KLineItem) => void;
}

/** 预计算的窗口内派生几何（蜡烛 path / 量柱 / 信号点 / 刻度） */
interface CandleGeo { key: string; d: string; color: string }
interface VolGeo { key: string; x: number; y: number; w: number; h: number; color: string }
interface SigGeo { key: string; d: string; color: string; text: string; tx: number; ty: number; kdj: boolean }
interface PolyGeo { key: string; points: string; label: string; lx: number; ly: number; labelAnchor: 'start' | 'middle' | 'end'; color: string; closed: boolean }
/** 参考线几何：curve 非空画曲线（多段 polyline，暖机 null 断段），否则水平虚线；label 贴右缘、取窗口末根值（回看历史显示当时值） */
interface LineGeo { key: string; name: string; color: string; tip?: string; curve?: string[]; y: number; value: number }
/** 我的交易标记几何：圆徽章中心 + 字母 + 悬浮提示 */
interface TradeGeo { key: string; cx: number; cy: number; r: number; color: string; letter: string; tip: string }

/** 交易标记归属蜡烛：日K 精确匹配；周/月/年 蜡烛 date 为周期末日，取首个 date ≥ 标记日的蜡烛（窗口首根按周期跨度回看防误归属） */
function matchTradeIdx(markDate: string, winData: KLineItem[], period: Period): number {
  if (winData.length === 0) return -1;
  if (period === 'day') return winData.findIndex((d) => d.date === markDate);
  let idx = winData.findIndex((d) => d.date >= markDate);
  if (idx === -1) return -1;
  if (idx === 0) {
    const span = period === 'week' ? 9 : period === 'month' ? 33 : 380;
    const start = new Date(winData[0].date);
    start.setDate(start.getDate() - span);
    const ds = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
    if (markDate < ds) return -1;
  }
  return idx;
}

export default function KLineChartSVG({ data, signals = [], tradeMarks = [], surgeMarkers = [], height = 420, lines = [], polylines = [], period = 'day', activeLineKey = null, onLineHover, onBarClick }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const clipId = useId();
  const [width, setWidth] = useState(0);

  // 窗口状态与其归属的 data 绑定；data 变化时渲染阶段重置（derived-state 模式，与 G2 版一致）
  const [state, setState] = useState<{ data: KLineItem[]; win: Win }>(() => ({
    data,
    win: { start: Math.max(0, data.length - INIT_BARS), end: data.length },
  }));
  if (state.data !== data) {
    setState({ data, win: { start: Math.max(0, data.length - INIT_BARS), end: data.length } });
  }
  const view = state.win;
  const len = data.length;
  const curSize = view.end - view.start;

  // 悬停状态：窗口内索引 + 鼠标像素位置（十字星贴最近 K 线，tooltip 跟随鼠标）
  const [hover, setHover] = useState<number | null>(null);
  const [mouse, setMouse] = useState<{ px: number; py: number } | null>(null);

  // 窗口镜像与 barW 镜像：事件回调内读写（render 期不访问）
  const winRef = useRef(view);
  useEffect(() => { winRef.current = view; }, [view]);
  const barWRef = useRef(1);
  const pendingRef = useRef(view);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 容器宽度响应式：ResizeObserver（初始渲染同步读一次，flex 布局下首帧可能为 0）
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver((es) => setWidth(Math.round(es[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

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

  // 布局几何与窗口内派生数据：拖拽/缩放只改窗口，memo 保证 hover 不触发重算
  const geo = useMemo(() => {
    const chartH = height - TICK_H;
    const mainH = Math.round(chartH * 0.7);
    const subH = chartH - mainH;
    const plotW = Math.max(10, width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT);
    const n = Math.max(1, curSize);
    const barW = plotW / n;
    const x = (i: number) => PLOT_PAD_LEFT + (i + 0.5) * barW;
    const winData = data.slice(view.start, view.end);
    let hi = -Infinity, lo = Infinity, vMax = 0;
    for (const d of winData) {
      if (d.high > hi) hi = d.high;
      if (d.low < lo) lo = d.low;
      if (d.volume > vMax) vMax = d.volume;
    }
    // 参考曲线纳入 y 域（同花顺口径）：窗口外取值算出的均线可能超出窗口蜡烛范围，不含会被 clip 裁掉
    for (const ln of lines) {
      const s = ln.series;
      if (!s || s.length !== data.length) continue;
      for (let i = view.start; i < view.end; i++) {
        const v = s[i];
        if (v != null) { if (v > hi) hi = v; if (v < lo) lo = v; }
      }
    }
    if (!Number.isFinite(hi)) { hi = 1; lo = 0; }
    if (vMax <= 0) vMax = 1;
    // 价格域上下各扩 4%：蜡烛不顶格
    const pad = (hi - lo) * 0.04 || hi * 0.02 || 1;
    const yMin = lo - pad;
    const yMax = hi + pad;
    const mainPlotH = mainH - MAIN_PAD_V * 2;
    const y = (p: number) => MAIN_PAD_V + ((yMax - p) / (yMax - yMin)) * mainPlotH;
    // 量柱：顶部留 2px、底部贴副图底线上 2px
    const vy = (v: number) => subH - 2 - (v / vMax) * (subH - 4);
    const ticks = yTicks(yMin, yMax);
    // 蜡烛：一条 path 画影线 + 实体（影线子路径零面积不影响填充；实体闭合矩形）
    const bodyW = Math.max(1, barW - 1.2);
    const hw = bodyW / 2;
    const candles: CandleGeo[] = winData.map((d, i) => {
      const color = d.close >= d.open ? UP_COLOR : DOWN_COLOR;
      const cx = x(i);
      const top = Math.min(y(d.open), y(d.close));
      const bh = Math.max(1, Math.abs(y(d.close) - y(d.open)));
      const dPath =
        `M${cx.toFixed(1)},${y(d.high).toFixed(1)}L${cx.toFixed(1)},${y(d.low).toFixed(1)}` +
        `M${(cx - hw).toFixed(1)},${top.toFixed(1)}h${bodyW.toFixed(1)}v${bh.toFixed(1)}h${(-bodyW).toFixed(1)}Z`;
      return { key: d.date, d: dPath, color };
    });
    const vols: VolGeo[] = winData.map((d, i) => {
      const color = d.close >= d.open ? UP_COLOR : DOWN_COLOR;
      const y2 = vy(d.volume);
      const vw = Math.max(1, barW - 1.2);
      // vy 是副图局部坐标（0~subH），渲染时须 +mainH 平移到副图区（否则被 clip-sub 整体裁掉不可见）
      return { key: d.date, x: x(i) - vw / 2, y: mainH + y2, w: vw, h: Math.max(1, subH - 2 - y2), color };
    });
    // B/S 信号：B 朝上三角托在价格下方（买点），S 朝下三角压在价格上方（卖点），与 G2 版布局一致
    const dateIdx = new Map<string, number>();
    winData.forEach((d, i) => dateIdx.set(d.date, i));
    const first = winData[0]?.date ?? '';
    const lastDate = winData[winData.length - 1]?.date ?? '';
    const sigByDate = new Map<string, SignalPoint>();
    // 文字中心的安全边界（fontSize 10 渲染盒高约 14.5px，middle 对齐下中心偏上约 8.3px，余量取 9）
    const tyTop = 9;
    const tyBot = Math.max(tyTop, mainH - 9);
    const pts: SigGeo[] = [];
    for (const sg of signals) {
      if (sg.date < first || sg.date > lastDate) continue;
      sigByDate.set(sg.date, sg);
      const i = dateIdx.get(sg.date);
      if (i === undefined) continue;
      const cx = x(i);
      const py = y(sg.price);
      const buy = sg.type === 'B';
      // 3O 分级：仅 KDJ 触发的已确认三角弱化（透明度 0.45、尺寸 ×0.8，不删除不调整口径）
      const sc = isKdjOnly(sg.sources) ? 0.8 : 1;
      // 文字默认在三角外侧（B 下 / S 上）；信号贴窗口高低点时外侧越出主图 → 翻到三角内侧，兜底钳制
      const tyOut = buy ? py + 23 : py - 23;
      const tyFlip = buy ? py - 17 : py + 17;
      const ty = Math.max(tyTop, Math.min(tyBot, tyOut < tyTop || tyOut > tyBot ? tyFlip : tyOut));
      pts.push({
        key: `${sg.date}-${sg.type}`,
        d: buy
          ? `M${cx},${py + 3 * sc}L${cx - 4.5 * sc},${py + 12 * sc}L${cx + 4.5 * sc},${py + 12 * sc}Z`
          : `M${cx},${py - 3 * sc}L${cx - 4.5 * sc},${py - 12 * sc}L${cx + 4.5 * sc},${py - 12 * sc}Z`,
        color: buy ? DOWN_COLOR : UP_COLOR,
        text: buy ? '买' : '卖',
        tx: cx,
        ty,
        kdj: isKdjOnly(sg.sources),
      });
    }
    // 我的交易标记：圈形 B/S 徽章（蓝买/橙卖，与信号三角区分）；买挂蜡烛下方、卖挂上方，
    // 同蜡烛多笔向下/向上依次错开 18px；中心钳制在主图内防裁切
    const perCandle = new Map<number, number>();
    const tradeGeo: TradeGeo[] = [];
    for (const m of tradeMarks) {
      const i = matchTradeIdx(m.date, winData, period);
      if (i < 0) continue;
      const c = winData[i];
      const nth = perCandle.get(i) ?? 0;
      perCandle.set(i, nth + 1);
      const buy = m.direction === 'buy';
      const r = 7.5;
      const rawY = buy ? y(c.low) + r + 8 + nth * 18 : y(c.high) - r - 8 - nth * 18;
      const cy = Math.max(r + 2, Math.min(mainH - r - 2, rawY));
      tradeGeo.push({
        key: `${m.date}-${m.direction}-${nth}`,
        cx: x(i),
        cy,
        r,
        color: buy ? TRADE_BUY : TRADE_SELL,
        letter: buy ? 'B' : 'S',
        tip: `${m.date}${m.time ? ` ${m.time}` : ''} ${buy ? '买入' : '卖出'} ${m.price} × ${m.qty} 股`,
      });
    }
    // 盘中量价异动标记：黄系闪电徽章（观察层）；归属复用交易标记几何，
    // 垂直自交易徽章带外第二档起步（up 挂上/down 挂下），同蜡烛既有交易徽章也不重叠
    const perCandleS = new Map<number, number>();
    const surgeGeo = surgeMarkers.map((m) => {
      const i = matchTradeIdx(m.date, winData, period);
      if (i < 0) return null;
      const nth = perCandleS.get(i) ?? 0;
      perCandleS.set(i, nth + 1);
      const c = winData[i];
      const r = 6.5;
      const cy = Math.max(r + 2, Math.min(mainH - r - 2,
        m.dir === 'up' ? y(c.high) - r - 8 - 18 - nth * 16 : y(c.low) + r + 8 + 18 + nth * 16));
      return { key: `${m.date}-${m.time}-${nth}`, cx: x(i), cy, tip: `${m.date} ${m.time} ${m.summary}` };
    }).filter((g): g is { key: string; cx: number; cy: number; tip: string } => g != null);
    const tickIdxs = computeTickIdxs(winData, period);
    // 形态骨架折线：日期→窗口索引映射（窗口外的点跳过，窗口内 ≥2 点才画）
    const polyGeo: PolyGeo[] = [];
    for (const pl of polylines) {
      const segs: string[] = [];
      let lx = 0, ly = 0;
      for (const p of pl.points) {
        const i = dateIdx.get(p.date);
        if (i === undefined) continue;
        const px = x(i), py = y(p.value);
        segs.push(`${px.toFixed(1)},${py.toFixed(1)}`);
        lx = px; ly = py;
      }
      if (segs.length < 2) continue;
      // 标签默认在末端点右上（外 6px）；右沿/顶沿越界时翻转（右→end 锚左移 / 顶→点下方），钳制在主图内
      const estW = (pl.label?.length ?? 0) * 10;
      let labelAnchor: 'start' | 'middle' | 'end' = 'start';
      let labelX = lx + 6;
      if (labelX + estW > width - PLOT_PAD_RIGHT) { labelAnchor = 'end'; labelX = lx - 6; }
      if (labelAnchor === 'end' && labelX - estW < PLOT_PAD_LEFT) { labelAnchor = 'middle'; labelX = lx; }
      let labelY = ly - 6;
      if (labelY < 12) labelY = Math.min(mainH - 3, ly + 12);
      polyGeo.push({ key: pl.key, points: segs.join(' '), label: pl.label ?? '', lx: labelX, ly: labelY, labelAnchor, color: pl.color, closed: pl.closed === true });
    }
    // 参考线：series 与 data 等长 → 窗口内逐点曲线（null 断段，MA 暖机期无值；标签取窗口末根值）；
    // 无 series → 现值水平虚线（20/60 高点线/做T 触发线/止损线/压力位等）
    const lineGeo: LineGeo[] = [];
    for (const ln of lines) {
      const s = ln.series;
      if (s && s.length === data.length) {
        const segs: string[][] = [];
        let cur: string[] = [];
        for (let i = view.start; i < view.end; i++) {
          const v = s[i];
          if (v == null) {
            if (cur.length > 1) segs.push(cur);
            cur = [];
          } else {
            cur.push(`${x(i - view.start).toFixed(1)},${y(v).toFixed(1)}`);
          }
        }
        if (cur.length > 1) segs.push(cur);
        let lastV: number | null = null;
        for (let i = view.end - 1; i >= view.start; i--) {
          const v = s[i];
          if (v != null) { lastV = v; break; }
        }
        if (segs.length > 0 && lastV != null) {
          // 标签值取 2 位：腾讯源价格为 3 位小数，与勾选列表的 2 位口径统一
          lineGeo.push({ key: ln.key ?? ln.name, name: ln.name, color: ln.color, tip: ln.tooltip, curve: segs.map((g) => g.join(' ')), y: y(lastV), value: +lastV.toFixed(2) });
          continue;
        }
      }
      lineGeo.push({ key: ln.key ?? ln.name, name: ln.name, color: ln.color, tip: ln.tooltip, y: y(ln.value), value: ln.value });
    }
    return { mainH, subH, plotW, barW, x, y, vy, ticks, candles, vols, pts, sigByDate, winData, tickIdxs, polyGeo, tradeGeo, surgeGeo, lineGeo };
  }, [width, height, data, view, curSize, signals, period, polylines, tradeMarks, surgeMarkers, lines]);

  // 事件处理器使用的 barW 镜像（窗口变化后 px↔idx 换算需最新值）
  useEffect(() => { barWRef.current = geo.barW; }, [geo]);

  // 滚轮缩放 + 拖拽平移 + 悬停十字星（setTimeout 节流 16ms，与 G2 版同参数）
  useEffect(() => {
    const el = svgRef.current;
    if (!el || len === 0 || width === 0) return;

    const applyWin = (w: Win) => {
      pendingRef.current = w;
      if (timerRef.current === undefined) {
        timerRef.current = setTimeout(() => {
          timerRef.current = undefined;
          setState((s) => ({ ...s, win: pendingRef.current }));
        }, 16);
      }
    };
    const clamp = (start: number, size: number): Win => clampWin(len, start, size);

    const onWheel = (e: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (px < PLOT_PAD_LEFT || px > rect.width - PLOT_PAD_RIGHT || py < 0 || py >= height - TICK_H) return;
      e.preventDefault();
      const cur = winRef.current;
      applyWin(computeAnchoredZoomWindow(cur, len, (px - PLOT_PAD_LEFT) / (rect.width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT), e.deltaY, e.deltaMode));
      lastWheel = performance.now();
    };

    let dragging = false;
    let moved = false;
    let downX = 0;
    let downY = 0;
    let downAt = 0;
    let lastWheel = 0;
    let lastX = 0;
    const onDown = (e: PointerEvent) => {
      dragging = true;
      moved = false;
      downX = e.clientX; downY = e.clientY; downAt = performance.now();
      lastX = e.clientX;
      // 合成/异常环境下 setPointerCapture 可能抛错，不影响拖拽主流程
      try { el.setPointerCapture?.(e.pointerId); } catch { /* 忽略 */ }
      el.style.cursor = 'grabbing';
    };
    const onMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const cur = winRef.current;
      const n = cur.end - cur.start;
      const i = Math.floor((px - PLOT_PAD_LEFT) / Math.max(0.5, barWRef.current));
      if (!dragging) {
        setMouse({ px, py });
        setHover(px >= PLOT_PAD_LEFT && i >= 0 && i < n ? i : null);
        return;
      }
      const dx = e.clientX - lastX;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) moved = true;
      lastX = e.clientX;
      if (dx === 0) return;
      const dIdx = Math.round(dx / (barWRef.current || 5));
      if (dIdx === 0) return;
      // 向右拖 → 查看更早历史
      applyWin(clamp(cur.start - dIdx, cur.end - cur.start));
    };
    const onUp = (e: PointerEvent) => {
      if (dragging && !moved && performance.now() - downAt < 450 && performance.now() - lastWheel > 350 && onBarClick) {
        const rect = el.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        if (px >= PLOT_PAD_LEFT && px <= rect.width - PLOT_PAD_RIGHT && py >= 0 && py < height - TICK_H) {
          const cur = winRef.current;
          const ratio = (px - PLOT_PAD_LEFT) / (rect.width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT);
          const index = Math.max(cur.start, Math.min(cur.end - 1, cur.start + Math.floor(ratio * (cur.end - cur.start))));
          if (data[index]) onBarClick(data[index]);
        }
      }
      dragging = false;
      el.style.cursor = 'grab';
    };
    const onLeave = () => {
      setHover(null);
      setMouse(null);
    };

    el.style.cursor = 'grab';
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('pointerleave', onLeave);
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      timerRef.current = undefined;
      el.style.cursor = '';
    };
  }, [len, width, height, data, onBarClick]);

  const { mainH, subH, plotW, x, y, ticks, candles, vols, pts, sigByDate, winData, tickIdxs, polyGeo, tradeGeo, surgeGeo, lineGeo } = geo;
  const W = width;

  // 悬停项（窗口平移后索引可能越界，渲染期钳制）
  const hIdx = hover != null && hover >= 0 && hover < winData.length ? hover : null;
  const hoverItem = hIdx != null ? winData[hIdx] : undefined;
  const hoverSig = hoverItem ? sigByDate.get(hoverItem.date) : undefined;
  // tooltip 前收盘价：窗口首根取窗口外一根，再无则退化为开盘价（与 G2 版一致）
  const prevClose = hIdx != null && hoverItem
    ? hIdx > 0 ? winData[hIdx - 1].close : view.start > 0 ? data[view.start - 1].close : hoverItem.open
    : 0;
  const diff = hoverItem ? hoverItem.close - prevClose : 0;
  const pct = prevClose > 0 ? (diff / prevClose) * 100 : 0;
  const diffCls = diff >= 0 ? 'up' : 'down';

  if (len === 0) return null;

  return (
    <div>
      <div ref={boxRef} style={{ position: 'relative', width: '100%', height }}>
        {W > 0 && (
          <svg ref={svgRef} width={W} height={height} data-start={view.start} data-end={view.end} style={{ display: 'block', touchAction: 'none' }}>
            <defs>
              <clipPath id={`${clipId}-main`}>
                <rect x={PLOT_PAD_LEFT} y={0} width={plotW} height={mainH} />
              </clipPath>
              <clipPath id={`${clipId}-sub`}>
                <rect x={PLOT_PAD_LEFT} y={mainH} width={plotW} height={subH} />
              </clipPath>
            </defs>

            {/* 主图 y 轴：网格线 + 左侧价格标签（顶/底档贴沿时文字中心钳制防裁切——该字号渲染盒高约 16px，余量取 10） */}
            {ticks.map((t) => (
              <g key={`y-${t}`}>
                <line x1={PLOT_PAD_LEFT} y1={y(t)} x2={W - PLOT_PAD_RIGHT} y2={y(t)} stroke={GRID} />
                <text x={PLOT_PAD_LEFT - 6} y={Math.max(10, Math.min(mainH - 10, y(t)))} textAnchor="end" dominantBaseline="middle" fontSize={11} fill={LABEL}>{t.toFixed(2)}</text>
              </g>
            ))}

            {/* 主图：蜡烛 + 参考线 + 信号点（clip 保证超域元素不出绘图区） */}
            <g clipPath={`url(#${clipId}-main)`}>
              {candles.map((c) => (
                <path key={c.key} d={c.d} fill={c.color} stroke={c.color} strokeWidth={1} />
              ))}
              {lineGeo.map((ln) => {
                // 标签默认在参考线上方；贴主图顶沿（压力线贴近窗口最高价常见）翻到线下方，避免被裁
                const labelY = ln.y - 5 < 11 ? Math.min(mainH - 2, ln.y + 13) : ln.y - 5;
                // 悬浮联动降透明：非命中线在 activeLineKey 非空时淡化（命中线保持全亮加粗）
                const active = activeLineKey != null && ln.key === activeLineKey;
                const dim = activeLineKey != null && !active;
                return (
                  <g key={`ln-${ln.key}-${ln.name}`} opacity={dim ? 0.25 : 1}
                    onMouseEnter={() => onLineHover?.(ln.key)}
                    onMouseLeave={() => onLineHover?.(null)}>
                    {ln.curve
                      ? ln.curve.map((pts, si) => (
                        <polyline key={si} points={pts} fill="none" stroke={ln.color}
                          strokeWidth={active ? 2.4 : 1.4} strokeLinejoin="round" strokeLinecap="round"
                          style={{ cursor: 'pointer' }} />
                      ))
                      : (
                        <line x1={PLOT_PAD_LEFT} y1={ln.y} x2={W - PLOT_PAD_RIGHT} y2={ln.y} stroke={ln.color}
                          strokeWidth={active ? 2.4 : 1.6} strokeDasharray="6 4"
                          style={{ cursor: 'pointer' }} />
                      )}
                    <text x={W - PLOT_PAD_RIGHT - 4} y={labelY} textAnchor="end" fontSize={active ? 11 : 10} fontWeight={600}
                      fill={ln.color} stroke="#0b0e14" strokeWidth={3} paintOrder="stroke">
                      {active && ln.tip ? ln.tip : `${ln.name} ${ln.value}`}
                    </text>
                    {ln.tip ? <title>{ln.tip}</title> : null}
                  </g>
                );
              })}
              {pts.map((p) => (
                <path key={p.key} d={p.d} fill={p.color} opacity={p.kdj ? 0.45 : 1} />
              ))}
              {/* 我的交易标记：圈形 B/S 徽章（蓝买/橙卖），悬浮显示日期/价格/数量 */}
              {tradeGeo.map((t) => (
                <g key={`tm-${t.key}`}>
                  <circle cx={t.cx} cy={t.cy} r={t.r} fill={t.color} fillOpacity={0.18} stroke={t.color} strokeWidth={1.6}>
                    <title>{t.tip}</title>
                  </circle>
                  <text x={t.cx} y={t.cy} textAnchor="middle" dominantBaseline="middle" fontSize={9.5} fontWeight={700} fill={t.color}>
                    {t.letter}
                  </text>
                </g>
              ))}
              {/* 盘中量价异动标记：黄系闪电徽章（观察层），悬浮显示时刻与摘要 */}
              {surgeGeo.map((s) => (
                <SurgeBadgeMark key={`sm-${s.key}`} cx={s.cx} cy={s.cy} tip={s.tip} />
              ))}
              {/* 形态骨架折线：closed 画半透明多边形（钻石轮廓），否则虚线连线（颈线/M顶轨迹）；
                  压力线悬浮联动时整体降透明（当前没有任何骨架被命中，全部淡化） */}
              {polyGeo.map((pg) => {
                const dim = activeLineKey != null;
                return (
                  <g key={`pg-${pg.key}`} opacity={dim ? 0.25 : 1}>
                    {pg.closed ? (
                      <polygon points={pg.points} fill={pg.color} fillOpacity={0.1} stroke="none" />
                    ) : null}
                    <polyline points={pg.points} fill="none" stroke={pg.color} strokeWidth={1.6}
                      strokeDasharray={pg.closed ? undefined : '5 3'} />
                    {pg.label ? (
                      <text x={pg.lx} y={pg.ly} textAnchor={pg.labelAnchor} fontSize={10} fontWeight={600} fill={pg.color}
                        stroke="#0b0e14" strokeWidth={3} paintOrder="stroke">{pg.label}</text>
                    ) : null}
                  </g>
                );
              })}
            </g>
            {pts.map((p) => (
              <text key={`pt-${p.key}`} x={p.tx} y={p.ty} textAnchor="middle" dominantBaseline="middle" fontSize={10}
                fill="#e6eaf2" opacity={p.kdj ? 0.45 : 1}>{p.text}</text>
            ))}

            {/* 主图 x 轴底线（无刻度小竖线，同花顺风格） */}
            <line x1={PLOT_PAD_LEFT} y1={mainH} x2={W - PLOT_PAD_RIGHT} y2={mainH} stroke={AXIS} />

            {/* 副图：量柱（无 y 轴无数值无网格，左缘与主图对齐） */}
            <g clipPath={`url(#${clipId}-sub)`}>
              {vols.map((v) => (
                <rect key={v.key} x={v.x} y={v.y} width={v.w} height={v.h} fill={v.color} fillOpacity={0.75} />
              ))}
            </g>
            <line x1={PLOT_PAD_LEFT} y1={mainH + subH} x2={W - PLOT_PAD_RIGHT} y2={mainH + subH} stroke={AXIS} />

            {/* 底部时间刻度（SVG 内自绘，无需 HTML 层对齐） */}
            {tickIdxs.map((i) => {
              const cx = x(i);
              const anchor = cx < PLOT_PAD_LEFT + 24 ? 'start' : cx > W - PLOT_PAD_RIGHT - 24 ? 'end' : 'middle';
              return (
                <text key={`tk-${i}`} x={cx} y={height - 5} textAnchor={anchor} fontSize={11} fill={LABEL}>
                  {fmtTick(winData[i].date, period)}
                </text>
              );
            })}

            {/* 十字星：竖线贯穿主副图贴最近 K 线中心，横线贴该 K 线收盘价 */}
            {hIdx != null && hoverItem && (
              <g pointerEvents="none">
                <line x1={x(hIdx)} y1={0} x2={x(hIdx)} y2={mainH + subH} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
                <line x1={PLOT_PAD_LEFT} y1={y(hoverItem.close)} x2={W - PLOT_PAD_RIGHT} y2={y(hoverItem.close)} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
              </g>
            )}
          </svg>
        )}

        {/* 中文行情 tooltip：跟随鼠标，右半屏翻转到左侧防溢出 */}
        {hoverItem && mouse && (
          <div
            className="k-tip"
            style={{
              top: Math.max(6, Math.min(mouse.py - 12, height - 190)),
              ...(mouse.px > W * 0.55
                ? { left: mouse.px - 14, transform: 'translateX(-100%)' }
                : { left: mouse.px + 14 }),
            }}
          >
            <div className="k-tip-date">
              {hoverItem.date}
              {hoverSig && (
                <span style={{ marginLeft: 8, color: hoverSig.type === 'B' ? DOWN_COLOR : UP_COLOR }}>
                  {hoverSig.type === 'B' ? '买入信号' : '卖出信号'} · {hoverSig.reason}
                  {isKdjOnly(hoverSig.sources) && '（KDJ 单源 · 弱信号）'}
                </span>
              )}
            </div>
            {hoverSig?.detail && (
              <div style={{ color: 'var(--text-dim, #8b93a7)', fontSize: 11, lineHeight: '16px' }}>{hoverSig.detail}</div>
            )}
            <div>开盘<b className="num">{hoverItem.open.toFixed(2)}</b></div>
            <div>收盘<b className={`num ${diffCls}`}>{hoverItem.close.toFixed(2)}</b></div>
            <div>最高<b className="num">{hoverItem.high.toFixed(2)}</b></div>
            <div>最低<b className="num">{hoverItem.low.toFixed(2)}</b></div>
            <div>涨跌额<b className={`num ${diffCls}`}>{diff >= 0 ? '+' : ''}{diff.toFixed(2)}</b></div>
            <div>涨跌幅<b className={`num ${diffCls}`}>{pct >= 0 ? '+' : ''}{pct.toFixed(2)}%</b></div>
            <div>成交量<b className="num">{fmtVol(hoverItem.volume)}</b></div>
          </div>
        )}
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
