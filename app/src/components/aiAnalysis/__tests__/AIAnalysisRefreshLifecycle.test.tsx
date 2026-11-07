// @vitest-environment happy-dom
/**
 * 抽屉量化诊断生命周期与并发隔离定向测试 (AIAnalysisRefreshLifecycle)
 * 依据 T002 验收标准与整改计划 I001、I002、I004：
 * 1. 换股在途慢响应隔离：慢日K不倒灌，旧标的 failed 与 Promise 拒绝绝不覆盖新标的诊断；
 * 2. 当前标的自身失败可重试：自身失败呈现错误面板，再次点击真实发起新请求；
 * 3. 抽屉关闭与重开隔离：关闭抽屉忙碌状态立即解除，重开后先发起新请求再释放旧响应，新请求完成前仍忙碌且不受旧响应影响；
 * 4. A -> B -> A 换股隔离：切回原代码时旧请求仍被生命周期严格作废；
 * 5. 连续点击在途保护：慢请求先发后到被丢弃，最后一次请求获胜。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, screen, cleanup, waitFor, renderHook } from '@testing-library/react';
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
      <span data-testid="test-snapshot-id">{snapshot.snapshotId}</span>
      <span data-testid="test-context-id">{snapshot.contextId}</span>
      <span data-testid="test-price">{String(snapshot.triggerPrice)}</span>
    </div>
  ),
}));

describe('AIAnalysis 抽屉与Hook生命周期隔离测试 (AIAnalysisRefreshLifecycle)', () => {
  const targetDate = '2026-09-30';

  const baseBars: KLineItem[] = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-09-${String(i + 1).padStart(2, '0')}`,
    open: 100 + i,
    high: 102 + i,
    low: 99 + i,
    close: 101 + i,
    volume: 1000 + i * 10,
  }));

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
    vi.spyOn(marketPanelsApi, 'fetchFullSectorConstituents').mockResolvedValue(null);
    vi.spyOn(marketApi, 'fetchBoardOverview').mockResolvedValue(null as any);
    vi.spyOn(marketApi, 'fetchSectorDailyKLine').mockResolvedValue([]);
    vi.spyOn(quantApi, 'fetchSnapshotsApi').mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const getRefreshBtn = () => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新诊断'))!;

  function createDrawerProps(code: string, bars: KLineItem[], onRefresh?: any, open = true) {
    const request: quant.AIAnalysisRequest = {
      targetId: code,
      targetType: 'stock',
      trigger: 'stock',
      sourcePage: 'stock_detail',
      analysisMode: 'realtime',
    };
    return {
      open,
      onClose: () => {},
      request,
      dailyBars: bars,
      currentPrice: bars[bars.length - 1]?.close ?? 100,
      serverCloseScanDate: targetDate,
      refreshKey: 0,
      onRefreshDiagnostic: onRefresh,
      sectorResolveStatus: 'no_sector' as const,
    };
  }

  it('生命周期1：刷新在途期间换股，旧标的在途日K被强隔离，新股票日K绝不被旧数据倒灌', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ persisted: { closeScanDate: targetDate } } as any);
    const dailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockResolvedValue(baseBars);
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    const saveSpy = vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_init' });

    function SwitchWrapper(props: { code: string; bars: KLineItem[] }) {
      const sync = useCloseScanSync({ code: props.code, validCode: true, isOpen: true });
      return <AIAnalysisDrawer {...createDrawerProps(props.code, props.bars, sync.refreshDiagnostic)} />;
    }

    const { rerender } = render(<SwitchWrapper code="600519" bars={baseBars} />);
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(getRefreshBtn()).toBeDefined();
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    let resolveOldStock!: (bars: KLineItem[]) => void;
    dailySpy.mockReturnValueOnce(new Promise((r) => { resolveOldStock = r; }));

    fireEvent.click(getRefreshBtn());
    expect(getRefreshBtn().className).toContain('ant-btn-loading');

    const stockBBars: KLineItem[] = baseBars.map((b) => ({ ...b, close: 18 }));
    dailySpy.mockResolvedValueOnce(stockBBars);
    rerender(<SwitchWrapper code="000001" bars={stockBBars} />);

    const laggingOldBars = baseBars.map((b, idx) => idx === baseBars.length - 1 ? { ...b, close: 999 } : b);
    await act(async () => { resolveOldStock(laggingOldBars); });

    await waitFor(() => {
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
      expect(screen.getByTestId('test-price').textContent).toBe('18');
    });
  });

  it('生命周期2：换股后旧标的刷新返回 failed 或 Promise 拒绝，绝不覆盖新股票的正常诊断', async () => {
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_ok' });

    let resolveOldRefresh!: (val: any) => void;
    const oldPromise = new Promise((resolve) => { resolveOldRefresh = resolve; });
    const refreshFn = vi.fn().mockImplementationOnce(() => oldPromise);

    function SwitchTestComp({ code }: { code: string }) {
      return <AIAnalysisDrawer {...createDrawerProps(code, baseBars, refreshFn)} />;
    }

    const { rerender } = render(<SwitchTestComp code="600519" />);
    await waitFor(() => {
      expect(screen.getByTestId('test-price').textContent).toBe('130');
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    fireEvent.click(getRefreshBtn());
    expect(getRefreshBtn().className).toContain('ant-btn-loading');

    // 换股到 601398
    rerender(<SwitchTestComp code="601398" />);
    await waitFor(() => {
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    // 释放旧标的的失败结果
    await act(async () => {
      resolveOldRefresh({ status: 'failed', message: '旧标的致命网络异常' });
    });

    // 断言：抽屉完好显示当前标的，未被旧错误冲掉
    expect(document.body.textContent).not.toContain('旧标的致命网络异常');
    expect(screen.getByTestId('test-price').textContent).toBe('130');
  });

  it('生命周期3：当前股票自身刷新失败可呈现错误，并可再次点击重试发起新请求', async () => {
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_ok' });

    let callCount = 0;
    const refreshFn = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        return { status: 'failed' as const, message: '行情网关临时故障' };
      }
      return { status: 'unchanged' as const };
    });

    render(<AIAnalysisDrawer {...createDrawerProps('600519', baseBars, refreshFn)} />);
    await waitFor(() => {
      expect(screen.getByTestId('test-price')).toBeDefined();
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    fireEvent.click(getRefreshBtn());

    // 第一次点击失败：错误面板可见，按钮脱离 loading
    await waitFor(() => {
      expect(document.body.textContent).toContain('行情网关临时故障');
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    // 再次点击刷新诊断发起重试
    fireEvent.click(getRefreshBtn());

    expect(refreshFn).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });
  });

  it('生命周期4：抽屉关闭清理忙碌状态，关闭重开后发起新刷新先于旧响应返回，新请求完成前保持忙碌', async () => {
    vi.spyOn(quant, 'getShanghaiMarketSession').mockReturnValue({
      session: 'intraday',
      isTradingDay: true,
      tradeDate: targetDate,
      minuteOfDay: 780,
      timeStr: '13:00:00',
      triggerPriceType: 'last',
      latestCompletedTradeDate: '2026-09-29',
    });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ persisted: { closeScanDate: null } } as any);

    let resolveReq1!: (bars: any[]) => void;
    let resolveReq2!: (bars: any[]) => void;
    let call = 0;
    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(() => {
      call++;
      if (call === 1) return new Promise((r) => { resolveReq1 = r; });
      return new Promise((r) => { resolveReq2 = r; });
    });

    const { result, rerender } = renderHook(({ open }) => useCloseScanSync({
      code: '600519', validCode: true, isOpen: open,
    }), { initialProps: { open: true } });

    // 1. 发起第1次刷新并确认 isChecking
    let p1!: Promise<any>;
    act(() => { p1 = result.current.refreshDiagnostic(); });
    expect(result.current.isChecking).toBe(true);

    // 2. 关闭抽屉：isChecking 应立刻解除为 false
    rerender({ open: false });
    expect(result.current.isChecking).toBe(false);

    // 3. 重新打开抽屉，发起第2次刷新
    rerender({ open: true });
    let p2!: Promise<any>;
    act(() => { p2 = result.current.refreshDiagnostic(); });
    expect(result.current.isChecking).toBe(true);

    // 4. 释放旧响应 req1：因为属于已关闭的旧 scope，绝不能把第2次请求的忙碌状态提前解除
    await act(async () => {
      resolveReq1(baseBars);
      await p1;
    });
    expect(result.current.isChecking).toBe(true);

    // 5. 释放新响应 req2：新请求正常完成并解除忙碌
    await act(async () => {
      resolveReq2(baseBars);
      await p2;
    });
    expect(result.current.isChecking).toBe(false);
  });

  it('生命周期5：A -> B -> A 快速换股，返回初始股票时旧请求仍被生命周期严格作废', async () => {
    vi.spyOn(marketApi, 'fetchKLine').mockResolvedValue(baseBars);
    vi.spyOn(quantApi, 'saveSnapshotApi').mockResolvedValue({ ok: true, snapshotId: 'snp_ok' });
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ persisted: { closeScanDate: targetDate } } as any);

    let resolveOldA!: (val: any) => void;
    const oldPromise = new Promise((r) => { resolveOldA = r; });
    const refreshFn = vi.fn().mockImplementationOnce(() => oldPromise);

    function ABAComp({ code }: { code: string }) {
      return <AIAnalysisDrawer {...createDrawerProps(code, baseBars, refreshFn)} />;
    }

    const { rerender } = render(<ABAComp code="600519" />);
    await waitFor(() => {
      expect(screen.getByTestId('test-price')).toBeDefined();
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
    });

    fireEvent.click(getRefreshBtn());
    expect(getRefreshBtn().className).toContain('ant-btn-loading');

    // 切换到 B (000001) 并等待诊断就绪
    rerender(<ABAComp code="000001" />);
    await waitFor(() => {
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
      expect(screen.getByTestId('test-price')).toBeDefined();
    });

    // 再切换回 A (600519) 并等待诊断就绪
    rerender(<ABAComp code="600519" />);
    await waitFor(() => {
      expect(getRefreshBtn().className).not.toContain('ant-btn-loading');
      expect(screen.getByTestId('test-price')).toBeDefined();
    });

    // 释放最初在 A 发起的旧失败响应
    await act(async () => {
      resolveOldA({ status: 'failed', message: '最早旧请求失败' });
    });

    // 断言：由于经历过换股，最早的旧响应绝不能写入当前的 A 抽屉
    expect(document.body.textContent).not.toContain('最早旧请求失败');
    expect(screen.getByTestId('test-price').textContent).toBe('130');
  });

  it('生命周期6：Hook手动刷新连续调用乱序返回，新请求先返回获胜，旧慢请求后返回被丢弃', async () => {
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({ persisted: { closeScanDate: targetDate } } as any);
    let resolveSlowReq1!: (bars: any[]) => void;
    let resolveFastReq2!: (bars: any[]) => void;
    let call = 0;
    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(() => {
      call++;
      if (call === 1) return new Promise((r) => { resolveSlowReq1 = r; });
      return new Promise((r) => { resolveFastReq2 = r; });
    });

    const onBarsArrived = vi.fn();
    const { result } = renderHook(() => useCloseScanSync({
      code: '600519', validCode: true, isOpen: true, onDailyBarsArrived: onBarsArrived,
    }));

    // 1. 发起第1次刷新（较慢）
    let p1!: Promise<any>;
    act(() => { p1 = result.current.refreshDiagnostic(); });
    expect(result.current.isChecking).toBe(true);

    // 2. 发起第2次刷新（较快）
    let p2!: Promise<any>;
    act(() => { p2 = result.current.refreshDiagnostic(); });
    expect(result.current.isChecking).toBe(true);

    // 3. 第2次请求先返回（带更新的日K，末根价格 188.88）
    const newBars = baseBars.map((b, i) =>
      i === baseBars.length - 1 ? { ...b, close: 188.88 } : b
    );
    await act(async () => {
      resolveFastReq2(newBars);
      await p2;
    });

    // 核心硬门槛：第2次请求获胜并结束忙碌态，页面采纳新数据
    expect(result.current.isChecking).toBe(false);
    expect(onBarsArrived).toHaveBeenLastCalledWith(newBars);

    // 4. 此时第1次慢请求后返回旧日K（或返回失败），绝不能覆盖第2次的新数据，绝不能冲掉终态
    await act(async () => {
      resolveSlowReq1(baseBars);
      await p1;
    });

    expect(onBarsArrived).toHaveBeenLastCalledWith(newBars);
    expect(result.current.isChecking).toBe(false);
  });
});
