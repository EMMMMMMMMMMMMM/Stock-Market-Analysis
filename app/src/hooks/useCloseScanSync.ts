/**
 * 收盘扫描状态同步与日 K 原子刷新 Hook
 * 依据 P1 修复规范：
 * 1. 抽屉打开时持续监听时段转换，盘中将下一次检查安排在 15:00:01（以不超过60秒为保底心跳），收盘未确认前以 5 秒节奏轮询；
 * 2. 确认扫描完成后，原子化拉取并核验日 K 线；日 K 非空且有效后，才同步设置收盘确认日期并派发更新；
 * 3. 换股或关闭抽屉时立即取消定时器并丢弃在途响应，彻底杜绝跨代码写入与旧闭包调用。
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { dailyBarFingerprint, getShanghaiMarketSession, toShanghaiDate } from '../core/quant';
import { fetchEngineStatus } from '../api/engine';
import { fetchDailyKLine } from '../api/market';
import { withRequestDeadline } from '../api/requestDeadline';
import type { KLineItem } from '../core/types';

export type RefreshDiagnosticStatus = 'updated' | 'unchanged' | 'failed';

export interface RefreshDiagnosticResult {
  status: RefreshDiagnosticStatus;
  message?: string;
}

/** 规范化刷新结果，便于调用方统一提取状态与错误信息 */
export function resolveRefreshDiagnosticStatus(res: unknown): RefreshDiagnosticResult {
  if (typeof res === 'object' && res !== null && 'status' in res) {
    const r = res as RefreshDiagnosticResult;
    return { status: r.status, message: r.message };
  }
  if (typeof res === 'string') {
    return { status: res as RefreshDiagnosticStatus };
  }
  return { status: res ? 'updated' : 'failed' };
}

export interface UseCloseScanSyncOptions {
  code: string;
  validCode: boolean;
  isOpen: boolean;
  onDailyBarsArrived?: (bars: KLineItem[]) => void;
  onDailyStateChange?: (state: 'loading' | 'ok' | 'fail') => void;
}

export interface UseCloseScanSyncReturn {
  engineCloseDate: string | null;
  refreshKey: number;
  refreshDiagnostic: () => Promise<RefreshDiagnosticResult>;
  isChecking: boolean;
  error: string | null;
}

/** 核验日 K 数组是否有效且末根确实属于目标交易日（且 OHLCV 数据完整有效） */
export function checkTargetDailyKCompletion(
  bars: KLineItem[] | null | undefined,
  targetDate: string
): boolean {
  if (!bars || bars.length === 0) return false;
  const latest = bars[bars.length - 1];
  const barDate = (latest.date || (latest as any).tradeDate || '').slice(0, 10);
  if (barDate !== targetDate) return false;
  return (
    typeof latest.close === 'number' &&
    latest.close > 0 &&
    typeof latest.open === 'number' &&
    latest.open > 0 &&
    typeof latest.high === 'number' &&
    latest.high > 0 &&
    typeof latest.low === 'number' &&
    latest.low > 0 &&
    typeof latest.volume === 'number' &&
    latest.volume > 0
  );
}

