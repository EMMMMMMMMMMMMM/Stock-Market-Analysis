/**
 * 顶部预警状态条（V4.2 P2）：登顶概率 ≥ 中（25 分）时显示在 K 线图上方，
 * 概率/等级/建议一行速览，点击可跳到下方评分面板（锚点滚动）
 */
import type { TopSignal } from '../core/top_scoring';

/** 等级配色：低绿（安全）/ 中黄 / 高橙 / 极高红 */
const GRADE_COLOR: Record<TopSignal['grade'], string> = {
  '低': '#22c55e',
  '中': '#f5c518',
  '高': '#ff8a4c',
  '极高': '#f6465d',
};

export default function TopWarningBadge({ signal }: { signal: TopSignal }) {
  if (signal.probability < 25 || signal.factors.length === 0) return null;
  const color = GRADE_COLOR[signal.grade];
  return (
    <a
      className="tw-badge"
      href="#top-warning"
      style={{ borderColor: color, color }}
      title={`登顶概率 ${signal.probability}/100 · ${signal.factors.map((f) => `${f.name}${f.score}`).join(' / ')}`}
    >
      <span className="tw-badge-dot" style={{ background: color }} />
      顶部预警 · 登顶概率 <b className="num">{signal.probability}</b>（{signal.grade}）
      <span className="tw-badge-sug">{signal.suggestion}</span>
    </a>
  );
}
