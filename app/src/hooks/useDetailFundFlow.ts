import { useEffect, useState } from 'react';
import { fetchDetailFundFlow, type DetailFundFlow } from '../api/detailFundFlow';
import type { FundSource } from '../api/dataSources';

/** 整段资金与选源绑定，不把上一来源的分档带入新来源。 */
export function useDetailFundFlow(code: string, valid: boolean, source: FundSource, reload: number) {
  const scope = `${code}|${source}|${reload}|${valid}`;
  const [cache, setCache] = useState<{ scope: string; data: DetailFundFlow | null; state: 'loading' | 'ok' | 'fail' } | null>(null);
  useEffect(() => {
    if (!valid) { setCache({ scope, data: null, state: 'fail' }); return; }
    setCache({ scope, data: null, state: 'loading' });
    const ctrl = new AbortController();
    fetchDetailFundFlow(code, ctrl.signal, source).then(data => {
      if (!ctrl.signal.aborted) setCache({ scope, data, state: 'ok' });
    }).catch(() => { if (!ctrl.signal.aborted) setCache({ scope, data: null, state: 'fail' }); });
    return () => ctrl.abort();
  }, [code, valid, source, reload, scope]);
  const data = valid && cache?.scope === scope ? cache.data : null;
  return { data, state: !valid ? 'fail' as const : cache?.scope === scope ? cache.state : 'loading' as const };
}
