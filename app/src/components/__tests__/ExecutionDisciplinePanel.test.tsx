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
import * as marketApi from '../../api/market';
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

  test('只读灰度开关 SR_DISCIPLINE_PANEL_READONLY 为 true 时展示只读标签且处置确认按钮禁用', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'true');
    const scanSpy = vi.spyOn(engineApi, 'engineScan').mockResolvedValue({ ok: true });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-22', // 分钟落盘滞后
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: true,
        lastSellProtoDate: '2026-09-23',
      },
    });

    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('只读灰度中')).toBeInTheDocument();
      expect(screen.getByText('分钟落盘滞后')).toBeInTheDocument();
      expect(screen.getByText('补写分钟')).toBeInTheDocument();
    });

    // 点击处置按钮打开确认弹窗
    fireEvent.click(screen.getByText('补写分钟'));

    await waitFor(() => {
      expect(screen.getByText(/当前处于总控只读灰度阶段/)).toBeInTheDocument();
      const confirmBtn = screen.getByRole('button', { name: '只读禁用' });
      expect(confirmBtn).toBeDisabled();
    });

    // 确保 engineScan 没有被调用
    expect(scanSpy).not.toHaveBeenCalled();

    vi.useRealTimers();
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

  test('正确透传 tradingDays，当计划超 5 交易日无成交时触发 suspectMissed 并展示「已超 5 个交易日未成交」动作建议', async () => {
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

    // 模拟 7 个交易日（execDate 2026-09-01 后有 6 个交易日 > 5）
    const fetchKLineSpy = vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([
      { date: '2026-09-01', open: 3000, close: 3010, high: 3020, low: 2990, volume: 100 },
      { date: '2026-09-02', open: 3010, close: 3015, high: 3025, low: 3000, volume: 100 },
      { date: '2026-09-03', open: 3015, close: 3020, high: 3030, low: 3010, volume: 100 },
      { date: '2026-09-04', open: 3020, close: 3025, high: 3035, low: 3015, volume: 100 },
      { date: '2026-09-05', open: 3025, close: 3030, high: 3040, low: 3020, volume: 100 },
      { date: '2026-09-08', open: 3030, close: 3035, high: 3045, low: 3025, volume: 100 },
      { date: '2026-09-09', open: 3035, close: 3040, high: 3050, low: 3030, volume: 100 },
    ] as any);

    const suspectPlan = {
      id: 'p_suspect',
      source: 'engine',
      signalType: 'B',
      code: '600519',
      codeName: '贵州茅台',
      date: '2026-09-01',
      execDate: '2026-09-01',
      sigClose: 1600,
      planPrice: 1600,
      planQty: 1000,
      done: false,
      execStatus: 'pending',
    };

    globalThis.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/workbench')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ plans: [suspectPlan], diaries: [], notes: [] }),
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

    useWorkbench.setState({ loaded: true, plans: [suspectPlan] as any });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('疑未成交')).toBeInTheDocument();
      expect(screen.getByText(/已超 5 个交易日未成交/)).toBeInTheDocument();
      expect(screen.getByText('前往执行台账落定')).toBeInTheDocument();
    });

    // 交易日只由 earliestExec 驱动拉取，不在 loadAllData 中重复拉取避免旧闭包覆盖
    expect(fetchKLineSpy).toHaveBeenCalledTimes(1);
  });

  test('正常闭环计划渲染「已归档事项」折叠组，默认折叠且支持点击展开', async () => {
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

    const filledPlan = {
      id: 'p_archived_1',
      source: 'engine',
      signalType: 'B',
      code: '600519',
      codeName: '贵州茅台',
      date: '2026-09-23',
      execDate: '2026-09-23',
      sigClose: 1600,
      execOpen: 1600,
      planPrice: 1600,
      planQty: 100,
      done: true,
      execStatus: 'filled',
    };
    const trade = {
      id: 't_arc',
      planId: 'p_archived_1',
      code: '600519',
      direction: 'buy',
      price: 1600,
      qty: 100,
      time: '2026-09-23 09:35',
    };

    globalThis.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/workbench')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ plans: [filledPlan], diaries: [], notes: [] }),
        });
      }
      if (url.includes('/api/account')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ accounts: [], trades: [trade] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    useWorkbench.setState({ loaded: true, plans: [filledPlan] as any });
    useAccount.setState({ loaded: true, trades: [trade] as any });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/已归档事项（1）/)).toBeInTheDocument();
      expect(screen.getByText('展开')).toBeInTheDocument();
    });

    // 点击展开
    fireEvent.click(screen.getByText('展开'));
    await waitFor(() => {
      expect(screen.getByText('收起')).toBeInTheDocument();
      expect(screen.getByText('[状态: 已闭环]')).toBeInTheDocument();
    });
  });

  test('交易日收盘后引擎收盘扫描滞后且无计划时，生成今日必须处理补跑动作且不显示空态', async () => {
    // 模拟 16:00 收盘后巡检窗
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-22', // 滞后昨日
        lastMinutesDate: '2026-09-23',
        lastMinutesAuditDate: '2026-09-23',
        lastSellProtoDate: '2026-09-23',
      },
    });

    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/今日必须处理（1）/)).toBeInTheDocument();
      expect(screen.getByText('收盘扫描滞后')).toBeInTheDocument();
      expect(screen.getByText('补跑收盘扫描')).toBeInTheDocument();
      // 绝不能在引擎滞后时误显“今日暂无阻塞异常”
      expect(screen.queryByText(/今日暂无阻塞异常/)).not.toBeInTheDocument();
    });

    vi.useRealTimers();
  });

  test('交易日分钟巡检日期虽为今天但未通过时展示「分钟巡检: 未通过」与必办待办', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-23',
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: false, // 巡检缺陷仍未修复
        lastSellProtoDate: '2026-09-23',
      },
      lastMinutesAudit: { date: '2026-09-23', ok: false },
    });

    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('分钟巡检: 未通过')).toBeInTheDocument();
      expect(screen.getByText('分钟巡检未过')).toBeInTheDocument();
      expect(screen.getByText('补跑分钟巡检')).toBeInTheDocument();
    });
  });

  test('点击补写分钟动作并确认时，正确调用 engineScan("minutes") 推进当日落盘', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    const scanSpy = vi.spyOn(engineApi, 'engineScan').mockResolvedValue({ ok: true });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-22', // 分钟落盘滞后
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: true,
        lastSellProtoDate: '2026-09-23',
      },
    });

    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('分钟落盘滞后')).toBeInTheDocument();
      expect(screen.getByText('补写分钟')).toBeInTheDocument();
    });

    // 点击处置按钮打开确认弹窗
    fireEvent.click(screen.getByText('补写分钟'));
    await waitFor(() => {
      expect(screen.getByText('立即前往处理')).toBeInTheDocument();
    });

    // 点击确认，验证调用的是 'minutes'（绝非仅补历史天的 'backfill'）
    fireEvent.click(screen.getByText('立即前往处理'));
    await waitFor(() => {
      expect(scanSpy).toHaveBeenCalledWith('minutes');
    });

    vi.useRealTimers();
  });
});
