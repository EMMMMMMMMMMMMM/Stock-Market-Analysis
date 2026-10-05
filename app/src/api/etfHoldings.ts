export interface EtfHolding { code: string; name: string; secid: string | null; route: string | null; weight: number | null }
export interface EtfHoldings { code: string; asOf: string | null; items: EtfHolding[]; scope: string; source: string; sourceUrl: string; fetchedAt: string }
export interface HoldingQuote { changePct: number; asOf: string | null; source?: string }

export async function fetchEtfHoldings(code: string, signal: AbortSignal): Promise<EtfHoldings> {
  const response = await fetch(`/api/etf/${encodeURIComponent(code)}/holdings`, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!response.ok) throw new Error('披露持仓数据源暂不可用');
  const data = await response.json() as EtfHoldings;
  if (data.code !== code || !Array.isArray(data.items) || !data.sourceUrl?.startsWith('https://fundf10.eastmoney.com/') || (data.items.length && !/^\d{4}-\d{2}-\d{2}$/.test(data.asOf ?? ''))) throw new Error('披露持仓响应不完整');
  return data;
}

/** 行情缺项保持缺失，市场与代码联合匹配，不用基金自身涨幅填充。 */
export async function fetchHoldingQuotes(items: EtfHolding[], signal: AbortSignal) {
  const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const ids = [...new Set(items.map(i => i.secid).filter((id): id is string => !!id && /^\d+\.\d{5,6}$/.test(id)))];
  const quotes: Record<string, HoldingQuote> = {};
  for (let offset = 0; offset < ids.length; offset += 60) {
    const chunk = ids.slice(offset, offset + 60);
    const response = await fetch(`/api/etf/holding-quotes?secids=${encodeURIComponent(chunk.join(','))}`, { signal: AbortSignal.any([boundedSignal, AbortSignal.timeout(12_000)]) });
    if (!response.ok) throw new Error('持仓股行情服务暂不可用');
    const result = await response.json() as { source?: string; data?: { diff?: { f3?: unknown; f12?: string; f13?: number; f124?: number }[] } };
    for (const row of result.data?.diff ?? []) {
      const key = `${row.f13}.${row.f12}`;
      if (chunk.includes(key) && typeof row.f3 === 'number' && Number.isFinite(row.f3)) quotes[key] = { changePct: row.f3, asOf: row.f124 && row.f124 > 0 ? new Date(row.f124 * 1000).toISOString() : null, source: result.source };
    }
  }
  if (ids.length && !Object.keys(quotes).length) throw new Error('持仓股行情暂不可用');
  return quotes;
}
