import { UP_COLOR, DOWN_COLOR } from '../core/colors';
import type { IntradayItem } from '../core/types';

/**
 * 行内迷你分时走势（同花顺自选列表样式）：纯现价折线，不带均价线/B/S 信号/昨收基线；
 * 线色按末点相对昨收取红涨绿跌（全站统一语义色），供 /stock 列表每行展示当日形态
 */
export default function Sparkline({ data, width = 96, height = 30 }: { data: IntradayItem[]; width?: number; height?: number }) {
  const prices = data.map((d) => d.price);
  const last = prices[prices.length - 1];
  // 单点/空数据：走势尚未成形，画一条居中灰点线占位（形态与加载态区分）
  if (prices.length === 0 || last == null || !isFinite(last)) {
    return (
      <svg width={width} height={height} className="spark-svg">
        <line x1={1} y1={height / 2} x2={width - 1} y2={height / 2} stroke="var(--border)" strokeWidth={1} />
      </svg>
    );
  }
  const prevClose = data[0].prevClose;
  const color = last >= prevClose ? UP_COLOR : DOWN_COLOR;
  // 纵向按当日价格区间定标，留 12% 上下余量防贴边；全平（一字/极小波动）画居中横线
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  if (hi - lo < hi * 0.0005) {
    const mid = (hi + lo) / 2;
    lo = mid * 0.9995;
    hi = mid * 1.0005;
  } else {
    const pad = (hi - lo) * 0.12;
    lo -= pad;
    hi += pad;
  }
  const n = prices.length;
  const pts = prices
    .map((p, i) => {
      const x = 1 + (i / Math.max(1, n - 1)) * (width - 2);
      const y = height - 2 - ((p - lo) / (hi - lo)) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={width} height={height} className="spark-svg" aria-label="当日分时走势">
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.2} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
