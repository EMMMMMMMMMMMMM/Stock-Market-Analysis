// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCompanyAnnouncements } from '../useCompanyAnnouncements';
import { fetchAnnouncements, type AnnouncementPage } from '../../api/companyAnnouncements';
vi.mock('../../api/companyAnnouncements', () => ({ fetchAnnouncements: vi.fn() }));
const fixture = (code = '601398', page = 1, id = 'AN1'): AnnouncementPage => ({ code, page, total: 201, pageSize: 100, source: '', fetchedAt: '', items: [{ id, title: code, time: '2026-09-30 16:00', publishedAt: '2026-09-30 16:00', noticeDate: '2026-10-01', kind: 'announcement', topics: [], source: '', sentiment: 'neutral', url: `https://data.eastmoney.com/notices/detail/${code}/${id}.html` }] });
afterEach(cleanup); beforeEach(() => vi.resetAllMocks());
describe('公司公告的代码隔离与追加恢复', () => {
  it('基金或指数不提供公司代码时不发请求', () => { renderHook(() => useCompanyAnnouncements()); expect(fetchAnnouncements).not.toHaveBeenCalled(); });
  it('首轮失败可独立重试', async () => {
    vi.mocked(fetchAnnouncements).mockRejectedValueOnce(new Error('离线')).mockResolvedValueOnce(fixture());
    const { result } = renderHook(() => useCompanyAnnouncements('601398'));
    await waitFor(() => expect(result.current.state).toBe('fail')); act(() => result.current.retry());
    await waitFor(() => expect(result.current.state).toBe('ok')); expect(result.current.data?.items).toHaveLength(1);
  });
  it('追加失败保留已有数据，同步重复点击只请求一次，重试后去重', async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(fetchAnnouncements).mockResolvedValueOnce(fixture()).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; })).mockResolvedValueOnce({ ...fixture('601398', 2, 'AN2'), items: [...fixture().items, ...fixture('601398', 2, 'AN2').items] });
    const { result } = renderHook(() => useCompanyAnnouncements('601398')); await waitFor(() => expect(result.current.state).toBe('ok'));
    act(() => { void result.current.loadMore(); void result.current.loadMore(); }); expect(fetchAnnouncements).toHaveBeenCalledTimes(2);
    await act(async () => reject(new Error('分页离线'))); expect(result.current.moreState).toBe('fail'); expect(result.current.data?.items).toHaveLength(1);
    await act(() => result.current.loadMore()); expect(result.current.moreState).toBe('ok'); expect(result.current.data?.items).toHaveLength(2); expect(result.current.data?.page).toBe(2);
  });
  it('换股隔离追加中旧结果，即使取消后仍返回也不覆盖新代码', async () => {
    let resolve!: (data: AnnouncementPage) => void;
    vi.mocked(fetchAnnouncements).mockResolvedValueOnce(fixture()).mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockResolvedValueOnce(fixture('600519'));
    const { result, rerender } = renderHook(({ code }) => useCompanyAnnouncements(code), { initialProps: { code: '601398' } }); await waitFor(() => expect(result.current.state).toBe('ok'));
    act(() => { void result.current.loadMore(); }); rerender({ code: '600519' }); expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.data?.code).toBe('600519')); await act(async () => resolve(fixture('601398', 2)));
    expect(result.current.data?.code).toBe('600519'); expect(result.current.data?.items[0].title).toBe('600519');
  });
});
