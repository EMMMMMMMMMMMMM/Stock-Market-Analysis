interface Props { onRetry: () => void; pending: boolean; }

/** 列表与详情共用重试入口，按钮事件不能冒泡触发行跳转。 */
export default function ResonanceRetryButton({ onRetry, pending }: Props) {
  return <button className="ghost-btn" disabled={pending} title="重新拉取共振数据"
    onClick={(event) => { event.stopPropagation(); onRetry(); }}>
    {pending ? '重试中…' : '重试'}
  </button>;
}
