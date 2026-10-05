import type { LiveQuote } from './market';
import type { QuoteSource } from './dataSources';

export async function fetchDomesticQuotes(secids: string[], signal?: AbortSignal, source: QuoteSource = 'auto'): Promise<Record<string, LiveQuote>> {
  const output: Record<string, LiveQuote> = {};
  for (let i = 0; i < secids.length; i += 60) {
    const ids = secids.slice(i, i + 60);
    const response = await fetch(`/api/market/quotes?secids=${ids.join(',')}&source=${source}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(7000)]) : AbortSignal.timeout(7000) });
    if (!response.ok) throw new Error('国内报价源不可用');
    const payload = await response.json();
    if (!Array.isArray(payload.data?.diff)) throw new Error('国内报价响应无效');
    for (const row of payload.data.diff) {
      const id = `${row.f13}.${row.f12}`;
      if (!ids.includes(id) || !Number.isFinite(row.f2) || !(row.f2 > 0) || !Number.isFinite(row.f3) || source !== 'auto' && row.sourceId !== source) continue;
      output[id] = { name: String(row.f14 ?? id), price: row.f2, changePct: row.f3, volumeRatio: Number.isFinite(row.f10) ? row.f10 : NaN, turnover: Number.isFinite(row.f8) ? row.f8 : NaN, amount: Number.isFinite(row.f6) && row.f6 >= 0 ? row.f6 : null, open: Number.isFinite(row.f17) && row.f17 > 0 ? row.f17 : null, asOf: Number.isFinite(row.f124) && row.f124 > 0 ? new Date(row.f124 * 1000).toISOString() : null, ...(Number.isFinite(row.f22) ? { vel5m: row.f22 } : {}), source: typeof row.source === 'string' ? row.source : undefined, sourceId: typeof row.sourceId === 'string' ? row.sourceId : undefined };
    }
  }
  return output;
}
