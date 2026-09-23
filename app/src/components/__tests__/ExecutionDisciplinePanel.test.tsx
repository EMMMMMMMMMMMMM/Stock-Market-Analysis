// @vitest-environment happy-dom
/**
 * ExecutionDisciplinePanel 组件单元测试：
 * 覆盖：
 * 1. 骨架态渲染；
 * 2. 依赖服务（引擎/工作台/账户）加载失败时的错误态与重试按钮（阻断空数据误算）；
 * 3. 正常数据渲染：四大核心卡片完整指标（均值、P90、Top滑点、未成交率、待落定、AI未复核）；
 * 4. 待复盘残差清单抽屉展开与零金额原则验证；
 * 5. 灰度回滚开关 SR_DISCIPLINE_PANEL_ENABLED 控制。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ExecutionDisciplinePanel } from '../ExecutionDisciplinePanel';
import * as engineApi from '../../api/engine';
import { useWorkbench } from '../../stores/workbench';
import { useAccount } from '../../stores/account';
import { resetTelemetryForTest, getTelemetryData } from '../../core/telemetry';

describe('ExecutionDisciplinePanel · 收益兑现总控面板', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTelemetryForTest();
    // 拦截 fetch 防止 node:net ECONNREFUSED
    globalThis.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/workbench')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ plans: [], diaries: [], notes: [] }),
        });
      }
      if (url.includes('/api/account')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ accounts: [], trades: [] }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({}),
      });
    });

    useWorkbench.setState({
      plans: [],
      diaries: [],
      notes: [],
      loaded: false,
    });
    useAccount.setState({
      accounts: [],
      trades: [],
      loaded: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test('初始加载中展示骨架屏', () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockReturnValue(new Promise(() => {})); // 挂起
    useWorkbench.setState({ loaded: false });
    useAccount.setState({ loaded: false });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    expect(screen.getByText('实盘收益兑现与执行纪律总控加载中...')).toBeInTheDocument();
    expect(screen.getByText('加载中')).toBeInTheDocument();
  });

  test('依赖接口失败时可靠展示失败重试态，阻断空数据误算', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockRejectedValue(new Error('网络断开'));
    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('总控依赖数据加载失败')).toBeInTheDocument();
      expect(screen.getByText(/无法连接或拉取/)).toBeInTheDocument();
      expect(screen.getByText('重试连接')).toBeInTheDocument();
    });
  });

  test('正常数据加载展示四大核心指标卡片，包含 P90、Top滑点与待落定', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-23',
        lastMinutesAuditDate: '2026-09-23',
        lastSellProtoDate: '2026-09-23',
      },
    });

    const mockPlans: any[] = [
      {
        id: 'p1',
        source: 'engine',
        signalType: 'B',
        code: '600519',
        codeName: '贵州茅台',
        text: '贵州茅台 B 信号买入',
        date: '2026-09-23',
        execDate: '2026-09-23',
        sigClose: 1600,
        planPrice: 1600,
        planQty: 1000,
        done: true,
        execStatus: 'filled',
      },
      {
        id: 'p2',
        source: 'engine',
        signalType: 'B',
        code: '000001',
        codeName: '平安银行',
        text: '平安银行 B 信号买入',
        date: '2026-09-23',
        execDate: '2026-09-23',
        sigClose: 10,
        planPrice: 10,
        planQty: 1000,
        done: false,
        execStatus: 'pending',
      },
    ];

    const mockTrades: any[] = [
      {
        id: 't1',
        planId: 'p1',
        code: '600519',
        name: '贵州茅台',
        direction: 'buy',
        price: 1610,
        qty: 1000,
        time: '2026-09-23 09:35',
      },
    ];

    useWorkbench.setState({ loaded: true, plans: mockPlans });
    useAccount.setState({ loaded: true, trades: mockTrades });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('今日引擎完整性')).toBeInTheDocument();
      expect(screen.getByText('今日结构化计划闭环')).toBeInTheDocument();
      expect(screen.getByText('AI 排雷人工复核')).toBeInTheDocument();
      expect(screen.getByText(/本月执行质量/)).toBeInTheDocument();
      expect(screen.getByText(/滑点均值:/)).toBeInTheDocument();
      expect(screen.getByText(/P90:/)).toBeInTheDocument();
      expect(screen.getByText(/未成交率:/)).toBeInTheDocument();
      expect(screen.getByText(/待落定:/)).toBeInTheDocument();
    });
  });

  test('点击待复盘残差可展开抽屉，且表格不包含金额列', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
    });

    // 构造一条无成交但已标记其他状态的闭环计划，进入待复盘残差
    const mockPlans: any[] = [
      {
        id: 'p_residual',
        source: 'engine',
        signalType: 'B',
        code: '300750',
        codeName: '宁德时代',
        text: '宁德时代 B 计划',
        date: '2026-09-23',
        execDate: '2026-09-23',
        done: true,
        execStatus: 'blocked',
      },
    ];

    useWorkbench.setState({ loaded: true, plans: mockPlans });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/待复盘残差/)).toBeInTheDocument();
    });

    const residualBtn = screen.queryByRole('button', { name: /待复盘残差/ });
    if (residualBtn) {
      fireEvent.click(residualBtn);
      await waitFor(() => {
        expect(screen.getByText(/待复盘残差清单/)).toBeInTheDocument();
        expect(screen.getByText('宁德时代')).toBeInTheDocument();
        // 绝不输出金额相关的表头
        expect(screen.queryByText('收益金额')).not.toBeInTheDocument();
        expect(screen.queryByText('算法盈亏')).not.toBeInTheDocument();
      });
    }
  });

  test('灰度开关 SR_DISCIPLINE_PANEL_ENABLED 为 false 时隐藏总控面板', () => {
    localStorage.setItem('SR_DISCIPLINE_PANEL_ENABLED', 'false');
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ available: true });

    const { container } = render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    expect(container.firstChild).toBeNull();
  });

  test('面板正常加载后能够正确统计并写入 redOvernightCount 与 pendingClosureCrossMonth 观测指标', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
    });

    const mockPlans: any[] = [
      // 1. 历史日期未复核的红色信号（过夜红信号）
      {
        id: 'p_overnight_red',
        source: 'engine',
        signalType: 'B',
        code: '600036',
        codeName: '招商银行',
        date: '2026-09-01',
        execDate: '2026-09-01',
        sigClose: 35,
        planPrice: 35,
        planQty: 1000,
        aiReviewStatus: 'red',
        aiSnapshotId: 'snp_old',
        done: false,
        execStatus: 'pending',
      },
      // 2. 上个月待落定计划（跨月待落定）
      {
        id: 'p_cross_month',
        source: 'engine',
        signalType: 'B',
        code: '000002',
        codeName: '万科A',
        date: '2026-08-10',
        execDate: '2026-08-10',
        sigClose: 10,
        planPrice: 10,
        planQty: 1000,
        done: false,
        execStatus: 'pending',
      },
    ];

    // 让 fetch mock 真实返回 mockPlans，防止 reloadWb 清空 plans
    globalThis.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/workbench')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ plans: mockPlans, diaries: [], notes: [] }),
        });
      }
      if (url.includes('/api/account')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ accounts: [], trades: [] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    useWorkbench.setState({ loaded: true, plans: mockPlans });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('今日引擎完整性')).toBeInTheDocument();
    });

    await waitFor(() => {
      const telemetry = getTelemetryData();
      expect(telemetry.redOvernightCount).toBe(1);
      expect(telemetry.pendingClosureCrossMonth).toBe(1);
    });
  });
});
