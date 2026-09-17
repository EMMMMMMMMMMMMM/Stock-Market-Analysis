// @vitest-environment happy-dom
/**
 * ChipLooseningPanel 组件单元测试：
 * 覆盖三态渲染、各周期页签来源标注（分时/周/月/年标注来自日K，日K不重复标注）、
 * 因子条在结构正常且有得分时的展示、折叠与展开交互。
 */
import { afterEach, describe, expect, test } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ChipLooseningPanel from '../ChipLooseningPanel';
import type { ChipLooseningSignal } from '../../core/chipLoosening';

afterEach(() => cleanup());

const mockSignalBase: ChipLooseningSignal = {
  asOf: '2026-09-16',
  timeframe: 'daily',
  proxy: true,
  score: 20,
  rawState: 'none',
  state: 'none',
  highZone: false,
  confirmed: false,
  confirmationHeld: false,
  pendingRelease: false,
  historyTruncated: false,
  factors: [
    { key: 'A', name: '高位交换加速', score: 0, maxScore: 25, values: {}, detail: '量比未达标' },
    { key: 'B', name: '价格效率下降', score: 0, maxScore: 25, values: {}, detail: '未满足放量前提' },
    { key: 'C', name: '弱收盘与上影', score: 0, maxScore: 20, values: {}, detail: '收盘正常' },
    { key: 'D', name: '成本重心上移', score: 20, maxScore: 20, values: {}, detail: '重心上移且高位集中' },
    { key: 'E', name: '转弱确认', score: 0, maxScore: 10, values: {}, detail: '未破位' },
  ],
  costBand: { low: 11.73, high: 11.91, center: 11.82 },
  dataQuality: { quality: 'ok', sampleBars: 320, priceMode: 'TR', volumeValid: true },
};

describe('ChipLooseningPanel · 三态与异常提示', () => {
  test('不支持标的：显示 stateText', () => {
    render(<ChipLooseningPanel signal={null} stateText="不适用于指数 / ETF / 债券，只看个股" period="day" />);
    expect(screen.getByText('高位量价结构拆解')).toBeInTheDocument();
    expect(screen.getByText('不适用于指数 / ETF / 债券，只看个股')).toBeInTheDocument();
  });

  test('日K不足：显示根数提示', () => {
    render(<ChipLooseningPanel signal={null} stateText="日K 不够（需 ≥120 根，当前 80 根）" period="day" />);
    expect(screen.getByText('日K 不够（需 ≥120 根，当前 80 根）')).toBeInTheDocument();
  });
});

describe('ChipLooseningPanel · 周期页签标注', () => {
  test('分时页签（intraday）：标注“（来自日K）”', () => {
    render(<ChipLooseningPanel signal={mockSignalBase} period="intraday" />);
    expect(screen.getByText(/截至 2026-09-16（来自日K）/)).toBeInTheDocument();
  });

  test('周K页签（week）：标注“（来自日K）”', () => {
    render(<ChipLooseningPanel signal={mockSignalBase} period="week" />);
    expect(screen.getByText(/截至 2026-09-16（来自日K）/)).toBeInTheDocument();
  });

  test('日K页签（day）：不重复标注“（来自日K）”', () => {
    render(<ChipLooseningPanel signal={mockSignalBase} period="day" />);
    expect(screen.getByText('截至 2026-09-16')).toBeInTheDocument();
  });
});

describe('ChipLooseningPanel · 因子条与解释展开', () => {
  test('结构正常（none）但有因子得分时：正常展示因子得分条', () => {
    render(<ChipLooseningPanel signal={mockSignalBase} period="day" />);
    expect(screen.getByText('结构正常')).toBeInTheDocument();
    expect(screen.getByText('20')).toBeInTheDocument();
    // D 因子得 20 分应显示
    expect(screen.getByText('成本重心上移')).toBeInTheDocument();
    expect(screen.getByText('20/20')).toBeInTheDocument();
    // A 因子得 0 分不应单独渲染得分条
    expect(screen.queryByText('高位交换加速')).not.toBeInTheDocument();
  });

  test('全 0 分时：不渲染因子条容器', () => {
    const zeroSignal: ChipLooseningSignal = {
      ...mockSignalBase,
      score: 0,
      factors: mockSignalBase.factors.map((f) => ({ ...f, score: 0 })),
    };
    const { container } = render(<ChipLooseningPanel signal={zeroSignal} period="day" />);
    expect(container.querySelector('.cl-factors')).toBeNull();
  });

  test('折叠与展开交互正常', () => {
    render(<ChipLooseningPanel signal={mockSignalBase} period="day" />);
    const foldBtn = screen.getByText('收起');
    fireEvent.click(foldBtn);
    expect(screen.getByText('展开')).toBeInTheDocument();
    // 收起后应展示一行摘要
    expect(screen.getByText('20分')).toBeInTheDocument();

    fireEvent.click(screen.getByText('展开'));
    expect(screen.getByText('收起')).toBeInTheDocument();
  });
});
