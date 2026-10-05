import type { FundFlowDay } from '../core/types';
import type { FundSource } from './dataSources';
export interface DisplayFundDay { date: string; main: number; mainPct: number | null; smallPct?: number | null; breakdown: number[] }
export interface DetailFundFlow { code: string; basis: 'eastmoney' | 'sina'; data: DisplayFundDay[]; source: string; sourceId?: string; mainLabel: string; definition: string; labels: string[]; sourceUrl: string; protocolData: FundFlowDay[] }

export async function fetchDetailFundFlow(code: string, signal: AbortSignal, source: FundSource = 'auto'): Promise<DetailFundFlow> {
  signal.throwIfAborted();
  const response = await fetch(`/api/market/fund-flow/${code}?source=${source}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  if (!response.ok) throw new Error('资金源不可用');
  const result = await response.json() as DetailFundFlow;
  signal.throwIfAborted();
  if ('status' in result && result.status === 'unavailable') throw new Error('资金源暂不可用');
  if (source !== 'auto' && (result.sourceId !== source || (source === 'sina') !== (result.basis === 'sina'))) throw new Error('资金来源与选择不一致');
  if (result.code !== code || !['eastmoney', 'sina'].includes(result.basis) || !Array.isArray(result.data) || !result.data.length || !Array.isArray(result.labels) || result.labels.length !== 4 || result.labels.some(label => typeof label !== 'string') || typeof result.source !== 'string' || typeof result.definition !== 'string' || typeof result.mainLabel !== 'string' || !/^https:\/\/(?:data\.eastmoney\.com|vip\.stock\.finance\.sina\.com\.cn)\//.test(result.sourceUrl)) throw new Error('资金响应无效');
  if (result.data.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Number.isFinite(d.main) || !Array.isArray(d.breakdown) || d.breakdown.length !== 4 || d.breakdown.some(v => !Number.isFinite(v)))) throw new Error('资金字段无效');
  // 新浪不同成交分档仅供显示，绝不注入卖出协议的东财占比判定。
  const protocolData: FundFlowDay[] = result.basis === 'eastmoney' ? result.data.map(d => ({ date: d.date, main: d.main, superLarge: d.breakdown[0], large: d.breakdown[1], mid: d.breakdown[2], small: d.breakdown[3], ...(Number.isFinite(d.mainPct) ? { mainPct: d.mainPct! } : {}), ...(Number.isFinite(d.smallPct) ? { smallPct: d.smallPct! } : {}) })) : [];
  return { ...result, protocolData };
}
