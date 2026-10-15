// @vitest-environment happy-dom
/** 核对真实AI入参的时段口径，以及在途请求跨快照的隔离。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, cleanup } from '@testing-library/react';
import { QuestionsTab } from '../QuestionsTab';
import { llmChat } from '../../../api/llm';
import { baseMetrics, createSnapshot } from './questionsFixture';

vi.mock('../../../api/llm', () => ({ llmChat: vi.fn() }));

function requestAi(container: HTMLElement) {
  const button = [...container.querySelectorAll('button')]
    .find(node => node.textContent?.includes('获取大模型 AI 深度研判'));
  expect(button).toBeDefined();
  fireEvent.click(button!);
}

function promptAt(index = 0) {
  const messages = vi.mocked(llmChat).mock.calls[index][0];
  return messages.find(message => message.role === 'user')!.content;
}

describe('AI请求采用当前快照的时段量比', () => {
  beforeEach(() => { vi.mocked(llmChat).mockReset().mockResolvedValue('当前快照AI答案'); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const values = [null, NaN, Infinity, -Infinity, -0.1, 0, 0.6, 0.7, 1.5, 2.5];
  for (const session of ['close', 'intraday'] as const) {
    it.each(values)(`${session}当前量比为%s时不借用另一时段`, async value => {
      const missing = value === null || !Number.isFinite(value) || value < 0;
      const currentField = session === 'close' ? 'volumeRatio5dClose' : 'volumeRatioIntraday';
      const snapshot = createSnapshot({ session, metrics: {
        ...baseMetrics, volumeRatio5dClose: 9.87, volumeRatioIntraday: 9.87, [currentField]: value,
      } });
      const { container } = render(<QuestionsTab snapshot={snapshot} />);
      container.querySelectorAll('.ai-question-card-btn[aria-expanded="false"]')
        .forEach(button => fireEvent.click(button));
      if (!missing) {
        expect(container.textContent).toContain(`当前量比为 ${value}，`);
        expect(container.textContent).toContain(`当前综合量比为 ${value!.toFixed(2)}倍`);
      }
      await act(async () => requestAi(container));
      expect(llmChat).toHaveBeenCalledTimes(1);
      expect(promptAt()).toContain(`诊断时段：${session === 'close' ? '收盘' : '盘中'}（${session}）`);
      expect(promptAt()).toContain(`量比：${missing ? '数据不足，无法判断量价健康度' : value}。`);
      expect(promptAt()).not.toContain('9.87');
      expect(promptAt()).not.toMatch(/NaN|Infinity/);
      if (missing) expect(container.textContent).toContain('数据不足，无法判断量价健康度');
    });
  }

  it.each(['close', 'intraday'] as const)('%s双空与未知阶段保持缺项', async session => {
    const snapshot = createSnapshot({ session, stage: 'unknown', metrics: {
      ...baseMetrics, volumeRatio5dClose: null, volumeRatioIntraday: null,
    } });
    const { container } = render(<QuestionsTab snapshot={snapshot} />);
    await act(async () => requestAi(container));
    expect(promptAt()).toContain('量比：数据不足，无法判断量价健康度。');
    expect(promptAt()).toContain('量化生命周期：未定型');
    expect(container.textContent).not.toContain('健康同步共振');
  });

  it.each(['成功', '失败'])('刷新后旧请求迟到%s不污染新快照答案', async outcome => {
    let resolveOld!: (value: string) => void;
    let rejectOld!: (reason: Error) => void;
    vi.mocked(llmChat).mockImplementationOnce(() => new Promise((resolve, reject) => {
      resolveOld = resolve; rejectOld = reject;
    }));
    const first = createSnapshot({ snapshotId: 'same-snapshot', metrics: {
      ...baseMetrics, volumeRatio5dClose: 1.65, volumeRatioIntraday: 0.85,
    } });
    const { container, rerender } = render(<QuestionsTab snapshot={first} />);
    await act(async () => requestAi(container));
    expect(promptAt()).toContain('量比：1.65。');

    // 同一快照编号但上下文更新，模拟保存复用编号后的主动刷新。
    const next = { ...first, contextId: `${first.contextId}_refreshed`, session: 'intraday' as const };
    rerender(<QuestionsTab snapshot={next} />);
    await act(async () => requestAi(container));
    expect(promptAt(1)).toContain('诊断时段：盘中（intraday）');
    expect(promptAt(1)).toContain('量比：0.85。');
    expect(promptAt(1)).not.toContain('1.65');
    expect(container.textContent).toContain('当前快照AI答案');
    await act(async () => {
      if (outcome === '成功') resolveOld('旧快照迟到答案');
      else rejectOld(new Error('旧快照迟到错误'));
    });
    expect(container.textContent).toContain('当前快照AI答案');
    expect(container.textContent).not.toMatch(/旧快照迟到答案|旧快照迟到错误/);
  });
});
