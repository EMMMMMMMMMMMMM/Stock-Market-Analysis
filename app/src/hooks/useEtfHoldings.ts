import { useEffect, useState } from 'react';
import { fetchEtfHoldings, fetchHoldingQuotes, type EtfHoldings, type HoldingQuote } from '../api/etfHoldings';

/** 名单与行情独立三态，首轮换股立即隔离旧结果。 */
export function useEtfHoldings(code: string) {
  const [reload, setReload] = useState(0);
  const [quoteReload, setQuoteReload] = useState(0);
  const [list, setList] = useState<{ code: string; data: EtfHoldings | null; failed: boolean } | null>(null);
  const [quote, setQuote] = useState<{ code: string; data: Record<string, HoldingQuote>; state: 'loading' | 'ok' | 'fail'; fetchedAt?: string } | null>(null);
  const current = list?.code === code ? list : null;
  const currentQuote = quote?.code === code ? quote : null;
  const data = current?.data ?? null;
  useEffect(() => {
    const ctrl = new AbortController();
    setList(null);
    setQuote(null);
    fetchEtfHoldings(code, ctrl.signal).then(result => { if (!ctrl.signal.aborted) setList({ code, data: result, failed: false }); })
      .catch(() => { if (!ctrl.signal.aborted) setList({ code, data: null, failed: true }); });
    return () => ctrl.abort();
  }, [code, reload]);
  useEffect(() => {
    if (!data?.items.length) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      setQuote(prev => prev?.code === code && prev.state === 'ok' ? prev : { code, data: {}, state: 'loading' });
      try {
        const result = await fetchHoldingQuotes(data.items, ctrl.signal);
        if (!ctrl.signal.aborted) setQuote({ code, data: result, state: 'ok', fetchedAt: new Date().toISOString() });
      } catch {
        if (!ctrl.signal.aborted) setQuote({ code, data: {}, state: 'fail' });
      }
      if (!ctrl.signal.aborted) timer = setTimeout(poll, 30_000);
    };
    void poll();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [code, data, quoteReload]);
  return { data, state: current?.failed ? 'fail' as const : data ? 'ok' as const : 'loading' as const, quote: currentQuote, retry: () => setReload(n => n + 1), retryQuotes: () => setQuoteReload(n => n + 1) };
}
