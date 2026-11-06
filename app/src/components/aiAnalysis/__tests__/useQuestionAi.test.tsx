// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { llmChat } from '../../../api/llm';
import { useQuestionAi } from '../useQuestionAi';
import { createSnapshot } from './questionsFixture';
vi.mock('../../../api/llm', () => ({ llmChat: vi.fn() }));
describe('流式快照请求隔离', () => {
  it('增量立即可见，换上下文取消旧流且迟到增量和成功均丢弃', async () => {
    let complete!: (value: string) => void;
    vi.mocked(llmChat).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const snapshot = createSnapshot();
    const { result, rerender, unmount } = renderHook(({ value }) => useQuestionAi(value), { initialProps: { value: snapshot } });
    const q = { questionId: 'q1', question: '测试', category: 'strength', requires: [] } as Parameters<typeof result.current.handleRequestAi>[0];
    let pending!: Promise<void>;
    act(() => { pending = result.current.handleRequestAi(q); });
    const opts = vi.mocked(llmChat).mock.calls.at(-1)![1]!;
    const key = `${snapshot.snapshotId}_${snapshot.contextId}_q1`;
    act(() => { opts.onDelta?.('第一段'); });
    expect(result.current.aiAnswers[key]).toBe('第一段');
    expect(result.current.aiLoading[key]).toBe(true);
    rerender({ value: { ...snapshot, contextId: '新上下文' } });
    expect(opts.signal?.aborted).toBe(true);
    await act(async () => { opts.onDelta?.('旧答案迟到'); complete('旧完成'); await pending; });
    expect(result.current.aiAnswers[key]).toBe('第一段');
    unmount();
  });

  it('取消旧请求后返回原上下文不残留永久加载状态（A->B->A切换）', async () => {
    let rejectOld!: (reason: Error) => void;
    vi.mocked(llmChat).mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const a = createSnapshot();
    const { result, rerender, unmount } = renderHook(({ snapshot }) => useQuestionAi(snapshot), { initialProps: { snapshot: a } });
    const q = { questionId: 'q1', question: '测试', category: 'strength', requires: [] } as Parameters<typeof result.current.handleRequestAi>[0];
    const key = `${a.snapshotId}_${a.contextId}_q1`;
    let pending!: Promise<void>;
    act(() => { pending = result.current.handleRequestAi(q); });
    expect(result.current.aiLoading[key]).toBe(true);

    // 切换到上下文 B
    rerender({ snapshot: { ...a, contextId: '历史B' } });
    await act(async () => {
      rejectOld(new Error('A迟到失败'));
      await pending;
    });

    // 切换回上下文 A，断言不再是加载态
    rerender({ snapshot: a });
    expect(result.current.aiLoading[key]).toBe(false);
    unmount();
  });

  it('A 迟到失败不污染 B 的答案、错误与 loading', async () => {
    let rejectA!: (reason: Error) => void;
    let resolveB!: (value: string) => void;
    vi.mocked(llmChat)
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectA = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveB = resolve; }));

    const a = createSnapshot();
    const b = { ...a, contextId: '上下文B' };
    const { result, rerender, unmount } = renderHook(({ snapshot }) => useQuestionAi(snapshot), { initialProps: { snapshot: a } });
    const q = { questionId: 'q1', question: '测试', category: 'strength', requires: [] } as Parameters<typeof result.current.handleRequestAi>[0];
    const keyA = `${a.snapshotId}_${a.contextId}_q1`;
    const keyB = `${b.snapshotId}_${b.contextId}_q1`;

    let pendingA!: Promise<void>;
    act(() => { pendingA = result.current.handleRequestAi(q); });
    expect(result.current.aiLoading[keyA]).toBe(true);

    // 切换至 B 并发起提问
    rerender({ snapshot: b });
    let pendingB!: Promise<void>;
    act(() => { pendingB = result.current.handleRequestAi(q); });
    expect(result.current.aiLoading[keyB]).toBe(true);

    // 释放 A 迟到失败
    await act(async () => {
      rejectA(new Error('A迟到失败'));
      await pendingA;
    });

    // 验证 B 依然在加载中，且没有被 A 的错误污染
    expect(result.current.aiLoading[keyB]).toBe(true);
    expect(result.current.aiErrors[keyB]).toBe('');

    // 完成 B
    await act(async () => {
      resolveB('B正常答案');
      await pendingB;
    });
    expect(result.current.aiLoading[keyB]).toBe(false);
    expect(result.current.aiAnswers[keyB]).toBe('B正常答案');
    expect(result.current.aiErrors[keyB]).toBe('');
    unmount();
  });

  it('同键重发时新请求保持 loading，旧 finally 不清除新 loading', async () => {
    let rejectOld!: (reason: Error) => void;
    let resolveNew!: (value: string) => void;
    vi.mocked(llmChat)
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));

    const snapshot = createSnapshot();
    const { result, unmount } = renderHook(() => useQuestionAi(snapshot));
    const q = { questionId: 'q1', question: '测试', category: 'strength', requires: [] } as Parameters<typeof result.current.handleRequestAi>[0];
    const key = `${snapshot.snapshotId}_${snapshot.contextId}_q1`;

    let pendingOld!: Promise<void>;
    act(() => { pendingOld = result.current.handleRequestAi(q); });
    expect(result.current.aiLoading[key]).toBe(true);

    // 同键立即重发新请求
    let pendingNew!: Promise<void>;
    act(() => { pendingNew = result.current.handleRequestAi(q); });
    expect(result.current.aiLoading[key]).toBe(true);

    // 旧请求此时 reject 触发 finally
    await act(async () => {
      rejectOld(new Error('旧请求被取消'));
      await pendingOld;
    });

    // 核心断言：新请求的 loading 绝不能被旧请求的 finally 置为 false
    expect(result.current.aiLoading[key]).toBe(true);

    // 新请求完成
    await act(async () => {
      resolveNew('新请求完成');
      await pendingNew;
    });
    expect(result.current.aiLoading[key]).toBe(false);
    expect(result.current.aiAnswers[key]).toBe('新请求完成');
    unmount();
  });
});
