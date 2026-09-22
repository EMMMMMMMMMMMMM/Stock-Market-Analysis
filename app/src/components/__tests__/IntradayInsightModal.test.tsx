// @vitest-environment happy-dom
/**
 * IntradayInsightModal 组件单元测试：
 * 覆盖弹窗开启关闭、分时数据加载骨架屏、
 * 成功态展示摘要与来源粒度标签、详情展开切换、
 * 失败态提示与重试触发。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import IntradayInsightModal from '../IntradayInsightModal';
import * as marketApi from '../../api/market';

// mock IntradayChartSVG 避免渲染庞大的手绘 SVG 节点
vi.mock('../IntradayChartSVG', () => ({
  default: ({ code }: { code: string }) => <div data-testid="mock-intraday-chart">分时图-{code}</div>,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mockSuccessResponse: marketApi.MinutesStreamResponse = {
  ok: true,
  code: '600519',
  date: '2026-09-18',
  source: 'eastmoney',
  granularity: '5m',
  cacheHit: true,
  retryable: false,
  prevClose: 1800.0,
  items: [
    { time: '09:30', price: 1810, avg: 1810, volume: 500, prevClose: 1800 },
    { time: '10:00', price: 1830, avg: 1820, volume: 1500, prevClose: 1800 },
    { time: '11:30', price: 1825, avg: 1822, volume: 800, prevClose: 1800 },
    { time: '15:00', price: 1840, avg: 1828, volume: 1200, prevClose: 1800 },
  ],
};

describe('IntradayInsightModal · 弹窗可见性与骨架屏', () => {
  test('date 为 null 时不渲染 Modal 内容', () => {
    render(<IntradayInsightModal code="600519" date={null} onClose={() => {}} />);
    expect(screen.queryByText(/分时总结/)).toBeNull();
  });

  test('请求进行中展示骨架屏', async () => {
    vi.spyOn(marketApi, 'fetchMinutesStream').mockImplementation(() => new Promise(() => {}));
    render(
      <IntradayInsightModal code="600519" date="2026-09-18" onClose={() => {}} />
    );

    expect(screen.getByText('2026-09-18 分时总结')).toBeInTheDocument();
    expect(document.querySelector('.ant-skeleton')).not.toBeNull();
  });
});

describe('IntradayInsightModal · 成功态展示', () => {
  test('渲染来源、粒度、缓存命中标签与摘要文本', async () => {
    vi.spyOn(marketApi, 'fetchMinutesStream').mockResolvedValue(mockSuccessResponse);

    render(<IntradayInsightModal code="600519" date="2026-09-18" onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText('eastmoney')).toBeInTheDocument();
    });

    expect(screen.getByText('5m')).toBeInTheDocument();
    expect(screen.getByText('缓存：命中')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看摘要' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '展开详情' })).toBeInTheDocument();

    // 精确断言 computeIntradayMetrics 运算输出的结构化指标文本
    expect(screen.getByText(/开盘至最高点 1\.66%/)).toBeInTheDocument();
    expect(screen.getByText(/15:00 最高 1840\.00（2\.22%）/)).toBeInTheDocument();
    expect(screen.getByText(/09:30 最低 1810\.00（0\.56%）/)).toBeInTheDocument();
    expect(screen.getByText(/10:00 量能峰值 1500 手/)).toBeInTheDocument();
    expect(screen.getByText(/收盘位于均价线上方/)).toBeInTheDocument();
  });

  test('点击展开详情切换展示手绘分时图，按钮变为收起详情', async () => {
    vi.spyOn(marketApi, 'fetchMinutesStream').mockResolvedValue(mockSuccessResponse);

    render(<IntradayInsightModal code="600519" date="2026-09-18" onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '展开详情' })).toBeInTheDocument();
    });

    expect(screen.queryByTestId('mock-intraday-chart')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '展开详情' }));
    expect(screen.getByTestId('mock-intraday-chart')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收起详情' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '收起详情' }));
    expect(screen.queryByTestId('mock-intraday-chart')).toBeNull();
  });
});

describe('IntradayInsightModal · 失败态与重试', () => {
  test('接口报错展示 Alert 错误信息与重试按钮，点击重试重新发起请求', async () => {
    const fetchSpy = vi.spyOn(marketApi, 'fetchMinutesStream')
      .mockRejectedValueOnce(new Error('历史分时窗口已过期'))
      .mockResolvedValueOnce(mockSuccessResponse);

    render(<IntradayInsightModal code="600519" date="2026-09-18" onClose={() => {}} />);

    await waitFor(() => {
      expect(screen.getByText(/历史分时窗口已过期/)).toBeInTheDocument();
    });

    const retryBtn = screen.getByRole('button', { name: /重\s*试/ });
    expect(retryBtn).toBeInTheDocument();

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByText('eastmoney')).toBeInTheDocument();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
