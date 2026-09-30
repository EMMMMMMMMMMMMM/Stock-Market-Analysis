import { useEffect, useRef } from 'react';
import { fetchIntraday } from '../api/market';
import { getShanghaiMarketSession, toShanghaiDate } from '../core/quant';
import type { IntradayItem } from '../core/types';

const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 30_000, 30_000];

/** 仅接受今日且时间已经发生的分钟点。 */
export function hasCurrentIntradayMinute(bars: IntradayItem[] | null, tradeDate: string, now: Date): boolean {
  const shNow = toShanghaiDate(now);
  const hhmm = `${String(shNow.getHours()).padStart(2, '0')}:${String(shNow.getMinutes()).padStart(2, '0')}`;
  return (bars || []).some((bar) => (!bar.date || bar.date === tradeDate) && bar.time <= hhmm);
}

/** 诊断抽屉处于非分时图时，在首个有效分钟点就绪后补拉一次。 */
export function useDiagnosticIntradayCatchup({
  code,
  enabled,
  bars,
  onBars,
}: {
  code: string;
  enabled: boolean;
  bars: IntradayItem[] | null;
  onBars: (bars: IntradayItem[]) => void;
}): void {
  const barsRef = useRef(bars);
  barsRef.current = bars;
  const onBarsRef = useRef(onBars);
  onBarsRef.current = onBars;

  useEffect(() => {
    if (!enabled) return;
    const session = getShanghaiMarketSession();
    if (!session.isTradingDay || (session.session !== 'preopen' && session.session !== 'intraday')) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retryIndex = 0;
    const controller = new AbortController();

    const attempt = async () => {
      if (cancelled) return;
      const now = new Date();
      if (hasCurrentIntradayMinute(barsRef.current, session.tradeDate, now)) {
        // 盘前缓存的 09:30 点刚成为有效点时，通知抽屉完成一次版本切换。
        onBarsRef.current?.([...(barsRef.current || [])]);
        return;
      }
      try {
        const next = await fetchIntraday(code, controller.signal);
        if (cancelled) return;
        if (hasCurrentIntradayMinute(next, session.tradeDate, new Date())) {
          onBarsRef.current?.(next);
          return;
        }
      } catch {
        if (cancelled) return;
      }
      if (retryIndex < RETRY_DELAYS_MS.length) {
        timer = setTimeout(attempt, RETRY_DELAYS_MS[retryIndex++]);
      }
    };

    const shNow = toShanghaiDate(new Date());
    const msSinceMidnight = ((shNow.getHours() * 60 + shNow.getMinutes()) * 60 + shNow.getSeconds()) * 1000 + shNow.getMilliseconds();
    const openMinuteMs = (9 * 3600 + 30 * 60 + 2) * 1000;
    if (msSinceMidnight < openMinuteMs) {
      timer = setTimeout(attempt, openMinuteMs - msSinceMidnight);
    } else if (!hasCurrentIntradayMinute(barsRef.current, session.tradeDate, new Date())) {
      void attempt();
    }

    return () => {
      cancelled = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [code, enabled]);
}
