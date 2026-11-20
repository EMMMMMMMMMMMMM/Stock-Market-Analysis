/**
 * H2 纯 SVG 复盘可视化组件（单文件 <= 380 行，纯中文注释）
 * 包含：
 * 1. H2StockKLineChart: 个股日 K 蜡烛线 + MA20 曲线 + B(研究买点)/S(退出卖点) 标记与悬停气泡，全宽自适应拉伸撑满；
 * 2. H2EquityComparisonChart: 组合净值对比曲线 + 样本外(2023-01-01)切分竖线与回撤提示，自适应撑满父容器。
 */

import React, { useState, useEffect, useRef } from 'react';
import type { H2StockBar, H2EquityPoint } from '../../api/shortTermH2';
import { formatH2VariantKey } from '../../core/shortTerm/strategyFormatter';

interface KLineChartProps {
  bars: H2StockBar[];
  code: string;
  name: string;
  entryDate?: string;
  exitDate?: string;
  entryPrice?: number;
  exitPrice?: number;
  pnlYuan?: number;
  netReturn?: number;
  reason?: string;
}

/**
 * 1. 个股 K 线买卖点复盘图（全宽自适应拉满，消除左右留白）
 */
export const H2StockKLineChart: React.FC<KLineChartProps> = ({
  bars,
  code,
  name,
  entryDate,
  exitDate,
  entryPrice,
  exitPrice,
  pnlYuan,
  netReturn,
  reason,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(1100);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  // 动态监听父容器真实宽度，彻底拉伸 K 线图消除左右留白
  useEffect(() => {
    if (!containerRef.current) return;
    const updateWidth = () => {
      if (containerRef.current) {
        const w = containerRef.current.clientWidth;
        if (w > 200) {
          setChartWidth(Math.round(w) - 16);
        }
      }
    };
    updateWidth();
    const ro = new ResizeObserver(() => updateWidth());
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  if (!bars || bars.length === 0) {
    return <div style={{ color: 'var(--text-dim)', padding: 24, textAlign: 'center' }}>暂无对应 K 线数据</div>;
  }

  const chartHeight = 310;
  const padLeft = 48;
  const padRight = 24;
  const padTop = 32;
  const padBottom = 32;
  const plotWidth = Math.max(100, chartWidth - padLeft - padRight);
  const plotHeight = chartHeight - padTop - padBottom;

  let minP = Infinity;
  let maxP = -Infinity;
  for (const b of bars) {
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    if (b.ma20 !== null) {
      if (b.ma20 < minP) minP = b.ma20;
      if (b.ma20 > maxP) maxP = b.ma20;
    }
  }
  const pRange = Math.max(0.01, maxP - minP) * 1.12;
  const pBottom = minP - pRange * 0.06;

  const getY = (val: number) => padTop + plotHeight - ((val - pBottom) / pRange) * plotHeight;
  const stepX = plotWidth / bars.length;
  const candleW = Math.max(3, Math.min(20, stepX * 0.72));

  // 判断 B/S 是否距离较近（<= 6 根 K 线时左右错开文字，避免短持仓标签重叠）
  const idxB = entryDate ? bars.findIndex((b) => b.date === entryDate) : -1;
  const idxS = exitDate ? bars.findIndex((b) => b.date === exitDate) : -1;
  const isBSClose = idxB >= 0 && idxS >= 0 && Math.abs(idxS - idxB) <= 6;

  // 生成 MA20 曲线路径
  let maPath = '';
  bars.forEach((b, idx) => {
    if (b.ma20 !== null) {
      const cx = padLeft + idx * stepX + stepX / 2;
      const cy = getY(b.ma20);
      maPath += maPath ? ` L ${cx.toFixed(1)} ${cy.toFixed(1)}` : `M ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    }
  });

  const activeBar = hoveredIndex !== null ? bars[hoveredIndex] : null;

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        position: 'relative',
        background: 'var(--panel-2)',
        borderRadius: 'var(--radius-sm)',
        padding: '8px 8px 4px',
        border: '1px solid var(--border-soft)',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, padding: '0 8px' }}>
        <div>
          <span style={{ color: 'var(--text)', fontWeight: 600, fontSize: 13, marginRight: 8 }}>{name} (<span className="num">{code}</span>)</span>
          <span style={{ color: 'var(--warn)', fontSize: 11, marginRight: 12 }}>— MA20</span>
          {reason && <span style={{ color: 'var(--text-dim)', fontSize: 11 }}>退出原因: {reason}</span>}
        </div>
        <div>
          {pnlYuan !== undefined && (
            <span className="num" style={{ color: pnlYuan >= 0 ? 'var(--up)' : 'var(--down)', fontWeight: 600, fontSize: 12 }}>
              {pnlYuan >= 0 ? `+${pnlYuan.toFixed(2)}` : pnlYuan.toFixed(2)}元 ({((netReturn || 0) * 100).toFixed(2)}%)
            </span>
          )}
        </div>
      </div>

      <svg
        width="100%"
        height={chartHeight}
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
        preserveAspectRatio="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* 背景参考线与 Y 轴刻度 */}
        {[0, 0.33, 0.66, 1].map((pct, i) => {
          const pVal = pBottom + pRange * pct;
          const y = getY(pVal);
          return (
            <g key={i}>
              <line x1={padLeft} y1={y} x2={chartWidth - padRight} y2={y} stroke="var(--border)" strokeDasharray="2,2" />
              <text x={padLeft - 6} y={y + 3} textAnchor="end" fill="var(--text-faint)" fontSize={9} className="num">{pVal.toFixed(2)}</text>
            </g>
          );
        })}

        {/* X 轴日期刻度（均匀分布 5 组时间标签，消除空旷感） */}
        {[0, 0.25, 0.5, 0.75, 1].map((pct, idx) => {
          const barIdx = Math.min(bars.length - 1, Math.floor((bars.length - 1) * pct));
          const b = bars[barIdx];
          if (!b) return null;
          const cx = padLeft + barIdx * stepX + stepX / 2;
          const anchor = idx === 0 ? 'start' : idx === 4 ? 'end' : 'middle';
          return (
            <text
              key={b.date}
              x={cx}
              y={chartHeight - 10}
              textAnchor={anchor}
              fill="var(--text-faint)"
              fontSize={9}
              className="num"
            >
              {b.date}
            </text>
          );
        })}

        {/* MA20 均线 */}
        {maPath && <path d={maPath} fill="none" stroke="var(--warn)" strokeWidth={1.2} opacity={0.85} />}

        {/* 蜡烛线与买卖点标记 */}
        {bars.map((b, i) => {
          const cx = padLeft + i * stepX + stepX / 2;
          const isUp = b.close >= b.open;
          const color = isUp ? 'var(--up)' : 'var(--down)';
          const yOpen = getY(b.open);
          const yClose = getY(b.close);
          const yTop = Math.min(yOpen, yClose);
          const yHeight = Math.max(1, Math.abs(yClose - yOpen));
          const isB = b.date === entryDate;
          const isS = b.date === exitDate;
          const yLow = getY(b.low);
          const yHigh = getY(b.high);
          // 买点圆标置于 K 线最低价下方，文字置于圆标下方；短持仓时向左偏移防重叠
          const bCircleY = Math.min(chartHeight - 26, yLow + 14);
          const bTextX = isBSClose ? cx - 4 : cx;
          const bAnchor = isBSClose ? 'end' : 'middle';
          // 卖点圆标置于 K 线最高价上方，文字置于圆标上方 11px 处；短持仓时向右偏移
          const sCircleY = Math.max(22, yHigh - 14);
          const sTextX = isBSClose ? cx + 4 : cx;
          const sAnchor = isBSClose ? 'start' : 'middle';

          return (
            <g key={b.date} onMouseEnter={() => setHoveredIndex(i)} onMouseLeave={() => setHoveredIndex(null)} style={{ cursor: 'crosshair' }}>
              {/* 影线 */}
              <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth={1} />
              {/* 实体 */}
              <rect x={cx - candleW / 2} y={yTop} width={candleW} height={yHeight} fill={color} />

              {/* B 买点标签（置于 K 线下方，A股红涨买点） */}
              {isB && (
                <g>
                  <line x1={cx} y1={yLow + 2} x2={cx} y2={bCircleY - 8} stroke="var(--up)" strokeWidth={1} strokeDasharray="1,1" />
                  <circle cx={cx} cy={bCircleY} r={7.5} fill="var(--up)" stroke="#fff" strokeWidth={1} />
                  <text x={cx} y={bCircleY + 3} textAnchor="middle" fill="#fff" fontSize={9} fontWeight="bold">B</text>
                  <text x={bTextX} y={bCircleY + 16} textAnchor={bAnchor} fill="var(--up)" fontSize={9.5} className="num">
                    买:{entryPrice?.toFixed(2) || b.open}
                  </text>
                </g>
              )}

              {/* S 卖点标签（置于 K 线上方，绿跌/蓝退出） */}
              {isS && (
                <g>
                  <line x1={cx} y1={yHigh - 2} x2={cx} y2={sCircleY + 8} stroke="var(--accent)" strokeWidth={1} strokeDasharray="1,1" />
                  <circle cx={cx} cy={sCircleY} r={7.5} fill="var(--accent)" stroke="#fff" strokeWidth={1} />
                  <text x={cx} y={sCircleY + 3} textAnchor="middle" fill="#fff" fontSize={9} fontWeight="bold">S</text>
                  <text x={sTextX} y={sCircleY - 11} textAnchor={sAnchor} fill="var(--accent)" fontSize={9.5} className="num">
                    卖:{exitPrice?.toFixed(2) || b.close}
                  </text>
                </g>
              )}
            </g>
          );
        })}

        {/* 鼠标悬停辅助线与气泡 */}
        {hoveredIndex !== null && activeBar && (
          <g pointerEvents="none">
            <line
              x1={padLeft + hoveredIndex * stepX + stepX / 2}
              y1={padTop}
              x2={padLeft + hoveredIndex * stepX + stepX / 2}
              y2={chartHeight - padBottom}
              stroke="#595959"
              strokeDasharray="2,2"
            />
            <rect
              x={Math.min(chartWidth - 140, Math.max(padLeft, padLeft + hoveredIndex * stepX - 45))}
              y={padTop + 4}
              width={125}
              height={44}
              rx={3}
              fill="rgba(0,0,0,0.85)"
              stroke="#434343"
            />
            <text x={Math.min(chartWidth - 140, Math.max(padLeft, padLeft + hoveredIndex * stepX - 45)) + 6} y={padTop + 18} fill="#fff" fontSize={9} className="num">
              {activeBar.date} 开:{activeBar.open} 收:{activeBar.close}
            </text>
            <text x={Math.min(chartWidth - 140, Math.max(padLeft, padLeft + hoveredIndex * stepX - 45)) + 6} y={padTop + 30} fill="#faad14" fontSize={9} className="num">
              高:{activeBar.high} 低:{activeBar.low} MA20:{activeBar.ma20 || '—'}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
};

interface EquityChartProps {
  selectedCurve: H2EquityPoint[];
  benchmarkCurve: H2EquityPoint[];
  selectedLabel: string;
  benchmarkLabel: string;
  initialCash?: number;
}

/**
 * 2. 组合净值对比曲线图（纯 SVG，全宽自适应拉满）
 */
export const H2EquityComparisonChart: React.FC<EquityChartProps> = ({
  selectedCurve,
  benchmarkCurve,
  selectedLabel,
  benchmarkLabel,
  initialCash = 30000,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(1100);

  useEffect(() => {
    if (!containerRef.current) return;
    const updateWidth = () => {
      if (containerRef.current) {
        const w = containerRef.current.clientWidth;
        if (w > 200) {
          setChartWidth(Math.round(w) - 16);
        }
      }
    };
    updateWidth();
    const ro = new ResizeObserver(() => updateWidth());
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  if (!selectedCurve || selectedCurve.length === 0) {
    return <div style={{ color: 'var(--text-dim)', padding: 24, textAlign: 'center' }}>暂无净值数据</div>;
  }

  const chartHeight = 220;
  const padLeft = 52;
  const padRight = 24;
  const padTop = 24;
  const padBottom = 25;
  const plotWidth = Math.max(100, chartWidth - padLeft - padRight);
  const plotHeight = chartHeight - padTop - padBottom;

  let minNav = initialCash * 0.9;
  let maxNav = initialCash * 1.1;

  for (const pt of selectedCurve) {
    if (pt.nav < minNav) minNav = pt.nav;
    if (pt.nav > maxNav) maxNav = pt.nav;
  }
  for (const pt of benchmarkCurve) {
    if (pt.nav < minNav) minNav = pt.nav;
    if (pt.nav > maxNav) maxNav = pt.nav;
  }
  const navRange = Math.max(100, maxNav - minNav) * 1.1;
  const navBottom = minNav - navRange * 0.05;

  const getY = (val: number) => padTop + plotHeight - ((val - navBottom) / navRange) * plotHeight;
  const n = selectedCurve.length;
  const stepX = plotWidth / (n - 1 || 1);

  const makePath = (curve: H2EquityPoint[]) => {
    let p = '';
    curve.forEach((pt, idx) => {
      const cx = padLeft + idx * stepX;
      const cy = getY(pt.nav);
      p += p ? ` L ${cx.toFixed(1)} ${cy.toFixed(1)}` : `M ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    });
    return p;
  };

  const selPath = makePath(selectedCurve);
  const benchPath = makePath(benchmarkCurve);

  // 定位 2023-01-01 样本外分割线位置
  let holdoutIdx = selectedCurve.findIndex((p) => p.date >= '2023-01-01');
  const holdoutX = holdoutIdx > 0 ? padLeft + holdoutIdx * stepX : null;

  return (
    <div
      ref={containerRef}
      style={{
        width: '100%',
        position: 'relative',
        background: 'var(--panel-2)',
        borderRadius: 'var(--radius-sm)',
        padding: '8px 8px 4px',
        border: '1px solid var(--border-soft)',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, padding: '0 8px' }}>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
          <span style={{ color: 'var(--accent)', fontSize: 12, fontWeight: 600 }}>● {formatH2VariantKey(selectedLabel)}</span>
          {benchmarkLabel && <span style={{ color: 'var(--text-dim)', fontSize: 12 }}>— — {formatH2VariantKey(benchmarkLabel)} (基准追强)</span>}
        </div>
        <span className="num" style={{ color: 'var(--text-dim)', fontSize: 11 }}>本金: {initialCash.toLocaleString()} 元</span>
      </div>

      <svg
        width="100%"
        height={chartHeight}
        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
        preserveAspectRatio="none"
        style={{ display: 'block', overflow: 'visible' }}
      >
        {/* 背景刻度 */}
        {[0, 0.5, 1].map((pct, i) => {
          const val = navBottom + navRange * pct;
          const y = getY(val);
          return (
            <g key={i}>
              <line x1={padLeft} y1={y} x2={chartWidth - padRight} y2={y} stroke="var(--border)" strokeDasharray="2,2" />
              <text x={padLeft - 6} y={y + 3} textAnchor="end" fill="var(--text-faint)" fontSize={9} className="num">{Math.round(val).toLocaleString()}</text>
            </g>
          );
        })}

        {/* 2023-01-01 样本外 Holdout 分割竖线 */}
        {holdoutX && (
          <g>
            <line x1={holdoutX} y1={padTop} x2={holdoutX} y2={chartHeight - padBottom} stroke="#722ed1" strokeDasharray="3,3" strokeWidth={1} />
            <text x={holdoutX + 4} y={padTop + 10} fill="#b37feb" fontSize={9}>样本外 (2023~)</text>
          </g>
        )}

        {/* 基准曲线 */}
        {benchPath && <path d={benchPath} fill="none" stroke="var(--text-faint)" strokeWidth={1.2} strokeDasharray="4,2" />}

        {/* 所选策略曲线 */}
        {selPath && <path d={selPath} fill="none" stroke="var(--accent)" strokeWidth={2} />}

        {/* 起止日期 */}
        <text x={padLeft} y={chartHeight - 8} fill="var(--text-faint)" fontSize={9} className="num">{selectedCurve[0]?.date}</text>
        <text x={chartWidth - padRight} y={chartHeight - 8} textAnchor="end" fill="var(--text-faint)" fontSize={9} className="num">{selectedCurve[n - 1]?.date}</text>
      </svg>
    </div>
  );
};
