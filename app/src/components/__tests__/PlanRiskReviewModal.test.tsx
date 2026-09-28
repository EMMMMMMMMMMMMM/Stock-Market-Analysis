// @vitest-environment happy-dom
/**
 * PlanRiskReviewModal 组件单元测试：
 * 覆盖：
 * 1. 正常快照下的渲染与选项展示；
 * 2. execute / watch 两动作提交并锁定 aiSnapshotId；
 * 3. manual-skip 动作必填跳过原因校验与联动落定闭环 patch 提交；
 * 4. 快照版本不匹配时的复核过期提示；
 * 5. 快照缺失时的阻断与提示；
 * 6. 灰度回滚开关 SR_AI_RISK_REVIEW_ENABLED 只读禁用保护。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlanRiskReviewModal } from '../PlanRiskReviewModal';
import type { PlanItem } from '../../api/workbench';
import { bindAntd } from '../../antd-static';
import { resetTelemetryForTest, getTelemetryData } from '../../core/telemetry';
import { setRolloutStageForTest } from '../../core/rolloutStages';
import { setRolloutStage } from '../../hooks/useRolloutStage';

describe('PlanRiskReviewModal · AI 排雷人工复核交互', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTelemetryForTest();
    // 默认写入测试开启阶段 2（放行 AI 复核写入）
    setRolloutStageForTest(2);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
    bindAntd(
      {
        success: vi.fn(),
        error: vi.fn(),
        warning: vi.fn(),
        info: vi.fn(),
        loading: vi.fn(),
        open: vi.fn(),
        destroy: vi.fn(),
      } as any,
      {} as any,
    );
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  const basePlan: PlanItem = {
    id: 'p1',
    text: '600519 贵州茅台 B 信号买入',
    code: '600519',
    codeName: '贵州茅台',
    date: '2026-09-23',
    execDate: '2026-09-23',
    createdAt: '2026-09-23T00:00:00.000Z',
    done: false,
    aiSnapshotId: 'snap_v1',
  };

  test('正常快照下渲染人工复核选项与计划文本', () => {
    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={async () => {}}
      />,
    );

    expect(screen.getByText('AI 排雷人工复核')).toBeInTheDocument();
    expect(screen.getByText('600519 贵州茅台 B 信号买入')).toBeInTheDocument();
    expect(screen.getByText('照常执行')).toBeInTheDocument();
    expect(screen.getByText('观察执行')).toBeInTheDocument();
    expect(screen.getByText('人工跳过')).toBeInTheDocument();
  });

  test('选择观察执行并提交，调用 onSave 锁定快照版本', async () => {
    const handleSave = vi.fn().mockResolvedValue(undefined);
    const handleClose = vi.fn();

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={handleClose}
        plan={basePlan}
        onSave={handleSave}
      />,
    );

    const watchRadio = screen.getByText('观察执行');
    fireEvent.click(watchRadio);

    const okBtn = screen.getByText('确认复核');
    fireEvent.click(okBtn);

    await waitFor(() => {
      expect(handleSave).toHaveBeenCalledTimes(1);
      const [calledId, patch] = handleSave.mock.calls[0];
      expect(calledId).toBe('p1');
      expect(patch.riskReviewDecision).toBe('watch');
      expect(patch.riskReviewSnapshotId).toBe('snap_v1');
      expect(handleClose).toHaveBeenCalled();
    });
  });

  test('选择人工跳过时不填原因被阻止，填写原因后成功生成 manual-skip 闭环 patch', async () => {
    const handleSave = vi.fn().mockResolvedValue(undefined);

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={handleSave}
      />,
    );

    // 选中人工跳过
    fireEvent.click(screen.getByText('人工跳过'));

    // 未填原因直接点击确认
    const okBtn = screen.getByText('确认复核');
    fireEvent.click(okBtn);

    await waitFor(() => {
      expect(screen.getByText('人工跳过必须填写跳过原因')).toBeInTheDocument();
      expect(handleSave).not.toHaveBeenCalled();
    });

    // 填写跳过原因
    const textarea = screen.getByPlaceholderText(/请填写跳过理由/);
    fireEvent.change(textarea, { target: { value: '排雷模型提示高管涉案，人工放弃' } });

    fireEvent.click(okBtn);

    await waitFor(() => {
      expect(handleSave).toHaveBeenCalledTimes(1);
      const [, patch] = handleSave.mock.calls[0];
      expect(patch.riskReviewDecision).toBe('manual-skip');
      expect(patch.execStatus).toBe('missed');
      expect(patch.missReason).toBe('gaveup');
      expect(patch.done).toBe(true);
      expect(patch.riskReviewNote).toBe('排雷模型提示高管涉案，人工放弃');
    });
  });

  test('快照版本不匹配时提示复核过期', () => {
    const expiredPlan: PlanItem = {
      ...basePlan,
      aiSnapshotId: 'snap_v2',
      riskReviewSnapshotId: 'snap_v1',
      riskReviewDecision: 'execute',
    };

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={expiredPlan}
        onSave={async () => {}}
      />,
    );

    expect(screen.getByText('历史复核已过期')).toBeInTheDocument();
  });

  test('快照缺失时提示排雷快照缺失', () => {
    const noSnapPlan: PlanItem = {
      ...basePlan,
      aiSnapshotId: undefined,
    };

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={noSnapPlan}
        onSave={async () => {}}
      />,
    );

    expect(screen.getByText('排雷快照缺失')).toBeInTheDocument();
  });

  test('灰度阶段 1 默认状态下显示只读保护提示且确认按钮禁用 (P1-第一轮安全只读)', () => {
    // 显式切回阶段 1（只读状态）
    localStorage.setItem('SR_ROLLOUT_STAGE', '1');

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={async () => {}}
      />,
    );

    expect(screen.getByText('复核写入已关闭')).toBeInTheDocument();
    const okBtn = screen.getByRole('button', { name: '确认复核' });
    expect(okBtn).toBeDisabled();
  });

  test('复核保存失败时能够记录 closureActionFails 观测指标', async () => {
    resetTelemetryForTest();
    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={async () => {
          throw new Error('网络异常');
        }}
      />,
    );

    const okBtn = screen.getByRole('button', { name: '确认复核' });
    fireEvent.click(okBtn);

    await waitFor(() => {
      const data = getTelemetryData();
      expect(data.closureActionFails).toBe(1);
    });
  });

  test('表单校验失败（如人工跳过未填原因）被拦截时，不增加 closureActionFails 指标', async () => {
    resetTelemetryForTest();
    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={async () => {}}
      />,
    );

    // 选中「人工跳过」单选框
    const skipRadio = screen.getByRole('radio', { name: /人工跳过/ });
    fireEvent.click(skipRadio);

    // 不填跳过原因直接点击提交
    const okBtn = screen.getByRole('button', { name: '确认复核' });
    fireEvent.click(okBtn);

    // 校验被阻止，错误提示出现
    await waitFor(() => {
      expect(screen.getByText('人工跳过必须填写跳过原因')).toBeInTheDocument();
    });

    // 明确验证：表单校验拦截绝对不计入闭环失败指标
    const data = getTelemetryData();
    expect(data.closureActionFails).toBe(0);
  });

  test('阶段 2 打开复核弹窗后同窗口回滚至阶段 1，按钮立即禁用变灰且提交被 JIT 拦截 (P1-即时回滚防御)', async () => {
    // 初始阶段为 2（允许写入）
    setRolloutStage(2);
    const handleSave = vi.fn().mockResolvedValue(undefined);

    render(
      <PlanRiskReviewModal
        open={true}
        onClose={() => {}}
        plan={basePlan}
        onSave={handleSave}
      />,
    );

    const okBtn = screen.getByRole('button', { name: '确认复核' });
    expect(okBtn).not.toBeDisabled();

    // 模拟弹窗打开期间同窗口执行广播回滚至阶段 1
    setRolloutStage(1);

    // 立即响应断言：无需关闭弹窗或刷新页面，按钮立即变为禁用变灰，且只读警告展示
    await waitFor(() => {
      expect(okBtn).toBeDisabled();
      expect(screen.getByText('复核写入已关闭')).toBeInTheDocument();
    });

    // 提交 JIT 强拦截双保险：强行点击也绝对不调用 onSave
    fireEvent.click(okBtn);
    expect(handleSave).not.toHaveBeenCalled();
  });
});
