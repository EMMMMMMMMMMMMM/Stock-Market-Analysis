// @vitest-environment happy-dom
/**
 * AIAnalysis 刷新状态六大未收口边界定向回归测试
 * 依据 §6.2 第1项、AC001：
 * 1. 相同收盘指纹：按钮结束加载，快照不重复落盘；
 * 2. 变化收盘指纹：按钮结束加载，采用新数据并保存新快照；
 * 3. 滞后日K响应：慢请求返回昨日K，核验丢弃，按钮结束加载，今日日K不倒退；
 * 4. 空日K响应：返回空数组，核验拒绝，按钮结束加载，不误认收盘完结；
 * 5. 接口异常抛错：网络中断/接口异常，捕获异常，按钮结束加载，显示错误提示；
 * 6. 连续多次点击：并发点击时在途保护生效，最终加载正常结束，按钮可再次操作。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, screen, cleanup, waitFor } from '@testing-library/react';
import React from 'react';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import { useCloseScanSync } from '../../../hooks/useCloseScanSync';
import * as quant from '../../../core/quant';
import * as quantApi from '../../../api/quant';
import * as engineApi from '../../../api/engine';
import * as marketApi from '../../../api/market';
import * as marketPanelsApi from '../../../api/marketPanels';
import type { KLineItem } from '../../../core/types';

vi.mock('../SummaryTab', () => ({
  SummaryTab: ({ snapshot }: { snapshot: quant.AnalysisSnapshot }) => (
    <div>
      <span data-testid="test-rs">{String(snapshot.metrics.rs5d)}</span>
      <span data-testid="test-snapshot-id">{snapshot.snapshotId}</span>
      <span data-testid="test-context-id">{snapshot.contextId}</span>
      <span data-testid="test-price">{String(snapshot.triggerPrice)}</span>
    </div>
  ),
}));

describe('AIAnalysisDrawer 刷新状态边界回归 (AIAnalysisRefreshBoundaries)', () => {
  const targetDate = '2026-09-30';

  const baseBars: KLineItem[] = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-09-${String(i + 1).padStart(2, '0')}`,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 1000 + i * 10,
  }));

  const yesterdayBars: KLineItem[] = baseBars.slice(0, 29); // 末根为 09-29

  beforeEach(() => {
    vi.spyOn(quant, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: targetDate,
      minuteOfDay: 920,
      timeStr: '15:20:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: targetDate,
    });
    // 显式 mock 外部可能调用的接口，阻断真实网络请求
    vi.spyOn(marketPanelsApi, 'fetchFullSectorConstituents').mockResolvedValue(null);
    vi.spyOn(marketApi, 'fetchBoardOverview').mockResolvedValue(null as any);
    vi.spyOn(marketApi, 'fetchSectorDailyKLine').mockResolvedValue([]);
    vi.spyOn(quantApi, 'fetchSnapshotsApi').mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function ControlledDrawerWrapper(props: {
    initialBars?: KLineItem[];
    onRefreshCustom?: () => Promise<boolean>;
  }) {
    const [bars, setBars] = React.useState<KLineItem[]>(props.initialBars || baseBars);
    const sync = useCloseScanSync({
      code: '600519',
      validCode: true,
      isOpen: true,
      onDailyBarsArrived: setBars,
    });

    const request: quant.AIAnalysisRequest = {
      targetId: '600519',
      targetType: 'stock',
      trigger: 'stock',
      sourcePage: 'stock_detail',
      analysisMode: 'realtime',
    };

    return (
      <div>
        <div style={{ display: 'none' }}>
          <span data-testid="test-sync-error">{sync.error || 'none'}</span>
          <span data-testid="test-engine-close-date">{sync.engineCloseDate || 'none'}</span>
          <span data-testid="test-is-checking">{String(sync.isChecking)}</span>
          <span data-testid="test-refresh-key">{String(sync.refreshKey)}</span>
        </div>
        <AIAnalysisDrawer
          open={true}
          onClose={() => {}}
          request={request}
          dailyBars={bars}
          currentPrice={bars[bars.length - 1]?.close ?? 130}
          serverCloseScanDate={sync.engineCloseDate}
          refreshKey={sync.refreshKey}
          onRefreshDiagnostic={props.onRefreshCustom || sync.refreshDiagnostic}
          sectorResolveStatus="no_sector"
        />
      </div>
    );
  }

  it('边界1：相同收盘指纹手动刷新后，按钮结束加载，快照不重复保存', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    render(<ControlledDrawerWrapper />);

    // 初始渲染自动生成快照并持久化 1 次
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;
    expect(refreshBtn.className).not.toContain('ant-btn-loading');

    // 点击刷新诊断：返回完全相同的日K与收盘扫描指纹
    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 按钮必须退出加载状态，且不得发生重复落盘
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
    });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(refreshBtn.disabled).toBe(false);
  });

  it('边界2：变化收盘指纹手动刷新后，按钮结束加载，采用新数据并保存新快照', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi')
      .mockResolvedValueOnce({ ok: true, snapshotId: 'snp_first' })
      .mockResolvedValueOnce({ ok: true, snapshotId: 'snp_second' });

    render(<ControlledDrawerWrapper />);

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;

    // 模拟服务端校正收盘价格（130 -> 145）
    const updatedBars = baseBars.map((b, idx) =>
      idx === baseBars.length - 1 ? { ...b, close: 145, volume: 2000 } : b
    );
    dailySpy.mockResolvedValueOnce(updatedBars);

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 按钮正常结束加载，且保存了包含新收盘价的新快照
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
      expect(screen.getByTestId('test-price').textContent).toBe('145');
    });
    expect(saveSpy).toHaveBeenCalledTimes(2);
  });

  it('边界3：收盘已确认后滞后的昨日K返回，核验丢弃，按钮结束加载，日K不倒退', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    render(<ControlledDrawerWrapper />);
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;
    expect(refreshBtn.className).not.toContain('ant-btn-loading');

    // 手动刷新时行情源偶发返回昨日滞后K线，使用可手动释放Promise强断言在途门控
    let resolveLagging!: (bars: KLineItem[]) => void;
    const laggingPromise = new Promise<KLineItem[]>((resolve) => {
      resolveLagging = resolve;
    });
    dailySpy.mockReturnValueOnce(laggingPromise);

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 释放前：强断言在途 loading 门控
    expect(refreshBtn.className).toContain('ant-btn-loading');
    expect(screen.getByTestId('test-is-checking').textContent).toBe('true');

    // 释放滞后日K
    await act(async () => {
      resolveLagging(yesterdayBars);
    });

    // 核心硬门槛：按钮退出加载，数据保持今日收盘价（130），日K与快照不倒退
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
    });
    expect(screen.getByTestId('test-is-checking').textContent).toBe('false');
    expect(screen.getByTestId('test-price').textContent).toBe('130');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(refreshBtn.disabled).toBe(false);
  });

  it('边界4：空日K返回时核验拒绝，按钮结束加载，空响应被消费，原收盘数据与快照不倒退', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    render(<ControlledDrawerWrapper />);

    // 1. 等待初始快照生成并落盘完成，按钮处于非 loading 可点击态
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;
    expect(refreshBtn.className).not.toContain('ant-btn-loading');

    const initialPrice = screen.getByTestId('test-price').textContent;
    const initialSnapshotId = screen.getByTestId('test-snapshot-id').textContent;
    const initialCloseDate = screen.getByTestId('test-engine-close-date').textContent;
    expect(initialPrice).toBe('130');
    expect(initialCloseDate).toBe(targetDate);

    // 清理请求计数，为手动刷新做准备
    dailySpy.mockClear();
    saveSpy.mockClear();

    // 2. 使用可手动释放的 Promise 控制响应时序，强断言在途门控 loading
    let resolveDaily!: (bars: KLineItem[]) => void;
    const pendingPromise = new Promise<KLineItem[]>((resolve) => {
      resolveDaily = resolve;
    });
    dailySpy.mockReturnValueOnce(pendingPromise);

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 释放前：强断言按钮带 ant-btn-loading，处于在途检查中
    expect(refreshBtn.className).toContain('ant-btn-loading');
    expect(screen.getByTestId('test-is-checking').textContent).toBe('true');

    // 3. 手动释放返回空日K数组
    await act(async () => {
      resolveDaily([]);
    });

    // 4. 强校验：
    // a. dailySpy 确实被调用 1 次，空响应已被消费
    expect(dailySpy).toHaveBeenCalledTimes(1);
    // b. 按钮退出 loading，门控解除
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
    });
    expect(screen.getByTestId('test-is-checking').textContent).toBe('false');
    // c. 产生明确的错误拒绝语义
    expect(screen.getByTestId('test-sync-error').textContent).toContain('未获取到有效日K行情数据');
    // d. 快照保存次数保持为 0，没有因空日K错误落盘
    expect(saveSpy).toHaveBeenCalledTimes(0);
    // e. 原价格、快照ID与确认日期保持原状，绝不倒退
    expect(screen.getByTestId('test-price').textContent).toBe(initialPrice);
    expect(screen.getByTestId('test-snapshot-id').textContent).toBe(initialSnapshotId);
    expect(screen.getByTestId('test-engine-close-date').textContent).toBe(initialCloseDate);
    // f. 按钮可再次操作
    expect(refreshBtn.disabled).toBe(false);
  });

  it('边界5：刷新接口抛错时 Drawer try-catch 捕获，按钮退出加载并呈现错误', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    // 注入一个会异常 reject 的刷新回调
    const failingRefresh = vi.fn().mockRejectedValue(new Error('行情网关连接重置'));

    render(<ControlledDrawerWrapper onRefreshCustom={failingRefresh} />);
    // 等待初始快照生成完成
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;
    expect(refreshBtn.className).not.toContain('ant-btn-loading');

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 捕获异常后，按钮必须脱离加载态，抽屉显示错误
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
      expect(screen.getByText('行情网关连接重置')).toBeDefined();
    });
    expect(refreshBtn.disabled).toBe(false);
  });

  it('边界6：连续点击时在途门控生效，释放后按钮脱离加载并可再次成功刷新', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    render(<ControlledDrawerWrapper />);

    // 1. 等待初始快照完成
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const refreshBtn = screen.getByText('刷新诊断').closest('button')!;
    expect(refreshBtn.className).not.toContain('ant-btn-loading');

    dailySpy.mockClear();
    saveSpy.mockClear();

    // 2. 第一次手动刷新进入在途挂起
    let resolveFirst!: (bars: KLineItem[]) => void;
    const firstPending = new Promise<KLineItem[]>((resolve) => {
      resolveFirst = resolve;
    });
    dailySpy.mockReturnValueOnce(firstPending);

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    // 强断言在途门控生效
    expect(refreshBtn.className).toContain('ant-btn-loading');
    expect(screen.getByTestId('test-is-checking').textContent).toBe('true');
    expect(dailySpy).toHaveBeenCalledTimes(1);

    // 3. 在 loading 期间再次触发点击，验证在途保护（真实 Antd Button 在 loading 态阻止重复点击，API调用次数不增加）
    await act(async () => {
      fireEvent.click(refreshBtn);
    });
    expect(dailySpy).toHaveBeenCalledTimes(1);

    // 4. 释放第一次挂起的 Promise
    await act(async () => {
      resolveFirst(baseBars);
    });

    // 5. 第一次刷新结束，按钮退出 loading
    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
    });
    expect(screen.getByTestId('test-is-checking').textContent).toBe('false');

    // 6. 在途门控解除后，证明按钮完全恢复可用，可再次点击并成功完成第二次刷新
    const updatedBars = baseBars.map((b, idx) =>
      idx === baseBars.length - 1 ? { ...b, close: 155, volume: 3000 } : b
    );
    dailySpy.mockResolvedValueOnce(updatedBars);
    saveSpy.mockResolvedValueOnce({ ok: true, snapshotId: 'snp_second' });

    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    await waitFor(() => {
      expect(refreshBtn.className).not.toContain('ant-btn-loading');
      expect(screen.getByTestId('test-price').textContent).toBe('155');
    });
    expect(dailySpy).toHaveBeenCalledTimes(2);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(refreshBtn.disabled).toBe(false);
  });

  it('边界6补充：并发多请求与网络逆序返回时，旧请求被丢弃，最新结果获胜且数据隔离无倒灌', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: targetDate },
    } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    let hookSync!: ReturnType<typeof useCloseScanSync>;
    function WrapperWithHookRef() {
      const [bars, setBars] = React.useState<KLineItem[]>(baseBars);
      const sync = useCloseScanSync({
        code: '600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: setBars,
      });
      hookSync = sync;

      const request: quant.AIAnalysisRequest = {
        targetId: '600519',
        targetType: 'stock',
        trigger: 'stock',
        sourcePage: 'stock_detail',
        analysisMode: 'realtime',
      };

      return (
        <div>
          <span data-testid="test-hook-price">{String(bars[bars.length - 1]?.close ?? 130)}</span>
          <AIAnalysisDrawer
            open={true}
            onClose={() => {}}
            request={request}
            dailyBars={bars}
            currentPrice={bars[bars.length - 1]?.close ?? 130}
            serverCloseScanDate={sync.engineCloseDate}
            refreshKey={sync.refreshKey}
            onRefreshDiagnostic={sync.refreshDiagnostic}
            sectorResolveStatus="no_sector"
          />
        </div>
      );
    }

    render(<WrapperWithHookRef />);
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));

    dailySpy.mockClear();

    // 构造两个在途请求：
    // 请求1（先发）包含价格 140
    let resolveReq1!: (bars: KLineItem[]) => void;
    const req1Promise = new Promise<KLineItem[]>((r) => { resolveReq1 = r; });
    const bars1 = baseBars.map((b, idx) =>
      idx === baseBars.length - 1 ? { ...b, close: 140 } : b
    );

    // 请求2（后发）包含最新价格 160
    let resolveReq2!: (bars: KLineItem[]) => void;
    const req2Promise = new Promise<KLineItem[]>((r) => { resolveReq2 = r; });
    const bars2 = baseBars.map((b, idx) =>
      idx === baseBars.length - 1 ? { ...b, close: 160 } : b
    );

    dailySpy.mockReturnValueOnce(req1Promise).mockReturnValueOnce(req2Promise);

    // 并发派发两个刷新请求
    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = hookSync.refreshDiagnostic();
      p2 = hookSync.refreshDiagnostic();
    });

    // 模拟网络逆序：请求2先返回！
    await act(async () => {
      resolveReq2(bars2);
    });
    const res2 = await p2;
    expect(res2).toBe(true);
    expect(screen.getByTestId('test-hook-price').textContent).toBe('160');

    // 随后请求1才慢速返回：由于 manualSeq 已落后，请求1被丢弃
    await act(async () => {
      resolveReq1(bars1);
    });
    const res1 = await p1;
    expect(res1).toBe(false);

    // 强断言：最新结果 160 获胜，旧数据 140 绝不倒灌！
    expect(screen.getByTestId('test-hook-price').textContent).toBe('160');
  });
});