export function useCloseScanSync({
  code,
  validCode,
  isOpen,
  onDailyBarsArrived,
  onDailyStateChange,
}: UseCloseScanSyncOptions): UseCloseScanSyncReturn {
  const [engineCloseDate, setEngineCloseDate] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState<number>(0);
  const [isChecking, setIsChecking] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // 1. 标的代码与抽屉生命周期序号（仅在换股或卸载时递增，用于全域阻断旧标的任何在途请求）
  const currentCodeRef = useRef(code);
  currentCodeRef.current = code;
  const scopeIdRef = useRef(0);

  // 2. 独立的手动刷新序号（仅用于多次手动连续点击时只采纳最后一次，与自动轮询彻底解耦）
  const manualSeqRef = useRef(0);

  // 3. 当前标的收盘完结确认键（格式：`${symbol}_${targetTradeDate}`，跨日自然失效，杜绝锁死次日）
  const confirmedKeyRef = useRef<string | null>(null);

  // 4. 最近一次确认同步的完整日 K 指纹，用于自动与手动竞争防抖
  const lastSyncedFingerprintRef = useRef<string | null>(null);

  // 回调引用保鲜，避免因父组件重传回调导致定时器震荡重置
  const onBarsRef = useRef(onDailyBarsArrived);
  onBarsRef.current = onDailyBarsArrived;
  const onStateRef = useRef(onDailyStateChange);
  onStateRef.current = onDailyStateChange;

  // 换股隔离：代码改变时立即重置状态，递增生命周期序号废弃旧标的全部在途请求
  useEffect(() => {
    scopeIdRef.current++;
    confirmedKeyRef.current = null;
    lastSyncedFingerprintRef.current = null;
    setEngineCloseDate(null);
    setError(null);
    setIsChecking(false);
  }, [code]);

  // 跨时段持续监听与收盘扫描自动轮询
  useEffect(() => {
    if (!isOpen || !validCode) return;

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const targetCode = code;

    const runCheck = async () => {
      const thisScopeId = scopeIdRef.current;
      if (cancelled || thisScopeId !== scopeIdRef.current || targetCode !== currentCodeRef.current) return;

      try {
        const sessionInfo = getShanghaiMarketSession();
        const { isTradingDay, tradeDate: targetDate, session } = sessionInfo;
        const currentConfirmKey = `${targetCode}_${targetDate}`;

        // 1. 周末或法定节假日（非交易日）
        if (!isTradingDay) {
          try {
            const st = await withRequestDeadline((signal) => fetchEngineStatus(signal), '收盘状态请求超时');
            if (cancelled || thisScopeId !== scopeIdRef.current || targetCode !== currentCodeRef.current) return;
            const scanDate = st?.persisted?.closeScanDate ?? null;
            if (scanDate) {
              setEngineCloseDate(scanDate);
              // 注意：非交易日展示历史扫描日期时，严禁设置 confirmedKeyRef 锁死下一交易日
            }
          } catch {}
          // 非交易日以 60 秒心跳保底，以便跨日到周一时自然恢复检查
          pollTimer = setTimeout(runCheck, 60_000);
          return;
        }

        // 若今日收盘已确认完结（可能由手动刷新或上一轮自动确认完成）
        if (confirmedKeyRef.current === currentConfirmKey) {
          // 今日已确认完结，安排 60 秒保底心跳；若页面保持打开到次日，心跳唤醒时 targetDate 变化自然恢复检查
          pollTimer = setTimeout(runCheck, 60_000);
          return;
        }

        // 2. 工作日盘中或开盘前（尚未到达 15:00 收盘时点）
        if (session === 'intraday' || session === 'preopen') {
          const shNow = toShanghaiDate(new Date());
          const h = shNow.getHours();
          const m = shNow.getMinutes();
          const s = shNow.getSeconds();
          const ms = shNow.getMilliseconds();
          // 计算距离今日 15:00:01 的剩余毫秒数
          const msTo15 = ((15 - h) * 3600 - m * 60 - s) * 1000 - ms + 1000;
          // 心跳定时器：盘中不频繁轮询，但精确安排在 15:00:01 到达（最大不超过 60 秒心跳保底以应对系统休眠恢复）
          const delay = Math.max(5000, Math.min(msTo15 > 0 ? msTo15 : 5000, 60_000));
          pollTimer = setTimeout(runCheck, delay);
          return;
        }

        // 3. 工作日已进入收盘态（session === 'close'）
        const st = await withRequestDeadline((signal) => fetchEngineStatus(signal), '收盘状态请求超时');
        if (cancelled || thisScopeId !== scopeIdRef.current || targetCode !== currentCodeRef.current) return;
        if (confirmedKeyRef.current === currentConfirmKey) return;

        const scanDate = st?.persisted?.closeScanDate ?? null;
        const isScanConfirmed = !!(scanDate && scanDate.slice(0, 10) === targetDate);

        if (isScanConfirmed) {
          // 服务端已权威落盘：原子化拉取最新日 K 线并严格核验
          const newBars = await withRequestDeadline((signal) => fetchDailyKLine(targetCode, 320, signal), '日K请求超时');
          if (cancelled || thisScopeId !== scopeIdRef.current || targetCode !== currentCodeRef.current) return;
          if (confirmedKeyRef.current === currentConfirmKey) return;

          // 核心校验：必须包含今日已完结且 OHLCV 有效的日 K，方可确认收盘
          // 严禁在末根仍为昨日滞后 K 时提前结束轮询，必须持续重试直到行情源刷新出今日有效完整日 K
          if (checkTargetDailyKCompletion(newBars, targetDate)) {
            const latestBar = newBars[newBars.length - 1];
            const fp = `${targetCode}_${dailyBarFingerprint(latestBar)}_scan:${scanDate}`;
            confirmedKeyRef.current = currentConfirmKey;
            lastSyncedFingerprintRef.current = fp;
            onBarsRef.current?.(newBars);
            onStateRef.current?.('ok');
            setEngineCloseDate(scanDate);
            setRefreshKey((k) => k + 1);
            // 成功完成今日收盘确认与日K同步后，排定 60 秒保底心跳静默等待跨日
            pollTimer = setTimeout(runCheck, 60_000);
            return;
          }

          // 若日 K 为空、异常或末根滞后于 targetDate，不确认收盘，5 秒后继续重试拉取
          pollTimer = setTimeout(runCheck, 5000);
          return;
        }

        // 服务端尚未完成扫描（如 15:01 刚收盘，扫描引擎通常在 15:05 完成）
        if (scanDate !== engineCloseDate) {
          setEngineCloseDate(scanDate);
        }
        pollTimer = setTimeout(runCheck, 5000);
      } catch {
        if (!cancelled && thisScopeId === scopeIdRef.current && targetCode === currentCodeRef.current) {
          pollTimer = setTimeout(runCheck, 5000);
        }
      }
    };

    runCheck();

    return () => {
      cancelled = true;
      scopeIdRef.current++;
      setIsChecking(false);
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [isOpen, code, validCode]);

  // 手动原子刷新诊断：原子化拉取 {scanDate, dailyBars}，校验通过后一次性派发更新
  const refreshDiagnostic = useCallback(async (): Promise<RefreshDiagnosticResult> => {
    if (!validCode) return { status: 'failed', message: '标的代码无效' };
    const targetCode = code;
    const thisScopeId = scopeIdRef.current;
    const thisManualSeq = ++manualSeqRef.current;
    setIsChecking(true);
    setError(null);

    try {
      const sessionInfo = getShanghaiMarketSession();
      const targetDate = sessionInfo.tradeDate;
      const session = sessionInfo.session;

      // 1. 并发请求最新服务端状态与最新日 K 线
      const [st, newBars] = await Promise.all([
        withRequestDeadline((signal) => fetchEngineStatus(signal), '收盘状态请求超时').catch(() => null),
        withRequestDeadline((signal) => fetchDailyKLine(targetCode, 320, signal), '日K请求超时').catch(() => null),
      ]);

      // 强校验：在途期间若换股或发起新的手动刷新，立刻丢弃，绝不写入新股票或旧状态！
      if (thisScopeId !== scopeIdRef.current || thisManualSeq !== manualSeqRef.current || targetCode !== currentCodeRef.current) {
        return { status: 'failed', message: '标的已切换或请求已失效' };
      }

      // 2. 严格核验日 K 线：空数据或接口失败时绝不伪装确认收盘
      if (!newBars || newBars.length === 0) {
        const msg = '未获取到有效日K行情数据，请稍后重试';
        setError(msg);
        onStateRef.current?.('fail');
        return { status: 'failed', message: msg };
      }

      // 3. 校验收盘扫描状态与末根日期对齐
      const scanDate = st?.persisted?.closeScanDate ?? null;
      const isScanConfirmed = !!(scanDate && scanDate.slice(0, 10) === targetDate);
      const isTodayKArrived = checkTargetDailyKCompletion(newBars, targetDate);

      const latestBar = newBars[newBars.length - 1];
      const currentConfirmKey = `${targetCode}_${targetDate}`;
      const currentFp = `${targetCode}_${dailyBarFingerprint(latestBar)}_scan:${scanDate}`;
      const isAlreadyConfirmed = confirmedKeyRef.current === currentConfirmKey;

      // 4. 防慢响应倒灌与日K核验：
      // 若今日收盘已经确认完结（无论是由自动轮询还是更早的手动刷新确认）
      if (isAlreadyConfirmed) {
        // 如果较慢的手动请求返回的不是今日有效日K（例如行情源返回滞后的昨日K）或扫描未就绪，
        // 说明该响应已陈旧过期，绝不能倒退覆盖页面日K，绝不能清空已确认的收盘日期，丢弃并保持已确认状态！
        if (!isScanConfirmed || !isTodayKArrived) {
          return { status: 'unchanged', message: '已是最新收盘数据，忽略滞后行情响应' };
        }

        // 相同日K仅跳过页面写入；主动刷新仍重新诊断其他数据源
        if (lastSyncedFingerprintRef.current === currentFp) {
          onStateRef.current?.('ok');
          setRefreshKey((k) => k + 1);
          return { status: 'unchanged' };
        }

        // 行情源确有更新（例如收盘价/成交量经行情源校正），确有变化的完整日 K 才更新写入页面
        lastSyncedFingerprintRef.current = currentFp;
        onBarsRef.current?.(newBars);
        onStateRef.current?.('ok');
        setEngineCloseDate(scanDate);
        setRefreshKey((k) => k + 1);
        return { status: 'updated' };
      }

      // 今日尚未确认完结（盘中，或收盘后日K/扫描正在到达中）：
      if (isScanConfirmed && isTodayKArrived) {
        // 本次手动响应促成了今日收盘确认
        confirmedKeyRef.current = currentConfirmKey;
        lastSyncedFingerprintRef.current = currentFp;
        onBarsRef.current?.(newBars);
        onStateRef.current?.('ok');
        setEngineCloseDate(scanDate);
        setRefreshKey((k) => k + 1);
        return { status: 'updated' };
      }

      // 今日未达到收盘确认条件（如盘中，或收盘但行情源今日完整日K尚未产出）：
      // 先核验通过且确为有效日 K 后才写入页面
      const isSameBar = lastSyncedFingerprintRef.current === currentFp;
      lastSyncedFingerprintRef.current = currentFp;
      onBarsRef.current?.(newBars);
      onStateRef.current?.('ok');
      setEngineCloseDate(null);
      if (session === 'close' && !isTodayKArrived) {
        const msg = '行情源今日完整日K尚未产出，已加载最新历史日K，系统将在收盘确认后自动重试';
        setError(msg);
        setRefreshKey((k) => k + 1);
        return { status: 'unchanged', message: msg };
      }
      setRefreshKey((k) => k + 1);
      return { status: isSameBar ? 'unchanged' : 'updated' };
    } catch (err: any) {
      const msg = err.message || '刷新诊断失败';
      if (thisScopeId === scopeIdRef.current && thisManualSeq === manualSeqRef.current && targetCode === currentCodeRef.current) {
        setError(msg);
      }
      return { status: 'failed', message: msg };
    } finally {
      if (thisScopeId === scopeIdRef.current && thisManualSeq === manualSeqRef.current && targetCode === currentCodeRef.current) {
        setIsChecking(false);
      }
    }
  }, [code, validCode]);

  return {
    engineCloseDate,
    refreshKey,
    refreshDiagnostic,
    isChecking,
    error,
  };
}
