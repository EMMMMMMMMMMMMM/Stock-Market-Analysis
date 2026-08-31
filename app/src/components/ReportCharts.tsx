import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { UP_COLOR, DOWN_COLOR } from '../core/colors';

/**
 * 报表页图表（纯 SVG，V4.2 方案 A 收官：自 G2 版迁移，G2 依赖随之移除）
 * - EquityCurve：累计已实现盈亏面积+折线（红涨绿跌按曲线终值取色），悬停显示日期与金额
 * - MonthlyBars：月度盈亏柱（盈红亏绿），悬停显示当月金额
 */

const GRID = '#1c2436';
const AXIS = '#232b3d';
const LABEL = '#8b93a7';
const CROSS = 'rgba(170,180,200,0.85)';
const PAD_L = 46;
const PAD_R = 10;
const PAD_T = 8;
const PAD_B = 20;

/** 容器宽度响应式钩子：ResizeObserver（初始同步读一次） */
function useBoxWidth(): [React.Ref<HTMLDivElement>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver((es) => setW(Math.round(es[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** y 轴金额格式：绝对值过万折算“万”保留 1 位小数 */
const fmtAmt = (v: number) => (Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(1)}万` : `${Math.round(v)}`);

/** 金额刻度：约 4 档，步长取 1/2/5×10^k（含 0 基线，正负域都取整档） */
function amtTicks(min: number, max: number): number[] {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(+v.toFixed(6));
  return out;
}

/** 累计收益曲线数据点 */
export interface EquityPoint {
  date: string; // YYYY-MM-DD
  cum: number;  // 累计已实现盈亏
}

/** 阶段收益曲线：累计已实现盈亏面积图（红涨绿跌，按曲线终值取色） */
export function EquityCurve({ data, height = 260 }: { data: EquityPoint[]; height?: number }) {
  const [boxRef, width] = useBoxWidth();
  const [hover, setHover] = useState<number | null>(null);
  const [mouse, setMouse] = useState<{ px: number; py: number } | null>(null);

  const geo = useMemo(() => {
    const plotW = Math.max(10, width - PAD_L - PAD_R);
    const plotH = height - PAD_T - PAD_B;
    const n = data.length;
    const x = (i: number) => PAD_L + (n > 1 ? (i / (n - 1)) * plotW : plotW / 2);
    let lo = Infinity, hi = -Infinity;
    for (const d of data) {
      if (d.cum < lo) lo = d.cum;
      if (d.cum > hi) hi = d.cum;
    }
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    // y 域上下各留 8% 余量；纯平曲线（首尾同值）按 ±1 保护
    const pad = (hi - lo) * 0.08 || Math.max(1, Math.abs(hi) * 0.05);
    lo -= pad; hi += pad;
    const y = (v: number) => PAD_T + ((hi - v) / (hi - lo)) * plotH;
    const line = data.map((d, i) => `${x(i).toFixed(1)},${y(d.cum).toFixed(1)}`).join(' ');
    // 面积：折线下探到 y=0 基线（0 值域内时钳制到底边）
    const y0 = y(Math.max(0, lo));
    const area = `${x(0)},${y0} ${line} ${x(n - 1)},${y0}`;
    const ticks = amtTicks(lo, hi);
    return { plotW, plotH, x, y, line, area, ticks, y0 };
  }, [data, width, height]);

  // 悬停：按鼠标 x 吸附最近数据点
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    setMouse({ px, py });
    const plotW = geo.plotW;
    const f = (px - PAD_L) / Math.max(1, plotW);
    setHover(f < 0 || f > 1 ? null : Math.max(0, Math.min(data.length - 1, Math.round(f * (data.length - 1)))));
  };

  const { x, y, line, area, ticks } = geo;
  const color = data[data.length - 1].cum >= 0 ? UP_COLOR : DOWN_COLOR;
  const hoverPt = hover != null ? data[hover] : undefined;

  if (data.length === 0) return null;
  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', height }}>
      {width > 0 && (
        <svg width={width} height={height} style={{ display: 'block' }} onPointerMove={onMove}
          onPointerLeave={() => { setHover(null); setMouse(null); }}>
          {ticks.map((t) => (
            <g key={`y-${t}`}>
              <line x1={PAD_L} y1={y(t)} x2={width - PAD_R} y2={y(t)} stroke={GRID} />
              <text x={PAD_L - 6} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize={11} fill={LABEL}>{fmtAmt(t)}</text>
            </g>
          ))}
          <polygon points={area} fill={color} fillOpacity={0.14} />
          <polyline points={line} fill="none" stroke={color} strokeWidth={1.6} />
          <line x1={PAD_L} y1={height - PAD_B} x2={width - PAD_R} y2={height - PAD_B} stroke={AXIS} />
          {/* x 轴日期刻度：首/末 + 中间均匀 3 档 */}
          {[0, 0.5, 1].map((f) => {
            const i = Math.round(f * (data.length - 1));
            const cx = x(i);
            const anchor = f === 0 ? 'start' : f === 1 ? 'end' : 'middle';
            return (
              <text key={`x-${i}`} x={cx} y={height - 6} textAnchor={anchor} fontSize={11} fill={LABEL}>
                {data[i].date.slice(0, 7)}
              </text>
            );
          })}
          {hoverPt && hover != null && (
            <g pointerEvents="none">
              <line x1={x(hover)} y1={PAD_T} x2={x(hover)} y2={height - PAD_B} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
              <line x1={PAD_L} y1={y(hoverPt.cum)} x2={width - PAD_R} y2={y(hoverPt.cum)} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" />
            </g>
          )}
        </svg>
      )}
      {hoverPt && mouse && (
        <div className="k-tip" style={{
          top: Math.max(6, Math.min(mouse.py - 12, height - 80)),
          ...(mouse.px > width * 0.55 ? { left: mouse.px - 14, transform: 'translateX(-100%)' } : { left: mouse.px + 14 }),
        }}>
          <div className="k-tip-date">{hoverPt.date}</div>
          <div>累计已实现盈亏<b className="num" style={{ color: hoverPt.cum >= 0 ? UP_COLOR : DOWN_COLOR }}>
            {hoverPt.cum >= 0 ? '+' : ''}{hoverPt.cum.toFixed(2)} 元
          </b></div>
        </div>
      )}
    </div>
  );
}

/** 月度盈亏柱：正收益红柱、亏损绿柱，y 轴单位元 */
export function MonthlyBars({ data, height = 220 }: { data: { month: string; pnl: number; sign: '盈' | '亏' }[]; height?: number }) {
  const [boxRef, width] = useBoxWidth();
  const [hover, setHover] = useState<number | null>(null);
  const [mouse, setMouse] = useState<{ px: number; py: number } | null>(null);

  const geo = useMemo(() => {
    const plotW = Math.max(10, width - PAD_L - PAD_R);
    const plotH = height - PAD_T - PAD_B;
    const n = data.length;
    const slot = plotW / Math.max(1, n);
    const bw = Math.min(26, Math.max(4, slot - 6));
    const x = (i: number) => PAD_L + (i + 0.5) * slot;
    let lo = 0, hi = 0;
    for (const d of data) {
      if (d.pnl < lo) lo = d.pnl;
      if (d.pnl > hi) hi = d.pnl;
    }
    // 全盈/全亏时保证 0 基线在域内；上下留 6% 余量
    const span = hi - lo || Math.max(1, Math.abs(hi) * 0.5);
    const pad = span * 0.06;
    lo -= pad; hi += pad;
    const y = (v: number) => PAD_T + ((hi - v) / (hi - lo)) * plotH;
    const y0 = y(Math.max(0, Math.min(hi, lo)));
    const bars = data.map((d, i) => {
      const up = d.pnl >= 0;
      const yTop = up ? y(d.pnl) : y0;
      const h = Math.max(2, Math.abs(y(d.pnl) - y0));
      return { key: d.month, x: x(i) - bw / 2, y: yTop, w: bw, h, color: up ? UP_COLOR : DOWN_COLOR, rx: up ? 2 : 0 };
    });
    const ticks = amtTicks(lo, hi);
    return { plotW, slot, bw, x, y, y0, bars, ticks };
  }, [data, width, height]);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    setMouse({ px, py });
    const f = (px - PAD_L) / Math.max(1, geo.plotW);
    setHover(f < 0 || f > 1 ? null : Math.max(0, Math.min(data.length - 1, Math.floor(f * data.length))));
  };

  const { x, y, y0, bars, ticks } = geo;
  const hoverPt = hover != null ? data[hover] : undefined;

  if (data.length === 0) return null;
  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', height }}>
      {width > 0 && (
        <svg width={width} height={height} style={{ display: 'block' }} onPointerMove={onMove}
          onPointerLeave={() => { setHover(null); setMouse(null); }}>
          {ticks.map((t) => (
            <g key={`y-${t}`}>
              <line x1={PAD_L} y1={y(t)} x2={width - PAD_R} y2={y(t)} stroke={GRID} />
              <text x={PAD_L - 6} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize={11} fill={LABEL}>{fmtAmt(t)}</text>
            </g>
          ))}
          {bars.map((b) => (
            <rect key={b.key} x={b.x} y={b.y} width={b.w} height={b.h} fill={b.color} fillOpacity={0.9}
              rx={b.rx} ry={b.rx} />
          ))}
          {/* 0 基线（盈亏分界） */}
          <line x1={PAD_L} y1={y0} x2={width - PAD_R} y2={y0} stroke={AXIS} />
          <line x1={PAD_L} y1={height - PAD_B} x2={width - PAD_R} y2={height - PAD_B} stroke={AXIS} />
          {/* x 轴月份标签：过密时均匀抽样 */}
          {data.map((d, i) => {
            const step = Math.ceil(data.length / 12);
            if (i % step !== 0 && i !== data.length - 1) return null;
            const cx = x(i);
            const anchor = i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle';
            return (
              <text key={`x-${d.month}`} x={cx} y={height - 6} textAnchor={anchor} fontSize={11} fill={LABEL}>{d.month}</text>
            );
          })}
          {hover != null && hoverPt && (
            <line x1={x(hover)} y1={PAD_T} x2={x(hover)} y2={height - PAD_B} stroke={CROSS} strokeWidth={1} strokeDasharray="4 4" pointerEvents="none" />
          )}
        </svg>
      )}
      {hoverPt && mouse && (
        <div className="k-tip" style={{
          top: Math.max(6, Math.min(mouse.py - 12, height - 80)),
          ...(mouse.px > width * 0.55 ? { left: mouse.px - 14, transform: 'translateX(-100%)' } : { left: mouse.px + 14 }),
        }}>
          <div className="k-tip-date">{hoverPt.month}</div>
          <div>当月已实现盈亏<b className="num" style={{ color: hoverPt.pnl >= 0 ? UP_COLOR : DOWN_COLOR }}>
            {hoverPt.pnl >= 0 ? '+' : ''}{hoverPt.pnl.toFixed(2)} 元
          </b></div>
        </div>
      )}
    </div>
  );
}
