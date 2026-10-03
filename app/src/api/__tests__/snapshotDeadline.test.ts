import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveSnapshotApi } from '../quant';
import type { AnalysisSnapshot } from '../../core/quant';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('快照保存等待上限', () => {
  it.each(['请求', '响应体'])('%s挂起8秒后释放等待，迟到结果不改变失败结果且可重试', async (stage) => {
    vi.useFakeTimers();
    let complete!: (value: unknown) => void;
    const never = new Promise((resolve) => { complete = resolve; });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data: { snapshotId: 'stored' } }) });
    if (stage === '请求') fetchMock.mockImplementationOnce(() => never);
    else fetchMock.mockResolvedValueOnce({ ok: true, json: () => never });
    vi.stubGlobal('fetch', fetchMock);
    const snapshot = { snapshotId: 'stored' } as AnalysisSnapshot;
    const pending = saveSnapshotApi(snapshot);
    await vi.advanceTimersByTimeAsync(8_000);
    const failed = await pending;
    expect(failed.ok).toBe(false);
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await saveSnapshotApi(snapshot)).toEqual({ ok: true, snapshotId: 'stored' });
    complete({ ok: true, data: { snapshotId: 'late' }, json: async () => ({ ok: true }) });
    await Promise.resolve();
    expect(failed.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
