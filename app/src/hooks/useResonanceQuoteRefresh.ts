import { useEffect, useRef, useState } from 'react';

/** 报价变动后最多每 30 秒重算一次板块身位，避免三秒报价轮询触发成分股请求风暴。 */
export function useResonanceQuoteRefresh(stockCode: string, changePct?: number, volumeRatio?: number): number {
  const [refreshKey, setRefreshKey] = useState(0);
  const lastRefreshAt = useRef(0);
  const previous = useRef({ stockCode, changePct, volumeRatio });

  useEffect(() => {
    const old = previous.current;
    previous.current = { stockCode, changePct, volumeRatio };
    if (old.stockCode !== stockCode) {
      lastRefreshAt.current = Date.now();
      return;
    }
    if (old.changePct === changePct && old.volumeRatio === volumeRatio) {
      if (lastRefreshAt.current === 0) lastRefreshAt.current = Date.now();
      return;
    }
    const ratioValid = Number.isFinite(volumeRatio) && (volumeRatio ?? 0) > 0;
    const oldRatioValid = Number.isFinite(old.volumeRatio) && (old.volumeRatio ?? 0) > 0;
    if (!Number.isFinite(changePct) || !Number.isFinite(old.changePct) || ratioValid !== oldRatioValid) {
      lastRefreshAt.current = Date.now();
      return;
    }
    const delay = Math.max(0, lastRefreshAt.current + 30_000 - Date.now());
    const timer = window.setTimeout(() => {
      lastRefreshAt.current = Date.now();
      setRefreshKey((key) => key + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [stockCode, changePct, volumeRatio]);

  return refreshKey;
}
