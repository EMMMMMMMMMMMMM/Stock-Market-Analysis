// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEtfHoldings } from '../useEtfHoldings';
import { fetchEtfHoldings, fetchHoldingQuotes, type EtfHoldings } from '../../api/etfHoldings';
vi.mock('../../api/etfHoldings', () => ({ fetchEtfHoldings: vi.fn(), fetchHoldingQuotes: vi.fn() }));
const fixture = (code: string): EtfHoldings => ({ code, asOf: '2026-06-30', items: [{ code: '300502', name: code, secid: '0.300502', route: '300502', weight: 9 }], scope: '已披露', source: '受控来源', sourceUrl: 'https://fundf10.eastmoney.com/', fetchedAt: '' });
afterEach(cleanup);
beforeEach(() => { vi.resetAllMocks(); vi.mocked(fetchHoldingQuotes).mockResolvedValue({ '0.300502': { changePct: 2, asOf: null } }); });
describe('ETF 在途响应和独立行情恢复', () => {
  it('换股首轮即隐藏旧名单，取消后仍返回的旧请求不能覆盖新基金', async () => {
    let oldResolve!: (data: EtfHoldings) => void;
    vi.mocked(fetchEtfHoldings).mockImplementationOnce(() => new Promise(resolve => { oldResolve = resolve; })).mockResolvedValueOnce(fixture('159915'));
    const { result, rerender } = renderHook(({ code }) => useEtfHoldings(code), { initialProps: { code: '515050' } });
    rerender({ code: '159915' }); expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.data?.code).toBe('159915'));
    await act(async () => oldResolve(fixture('515050')));
    expect(result.current.data?.code).toBe('159915'); expect(result.current.data?.items[0].name).toBe('159915');
  });
  it('行情失败撤销旧涨幅，独立重试不重拉披露名单', async () => {
    vi.mocked(fetchEtfHoldings).mockResolvedValue(fixture('515050'));
    vi.mocked(fetchHoldingQuotes).mockRejectedValueOnce(new Error('行情离线')).mockResolvedValueOnce({ '0.300502': { changePct: 2, asOf: null } });
    const { result } = renderHook(() => useEtfHoldings('515050'));
    await waitFor(() => expect(result.current.quote?.state).toBe('fail'));
    expect(result.current.data?.items).toHaveLength(1); expect(result.current.quote?.data).toEqual({});
    act(() => result.current.retryQuotes());
    await waitFor(() => expect(result.current.quote?.state).toBe('ok'));
    expect(result.current.quote?.data['0.300502'].changePct).toBe(2); expect(fetchEtfHoldings).toHaveBeenCalledTimes(1);
  });
});
