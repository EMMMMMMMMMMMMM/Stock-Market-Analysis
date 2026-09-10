import { Button } from 'antd';

/**
 * 数据板块三态占位（真实数据未就绪时不再用模拟数据顶替）：
 * loading → 骨架屏（图表板块仿 K 线蜡烛+量柱，列表板块行骨架）；
 * fail → 拉取失败面板（含「重新拉取」按钮）；empty → 无数据提示
 */
export default function DataStateView({ state, kind = 'list', height, onRetry, emptyText = '暂无数据', failTitle = '行情拉取失败' }: {
  state: 'loading' | 'fail' | 'empty';
  kind?: 'chart' | 'list';
  height?: number;
  onRetry: () => void;
  emptyText?: string;
  failTitle?: string;
}) {
  if (state === 'loading') {
    if (kind === 'chart') {
      const bars = Array.from({ length: 48 }, (_, i) => i);
      return (
        <div className="chart-skeleton" style={height ? { height } : undefined} aria-label="行情加载中">
          <div className="chart-skeleton-main">
            {bars.map((i) => (
              <i key={i} style={{ height: `${22 + ((i * 37 + 13) % 70)}%`, animationDelay: `${(i % 12) * 0.07}s` }} />
            ))}
          </div>
          <div className="chart-skeleton-vol">
            {bars.map((i) => (
              <i key={i} style={{ height: `${16 + ((i * 53 + 7) % 64)}%`, animationDelay: `${(i % 12) * 0.07 + 0.12}s` }} />
            ))}
          </div>
        </div>
      );
    }
    return (
      <div className="list-skeleton" aria-label="数据加载中">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="list-skeleton-row" style={{ width: `${92 - (i % 3) * 15}%`, animationDelay: `${i * 0.09}s` }} />
        ))}
      </div>
    );
  }
  if (state === 'empty') {
    return (
      <div className="data-fail" style={height ? { height } : undefined}>
        <div className="data-fail-title">{emptyText}</div>
      </div>
    );
  }
  return (
    <div className="data-fail" style={height ? { height } : undefined}>
      <div className="data-fail-title">{failTitle}</div>
      <div className="data-fail-sub">网络异常或数据源暂不可用，可稍后重试</div>
      <Button size="small" onClick={onRetry}>重新拉取</Button>
    </div>
  );
}
