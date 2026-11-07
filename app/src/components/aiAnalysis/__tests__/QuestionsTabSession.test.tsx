// @vitest-environment happy-dom
/** 当前时段缺项、跨时段量比及双边有效值的组件回归。 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { QuestionsTab } from '../QuestionsTab';
import { baseMetrics, createSnapshot } from './questionsFixture';

vi.mock('../../../api/llm', () => ({ llmChat: vi.fn() }));

describe('问答时段量比隔离', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  it('AC004 & §十九 实现二: 盘中/收盘时段严格隔离，当前时段缺失时严禁跨时段借用另一时段量比', async () => {
    // 场景 1: session='close'，收盘量比为 null，但遗留了盘中量比 1.8
    const snapCloseMissingVr = createSnapshot({
      snapshotId: 'snp_close_vr_missing',
      session: 'close',
      stage: 'strengthening',
      sectorCode: 'BK0475',
      metrics: {
        ...baseMetrics,
        resonanceState: 'synchronous',
        volumeRatio5dClose: null,
        volumeRatioIntraday: 1.8,
      },
    });

    const { container: containerClose } = render(<QuestionsTab snapshot={snapCloseMissingVr} />);

    // 收盘时段量比为 null，必须保持缺项，不借用盘中的 1.8
    expect(containerClose.textContent).toContain('量比数据暂不可用（数据不足，无法判断量价健康度');
    expect(containerClose.textContent).toContain('同步波动（量能待确认）');
    expect(containerClose.textContent).not.toContain('健康同步共振');
    expect(containerClose.textContent).not.toContain('1.80倍');

    // 场景 2: session='intraday'，盘中量比为 null，但存在昨日/已存收盘量比 2.2
    const snapIntradayMissingVr = createSnapshot({
      snapshotId: 'snp_intraday_vr_missing',
      session: 'intraday',
      stage: 'accelerating',
      sectorCode: 'BK0475',
      metrics: {
        ...baseMetrics,
        resonanceState: 'synchronous',
        volumeRatioIntraday: null,
        volumeRatio5dClose: 2.2,
      },
    });

    const { container: containerIntra } = render(<QuestionsTab snapshot={snapIntradayMissingVr} />);

    // 盘中时段量比为 null，必须保持缺项，不借用收盘的 2.2
    expect(containerIntra.textContent).toContain('量比数据暂不可用（数据不足，无法判断量价健康度');
    expect(containerIntra.textContent).toContain('同步波动（量能待确认）');
    expect(containerIntra.textContent).not.toContain('健康同步共振');
    expect(containerIntra.textContent).not.toContain('2.20倍');

    // 场景 3: 盘中与收盘各自有效且不同值时，严格按 session 读取对应数值
    const snapCloseValidVr = createSnapshot({
      snapshotId: 'snp_close_vr_valid',
      session: 'close',
      stage: 'strengthening',
      sectorCode: 'BK0475',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: 1.65,
        volumeRatioIntraday: 0.85,
      },
    });

    const { container: containerValidClose } = render(<QuestionsTab snapshot={snapCloseValidVr} />);
    // 收盘读取 1.65
    expect(containerValidClose.textContent).toContain('1.65');
  });
});
