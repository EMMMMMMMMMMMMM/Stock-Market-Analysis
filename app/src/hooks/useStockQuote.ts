import { useEffect, useRef, useState } from 'react';
import { fetchQuotes, isMarketOpen, type LiveQuote } from '../api/market';
import type { QuoteSource } from '../api/dataSources';
import { startFreshPoll } from '../utils/poll';

const quoteOf = (quotes: Record<string, LiveQuote>, code: string) => {
  const quote = quotes[code];
  return quote && Number.isFinite(quote.price) && quote.price > 0 && Number.isFinite(quote.changePct) ? quote : null;
};

/** 报价按代码、选源和刷新版本隔离，切源首帧撤旧，取消迟到结果。 */
export function useStockQuote(code: string, valid: boolean, source: QuoteSource, reload: number) {
  const scope = `${code}|${source}|${reload}|${valid}`;
  const [cache, setCache] = useState<{ scope: string; quote: LiveQuote | null; state: 'loading' | 'ok' | 'fail' } | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    if (!valid) { setCache({ scope, quote: null, state: 'fail' }); return; }
    const ctrl = new AbortController();
    const id = ++sequence.current;
    setCache({ scope, quote: null, state: 'loading' });
    fetchQuotes([code], ctrl.signal, source).then(q => {
      const quote = quoteOf(q, code);
      if (!ctrl.signal.aborted && id === sequence.current) setCache({ scope, quote, state: quote ? 'ok' : 'fail' });
    }).catch(() => { if (!ctrl.signal.aborted && id === sequence.current) setCache({ scope, quote: null, state: 'fail' }); });
    return () => { ctrl.abort(); sequence.current++; };
  }, [code, valid, source, reload, scope]);
  useEffect(() => {
    if (!valid) return;
    return startFreshPoll(async signal => {
      const id = ++sequence.current;
      try {
        const q = await fetchQuotes([code], signal, source);
        const quote = quoteOf(q, code);
        if (!signal.aborted && id === sequence.current) setCache({ scope, quote, state: quote ? 'ok' : 'fail' });
      } catch { if (!signal.aborted && id === sequence.current) setCache({ scope, quote: null, state: 'fail' }); }
    }, 3000, { active: isMarketOpen });
  }, [code, valid, source, reload, scope]);
  return cache?.scope === scope ? cache : { quote: null, state: valid ? 'loading' as const : 'fail' as const };
}
