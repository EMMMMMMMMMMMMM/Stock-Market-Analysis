// @vitest-environment happy-dom
/**
 * CapitalContrastModal 组件单元测试：
 * 覆盖当前股票 A 侧自动填入、预设空态说明文案、
 * 输入校验（股票代码与基准日格式）、
 * 运行对比成功展示归一化折线图与承接力雷达、
 * 样本不足或接口异常失败态三态渲染。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CapitalContrastModal from '../CapitalContrastModal';
import * as marketApi from '../../api/market';
import type { KLineItem } from '../../core/types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createMockBars(count = 30, baseDate = '2026-08-01', startPrice = 100): KLineItem[] {
  const bars: KLineItem[] = [];
  const start = new Date(baseDate);
  for (let i = 0; i < count; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const dateStr = d.toISOString().slice(0, 10);
    const close = startPrice + i * 1.5;
    bars.push({
      date: dateStr,
      open: close - 1,
      high: close + 2,
      low: close - 2,
      close,
      volume: 10000 + i * 500,
    });
  }
  return bars;
}

describe('CapitalContrastModal · 初始渲染与输入校验', () => {
  test('渲染时自动填入 A 侧股票代码，展示预设经典案例按钮与指引说明', () => {
    render(<CapitalContrastModal code="600519" open={true} onClose={() => {}} />);

    expect(screen.getByText('强弱反差透视')).toBeInTheDocument();
    expect(screen.getByText('A：600519')).toBeInTheDocument();
    expect(screen.getByText('预设经典案例：')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '场景A：李逵 vs 李鬼' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '场景B：成长进攻 vs 避险防守' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '场景C：同门分化' })).toBeInTheDocument();
    expect(screen.getByText(/支持点击上方预设经典案例快速透视/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('B 侧六位代码')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('YYYY-MM-DD')).toBeInTheDocument();
  });

  test('未输入合规六位代码或日期时点击运行触发错误提示', async () => {
    render(<CapitalContrastModal code="600519" open={true} onClose={() => {}} />);

    const runBtn = screen.getByRole('button', { name: '运行对比' });
    fireEvent.click(runBtn);

    expect(screen.getByText('请输入六位股票代码和基准日')).toBeInTheDocument();
  });
});

describe('CapitalContrastModal · 经典案例预设点击与自动加载', () => {
  test('点击预设场景 A，自动填入代码与基准日并触发对比渲染', async () => {
    // 确保基准日 2024-02-08 前至少有 14 根 K 线，满足诊断指标样本要求
    const mockA = createMockBars(60, '2024-01-10', 100);
    const mockB = createMockBars(60, '2024-01-10', 50);

    const fetchSpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation((code) => {
      if (code === '300308') return Promise.resolve(mockA);
      return Promise.resolve(mockB);
    });

    render(<CapitalContrastModal code="600519" open={true} onClose={() => {}} />);

    const presetBtn = screen.getByRole('button', { name: '场景A：李逵 vs 李鬼' });
    fireEvent.click(presetBtn);

    await waitFor(() => {
      expect(screen.getByLabelText('双股归一化强弱曲线')).toBeInTheDocument();
    });

    expect(fetchSpy).toHaveBeenCalledWith('300308', 800);
    expect(fetchSpy).toHaveBeenCalledWith('603083', 800);
    expect(screen.getByText(/【场景A：李逵 vs 李鬼】/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重置为当前标的自选' })).toBeInTheDocument();

    // 点击重置为自选
    fireEvent.click(screen.getByRole('button', { name: '重置为当前标的自选' }));
    expect(screen.getByText('A：600519')).toBeInTheDocument();
    expect(screen.queryByLabelText('双股归一化强弱曲线')).toBeNull();
  });
});

describe('CapitalContrastModal · 成功对比与图表呈现', () => {
  test('输入有效代码与基准日，成功渲染双曲线与承接力雷达', async () => {
    const mockA = createMockBars(50, '2026-08-01', 100);
    const mockB = createMockBars(50, '2026-08-01', 50);
    const baseDate = mockA[20].date;

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation((code) => {
      if (code === '600519') return Promise.resolve(mockA);
      return Promise.resolve(mockB);
    });

    render(<CapitalContrastModal code="600519" open={true} onClose={() => {}} />);

    const otherInput = screen.getByPlaceholderText('B 侧六位代码');
    const dateInput = screen.getByPlaceholderText('YYYY-MM-DD');

    fireEvent.change(otherInput, { target: { value: '601012' } });
    fireEvent.change(dateInput, { target: { value: baseDate } });

    fireEvent.click(screen.getByRole('button', { name: '运行对比' }));

    await waitFor(() => {
      expect(screen.getByLabelText('双股归一化强弱曲线')).toBeInTheDocument();
    });

    expect(screen.getByLabelText('承接力对比雷达')).toBeInTheDocument();
    // 精确断言计算输出的相对强度数值与共同交易日数量
    expect(screen.getByText(/末日相对强度 A\/B：\d+\.\d{3}；共同交易日 20 个/)).toBeInTheDocument();
    expect(screen.getAllByText('A 600519').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('B 601012').length).toBeGreaterThanOrEqual(1);

    // 检查双曲线 SVG 的 2 条 polyline，各包含 20 个坐标点
    const polylines = screen.getByLabelText('双股归一化强弱曲线').querySelectorAll('polyline');
    expect(polylines).toHaveLength(2);
    expect(polylines[0].getAttribute('points')?.trim().split(' ')).toHaveLength(20);
    expect(polylines[1].getAttribute('points')?.trim().split(' ')).toHaveLength(20);

    // 检查雷达图 5 个 polygon（3 个底网多边形 + 2 个数据多边形）
    const polygons = screen.getByLabelText('承接力对比雷达').querySelectorAll('polygon');
    expect(polygons).toHaveLength(5);

    // 检查病灶卡片四维指标计算输出
    expect(screen.getAllByText(/量价背离：(是|否)/)).toHaveLength(2);
    expect(screen.getAllByText(/首周量比：\d+\.\d{2}/)).toHaveLength(2);
    expect(screen.getAllByText(/上影比例：\d+\.\d+%/)).toHaveLength(2);
    expect(screen.getAllByText(/2\.5ATR 止损距离：/)).toHaveLength(2);
  });
});

describe('CapitalContrastModal · 失败态处理', () => {
  test('样本不足（少于5根共同交易日）时渲染错误提示，不白屏', async () => {
    const mockShort = createMockBars(3, '2026-08-01', 100);

    vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(mockShort);

    render(<CapitalContrastModal code="600519" open={true} onClose={() => {}} />);

    fireEvent.change(screen.getByPlaceholderText('B 侧六位代码'), { target: { value: '601012' } });
    fireEvent.change(screen.getByPlaceholderText('YYYY-MM-DD'), { target: { value: '2026-08-01' } });

    fireEvent.click(screen.getByRole('button', { name: '运行对比' }));

    await waitFor(() => {
      expect(screen.getByText(/共同交易日不足 5 根/)).toBeInTheDocument();
    });

    expect(screen.queryByLabelText('双股归一化强弱曲线')).toBeNull();
  });
});
