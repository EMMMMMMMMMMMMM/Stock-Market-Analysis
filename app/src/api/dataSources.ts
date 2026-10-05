export type QuoteSource = 'auto' | 'tencent' | 'eastmoney' | 'eastmoney-delay';
export type FundSource = 'auto' | 'eastmoney-history' | 'eastmoney' | 'eastmoney-delay' | 'sina';
export const quoteOptions = [{ value: 'auto', label: '自动切换' }, { value: 'tencent', label: '腾讯行情' }, { value: 'eastmoney', label: '东方财富' }, { value: 'eastmoney-delay', label: '东方财富延迟行情' }];
export const fundOptions = [{ value: 'auto', label: '自动切换' }, { value: 'eastmoney-history', label: '东方财富历史资金' }, { value: 'eastmoney', label: '东方财富资金' }, { value: 'eastmoney-delay', label: '东方财富延迟资金' }, { value: 'sina', label: '新浪历史成交分布' }];
export interface SourceProvider { id: string; label: string; failures: number; isolated: boolean }
export interface SourceStatus { startedAt: string; threshold: number; version: number; channels: Record<'quotes' | 'funds', { active: string; providers: SourceProvider[] }> }
export async function fetchSourceStatus(signal: AbortSignal): Promise<SourceStatus> {
  const response = await fetch('/api/market/sources', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  if (!response.ok) throw new Error('来源状态不可用');
  const data = await response.json() as SourceStatus;
  signal.throwIfAborted();
  if (!Number.isFinite(Date.parse(data.startedAt)) || data.threshold !== 3 || !Number.isInteger(data.version) || !['quotes', 'funds'].every(key => {
    const state = data.channels?.[key as 'quotes' | 'funds'];
    return state && Array.isArray(state.providers) && state.providers.some(p => p.id === state.active) && state.providers.every(p => typeof p.id === 'string' && typeof p.label === 'string' && Number.isInteger(p.failures) && p.failures >= 0 && typeof p.isolated === 'boolean');
  })) throw new Error('来源状态响应无效');
  return data;
}
