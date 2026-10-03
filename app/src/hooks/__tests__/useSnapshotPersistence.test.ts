// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSnapshotPersistence } from '../useSnapshotPersistence';
import { saveSnapshotApi } from '../../api/quant';
import { type AnalysisSnapshot } from '../../core/quant';

vi.mock('../../api/quant', () => ({ saveSnapshotApi: vi.fn() }));
const snapshot = {
  targetId: '600519', snapshotId: 'new-id', contextId: 'context',
  metrics: { rs5d: null }, dataQuality: { score: 70 },
} as unknown as AnalysisSnapshot;

afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('收盘快照真实ID与并发去重', () => {
  it('相同内容共享保存并重用真实ID，恢复指标或OHLCV变化保存新版本', async () => {
    let finish!: (value: { ok: boolean; snapshotId: string }) => void;
    vi.mocked(saveSnapshotApi).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ ok: true, snapshotId: 'second-id' });
    const { result } = renderHook(() => useSnapshotPersistence('600519'));
    const a = vi.fn(); const b = vi.fn();
    act(() => {
      result.current(snapshot, 'daily', 'scan', a);
      result.current({ ...snapshot, snapshotId: 'other-id', contextId: 'other-context' }, 'daily', 'scan', b);
    });
    expect(saveSnapshotApi).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ ok: true, snapshotId: 'stored-id' }); });
    expect(a).toHaveBeenCalledWith('stored-id'); expect(b).toHaveBeenCalledWith('stored-id');
    act(() => { result.current(snapshot, 'daily', 'scan', a); });
    expect(saveSnapshotApi).toHaveBeenCalledTimes(1);
    const recovered = { ...snapshot, metrics: { ...snapshot.metrics, rs5d: 2 } };
    await act(async () => { result.current(recovered, 'daily', 'scan', a); });
    await act(async () => { result.current(recovered, 'revised-high', 'scan', a); });
    expect(saveSnapshotApi).toHaveBeenCalledTimes(3);
  });

  it('保存失败可重试，乱序成功不丢失去重记录', async () => {
    vi.mocked(saveSnapshotApi).mockResolvedValueOnce({ ok: false });
    const { result } = renderHook(() => useSnapshotPersistence('600519'));
    const callback = vi.fn();
    await act(async () => { result.current(snapshot, 'daily', 'scan', callback); });
    expect(callback).not.toHaveBeenCalled();
    let finishFirst!: (value: { ok: boolean; snapshotId: string }) => void;
    vi.mocked(saveSnapshotApi).mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, snapshotId: 'latest-id' });
    act(() => { result.current(snapshot, 'daily', 'scan', callback); });
    const changed = { ...snapshot, metrics: { ...snapshot.metrics, rs5d: 3 } };
    await act(async () => { result.current(changed, 'daily', 'scan', callback); });
    await act(async () => { finishFirst({ ok: true, snapshotId: 'older-id' }); });
    act(() => { result.current(changed, 'daily', 'scan', callback); });
    expect(saveSnapshotApi).toHaveBeenCalledTimes(3);
    expect(callback).toHaveBeenLastCalledWith('latest-id');
  });

  it('失败响应后相同内容的新诊断沿用首次提交ID，防止未知提交状态重复建档', async () => {
    vi.mocked(saveSnapshotApi).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    const { result } = renderHook(() => useSnapshotPersistence('600519'));
    const callback = vi.fn();
    await act(async () => { result.current(snapshot, 'daily', 'scan', callback); });
    await act(async () => { result.current({ ...snapshot, snapshotId: 'new-retry-id' }, 'daily', 'scan', callback); });
    expect(vi.mocked(saveSnapshotApi).mock.calls[1][0].snapshotId).toBe(snapshot.snapshotId);
    expect(callback).toHaveBeenCalledWith(snapshot.snapshotId);
  });

  it('换股或卸载后迟到保存不广播至新作用域', async () => {
    let finish!: (value: { ok: boolean; snapshotId: string }) => void;
    vi.mocked(saveSnapshotApi).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { result, rerender, unmount } = renderHook(({ code }) => useSnapshotPersistence(code), { initialProps: { code: '600519' } });
    const callback = vi.fn();
    act(() => { result.current(snapshot, 'daily', 'scan', callback); });
    rerender({ code: '000001' });
    await act(async () => { finish({ ok: true, snapshotId: 'old-id' }); });
    expect(callback).not.toHaveBeenCalled();
    act(() => { result.current({ ...snapshot, targetId: '000001' }, 'daily', 'scan', callback); });
    unmount();
    await act(async () => { finish({ ok: true, snapshotId: 'unmounted-id' }); });
    expect(callback).not.toHaveBeenCalled();
  });
});
