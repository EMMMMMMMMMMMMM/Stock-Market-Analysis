// @vitest-environment happy-dom
/**
 * ChartLayerControls 组件与图层存储单测：
 * 覆盖默认图层偏好、周期分支条件渲染（分时洞察与压力形态）、
 * 本地持久化与异常回退、勾选回调以及恢复默认。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import ChartLayerControls, {
  defaultLayers,
  loadChartLayers,
  saveChartLayers,
  type ChartLayers,
} from '../ChartLayerControls';

afterEach(() => cleanup());

describe('ChartLayerControls · loadChartLayers & saveChartLayers 本地持久化', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('未持久化时返回默认图层配置（B/S 标记默认关闭）', () => {
    const layers = loadChartLayers('intraday');
    expect(layers).toEqual(defaultLayers);
    expect(layers.signals).toBe(false);
    expect(layers.insight).toBe(false);
  });

  test('保存特定周期偏好后能正确读取', () => {
    const custom: ChartLayers = {
      ...defaultLayers,
      insight: true,
      signals: true,
    };
    saveChartLayers('intraday', custom);

    const loaded = loadChartLayers('intraday');
    expect(loaded.insight).toBe(true);
    expect(loaded.signals).toBe(true);

    // 其他周期不受影响，保持默认
    const daily = loadChartLayers('day');
    expect(daily.insight).toBe(false);
    expect(daily.signals).toBe(false);
  });

  test('localStorage 数据损坏时安全回退到默认图层', () => {
    localStorage.setItem('stock-chart-layer-settings-v2', 'invalid-json{{{');
    const loaded = loadChartLayers('day');
    expect(loaded).toEqual(defaultLayers);
  });

  test('旧 v1 偏好迁移时丢弃播放字段、保留其他偏好并将 B/S 标记重置为默认关闭', () => {
    localStorage.setItem('stock-chart-layer-settings-v1', JSON.stringify({ intraday: { playback: true, insight: true, signals: true } }));
    const loaded = loadChartLayers('intraday');
    expect(loaded).toEqual({ ...defaultLayers, insight: true, signals: false });
    saveChartLayers('intraday', loaded);
    expect(JSON.parse(localStorage.getItem('stock-chart-layer-settings-v2')!).intraday).not.toHaveProperty('playback');
    expect(JSON.parse(localStorage.getItem('stock-chart-layer-settings-v2')!).intraday.signals).toBe(false);
  });
});

describe('ChartLayerControls · 组件交互与条件渲染', () => {
  test('渲染触发按钮并能展开筛选器 Popover', () => {
    render(
      <ChartLayerControls
        period="intraday"
        value={defaultLayers}
        onChange={() => {}}
      />
    );

    const triggerBtn = screen.getByRole('button', { name: '图表标注筛选' });
    expect(triggerBtn).toBeInTheDocument();

    // 点击展开 Popover
    fireEvent.click(triggerBtn);
    expect(screen.getByText('图表标注筛选器')).toBeInTheDocument();
    expect(screen.getByText('B/S 标记')).toBeInTheDocument();
  });

  test('分时周期（intraday）：展示结构洞察，播放动作已移出筛选器', () => {
    render(
      <ChartLayerControls
        period="intraday"
        value={defaultLayers}
        onChange={() => {}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '图表标注筛选' }));

    expect(screen.getByText('最高/最低、量峰与均价线')).toBeInTheDocument();
    expect(screen.queryByText('收盘后分时动效播放')).toBeNull();
    expect(screen.queryByText('收盘后分时播放动效')).toBeNull();
    expect(screen.queryByText('压力线')).toBeNull();
    expect(screen.queryByText('形态骨架')).toBeNull();
  });

  test('日K周期（day）：展示压力线与形态骨架，不展示分时动效', () => {
    render(
      <ChartLayerControls
        period="day"
        value={defaultLayers}
        onChange={() => {}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '图表标注筛选' }));

    expect(screen.getByText('压力线')).toBeInTheDocument();
    expect(screen.getByText('形态骨架')).toBeInTheDocument();
    expect(screen.queryByText('最高/最低、量峰与均价线')).toBeNull();
    expect(screen.queryByText('收盘后分时动效播放')).toBeNull();
  });

  test('点击复选框触发 onChange 回调', () => {
    const onChange = vi.fn();
    render(
      <ChartLayerControls
        period="intraday"
        value={defaultLayers}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '图表标注筛选' }));

    const insightCheckbox = screen.getByLabelText('最高/最低、量峰与均价线');
    fireEvent.click(insightCheckbox);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      ...defaultLayers,
      insight: true,
    });
  });

  test('点击恢复默认触发 onChange 并传入 defaultLayers', () => {
    const onChange = vi.fn();
    const modified: ChartLayers = {
      ...defaultLayers,
      signals: false,
      insight: true,
    };
    render(
      <ChartLayerControls
        period="intraday"
        value={modified}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '图表标注筛选' }));

    const resetBtn = screen.getByRole('button', { name: '恢复默认' });
    fireEvent.click(resetBtn);

    expect(onChange).toHaveBeenCalledWith(defaultLayers);
  });
});
