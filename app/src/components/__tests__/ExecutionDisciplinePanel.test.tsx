// @vitest-environment happy-dom
/**
 * ExecutionDisciplinePanel 组件单元测试 (ExecutionDisciplinePanel.test.tsx)
 * 覆盖：
 * 1. 骨架态渲染；
 * 2. 依赖服务（引擎/工作台/账户）与交易日序列加载失败的错误态与阻断空数据误算；
 * 3. 灰度总开关回滚零泄漏验证（零挂载、零轮询、零请求）；
 * 4. 默认未配置第一轮只读灰度防护（禁用写入，提示只读）；
 * 5. 核心指标卡片渲染（P90、滑点均值、未成交率、待落定）与零金额残差抽屉；
 * 6. 观测指标联动写入（Gauge：redOvernightCount、pendingClosureCrossMonth）；
 * 7. 交易日驱动超 5 日未成交识别 (suspectMissed)；
 * 8. 动作组折叠交互的无障碍语义 (<button type="button" aria-expanded="...">)；
 * 9. 引擎滞后处置流与写权限放行触发。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ExecutionDisciplinePanel } from '../ExecutionDisciplinePanel';
import { DisciplineResidualDrawer } from '../discipline/DisciplineResidualDrawer';
import * as engineApi from '../../api/engine';
import * as marketApi from '../../api/market';
import { useWorkbench } from '../../stores/workbench';
import { useAccount } from '../../stores/account';
import { resetTelemetryForTest, getTelemetryData } from '../../core/telemetry';
import { setRolloutStage } from '../../hooks/useRolloutStage';

const mockTradingDays = [
  { date: '2026-09-20', open: 3000, close: 3010, high: 3020, low: 2990, volume: 100 },
  { date: '2026-09-21', open: 3000, close: 3010, high: 3020, low: 2990, volume: 100 },
  { date: '2026-09-22', open: 3000, close: 3010, high: 3020, low: 2990, volume: 100 },
  { date: '2026-09-23', open: 3000, close: 3010, high: 3020, low: 2990, volume: 100 },
];

function setupMockData({ plans = [], trades = [] }: { plans?: any[]; trades?: any[] } = {}) {
  globalThis.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/workbench')) {
      return Promise.resolve({ ok: true, json: async () => ({ plans, diaries: [], notes: [] }) });
    }
    if (url.includes('/api/account')) {
      return Promise.resolve({ ok: true, json: async () => ({ accounts: [], trades }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  useWorkbench.setState({ loaded: true, plans });
  useAccount.setState({ loaded: true, trades });
}

describe('ExecutionDisciplinePanel · 收益兑现总控面板', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTelemetryForTest();
    setupMockData();
    useWorkbench.setState({ loaded: false });
    useAccount.setState({ loaded: false });
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(mockTradingDays as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('初始加载中展示骨架屏', () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockReturnValue(new Promise(() => {}));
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

  test('交易日序列拉取失败时显式阻断并支持重试恢复 (P1-防假绿灯)', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ available: true, tradingDay: true });
    useWorkbench.setState({ loaded: true, plans: [] });
    useAccount.setState({ loaded: true, trades: [] });
    const kLineSpy = vi.spyOn(marketApi, 'fetchKLine').mockRejectedValueOnce(new Error('行情服务超时'));

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('总控依赖数据加载失败')).toBeInTheDocument();
      expect(screen.getByText(/沪深300交易日序列/)).toBeInTheDocument();
      // 验证 P2 修复：K 线依赖失败准确计入 panelLoadFails 遥测
      expect(getTelemetryData().panelLoadFails).toBe(1);
    });

    // 重新变为成功并点击重试
    kLineSpy.mockResolvedValue(mockTradingDays as any);
    fireEvent.click(screen.getByText('重试连接'));

    await waitFor(() => {
      expect(screen.getByText('今日引擎完整性')).toBeInTheDocument();
    });
  });

  test('灰度开关 SR_DISCIPLINE_PANEL_ENABLED=false 时外层 Gate 彻底拦截，零挂载零泄漏 (P1)', () => {
    localStorage.setItem('SR_DISCIPLINE_PANEL_ENABLED', 'false');
    const engineSpy = vi.spyOn(engineApi, 'fetchEngineStatus');
    const klineSpy = vi.spyOn(marketApi, 'fetchKLine');

    const { container } = render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    expect(container.firstChild).toBeNull();
    expect(engineSpy).not.toHaveBeenCalled();
    expect(klineSpy).not.toHaveBeenCalled();
  });

  test('默认未配置时严格处于第一轮只读灰度，标题带只读且处置按钮禁用 (P1-第一轮只读)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    // 默认不设置任何 localStorage 开关
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-22',
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: true,
      },
    });
    setupMockData();

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('只读灰度中')).toBeInTheDocument();
      expect(screen.getByText('补写分钟')).toBeInTheDocument();
    });

    // 点击处置按钮打开确认弹窗，确认按钮应被禁用
    fireEvent.click(screen.getByText('补写分钟'));

    await waitFor(() => {
      expect(screen.getByText(/当前处于总控只读灰度阶段/)).toBeInTheDocument();
      const confirmBtn = screen.getByRole('button', { name: '只读禁用' });
      expect(confirmBtn).toBeDisabled();
    });

    vi.useRealTimers();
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

    const mockPlans = [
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

    const mockTrades = [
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

    setupMockData({ plans: mockPlans, trades: mockTrades });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '刷新总控指标' })).toBeInTheDocument();
      expect(screen.getByText('今日引擎完整性')).toBeInTheDocument();
      expect(screen.getByText('今日计划闭环')).toBeInTheDocument();
      expect(screen.getByText('AI 风险人工复核')).toBeInTheDocument();
      expect(screen.getByText('本月执行质量')).toBeInTheDocument();
      expect(screen.getByText(/实际滑点均值/)).toBeInTheDocument();
      expect(screen.getByText(/P90 滑点/)).toBeInTheDocument();
      expect(screen.getByText(/未成交率/)).toBeInTheDocument();
      expect(screen.getByText(/待落定\/残差/)).toBeInTheDocument();
    });
  });

  test('待复盘残差抽屉严格遵循零金额与无算法胜负原则 (P1-零金额红线)', async () => {
    // 1. 验证面板在无残差时不展示残差按钮，只显示待落定计数
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
    });
    setupMockData({ plans: [] });

    const { unmount } = render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/待落定\/残差/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /残差\(/ })).not.toBeInTheDocument();
    });
    unmount();

    // 2. 独立验证残差抽屉组件：传入待复盘残差清单，验证零金额纪律复盘表头
    const mockResiduals = [
      { planId: 'p_res_1', code: '300750', codeName: '宁德时代', note: '状态: 未分类残差' },
    ];

    render(
      <DisciplineResidualDrawer
        open={true}
        onClose={() => {}}
        residualList={mockResiduals}
      />,
    );

    expect(screen.getByText(/待复盘残差清单/)).toBeInTheDocument();
    expect(screen.getByText('宁德时代')).toBeInTheDocument();
    expect(screen.getByText('状态: 未分类残差')).toBeInTheDocument();
    // 方案硬红线：绝对不输出收益金额、盈亏与算法胜负
    expect(screen.queryByText('收益金额')).not.toBeInTheDocument();
    expect(screen.queryByText('算法盈亏')).not.toBeInTheDocument();
    expect(screen.queryByText('算法胜率')).not.toBeInTheDocument();
  });

  test('面板正常加载后正确统计并写入 Gauge 观测指标 (redOvernightCount 与 pendingClosureCrossMonth)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T12:00:00+08:00'));
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
    });

    const mockPlans = [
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

    setupMockData({ plans: mockPlans });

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

  test('正确透传 tradingDays，当计划超 5 交易日无成交时触发 suspectMissed', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
    });

    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue([
      { date: '2026-09-01' }, { date: '2026-09-02' }, { date: '2026-09-03' },
      { date: '2026-09-04' }, { date: '2026-09-05' }, { date: '2026-09-08' }, { date: '2026-09-09' },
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

    setupMockData({ plans: [suspectPlan] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('疑未成交')).toBeInTheDocument();
      expect(screen.getByText(/已超 5 个交易日未成交/)).toBeInTheDocument();
    });
  });

  test('已归档事项折叠具有语义化 <button> 与 aria-expanded 无障碍属性 (P2)', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: { closeScanDate: '2026-09-23' },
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

    setupMockData({ plans: [filledPlan], trades: [trade] });

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/已归档事项（1）/)).toBeInTheDocument();
    });

    // 查找具有 aria-expanded 的按钮
    const toggleBtn = screen.getByRole('button', { name: /已归档事项/i });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

    // 点击展开
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('已闭环')).toBeInTheDocument();
    });
  });

  test('交易日收盘后引擎收盘扫描滞后且无计划时，生成今日必须处理补跑动作且不显示空态', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-22',
        lastMinutesDate: '2026-09-23',
        lastMinutesAuditDate: '2026-09-23',
        lastSellProtoDate: '2026-09-23',
      },
    });

    setupMockData();

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/今日必须处理（1）/)).toBeInTheDocument();
      expect(screen.getByText('收盘扫描滞后')).toBeInTheDocument();
      expect(screen.getByText('补跑收盘扫描')).toBeInTheDocument();
      expect(screen.queryByText(/今日暂无阻塞异常/)).not.toBeInTheDocument();
    });

    vi.useRealTimers();
  });

  test('交易日分钟巡检日期虽为今天但未通过时展示「分钟巡检: 未通过」与必办待办', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-23',
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: false,
        lastSellProtoDate: '2026-09-23',
      },
      lastMinutesAudit: { date: '2026-09-23', ok: false },
    });

    setupMockData();

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('分钟巡检:')).toBeInTheDocument();
      expect(screen.getByText('未通过')).toBeInTheDocument();
      expect(screen.getByText('分钟巡检未过')).toBeInTheDocument();
      expect(screen.getByText('补跑分钟巡检')).toBeInTheDocument();
    });

    vi.useRealTimers();
  });

  test('写权限放行后点击补写分钟动作并确认，正确调用 engineScan("minutes")', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    // 放行写操作：推进至阶段 3（放行总控面板处置写权限）
    localStorage.setItem('SR_ROLLOUT_STAGE', '3');
    const scanSpy = vi.spyOn(engineApi, 'engineScan').mockResolvedValue({ ok: true });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-22',
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: true,
        lastSellProtoDate: '2026-09-23',
      },
    });

    setupMockData();

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('补写分钟')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('补写分钟'));
    await waitFor(() => {
      expect(screen.getByText('立即前往处理')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('立即前往处理'));
    await waitFor(() => {
      expect(scanSpy).toHaveBeenCalledWith('minutes');
    });

    vi.useRealTimers();
  });

  test('阶段 3 打开处置弹窗后同窗口广播回滚至阶段 1，按钮立即禁用变灰且提交被 JIT 拦截 (P1-即时回滚防御)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-23T16:00:00'));

    // 初始进入阶段 3（放行写操作）
    setRolloutStage(3);
    const scanSpy = vi.spyOn(engineApi, 'engineScan').mockResolvedValue({ ok: true });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      available: true,
      tradingDay: true,
      persisted: {
        closeScanDate: '2026-09-23',
        lastMinutesDate: '2026-09-22',
        lastMinutesAuditDate: '2026-09-23',
        lastMinutesAuditOk: true,
        lastSellProtoDate: '2026-09-23',
      },
    });

    setupMockData();

    render(
      <MemoryRouter>
        <ExecutionDisciplinePanel />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('补写分钟')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('补写分钟'));
    await waitFor(() => {
      expect(screen.getByText('立即前往处理')).toBeInTheDocument();
    });

    // 模拟弹窗打开期间同窗口执行广播回滚至阶段 1（使用生产入口，自动触发广播）
    setRolloutStage(1);

    // 立即响应断言：无需关闭弹窗或刷新页面，按钮立即变为禁用变灰，文案切换为「只读禁用」，且只读横幅展示
    await waitFor(() => {
      const disabledBtn = screen.getByRole('button', { name: '只读禁用' });
      expect(disabledBtn).toBeDisabled();
      expect(screen.getByText(/当前处于总控只读灰度阶段/)).toBeInTheDocument();
    });

    // 提交 JIT 强拦截双保险：强行点击也绝对不调用 engineScan
    const actionBtn = screen.getByRole('button', { name: '只读禁用' });
    fireEvent.click(actionBtn);

    await waitFor(() => {
      expect(scanSpy).not.toHaveBeenCalled();
    });

    vi.useRealTimers();
  });
});
