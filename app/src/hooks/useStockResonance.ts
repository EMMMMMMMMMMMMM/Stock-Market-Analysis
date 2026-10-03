import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchStockResonanceData, type StockResonanceResult } from '../api/marketPanels';
import { getShanghaiMarketSession } from '../core/quant/session';
import { invalidateSectorIntraday } from '../api/sectorIntraday';
import { useResonanceQuoteRefresh } from './useResonanceQuoteRefresh';

/** 共振请求、换股隔离与缺项恢复共用入口；每轮缺项最多自动补查三次。 */
export function useStockResonance(
  stockCode: string,
  changePct?: number,
  volumeRatio?: number,
  enabled = true,
  retryTrigger = 0,
) {
  const [state, setState] = useState<{ code: string; data: StockResonanceResult | null; pending: boolean }>({
    code: stockCode, data: null, pending: true,
  });
  const [retryKey, setRetryKey] = useState(0);
  const recoveryAttempts = useRef(0);
  const quote = useRef({ changePct, volumeRatio });
  quote.current = { changePct, volumeRatio };
  const hasChangePct = Number.isFinite(changePct);
  const hasVolumeRatio = Number.isFinite(volumeRatio) && (volumeRatio ?? 0) > 0;
  const quoteRefreshKey = useResonanceQuoteRefresh(stockCode, changePct, volumeRatio);
  const current = state.code === stockCode ? state : { code: stockCode, data: null, pending: true };
  const data = enabled ? current.data : null;
  const pending = enabled && current.pending;

  useEffect(() => { recoveryAttempts.current = 0; }, [stockCode, retryTrigger]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setState((old) => ({ code: stockCode, data: old.code === stockCode ? old.data : null, pending: true }));
    fetchStockResonanceData(stockCode, quote.current.changePct, quote.current.volumeRatio)
      .then((result) => { if (alive) setState({ code: stockCode, data: result, pending: false }); })
      .catch((error: unknown) => {
        if (alive) setState({ code: stockCode, pending: false, data: {
          status: 'source_failed', error: error instanceof Error ? error.message : '网络异常',
        } });
      });
    return () => { alive = false; };
  }, [stockCode, enabled, retryTrigger, hasChangePct, hasVolumeRatio, quoteRefreshKey, retryKey]);

  useEffect(() => {
    if (!enabled || pending || data?.status !== 'success') return;
    if (data.resonance) { recoveryAttempts.current = 0; return; }
    if (recoveryAttempts.current >= 3) return;
    const session = getShanghaiMarketSession();
    // 同步度至少需要30个唯一分钟，早盘直接等到09:59再补查，避免提前耗尽预算
    const awaitingMinutes = data.resonanceMissingReason?.includes('分时同步度');
    const earliestMinute = awaitingMinutes ? 599 : 570;
    const delay = session.isTradingDay && session.minuteOfDay < earliestMinute
      ? Math.max(30_000, (earliestMinute - session.minuteOfDay) * 60_000 + 2_000) : 30_000;
    const timer = window.setTimeout(() => {
      recoveryAttempts.current++;
      setRetryKey((key) => key + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [stockCode, enabled, data, pending, retryKey, retryTrigger]);

  const retry = useCallback(() => {
    if (pending || !enabled) return;
    invalidateSectorIntraday(data?.sectorCode);
    recoveryAttempts.current = 0;
    setRetryKey((key) => key + 1);
  }, [pending, enabled, data?.sectorCode]);

  return { data, pending, retry };
}
