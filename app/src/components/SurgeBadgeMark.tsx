/**
 * 盘中量价异动徽章（SVG 小组件，K 线图与分时图复用）
 * 视觉三方区分铁律：交易标记（蓝买/橙卖圈徽章）、信号三角（红/绿）、异动 = 黄系闪电
 */
interface Props {
  cx: number;        // 徽章中心 x
  cy: number;        // 徽章中心 y
  r?: number;        // 半径（默认 7）
  tip: string;       // 悬浮摘要（<title> 原生 tooltip）
}

/** 黄系圆徽 + 闪电（垂直长轴 0.72r、水平 0.55r 的六点折线闪电形） */
export default function SurgeBadgeMark({ cx, cy, r = 7, tip }: Props) {
  const bolt = [
    `M${(cx + r * 0.18).toFixed(1)},${(cy - r * 0.72).toFixed(1)}`,
    `L${(cx - r * 0.55).toFixed(1)},${(cy + r * 0.07).toFixed(1)}`,
    `L${(cx - r * 0.04).toFixed(1)},${(cy + r * 0.07).toFixed(1)}`,
    `L${(cx - r * 0.18).toFixed(1)},${(cy + r * 0.72).toFixed(1)}`,
    `L${(cx + r * 0.55).toFixed(1)},${(cy - r * 0.07).toFixed(1)}`,
    `L${(cx + r * 0.04).toFixed(1)},${(cy - r * 0.07).toFixed(1)}`,
    'Z',
  ].join(' ');
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill="#8a6d00" fillOpacity={0.25} stroke="#ffd21e" strokeWidth={1.5}>
        <title>{tip}</title>
      </circle>
      <path d={bolt} fill="#ffd21e" />
    </g>
  );
}
