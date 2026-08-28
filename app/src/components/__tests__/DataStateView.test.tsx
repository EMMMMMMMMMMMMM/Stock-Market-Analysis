// @vitest-environment happy-dom
/**
 * DataStateView 三态占位组件单元测试：
 * 覆盖加载中骨架屏（图表/列表两种形态）、拉取失败面板（重试回调）、
 * 空数据提示与缺省值，以及 height 占位防布局跳动。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import DataStateView from '../DataStateView';

// 未开 globals: true，Testing Library 的自动清理不会注册，需手动挂到 afterEach
afterEach(() => cleanup());

describe('DataStateView · 加载中骨架屏', () => {
  test('图表形态：主图 48 根脉冲蜡烛 + 底部 48 根量柱，带行情加载中标签', () => {
    const { container } = render(
      <DataStateView state="loading" kind="chart" height={420} onRetry={() => {}} />,
    );

    const skeleton = container.querySelector<HTMLElement>('.chart-skeleton');
    expect(skeleton).not.toBeNull();
    expect(skeleton!.getAttribute('aria-label')).toBe('行情加载中');

    const main = skeleton!.querySelector('.chart-skeleton-main');
    const vol = skeleton!.querySelector('.chart-skeleton-vol');
    expect(main!.querySelectorAll('i')).toHaveLength(48);
    expect(vol!.querySelectorAll('i')).toHaveLength(48);
  });

  test('图表形态：height 透传到骨架屏容器，避免加载→渲染布局跳动', () => {
    const { container } = render(
      <DataStateView state="loading" kind="chart" height={420} onRetry={() => {}} />,
    );
    expect(container.querySelector<HTMLElement>('.chart-skeleton')!.style.height).toBe('420px');
  });

  test('蜡烛高度按确定性序列错开，不是一排等高直线', () => {
    const { container } = render(
      <DataStateView state="loading" kind="chart" onRetry={() => {}} />,
    );
    const heights = [...container.querySelectorAll<HTMLElement>('.chart-skeleton-main i')]
      .map((el) => el.style.height);
    // 48 根蜡烛由 (i*37+13)%70 派生，形态种类应远多于 1 种
    expect(new Set(heights).size).toBeGreaterThan(10);
  });

  test('列表形态（缺省 kind）：6 条行骨架，带数据加载中标签，不渲染图表骨架', () => {
    const { container } = render(<DataStateView state="loading" onRetry={() => {}} />);

    const list = container.querySelector<HTMLElement>('.list-skeleton');
    expect(list).not.toBeNull();
    expect(list!.getAttribute('aria-label')).toBe('数据加载中');
    expect(list!.querySelectorAll('.list-skeleton-row')).toHaveLength(6);
    expect(container.querySelector('.chart-skeleton')).toBeNull();
  });

  test('列表形态：行宽按 92/77/62% 循环错开，视觉上有长有短', () => {
    const { container } = render(<DataStateView state="loading" onRetry={() => {}} />);
    const widths = [...container.querySelectorAll<HTMLElement>('.list-skeleton-row')]
      .map((el) => el.style.width);
    expect(widths.slice(0, 3)).toEqual(['92%', '77%', '62%']);
    expect(new Set(widths).size).toBe(3);
  });
});

describe('DataStateView · 拉取失败面板', () => {
  test('展示失败标题、原因说明与重新拉取按钮', () => {
    const { container } = render(<DataStateView state="fail" onRetry={() => {}} />);

    expect(screen.getByText('行情拉取失败')).toBeInTheDocument();
    expect(screen.getByText('网络异常或数据源暂不可用，可稍后重试')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新拉取' })).toBeInTheDocument();
    // 失败态不残留骨架屏
    expect(container.querySelector('.chart-skeleton')).toBeNull();
    expect(container.querySelector('.list-skeleton')).toBeNull();
  });

  test('点击重新拉取触发一次 onRetry 回调', () => {
    const onRetry = vi.fn();
    render(<DataStateView state="fail" onRetry={onRetry} />);

    fireEvent.click(screen.getByRole('button', { name: '重新拉取' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('height 透传到失败面板容器（与图表区同高占位）', () => {
    const { container } = render(<DataStateView state="fail" height={420} onRetry={() => {}} />);
    expect(container.querySelector<HTMLElement>('.data-fail')!.style.height).toBe('420px');
  });
});

describe('DataStateView · 空数据面板', () => {
  test('缺省文案为「暂无数据」，不渲染重试按钮', () => {
    const onRetry = vi.fn();
    const { container } = render(<DataStateView state="empty" onRetry={onRetry} />);

    expect(screen.getByText('暂无数据')).toBeInTheDocument();
    expect(container.querySelector('button')).toBeNull();
  });

  test('自定义空数据文案透传展示', () => {
    render(<DataStateView state="empty" onRetry={() => {}} emptyText="今日暂无分时成交" />);
    expect(screen.getByText('今日暂无分时成交')).toBeInTheDocument();
  });

  test('empty 态复用失败面板布局但不含失败副标题', () => {
    render(<DataStateView state="empty" onRetry={() => {}} />);
    const panel = screen.getByText('暂无数据').closest('.data-fail') as HTMLElement;
    expect(within(panel).queryByText('网络异常或数据源暂不可用，可稍后重试')).toBeNull();
  });
});
