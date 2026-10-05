import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { IntradayItem, SurgeMarker, TradeMark } from '../core/types';
import type { IntradaySignalPoint } from '../core/indicators';
import { limitPctOf } from '../api/market';
import { buildAxis } from '../core/intradayAxis';
import { UP_COLOR, DOWN_COLOR } from '../core/colors';
import SurgeBadgeMark from './SurgeBadgeMark';
import IntradayInsightOverlay from './IntradayInsightOverlay';
import type { InsightMark } from '../core/intradayInsight';

/** 我的交易标记配色：蓝=买入 / 橙=卖出（与信号三角红绿区分，避免混淆） */
const TRADE_BUY = '#35a0ff';
const TRADE_SELL = '#ff9f43';

/**
 * 纯 SVG 分时图（V4.2 方案 A：自 G2 版 IntradayChart 全量迁移）
 * 动机：G2 初次渲染带入场动画（量柱 scaleInY 逐根生长 + 画线动画 ~500ms），
 *      进入详情页时观感为"柱状图闪出来"；SVG 数据到即最终形态，闪烁根除。
 *      轮询刷新由 React diff 原位更新 polyline/rect 属性，无整图重绘。
 * 平移自 G2 版的全部能力：分时线+均价线+昨收虚线、动态 y 轴窗口（昨收±当日
 * 最大偏离×1.1，0.5% 粒度取整，上限钳制板块涨跌幅限制）、五档百分比网格、
 * 量柱副图（红涨绿跌相对昨收、无 y 轴、左缘与主图对齐）、B/S 信号点、
 * 十字星+中文行情 tooltip（时间/价格/均价/涨跌幅/成交量/信号原因）、
 * A 股 241 分钟槽位与全球品种交易时段时间轴（core/intradayAxis）
 */

const AVG_COLOR = '#f5c518';  // 均价线（黄）
const GRID = '#1c2436';       // 网格线色
const AXIS = '#232b3d';       // 轴线色
const LABEL = '#8b93a7';      // 轴标签色
const CROSS = 'rgba(170,180,200,0.85)'; // 十字星色（与 K 线 SVG 版一致）
const STOP_COLOR = '#ffb020'; // 止损盯守线（琥珀，与 K 线引擎止损线同色）
const PLOT_PAD_LEFT = 48;     // 主/副图统一左内边距：容纳百分比标签，两图左缘对齐
const PLOT_PAD_RIGHT = 10;    // 右侧留白
const TICK_H = 18;            // 底部时间刻度行高

/** 百分比刻度文案：仅相对昨收的涨跌幅（正不带 +，负保留 -，尾零去掉） */
const fmtPct = (pct: number) => {
  if (Math.abs(pct) < 0.05) return '0%';
  const txt = Math.abs(pct).toFixed(2).replace(/\.?0+$/, '');
  return `${pct < 0 ? '-' : ''}${txt}%`;
};

/** 仅 KDJ 触发（3O 最大噪声源）→ 弱化展示：透明度 0.45、尺寸 ×0.8（不删除不调整口径） */
const isKdjOnly = (srcs?: IntradaySignalPoint['sources']) =>
  srcs != null && srcs.length > 0 && srcs.every((s) => s === 'KDJ');

interface Props {
  data: IntradayItem[];
  height?: number;
  /** 股票代码：按板块取涨跌幅限制定 y 轴上下沿（缺省按 10%） */
  code?: string;
  /** 分时 B/S 信号点（缺省不渲染） */
  signals?: IntradaySignalPoint[];
  /** 止损盯守线（仅持仓股传入）：仅当落在 y 轴动态窗口内才绘制，不参与 y 轴扩展 */
  stopLine?: { value: number } | null;
  /** 形成中分钟的时间（仅开市时为末根分钟；休市传 null——收盘后末根已闭合，不再标空心预备） */
  formingTime?: string | null;
  /** 我的交易标记（须为当日交易，调用方按日期过滤）：按 HH:mm 定位到分钟槽（无时刻按首分钟） */
  tradeMarks?: TradeMark[];
  /** 盘中量价异动标记（须为当日事件，调用方按日期过滤）：黄系闪电徽章按 HH:mm 槽位定位（观察层） */
  surgeMarkers?: SurgeMarker[];
  insightMarks?: InsightMark[];
  onChartClick?: () => void;
}

