import { useEffect, useRef, useState } from 'react';
import { fetchSourceStatus, type SourceStatus } from '../api/dataSources';

export function useSourceStatus(actualQuote?: string, actualFund?: string) {
  const [data, setData] = useState<SourceStatus | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [retry, setRetry] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    let ctrl: AbortController | undefined;
    const load = async () => {
      ctrl?.abort(); ctrl = new AbortController(); const id = ++sequence.current;
      try { const result = await fetchSourceStatus(ctrl.signal); if (!ctrl.signal.aborted && id === sequence.current) { setData(result); setState('ok'); } }
      catch { if (!ctrl.signal.aborted && id === sequence.current) setState('fail'); }
    };
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => { clearInterval(timer); sequence.current++; ctrl?.abort(); };
  }, [actualQuote, actualFund, retry]);
  return { data, state, retry: () => { setState('loading'); setRetry(n => n + 1); } };
}
