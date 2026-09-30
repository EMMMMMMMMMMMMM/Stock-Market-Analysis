// @vitest-environment happy-dom
/**
 * 轻量量化 + AI 分析闭环 v2.2 - QuestionsTab 单元测试
 * 针对节点 T001（AC001 ~ AC004）量化问答答案快照隔离与缺项假结论清理全矩阵测试
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, act, cleanup } from '@testing-library/react';
import { QuestionsTab } from '../QuestionsTab';
import {
  buildAnalysisSnapshot,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';

// Mock LLM API
vi.mock('../../../api/llm', () => ({
  llmChat: vi.fn().mockImplementation(async () => {
    return '【大模型研判】：基于当前量化指标，主力资金呈现温和承接，后续需重点跟踪均线多头支撑。';
  }),
}));

describe('QuestionsTab 问答答案快照隔离与缺项假结论清理验证 (T001)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const baseMetrics: QuantMetrics = {
    return1d: 1.2,
    return3d: 2.5,
    return5d: 4.8,
    return10d: 7.2,
    return20d: 11.0,
    rs1d: 0.8,
    rs3d: 1.5,
    rs5d: 3.2,
    rs10d: 4.5,
    rs20d: 6.0,
    volumeRatio5dClose: 1.35,
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 65,
    benchmarkCode: 'sh000300',
    isBenchmarkAligned: true,
  };

  const baseStage: QuantStageResult = {
    stage: 'strengthening',
    stageLabel: '强化期',
    reasons: ['均线多头排列', '超额收益为正'],
    session: 'close',
    volumeRatioSource: 'close',
  };

  const createSnapshot = (
    overrides?: Partial<Parameters<typeof buildAnalysisSnapshot>[0]> & {
      snapshotId?: string;
      stage?: any;
    }
  ): AnalysisSnapshot => {
    const stageResult = overrides?.stageResult ?? (overrides?.stage ? { ...baseStage, stage: overrides.stage } : baseStage);
    const resonanceResult = overrides?.resonanceResult ?? (
      overrides?.metrics?.resonanceState
        ? {
            state: overrides.metrics.resonanceState as any,
            stateLabel: (overrides.metrics.resonanceState as string),
            diffRs5d: null,
            reasons: [],
          }
        : undefined
    );
    const snap = buildAnalysisSnapshot({
      targetId: '600519',
      targetType: 'stock',
      sectorCode: 'BK0475',
      tradeDate: '2026-09-30',
      session: 'close',
      dataAsOf: '2026-09-30 15:00:00',
      trigger: 'manual',
      triggerPrice: 1650.0,
      triggerPriceType: 'close',
      metrics: { ...baseMetrics, ...(overrides?.metrics || {}) },
      stageResult,
      resonanceResult,
      signals: ['放量突破'],
      ...overrides,
    });
    return {
      ...snap,
      ...(overrides?.snapshotId ? { snapshotId: overrides.snapshotId } : {}),
      ...(overrides?.stage ? { stage: overrides.stage } : {}),
    };
  };

  // =========================================================================
  // AC001: AI 答案与 snapshotId + questionId 绑定，刷新时旧答案被隔离
  // =========================================================================
  it('AC001: AI 答案与 snapshotId + questionId 绑定，快照刷新后旧 AI 答案被严格隔离', async () => {
    const snap1 = createSnapshot({ snapshotId: 'snp_600519_2026-09-30_v1' });
    const { container, rerender } = render(<QuestionsTab snapshot={snap1} />);

    // 找到获取大模型 AI 深度研判按钮并点击
    const buttons = Array.from(container.querySelectorAll('button'));
    const aiBtn = buttons.find((b) => b.textContent?.includes('获取大模型 AI 深度研判'));
    expect(aiBtn).toBeTruthy();

    await act(async () => {
      fireEvent.click(aiBtn!);
    });

    // 此时渲染了大模型 AI 深度语义研判
    expect(container.textContent).toContain('大模型 AI 深度语义研判');
    expect(container.textContent).toContain('基于当前量化指标，主力资金呈现温和承接');

    // 快照刷新：传入具有新 snapshotId 的快照 snap2
    const snap2 = createSnapshot({
      snapshotId: 'snp_600519_2026-09-30_v2',
      metrics: { ...baseMetrics, rs5d: 5.0 },
    });

    await act(async () => {
      rerender(<QuestionsTab snapshot={snap2} />);
    });

    // 验证：旧的大模型 AI 答案被严格隔离，不再显示旧答案，重新呈现获取按钮
    expect(container.textContent).not.toContain('基于当前量化指标，主力资金呈现温和承接');
    expect(container.textContent).toContain('获取大模型 AI 深度研判');
  });

  it('AC001: 用户自定义提问在快照刷新后保留，且规则解答依据新快照重算', async () => {
    const snap1 = createSnapshot({
      snapshotId: 'snp_snap1',
      metrics: { ...baseMetrics, rs5d: 2.0 },
    });
    const { container, rerender } = render(<QuestionsTab snapshot={snap1} />);

    // 输入自定义提问
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { value: '后市空间如何看？' } });

    const submitBtn = container.querySelector('button.ant-btn-primary') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    expect(container.textContent).toContain('后市空间如何看？');
    expect(container.textContent).toContain('+2.0pp');

    // 刷新快照到 snap2，rs5d 变为 6.5pp
    const snap2 = createSnapshot({
      snapshotId: 'snp_snap2',
      metrics: { ...baseMetrics, rs5d: 6.5 },
    });

    await act(async () => {
      rerender(<QuestionsTab snapshot={snap2} />);
    });

    // 自定义问题依然保留，且规则结论重算为 +6.5pp
    expect(container.textContent).toContain('后市空间如何看？');
    expect(container.textContent).toContain('+6.5pp');
  });

  // =========================================================================
  // AC002: 量比为 null 时优先返回“数据不足，无法判断量价健康度”
  // =========================================================================
  it('AC002: 两种量比均为 null 时，自定义提问和量比健康度诊断优先返回“数据不足，无法判断量价健康度”，清除“常态中性”', async () => {
    const nullVrSnapshot = createSnapshot({
      snapshotId: 'snp_null_vr',
      stage: 'unknown',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: null,
        volumeRatioIntraday: null,
        rs5d: null,
      },
    });

    const { container } = render(<QuestionsTab snapshot={nullVrSnapshot} />);

    // 1. 验证自定义提问
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '现在量价健康吗' } });
    const submitBtn = container.querySelector('button.ant-btn-primary') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // 必须包含“数据不足，无法判断量价健康度”
    expect(container.textContent).toContain('数据不足，无法判断量价健康度');
    // 严禁出现假中性
    expect(container.textContent).not.toContain('量价表现常态中性');
    expect(container.textContent).not.toContain('常态震荡区间');

    // 2. 验证强度解答中量比部分
    expect(container.textContent).toContain('量比数据暂不可用（数据不足，无法判断量价健康度');
  });

  // =========================================================================
  // AC003: 未知阶段保持观察 / 未定型含义，缺共振默认 not_computable
  // =========================================================================
  it('AC003: 未知阶段 stage=unknown 保持“未定型”与“保持观察”，严禁宣称“常态震荡区间”或“量价结构中性”', () => {
    const unknownStageSnapshot = createSnapshot({
      snapshotId: 'snp_unknown_stage',
      stage: 'unknown',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: 1.1,
      },
    });

    const { container } = render(<QuestionsTab snapshot={unknownStageSnapshot} />);

    // 强度诊断中：未定型阶段
    expect(container.textContent).toContain('处于形态未定型阶段，方向尚不明朗，建议保持观察');
    expect(container.textContent).not.toContain('处于常态震荡区间，量价结构中性');
    expect(container.textContent).not.toContain('常态震荡区间');
  });

  it('AC003: 缺共振 (resonanceState=undefined/null) 默认 not_computable，输出【数据不足不可判断】，绝不输出“健康同步共振”', async () => {
    const noResonanceSnapshot = createSnapshot({
      snapshotId: 'snp_no_res',
      metrics: {
        ...baseMetrics,
        resonanceState: undefined,
      },
    });

    const { container } = render(<QuestionsTab snapshot={noResonanceSnapshot} />);

    // 默认生成共振问题且标题包含缺共振技术研判
    expect(container.textContent).toContain('当前标的暂无所属板块确定成分与共振对照，如何进行独立技术研判与风控？');

    // 找到共振问题卡片并展开
    const cards = container.querySelectorAll('.ai-question-card-btn');
    let resCardBtn: HTMLButtonElement | null = null;
    for (const btn of cards) {
      if (btn.textContent?.includes('共振对照')) {
        resCardBtn = btn as HTMLButtonElement;
        break;
      }
    }
    expect(resCardBtn).toBeTruthy();

    await act(async () => {
      fireEvent.click(resCardBtn!);
    });

    // 展开内容必须明确处于【数据不足不可判断】
    expect(container.textContent).toContain('共振状态处于【数据不足不可判断】');
    expect(container.textContent).not.toContain('健康同步共振');
    expect(container.textContent).not.toContain('与所属板块保持健康同步共振');
  });

  // =========================================================================
  // AC004: 覆盖量比时段矩阵、正常数值与阈值边界，未知阶段/缺共振不出现健康结论
  // =========================================================================
  it('AC004: 仅盘中有效 volumeRatioIntraday 正常识别并驱动放大承接诊断', () => {
    const intradaySnapshot = createSnapshot({
      snapshotId: 'snp_intra',
      session: 'intraday',
      stage: 'strengthening',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: null,
        volumeRatioIntraday: 1.8,
      },
    });

    const { container } = render(<QuestionsTab snapshot={intradaySnapshot} />);
    expect(container.textContent).toContain('成交量呈现放大承接特征，驱动逻辑偏向资金主动进攻');
  });

  it('AC004: 仅收盘有效 volumeRatio5dClose 正常识别并驱动缩量诊断', () => {
    const closeSnapshot = createSnapshot({
      snapshotId: 'snp_close_shrink',
      session: 'close',
      stage: 'strengthening',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: 0.5,
        volumeRatioIntraday: null,
      },
    });

    const { container } = render(<QuestionsTab snapshot={closeSnapshot} />);
    expect(container.textContent).toContain('成交量处于收缩状态，驱动偏向缩量整理或观望');
  });

  it('AC004: 正常数值与阈值边界覆盖 (0.6, 0.7, 1.5, 2.5 展开 q_volume_health 显式断言)', async () => {
    // 1. vr = 0.6: 缩量边界 (< 0.7)
    const snap06 = createSnapshot({
      stage: 'strengthening',
      metrics: { ...baseMetrics, volumeRatio5dClose: 0.6 },
    });
    const { container: c06 } = render(<QuestionsTab snapshot={snap06} />);
    // 强度诊断中包含缩量描述
    expect(c06.textContent).toContain('成交量处于收缩状态，驱动偏向缩量整理或观望');
    // 展开量价健康度卡片 (q_volume_health)
    const btns06 = Array.from(c06.querySelectorAll('.ai-question-card-btn'));
    const vrBtn06 = btns06.find((b) => b.textContent?.includes('是否存在量价顶背离或分歧风险'));
    expect(vrBtn06).toBeTruthy();
    await act(async () => {
      fireEvent.click(vrBtn06!);
    });
    expect(c06.textContent).toContain('当前综合量比为 0.60倍');
    expect(c06.textContent).toContain('成交量处于缩量状态，短期进攻爆发力有限，偏向缩量整理或观望');

    // 2. vr = 0.7: 常态区间临界下边界 (>= 0.7 且 < 2.5)
    cleanup();
    const snap07 = createSnapshot({
      stage: 'strengthening',
      metrics: { ...baseMetrics, volumeRatio5dClose: 0.7 },
    });
    const { container: c07 } = render(<QuestionsTab snapshot={snap07} />);
    const btns07 = Array.from(c07.querySelectorAll('.ai-question-card-btn'));
    const vrBtn07 = btns07.find((b) => b.textContent?.includes('是否存在量价顶背离或分歧风险'));
    expect(vrBtn07).toBeTruthy();
    await act(async () => {
      fireEvent.click(vrBtn07!);
    });
    expect(c07.textContent).toContain('当前综合量比为 0.70倍');
    expect(c07.textContent).toContain('量能处于常态波动区间，未见极端脉冲异动');

    // 3. vr = 1.5: 放大承接边界 (>= 1.5)
    cleanup();
    const snap15 = createSnapshot({
      stage: 'strengthening',
      metrics: { ...baseMetrics, volumeRatio5dClose: 1.5 },
    });
    const { container: c15 } = render(<QuestionsTab snapshot={snap15} />);
    expect(c15.textContent).toContain('成交量呈现放大承接特征，驱动逻辑偏向资金主动进攻');
    // 自定义提问中放大承接
    const input15 = c15.querySelector('input') as HTMLInputElement;
    fireEvent.change(input15, { target: { value: '成交量有放大吗' } });
    const submitBtn15 = c15.querySelector('button.ant-btn-primary') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn15);
    });
    expect(c15.textContent).toContain('量能有所放大承接，建议密切跟踪趋势延续性');

    // 4. vr = 2.5: 脉冲放量临界上边界 (>= 2.5)
    cleanup();
    const snap25 = createSnapshot({
      stage: 'strengthening',
      metrics: { ...baseMetrics, volumeRatio5dClose: 2.5 },
    });
    const { container: c25 } = render(<QuestionsTab snapshot={snap25} />);
    const btns25 = Array.from(c25.querySelectorAll('.ai-question-card-btn'));
    const vrBtn25 = btns25.find((b) => b.textContent?.includes('是否存在量价顶背离或分歧风险'));
    expect(vrBtn25).toBeTruthy();
    await act(async () => {
      fireEvent.click(vrBtn25!);
    });
    expect(c25.textContent).toContain('当前综合量比为 2.50倍');
    expect(c25.textContent).toContain('全天量比超过2.5倍出现脉冲放量，若后续价格滞涨需警惕高位分歧与获利盘兑现');
  });

  it('AC004: 快照刷新后仍为 null 量比时，自定义提问与规则解答均保持缺项含义且隔离旧 AI 答案', async () => {
    // 构造 snap1 (vr 均为 null)
    const snap1 = createSnapshot({
      snapshotId: 'snp_null_vr_refresh_1',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: null,
        volumeRatioIntraday: null,
      },
    });

    const { container, rerender } = render(<QuestionsTab snapshot={snap1} />);

    // 1. 输入自定义提问
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '后市量价是否健康' } });
    const submitBtn = container.querySelector('button.ant-btn-primary') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // 断言包含数据不足缺项短语，严禁常态中性
    expect(container.textContent).toContain('数据不足，无法判断量价健康度（量比数据暂不可用）');
    expect(container.textContent).not.toContain('量价表现常态中性');

    // 2. 点击获取大模型 AI 深度研判
    const aiBtns = Array.from(container.querySelectorAll('button'));
    const aiBtn = aiBtns.find((b) => b.textContent?.includes('获取大模型 AI 深度研判'));
    expect(aiBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(aiBtn!);
    });
    expect(container.textContent).toContain('大模型 AI 深度语义研判');

    // 3. 刷新快照到 snap2 (新 snapshotId，vr 依然均为 null)
    const snap2 = createSnapshot({
      snapshotId: 'snp_null_vr_refresh_2',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: null,
        volumeRatioIntraday: null,
        rs5d: 3.8,
      },
    });

    await act(async () => {
      rerender(<QuestionsTab snapshot={snap2} />);
    });

    // 4. 断言：旧 AI 研判结果被严格隔离
    expect(container.textContent).not.toContain('大模型 AI 深度语义研判');
    expect(container.textContent).toContain('获取大模型 AI 深度研判');

    // 5. 断言：自定义提问保留，且规则解答重新计算后仍严格保持缺项含义
    expect(container.textContent).toContain('后市量价是否健康');
    expect(container.textContent).toContain('数据不足，无法判断量价健康度（量比数据暂不可用）');
    expect(container.textContent).not.toContain('量价表现常态中性');

    // 6. 默认展开的 q_strength_reason 规则解答也严格重算且保持缺项含义
    expect(container.textContent).toContain('量比数据暂不可用（数据不足，无法判断量价健康度');
  });

  it('AC004 & I001: stage=unknown + sectorCode 存在 + resonanceState=synchronous 时，压制健康型共振标签，断言全文不含“健康”“健康同步共振”，且包含“未定型/保持观察/不可盲目推定”', async () => {
    // 构造纯未知阶段且板块共振为 synchronous 的快照（不带量比干扰）
    const snap = createSnapshot({
      snapshotId: 'snp_unknown_sync',
      stage: 'unknown',
      sectorCode: 'BK0475',
      metrics: {
        ...baseMetrics,
        resonanceState: 'synchronous',
        // 不注入 volumeRatio，使页面聚焦在联动共振与生命周期研判
        volumeRatio5dClose: null,
        volumeRatioIntraday: null,
        rs5d: null,
      },
    });

    const { container } = render(<QuestionsTab snapshot={snap} />);

    // 1. 引导问题卡片标题校验：压制了“健康同步共振”，转为“同步波动（未定型观察）”
    expect(container.textContent).toContain('同步波动（未定型观察）');
    expect(container.textContent).not.toContain('健康同步共振');

    // 2. 找到共振问题卡片并展开
    const buttons = Array.from(container.querySelectorAll('.ai-question-card-btn'));
    const resBtn = buttons.find((b) => b.textContent?.includes('同步波动（未定型观察）'));
    expect(resBtn).toBeTruthy();

    await act(async () => {
      fireEvent.click(resBtn!);
    });

    // 3. 定位共振卡片容器
    const resCard = resBtn!.closest('.ant-card') as HTMLElement;
    expect(resCard).toBeTruthy();
    const resCardText = resCard.textContent || '';

    // 4. 严格断言：共振卡片全文不含“健康同步共振”，不含“健康”
    expect(resCardText).not.toContain('健康同步共振');
    expect(resCardText).not.toContain('健康');

    // 5. 严格断言：共振卡片全文包含“未定型”、“保持观察”、“不可盲目推定”
    expect(resCardText).toContain('未定型');
    expect(resCardText).toContain('保持观察');
    expect(resCardText).toContain('不可盲目推定');
  });

  it('AC004: 未知阶段 (stage=unknown) 即使存在正常量比，也绝不输出健康结论，提示不可盲目推定量价健康', async () => {
    const snapUnknownWithVr = createSnapshot({
      snapshotId: 'snp_unknown_vr1',
      stage: 'unknown',
      metrics: {
        ...baseMetrics,
        volumeRatio5dClose: 1.1,
      },
    });

    const { container } = render(<QuestionsTab snapshot={snapUnknownWithVr} />);

    // 强度诊断中：未定型阶段量能描述
    expect(container.textContent).toContain('量能处于常态波动，但因形态未定型，建议保持观察防范盲目研判');
    expect(container.textContent).not.toContain('量价结构中性');

    // 自定义提问中：绝不出现“健康良好”
    const input = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '技术形态健康吗' } });
    const submitBtn = container.querySelector('button.ant-btn-primary') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    expect(container.textContent).toContain('但标的处于未定型阶段，方向尚不明朗，建议保持观察，不可盲目推定量价健康');
    expect(container.textContent).not.toContain('健康良好');
    expect(container.textContent).not.toContain('常态中性');
  });
});
