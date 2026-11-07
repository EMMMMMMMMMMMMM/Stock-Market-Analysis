// @vitest-environment happy-dom
/**
 * useCloseScanSync Hook 单元测试
 * 依据 P1 修复要求验证：
 * 1. 抽屉在收盘前（如 14:59）打开并保持开启时，能够持续监听并在 15:00 后自动轮询收盘扫描；
 * 2. 服务端扫描完成（15:05）后，原子化拉取新日 K 并核验，仅在日 K 有效且末根等于今日目标交易日时更新 engineCloseDate 并递增 refreshKey；
 * 3. 扫描已确认但行情源日 K 滞后（末根仍为昨日）或为空时，拒绝提前终止轮询，保持待更新并调度重试；
 * 4. 换股与关闭抽屉时立即取消定时器，递增请求序号，杜绝自动轮询与手动刷新的在途结果写入新股票；
 * 5. 手动 refreshDiagnostic 原子刷新核验：数据滞后或异常时绝不误认今日收盘完结，代码切换时在途结果立即失效。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCloseScanSync, checkTargetDailyKCompletion } from '../useCloseScanSync';
import * as quantModule from '../../core/quant';
import * as engineApi from '../../api/engine';
import * as marketApi from '../../api/market';
import type { KLineItem } from '../../core/types';

describe('useCloseScanSync Hook 跨时段收盘扫描同步与原子刷新测试', () => {
  const dummyYesterdayBars: KLineItem[] = [
    { date: '2026-09-27', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
    { date: '2026-09-28', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
  ];

  const dummyTodayBars: KLineItem[] = [
    { date: '2026-09-28', open: 10.2, close: 10.5, high: 10.8, low: 10.0, volume: 12000 },
    { date: '2026-09-29', open: 10.5, close: 11.2, high: 11.5, low: 10.3, volume: 15000 },
  ];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
  });

  it('checkTargetDailyKCompletion 严格校验末根日期是否等于今日目标交易日且 OHLCV 有效', () => {
    const today = '2026-09-29';
    // 空数组
    expect(checkTargetDailyKCompletion([], today)).toBe(false);
    // 末根为昨日滞后 K
    expect(checkTargetDailyKCompletion(dummyYesterdayBars, today)).toBe(false);
    // 末根为今日有效 K
    expect(checkTargetDailyKCompletion(dummyTodayBars, today)).toBe(true);
    // 今日 K 但 volume 为 0
    const zeroVolBars: KLineItem[] = [
      { date: '2026-09-29', open: 10, close: 10.5, high: 10.8, low: 9.8, volume: 0 },
    ];
    expect(checkTargetDailyKCompletion(zeroVolBars, today)).toBe(false);
  });

  it('主动刷新双源永久挂起8秒后结束加载，下一次源恢复可成功刷新', async () => {
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close', isTradingDay: true, tradeDate: '2026-09-29', minuteOfDay: 920,
      timeStr: '15:20', triggerPriceType: 'close', latestCompletedTradeDate: '2026-09-29',
    });
    const engine = vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue({ persisted: { closeScanDate: '2026-09-29' } } as never);
    const daily = vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(dummyTodayBars);
    const { result, unmount } = renderHook(() => useCloseScanSync({ code: '600519', validCode: true, isOpen: false }));
    let pending!: Promise<any>;
    act(() => { pending = result.current.refreshDiagnostic(); });
    expect(result.current.isChecking).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect((await pending).status).toBe('failed');
    expect(result.current.isChecking).toBe(false);
    expect(engine.mock.calls[0][0]?.aborted).toBe(true);
    expect(daily.mock.calls[0][2]?.aborted).toBe(true);
    await act(async () => { expect((await result.current.refreshDiagnostic()).status).toBe('updated'); });
    expect(result.current.engineCloseDate).toBe('2026-09-29');
    unmount();
  });

  it('14:59 盘中打开抽屉时安排定时器，并在进入收盘后持续轮询直到 15:05 扫描落盘且今日日 K 到达', async () => {
    const today = '2026-09-29';
    let currentSession: 'intraday' | 'close' = 'intraday';

    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: currentSession,
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: currentSession === 'intraday' ? 899 : 905,
      timeStr: currentSession === 'intraday' ? '14:59:00' : '15:05:00',
      triggerPriceType: currentSession === 'intraday' ? 'last' : 'close',
      latestCompletedTradeDate: '2026-09-28',
    }));

    vi.spyOn(quantModule, 'toShanghaiDate').mockImplementation(() => {
      return new Date('2026-09-29T14:59:00+08:00');
    });

    let scanDate: string | null = '2026-09-28'; // 尚未扫描完成，仍为昨日
    const fetchEngineSpy = vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(async () => ({
      persisted: { closeScanDate: scanDate },
    } as any));

    const fetchDailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => dummyTodayBars);

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(
      (props) => useCloseScanSync(props),
      {
        initialProps: {
          code: 'sh600519',
          validCode: true,
          isOpen: true,
          onDailyBarsArrived: onBars,
          onDailyStateChange: onState,
        },
      }
    );

    expect(result.current.engineCloseDate).toBeNull();
    expect(result.current.refreshKey).toBe(0);
    expect(fetchEngineSpy).not.toHaveBeenCalled();

    // 推进时间到 15:00:01，时段转为 close，但尚未完成 15:05 扫描
    currentSession = 'close';
    await act(async () => {
      vi.advanceTimersByTime(61_000);
    });

    expect(fetchEngineSpy).toHaveBeenCalled();
    expect(fetchDailySpy).not.toHaveBeenCalled();
    expect(result.current.refreshKey).toBe(0);

    // 模拟 15:05 服务端扫描落盘完成
    scanDate = '2026-09-29';
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(fetchDailySpy).toHaveBeenCalledWith('sh600519', 320, expect.any(AbortSignal));
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
    expect(onState).toHaveBeenCalledWith('ok');
    expect(result.current.engineCloseDate).toBe('2026-09-29');
    expect(result.current.refreshKey).toBe(1);

    // 确认收盘后结束轮询，后续不再重复请求
    const callCountAfterConfirm = fetchDailySpy.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(fetchDailySpy.mock.calls.length).toBe(callCountAfterConfirm);
  });

  it('扫描已确认但行情源仅返回昨日 K 时，严禁过早终止轮询，持续重试直到今日有效 K 到达', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 906,
      timeStr: '15:06:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    });

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: today },
    } as any);

    // 阶段1：行情源有数据但末根仅为昨日 K（数据滞后）
    let currentBars: KLineItem[] = dummyYesterdayBars;
    const fetchDailySpy = vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => currentBars);

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    await act(async () => {
      // 首次触发检查
    });

    // 核心断言：虽然数组非空且服务端已扫描确认，但末根滞后，绝不能提前确认收盘或结束轮询！
    expect(result.current.engineCloseDate).toBeNull();
    expect(result.current.refreshKey).toBe(0);
    expect(onBars).not.toHaveBeenCalled();

    // 阶段2：5秒后轮询再次触发，行情源仍为昨日 K
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current.engineCloseDate).toBeNull();
    expect(result.current.refreshKey).toBe(0);

    // 阶段3：行情源延迟结束，刷新出包含今日的完整有效日 K
    currentBars = dummyTodayBars;
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    // 此时日 K 末根为今日且有效，正式确认收盘并结束轮询
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.refreshKey).toBe(1);
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
    expect(onState).toHaveBeenCalledWith('ok');

    // 轮询不再继续触发
    const totalCalls = fetchDailySpy.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });
    expect(fetchDailySpy.mock.calls.length).toBe(totalCalls);
  });

  it('手动 refreshDiagnostic 在途期间换股，旧在途日 K 严禁写入新股票回调', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 906,
      timeStr: '15:06:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    });

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: today },
    } as any);

    const barsStockA: KLineItem[] = [
      { date: '2026-09-28', open: 1000, close: 1050, high: 1060, low: 990, volume: 1000 },
      { date: '2026-09-29', open: 1050, close: 1100, high: 1120, low: 1040, volume: 1200 },
    ];
    let resolveDailyStockA: ((bars: KLineItem[]) => void) | null = null;
    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation((c) => {
      if (c === 'sh600519') {
        return new Promise((resolve) => {
          resolveDailyStockA = resolve;
        });
      }
      return new Promise(() => {}); // 股票 B 请求在途挂起，不干扰断言
    });

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result, rerender } = renderHook(
      (props) => useCloseScanSync(props),
      {
        initialProps: {
          code: 'sh600519',
          validCode: true,
          isOpen: true,
          onDailyBarsArrived: onBars,
          onDailyStateChange: onState,
        },
      }
    );

    // 触发股票 A 的手动刷新
    let refreshPromise: Promise<any>;
    act(() => {
      refreshPromise = result.current.refreshDiagnostic();
    });

    // 在股票 A 在途等待响应期间，用户快速切换路由至股票 B (sz159242)
    rerender({
      code: 'sz159242',
      validCode: true,
      isOpen: true,
      onDailyBarsArrived: onBars,
      onDailyStateChange: onState,
    });

    // 此时股票 A 的网络请求延迟返回
    let refreshResult: any;
    await act(async () => {
      resolveDailyStockA?.(barsStockA);
      refreshResult = await refreshPromise;
    });

    // 核心断言：股票 A 的迟到数据被强校验丢弃，refreshDiagnostic 返回 failed，绝不能触发 onBars 写入股票 B！
    expect(refreshResult.status).toBe('failed');
    expect(onBars).not.toHaveBeenCalled();
    expect(result.current.engineCloseDate).toBeNull();
  });

  it('手动 refreshDiagnostic：末根日 K 滞后时保持待更新并给出明确提示，今日 K 到齐后正式确认', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 906,
      timeStr: '15:06:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    });

    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: today },
    } as any);

    let currentBars: KLineItem[] = dummyYesterdayBars;
    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => currentBars);

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: false,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    // 1. 行情源日 K 滞后测试：末根仅为昨日 K
    let ok: any;
    await act(async () => {
      ok = await result.current.refreshDiagnostic();
    });

    // 数据已加载但收盘日K滞后，状态为 unchanged，engineCloseDate 严格为 null（不伪装收盘完结），给出滞后提示
    expect(ok.status).toBe('unchanged');
    expect(result.current.engineCloseDate).toBeNull();
    expect(result.current.error).toContain('行情源今日完整日K尚未产出');
    expect(onBars).toHaveBeenCalledWith(dummyYesterdayBars);

    // 2. 行情源刷新出今日有效 K
    currentBars = dummyTodayBars;
    await act(async () => {
      ok = await result.current.refreshDiagnostic();
    });

    expect(ok.status).toBe('updated');
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.error).toBeNull();
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
  });

  it('并发竞争场景A：15:01 自动轮询挂起期间触发手动刷新，自动轮询响应后继续排定 5 秒定时器，15:05 服务端扫描完成自动完成收盘确认', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 901,
      timeStr: '15:01:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: '2026-09-28',
    });

    let currentScanDate: string | null = '2026-09-28'; // 15:01 尚未扫描完成
    let resolveEngineStatus1: ((val: any) => void) | null = null;
    let engineCallCount = 0;

    vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(() => {
      engineCallCount++;
      if (engineCallCount === 1) {
        // 让第一次自动轮询的 engineStatus 请求挂起
        return new Promise((resolve) => {
          resolveEngineStatus1 = resolve;
        });
      }
      return Promise.resolve({
        persisted: { closeScanDate: currentScanDate },
      } as any);
    });

    let currentBars = dummyYesterdayBars;
    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => currentBars);

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    // 此时第一次自动轮询发起，挂起在 resolveEngineStatus1
    expect(engineCallCount).toBe(1);

    // 在自动轮询挂起期间，用户点击“刷新诊断”
    let manualPromise: Promise<any>;
    act(() => {
      manualPromise = result.current.refreshDiagnostic();
    });

    // 手动刷新完成（此时扫描未完成，未确认收盘）
    await act(async () => {
      await manualPromise;
    });
    expect(result.current.engineCloseDate).toBeNull();

    // 此时挂起的第一次自动轮询请求 resolve 返回
    await act(async () => {
      resolveEngineStatus1?.({
        persisted: { closeScanDate: currentScanDate },
      });
    });

    // 核心断言：自动轮询没有因为手动刷新的发生而中断退出，而是继续排定了 5 秒定时器！
    // 模拟到 15:05，服务端完成扫描，且日 K 产出今日有效 K
    currentScanDate = today;
    currentBars = dummyTodayBars;

    // 前进 5 秒触发下一次自动轮询
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    // 核心断言：15:05 自动轮询成功执行，确认今日收盘，并通知回调！
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.refreshKey).toBeGreaterThan(0);
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
    expect(onState).toHaveBeenCalledWith('ok');
  });

  it('并发竞争场景B：自动轮询已排定定时器期间触发较慢的手动刷新，定时器先执行自动检查，较慢的手动刷新返回时不被轮询丢弃', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockReturnValue({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: today,
    });

    // 服务端已于 15:05 完成扫描
    vi.spyOn(engineApi, 'fetchEngineStatus').mockResolvedValue({
      persisted: { closeScanDate: today },
    } as any);

    let resolveSlowManualDaily: ((bars: KLineItem[]) => void) | null = null;
    let dailyCallCount = 0;

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(() => {
      dailyCallCount++;
      if (dailyCallCount === 1) {
        // 自动轮询第 1 次运行：日 K 暂未产出（返回昨日滞后 K），排定 5 秒定时器
        return Promise.resolve(dummyYesterdayBars);
      }
      if (dailyCallCount === 2) {
        // 手动刷新发起的日 K 请求：网络延迟挂起
        return new Promise((resolve) => {
          resolveSlowManualDaily = resolve;
        });
      }
      // 后续自动轮询请求
      return Promise.resolve(dummyYesterdayBars);
    });

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    // 自动轮询首次运行完成：日 K 滞后，未确认收盘，排定 5 秒定时器
    await act(async () => {});
    expect(result.current.engineCloseDate).toBeNull();

    // 在第 2 秒时，用户点击手动刷新
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    let manualPromise: Promise<any>;
    act(() => {
      manualPromise = result.current.refreshDiagnostic();
    });

    // 在手动刷新仍挂起期间，第 5 秒定时器触发自动轮询 runCheck
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });

    // 随后手动刷新的慢日 K 响应终于到达，返回今日完整日 K
    let manualOk: any;
    await act(async () => {
      resolveSlowManualDaily?.(dummyTodayBars);
      manualOk = await manualPromise;
    });

    // 核心断言：手动刷新未被自动轮询的运行视作过期丢弃，成功确认收盘！
    expect(manualOk.status).toBe('updated');
    expect(result.current.engineCloseDate).toBe(today);
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
    expect(onState).toHaveBeenCalledWith('ok');
  });

  it('周五收盘确认后抽屉保持打开跨过周末到周一，心跳定时器唤醒并恢复检查，周一收盘扫描完成后只更新一次最终快照', async () => {
    let currentDay = '2026-09-25'; // 周五
    let currentSession: 'intraday' | 'close' = 'close';

    const fridayBars: KLineItem[] = [
      { date: '2026-09-24', open: 10, close: 10.2, high: 10.5, low: 9.8, volume: 10000 },
      { date: '2026-09-25', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
    ];

    const mondayBars: KLineItem[] = [
      { date: '2026-09-25', open: 10.2, close: 10.8, high: 11.0, low: 10.0, volume: 15000 },
      { date: '2026-09-28', open: 10.8, close: 11.5, high: 11.8, low: 10.5, volume: 18000 },
    ];

    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: currentSession,
      isTradingDay: true,
      tradeDate: currentDay,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: currentDay,
    }));

    vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(async () => ({
      persisted: { closeScanDate: currentDay },
    } as any));

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => {
      return currentDay === '2026-09-25' ? fridayBars : mondayBars;
    });

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    // 周五首次运行，完成周五确认
    await act(async () => {});
    expect(result.current.engineCloseDate).toBe('2026-09-25');
    expect(result.current.refreshKey).toBe(1);

    // 跨过周末保持打开：推进时间到周一 15:05
    currentDay = '2026-09-28';
    currentSession = 'close';

    // 唤醒 60 秒心跳保底定时器
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    // 核心断言：检测到目标交易日变更为周一，心跳定时器顺利发起拉取并只更新一次最终快照
    expect(result.current.engineCloseDate).toBe('2026-09-28');
    expect(result.current.refreshKey).toBe(2);
    expect(onBars).toHaveBeenLastCalledWith(mondayBars);
  });

  it('周一收盘确认后关闭抽屉，次日重新打开抽屉不被前一日确认键阻断，次日收盘扫描完成顺利确认', async () => {
    let currentDay = '2026-09-28';
    const mondayBars: KLineItem[] = [
      { date: '2026-09-25', open: 10, close: 10.5, high: 10.8, low: 9.8, volume: 10000 },
      { date: '2026-09-28', open: 10.5, close: 11.0, high: 11.2, low: 10.3, volume: 12000 },
    ];
    const tuesdayBars: KLineItem[] = [
      { date: '2026-09-28', open: 10.5, close: 11.0, high: 11.2, low: 10.3, volume: 12000 },
      { date: '2026-09-29', open: 11.0, close: 11.8, high: 12.0, low: 10.9, volume: 16000 },
    ];

    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: currentDay,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: currentDay,
    }));

    vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(async () => ({
      persisted: { closeScanDate: currentDay },
    } as any));

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(async () => {
      return currentDay === '2026-09-28' ? mondayBars : tuesdayBars;
    });

    const { result, rerender } = renderHook(
      (props) => useCloseScanSync(props),
      {
        initialProps: {
          code: 'sh600519',
          validCode: true,
          isOpen: true,
        },
      }
    );

    // 周一确认
    await act(async () => {});
    expect(result.current.engineCloseDate).toBe('2026-09-28');
    expect(result.current.refreshKey).toBe(1);

    // 关闭抽屉
    rerender({
      code: 'sh600519',
      validCode: true,
      isOpen: false,
    });

    // 跨到周二
    currentDay = '2026-09-29';

    // 重新打开抽屉
    rerender({
      code: 'sh600519',
      validCode: true,
      isOpen: true,
    });

    await act(async () => {});
    // 核心断言：重新打开未被周一已确认阻断，顺利完成周二收盘确认
    expect(result.current.engineCloseDate).toBe('2026-09-29');
    expect(result.current.refreshKey).toBe(2);
  });

  it('并发竞争场景C：自动先确认，相同指纹的手动响应不重复写日K但主动刷新诊断', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: '2026-09-28',
    }));

    let releaseAutomaticStatus: (() => void) | null = null;
    let statusCalls = 0;
    vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(() => {
      statusCalls++;
      if (statusCalls === 1) {
        return new Promise((resolve) => {
          releaseAutomaticStatus = () => resolve({ persisted: { closeScanDate: today } } as any);
        });
      }
      return Promise.resolve({ persisted: { closeScanDate: today } } as any);
    });

    let resolveSlowManualDaily: ((bars: KLineItem[]) => void) | null = null;
    let callCount = 0;

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // 手动刷新先取得服务端状态，日 K 请求保持挂起
        return new Promise((resolve) => {
          resolveSlowManualDaily = resolve;
        });
      }
      return Promise.resolve(dummyTodayBars);
    });

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
      })
    );

    // 1. 发起较慢的手动刷新
    let manualPromise: Promise<any>;
    act(() => {
      manualPromise = result.current.refreshDiagnostic();
    });

    await act(async () => {});
    // 2. 放行自动轮询，其日 K 后发先至并完成收盘确认
    await act(async () => { releaseAutomaticStatus?.(); });
    await act(async () => {});
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.refreshKey).toBe(1);

    // 3. 此时较慢的手动刷新返回完全相同指纹的日K与scanDate
    let manualOk: any;
    await act(async () => {
      resolveSlowManualDaily?.(dummyTodayBars);
      manualOk = await manualPromise;
    });

    // 日K无变化仍刷新其他诊断源，避免基准或板块恢复后无法补齐，返回 unchanged
    expect(manualOk.status).toBe('unchanged');
    expect(result.current.refreshKey).toBe(2);
  });

  it('并发竞争场景D：自动确认今日日 K 后，较慢的手动请求随后返回滞后的昨日 K 时丢弃，日 K、确认日期与快照均不倒退', async () => {
    const today = '2026-09-29';
    vi.spyOn(quantModule, 'getShanghaiMarketSession').mockImplementation(() => ({
      session: 'close',
      isTradingDay: true,
      tradeDate: today,
      minuteOfDay: 905,
      timeStr: '15:05:00',
      triggerPriceType: 'close',
      latestCompletedTradeDate: '2026-09-28',
    }));

    let releaseAutomaticStatus: (() => void) | null = null;
    let statusCalls = 0;
    vi.spyOn(engineApi, 'fetchEngineStatus').mockImplementation(() => {
      statusCalls++;
      if (statusCalls === 1) {
        return new Promise((resolve) => {
          releaseAutomaticStatus = () => resolve({ persisted: { closeScanDate: today } } as any);
        });
      }
      return Promise.resolve({ persisted: { closeScanDate: today } } as any);
    });

    let resolveSlowManualDaily: ((bars: KLineItem[]) => void) | null = null;
    let callCount = 0;

    vi.spyOn(marketApi, 'fetchDailyKLine').mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // 手动日 K 请求先发，响应保持挂起
        return new Promise((resolve) => {
          resolveSlowManualDaily = resolve;
        });
      }
      return Promise.resolve(dummyTodayBars);
    });

    const onBars = vi.fn();
    const onState = vi.fn();

    const { result } = renderHook(() =>
      useCloseScanSync({
        code: 'sh600519',
        validCode: true,
        isOpen: true,
        onDailyBarsArrived: onBars,
        onDailyStateChange: onState,
      })
    );

    // 1. 发起较慢的手动刷新
    let manualPromise: Promise<any>;
    act(() => {
      manualPromise = result.current.refreshDiagnostic();
    });

    await act(async () => {});
    // 2. 放行自动轮询，先完成收盘确认（写入今日有效日 K）
    await act(async () => { releaseAutomaticStatus?.(); });
    await act(async () => {});
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.refreshKey).toBe(1);
    expect(onBars).toHaveBeenCalledWith(dummyTodayBars);
    expect(onBars).toHaveBeenCalledTimes(1);

    // 3. 此时较慢的手动请求返回了陈旧滞后的昨日日 K
    let manualOk: any;
    await act(async () => {
      resolveSlowManualDaily?.(dummyYesterdayBars);
      manualOk = await manualPromise;
    });

    // 核心硬门槛断言：
    // 1. 慢手动请求被强校验丢弃，返回 unchanged 且不报错；
    // 2. onBars 绝未被再次调用（绝不被昨日滞后 K 覆盖）；
    // 3. engineCloseDate 牢固保持为今日已确认日期，绝不被清空为 null；
    // 4. refreshKey 保持为 1，下游快照绝不倒退！
    expect(manualOk.status).toBe('unchanged');
    expect(manualOk.message).toContain('已是最新收盘数据');
    expect(onBars).toHaveBeenCalledTimes(1);
    expect(onBars).toHaveBeenLastCalledWith(dummyTodayBars);
    expect(result.current.engineCloseDate).toBe(today);
    expect(result.current.refreshKey).toBe(1);
    expect(result.current.error).toBeNull();
  });
});