export default function IntradayChartSVG({ data, height = 360, code, signals = [], stopLine = null, formingTime = null, tradeMarks = [], surgeMarkers = [], insightMarks = [], onChartClick }: Props) {
  const boxRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const clickStart = useRef<{ x: number; y: number } | null>(null);
  const [width, setWidth] = useState(0);

  // 悬停状态：分钟槽位索引 + 鼠标像素位置（十字星贴最近分钟，tooltip 跟随鼠标）
  const [hoverSlot, setHoverSlot] = useState<number | null>(null);
  const [mouse, setMouse] = useState<{ px: number; py: number } | null>(null);

  // 容器宽度响应式：ResizeObserver（初始同步读一次，flex 布局下首帧可能为 0）
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver((es) => setWidth(Math.round(es[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 布局几何与派生数据：轮询刷新只换 data 引用，memo 重算后 React diff 原位更新
  const geo = useMemo(() => {
    const chartH = height - TICK_H;
    const mainH = Math.round(chartH * 0.68);
    const subH = chartH - mainH;
    const plotW = Math.max(10, width - PLOT_PAD_LEFT - PLOT_PAD_RIGHT);
    const axis = buildAxis(code, data);
    const total = Math.max(1, axis.domain.length - 1);
    const x = (slot: number) => PLOT_PAD_LEFT + (slot / total) * plotW;
    const slotW = plotW / total;

    const last = data[data.length - 1];
    const prevClose = data[0].prevClose;
    // y 轴动态定域（同花顺行为）：当日价格/均价偏离昨收的最大幅度 ×1.1 倍余量，
    // 0.5% 粒度向上取整，最小 ±0.5%；上限钳制在板块涨跌幅限制内
    const cap = limitPctOf(code ?? '');
    const maxAbsPct = Math.max(...data.map((d) => Math.max(Math.abs(d.price - prevClose), Math.abs(d.avg - prevClose)))) / prevClose * 100;
    const rangePct = Math.min(cap, Math.max(0.5, Math.ceil(maxAbsPct * 1.1 * 2) / 2));
    const yLo = prevClose * (1 - rangePct / 100);
    const yHi = prevClose * (1 + rangePct / 100);
    const y = (p: number) => ((yHi - p) / (yHi - yLo)) * mainH;
    // 五档刻度：-R / -R/2 / 0% / +R/2 / +R
    const yTicks = [yLo, prevClose * (1 - rangePct / 200), prevClose, prevClose * (1 + rangePct / 200), yHi];

    // 数据点挂槽位；槽位 → 数据点映射（十字星吸附与 tooltip 取数用）
    const pts = data.map((d, i) => ({ ...d, t: axis.t(d.time, i) }));
    const bySlot = new Map<number, (typeof pts)[number]>();
    for (const p of pts) bySlot.set(p.t, p);

    // 量柱副图：色按当分钟现价相对昨收；柱宽 = 槽宽 - 1px 间隙（最小 1px）
    // vy 是副图局部坐标（0~subH），渲染时须 +mainH 平移到副图区（副图位于主图下方）
    const vMax = Math.max(1, ...data.map((d) => d.volume));
    const vy = (v: number) => subH - 2 - (v / vMax) * (subH - 4);
    const barW = Math.max(1, slotW - 1);
    const vols = pts.map((p) => ({
      key: `${p.time}-${p.t}`,
      x: x(p.t) - barW / 2,
      y: mainH + vy(p.volume),
      w: barW,
      h: Math.max(1, subH - 2 - vy(p.volume)),
      color: p.price >= prevClose ? UP_COLOR : DOWN_COLOR,
    }));

    // B/S 信号点：B 置价格下方 / S 置上方（偏移 5% 窗口高），近上下沿钳制避免裁切
    // 3O 分级：形成中分钟（末根）上的信号为"分钟预备"（空心+虚线描边）；仅 KDJ 触发弱化（透明度 0.45、尺寸 ×0.8）
    const off = (yHi - yLo) * 0.05;
    const clampY = (v: number) => Math.min(yHi - (yHi - yLo) * 0.03, Math.max(yLo + (yHi - yLo) * 0.03, v));
    // 文字中心的安全边界（半高约 5px，留 4px 余量）
    const tyTop = 9;
    const tyBot = Math.max(tyTop, mainH - 9);
    const sigs = signals.map((s) => {
      const t = axis.sigT(s.time);
      const sy = clampY(s.type === 'B' ? s.price - off : s.price + off);
      const buy = s.type === 'B';
      const triY = y(sy);
      const sc = isKdjOnly(s.sources) ? 0.8 : 1;
      // 文字默认在三角外侧（B 下 / S 上）；信号贴日内高低点时外侧越出主图 → 翻到三角内侧，兜底钳制
      const tyOut = buy ? triY + 24 : triY - 24;
      const tyFlip = buy ? triY - 18 : triY + 18;
      const ty = Math.max(tyTop, Math.min(tyBot, tyOut < tyTop || tyOut > tyBot ? tyFlip : tyOut));
      return {
        key: `${s.time}-${s.type}`,
        d: buy
          ? `M${x(t)},${triY + 4 * sc}L${x(t) - 4.5 * sc},${triY + 13 * sc}L${x(t) + 4.5 * sc},${triY + 13 * sc}Z`
          : `M${x(t)},${triY - 4 * sc}L${x(t) - 4.5 * sc},${triY - 13 * sc}L${x(t) + 4.5 * sc},${triY - 13 * sc}Z`,
        color: buy ? DOWN_COLOR : UP_COLOR,
        text: buy ? '买' : '卖',
        tx: x(t),
        ty,
        prov: formingTime != null && s.time === formingTime,   // 分钟预备：信号落在形成中分钟上（仅开市时存在；休市后末根已闭合）
        kdj: isKdjOnly(s.sources),
      };
    });

    // 止损盯守线：仅持仓股传入；仅当落在 y 轴动态窗口内才绘制（不参与 y 域扩展，窗口外由徽章承载）
    const stopGeo = stopLine && stopLine.value >= yLo && stopLine.value <= yHi
      ? { value: stopLine.value, y: y(stopLine.value) }
      : null;

    // 我的交易标记：圈形 B/S 徽章（蓝买/橙卖）；按 HH:mm 槽位定位（无时刻按首分钟），
    // 锚定交易时刻的分时线价格（与信号点同为贴线口径，成交价仅 tooltip 展示——
    // 成交价贴近 y 轴窗口边沿时按成交价挂会离线悬空），买挂下方、卖挂上方，同分钟多笔错开 18px
    const perSlot = new Map<number, number>();
    const tradeGeo = tradeMarks.map((m) => {
      const t = m.time ? axis.sigT(m.time) : 0;
      const nth = perSlot.get(t) ?? 0;
      perSlot.set(t, nth + 1);
      const buy = m.direction === 'buy';
      const r = 7.5;
      const py = y(clampY(bySlot.get(t)?.price ?? m.price));
      const cy = Math.max(r + 2, Math.min(mainH - r - 2, buy ? py + r + 3 + nth * 18 : py - r - 3 - nth * 18));
      return {
        key: `${m.date}-${m.time ?? ''}-${m.direction}-${nth}`,
        cx: x(t),
        cy,
        r,
        color: buy ? TRADE_BUY : TRADE_SELL,
        letter: buy ? 'B' : 'S',
        tip: `${m.date}${m.time ? ` ${m.time}` : '（未记录时刻，按开盘位示意）'} ${buy ? '买入' : '卖出'} ${m.price} × ${m.qty} 股`,
      };
    });

    // 盘中量价异动标记：黄系闪电徽章按 HH:mm 槽位定位；主图顶部固定带
    // （异动无价格锚，与贴线的交易徽章天然错开），同分钟多条依次下移
    const perSlotS = new Map<number, number>();
    const surgeGeo = surgeMarkers.map((m) => {
      const t = axis.sigT(m.time);
      const nth = perSlotS.get(t) ?? 0;
      perSlotS.set(t, nth + 1);
      return { key: `${m.date}-${m.time}-${nth}`, cx: x(t), cy: 9 + nth * 16, tip: `${m.date} ${m.time} ${m.summary}` };
    });

    // 分时/均价折线 points 串
    const linePts = pts.map((p) => `${x(p.t).toFixed(1)},${y(p.price).toFixed(1)}`).join(' ');
    const avgPts = pts.map((p) => `${x(p.t).toFixed(1)},${y(p.avg).toFixed(1)}`).join(' ');
    const lineColor = last.price >= prevClose ? UP_COLOR : DOWN_COLOR;
    // 信号时间 → 信号点（tooltip 随行展示触发原因）
    const sigOf = (time: string) => signals.find((s) => s.time === time);

    return { mainH, subH, plotW, total, x, slotW, yTicks, prevClose, y, pts, bySlot, vols, sigs, stopGeo, linePts, avgPts, lineColor, sigOf, axis, rangePct, tradeGeo, surgeGeo };
  }, [data, height, code, signals, stopLine, formingTime, width, tradeMarks, surgeMarkers]);

  // 悬停：槽位吸附 + 越界钳制到最后一根已成交分钟（G2 closest 语义）
  const slotRef = useRef(geo.slotW);
  useEffect(() => { slotRef.current = geo.slotW; }, [geo]);
  useEffect(() => {
    const el = svgRef.current;
    if (!el || data.length === 0 || width === 0) return;
    const onMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      setMouse({ px, py });
      const slot = Math.round((px - PLOT_PAD_LEFT) / Math.max(0.5, slotRef.current));
      const lastSlot = geo.pts[geo.pts.length - 1].t;
      // 鼠标在左侧标签区/右侧留白 → 置空（十字星消失）；槽位超最后一根成交分钟 → 钳制吸附
      setHoverSlot(px < PLOT_PAD_LEFT || px > width - PLOT_PAD_RIGHT ? null : Math.max(0, Math.min(lastSlot, slot)));
    };
    const onLeave = () => {
      setHoverSlot(null);
      setMouse(null);
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
    };
  }, [data, width, geo]);

  const { mainH, subH, x, yTicks, prevClose, y, pts, bySlot, vols, sigs, stopGeo, linePts, avgPts, lineColor, sigOf, axis, tradeGeo, surgeGeo } = geo;
  const W = width;
  if (data.length === 0) return null;

  // 悬停分钟的数据点：优先精确槽位，退化为该槽位之前最近一根（间隙/贴边钳制）
  const hoverPt = hoverSlot != null
    ? (bySlot.get(hoverSlot) ?? pts.reduce((acc, p) => (p.t <= hoverSlot ? p : acc), pts[0]))
    : undefined;
  const hoverSig = hoverPt ? sigOf(hoverPt.time) : undefined;
  const hoverPct = hoverPt ? ((hoverPt.price - hoverPt.prevClose) / hoverPt.prevClose) * 100 : 0;
  const hoverCls = hoverPct >= 0 ? 'up' : 'down';

  return (
    <div>
      <div ref={boxRef} style={{ position: 'relative', width: '100%', height }}>
        {W > 0 && (
          <svg ref={svgRef} width={W} height={height} style={{ display: 'block' }}
            onPointerDown={(e) => { clickStart.current = { x: e.clientX, y: e.clientY }; }}
            onClick={(e) => {
              const start = clickStart.current;
              clickStart.current = null;
              if (!start || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) return;
              if ((e.target as Element).closest('circle, path, text')) return;
              onChartClick?.();
            }}>
            {/* 主图 y 轴：五档网格线 + 左侧百分比标签（0% 即昨收基准；顶/底档贴沿时文字中心钳制防裁切——
                该字号渲染盒高约 16px，middle 对齐下中心偏上约 9px，余量取 10） */}
            {yTicks.map((t) => (
              <g key={`y-${t}`}>
                <line x1={PLOT_PAD_LEFT} y1={y(t)} x2={W - PLOT_PAD_RIGHT} y2={y(t)} stroke={GRID} />
                <text x={PLOT_PAD_LEFT - 6} y={Math.max(10, Math.min(mainH - 10, y(t)))} textAnchor="end" dominantBaseline="middle" fontSize={11} fill={LABEL}>
                  {fmtPct(((t - prevClose) / prevClose) * 100)}
                </text>
              </g>
            ))}

            {/* 主图：昨收虚线 + 分时线 + 均价线 */}
            <line x1={PLOT_PAD_LEFT} y1={y(prevClose)} x2={W - PLOT_PAD_RIGHT} y2={y(prevClose)} stroke={LABEL} strokeDasharray="4 4" />
            <polyline points={linePts} fill="none" stroke={lineColor} strokeWidth={1.4} />
            <polyline points={avgPts} fill="none" stroke={AVG_COLOR} strokeWidth={1.2} />

            {/* 止损盯守线（仅持仓股 + 仅窗口内）：虚线琥珀水平线 + 右缘小标签，不参与 y 域扩展 */}
            {stopGeo && (
              <g>
                <line x1={PLOT_PAD_LEFT} y1={stopGeo.y} x2={W - PLOT_PAD_RIGHT} y2={stopGeo.y}
                  stroke={STOP_COLOR} strokeWidth={1.4} strokeDasharray="6 4" />
                <text x={W - PLOT_PAD_RIGHT - 4} y={stopGeo.y - 5 < 11 ? stopGeo.y + 13 : stopGeo.y - 5}
                  textAnchor="end" fontSize={10} fontWeight={600} fill={STOP_COLOR}
                  stroke="#0b0e14" strokeWidth={3} paintOrder="stroke">
                  止损 {stopGeo.value.toFixed(2)}
                </text>
              </g>
            )}

            {/* B/S 信号点 + 中文买/卖标签：形成中分钟 = 空心虚线描边（分钟预备）；仅 KDJ 触发弱化淡显 */}
            {sigs.map((s) => (
              <path key={s.key} d={s.d} fill={s.color}
                fillOpacity={s.prov ? 0.25 : 1}
                stroke={s.prov ? s.color : 'none'}
                strokeWidth={s.prov ? 1.2 : 0}
                strokeDasharray={s.prov ? '4 2' : undefined}
                opacity={s.kdj ? 0.45 : 1} />
            ))}
            {sigs.map((s) => (
              <text key={`st-${s.key}`} x={s.tx} y={s.ty} textAnchor="middle" dominantBaseline="middle" fontSize={10}
                fill="#e6eaf2" opacity={s.kdj ? 0.45 : 1}>{s.text}</text>
            ))}

            {/* 我的交易标记：圈形 B/S 徽章（蓝买/橙卖），悬浮显示时刻/价格/数量 */}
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
              <SurgeBadgeMark key={`sm-${s.key}`} cx={s.cx} cy={s.cy} r={6.5} tip={s.tip} />
            ))}
            {insightMarks.length > 0 && <IntradayInsightOverlay marks={insightMarks} x={(time) => x(pts.find((p) => p.time === time)?.t ?? 0)} y={y} />}

            {/* 主/副图分隔线 + x 轴底线（无刻度小竖线，同花顺风格） */}
            <line x1={PLOT_PAD_LEFT} y1={mainH} x2={W - PLOT_PAD_RIGHT} y2={mainH} stroke={AXIS} />
            <line x1={PLOT_PAD_LEFT} y1={mainH + subH} x2={W - PLOT_PAD_RIGHT} y2={mainH + subH} stroke={AXIS} />

            {/* 副图：分钟量柱（红涨绿跌相对昨收；无 y 轴无数值，左缘与主图对齐） */}
            {vols.map((v) => (
              <rect key={v.key} x={v.x} y={v.y} width={v.w} height={v.h} fill={v.color} fillOpacity={0.95} />
            ))}

            {/* 底部时间刻度：轴规格的百分比位置 → 锚点对齐（首左对齐/中居中/末右对齐） */}
            {/* 窄图保留起止时刻，宽度足够时再显示中间刻度，避免侧栏挤占后文字重叠。 */}
            {axis.ticks.filter((_, i, ticks) => W >= 420 || i === 0 || i === ticks.length - 1 || (W >= 260 && i === Math.floor(ticks.length / 2))).map((t) => {
              const cx = PLOT_PAD_LEFT + (t.left / 100) * geo.plotW;
              const anchor = t.tf === 'none' ? 'start' : t.tf === 'translateX(-100%)' ? 'end' : 'middle';
              return (
                <text className="intraday-axis-tick" key={`tk-${t.text}`} x={cx} y={height - 5} textAnchor={anchor} fontSize={11} fill={LABEL}>{t.text}</text>
              );
            })}

            {/* 十字星：竖线贯穿主副图贴悬停分钟，横线贴该分钟现价 */}
            {hoverPt && hoverSlot != null && (
              <g pointerEvents="none">
                <line x1={x(hoverSlot)} y1={0} x2={x(hoverSlot)} y2={mainH + subH} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
                <line x1={PLOT_PAD_LEFT} y1={y(hoverPt.price)} x2={W - PLOT_PAD_RIGHT} y2={y(hoverPt.price)} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
              </g>
            )}
          </svg>
        )}

        {/* 中文行情 tooltip：跟随鼠标，右半屏翻转到左侧防溢出（复用 K 线 SVG 版样式） */}
        {hoverPt && mouse && (
          <div
            className="k-tip"
            style={{
              top: Math.max(6, Math.min(mouse.py - 12, height - 150)),
              ...(mouse.px > W * 0.55
                ? { left: mouse.px - 14, transform: 'translateX(-100%)' }
                : { left: mouse.px + 14 }),
            }}
          >
            <div className="k-tip-date">
              {hoverPt.time}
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
            <div>价格<b className={`num ${hoverCls}`}>{hoverPt.price.toFixed(2)}</b></div>
            <div>均价<b className="num" style={{ color: AVG_COLOR }}>{hoverPt.avg.toFixed(2)}</b></div>
            <div>涨跌幅<b className={`num ${hoverCls}`}>{hoverPct >= 0 ? '+' : ''}{hoverPct.toFixed(2)}%</b></div>
            <div>成交量<b className="num">{hoverPt.volume}手</b></div>
          </div>
        )}
      </div>

      {/* 图例（分时图下方一行小字）：空心=分钟预备 · 实心=已确认 · 淡显=KDJ 弱化 · 圈B/圈S=我的交易 */}
      {(signals.length > 0 || tradeGeo.length > 0) && (
        <div className="intra-legend">空心=分钟预备（未收盘） · 实心=已确认 · 淡显=KDJ 弱化 · 圈B/圈S=我的交易（蓝买/橙卖）</div>
      )}
    </div>
  );
}
