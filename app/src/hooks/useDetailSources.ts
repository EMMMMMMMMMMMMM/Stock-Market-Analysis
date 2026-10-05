import { useState } from 'react';
import type { FundSource, QuoteSource } from '../api/dataSources';

/** 页面默认自动模式，手选不持久化，不覆盖服务重启后的默认策略。 */
export function useDetailSources(canUseSina: boolean) {
  const [quoteSource, setQuoteSource] = useState<QuoteSource>('auto');
  const [fundChoice, setFundSource] = useState<FundSource>('auto');
  return { quoteSource, fundSource: !canUseSina && fundChoice === 'sina' ? 'auto' as const : fundChoice, setQuoteSource, setFundSource };
}
