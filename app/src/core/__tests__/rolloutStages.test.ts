// @vitest-environment happy-dom
import { describe, test, expect, beforeEach } from 'vitest';
import {
  getCurrentRolloutStage,
  isDisciplinePanelEnabled,
  isDisciplinePanelReadOnly,
  isAiReviewWriteEnabled,
  isStructuredPatchEnabled,
  isMonthlySummaryEnabled,
  setRolloutStageForTest,
  DEFAULT_ROLLOUT_STAGE,
} from '../rolloutStages';

describe('rolloutStages · 灰度阶段与特性开关强校验', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('默认环境处于 Stage 1，默认行为安全锁定（只读且写操作全部关闭）', () => {
    expect(DEFAULT_ROLLOUT_STAGE).toBe(1);
    expect(getCurrentRolloutStage()).toBe(1);
    expect(isDisciplinePanelEnabled()).toBe(true);
    expect(isDisciplinePanelReadOnly()).toBe(true);
    expect(isAiReviewWriteEnabled()).toBe(false);
    expect(isStructuredPatchEnabled()).toBe(false);
    expect(isMonthlySummaryEnabled()).toBe(false);
  });

  test('P1-防 fail-open：非法阶段值（2garbage、前后缀、空格、小数、超界）一律回退 Stage 1，严防误放写权限', () => {
    const invalidStages = [
      '2garbage',
      ' 2',
      '2 ',
      '2.5',
      '0',
      '5',
      '-1',
      'stage2',
      'true',
      'undefined',
      'null',
      '',
    ];

    for (const invalid of invalidStages) {
      localStorage.setItem('SR_ROLLOUT_STAGE', invalid);
      // 阶段必须严格回退默认阶段 1
      expect(getCurrentRolloutStage()).toBe(1);
      // 阶段 1 下默认只读锁死，AI 复核和统一补丁严禁放行！
      expect(isDisciplinePanelReadOnly()).toBe(true);
      expect(isAiReviewWriteEnabled()).toBe(false);
      expect(isStructuredPatchEnabled()).toBe(false);
    }
  });

  test('setRolloutStageForTest 能够正确注入与重置测试阶段', () => {
    setRolloutStageForTest(2);
    expect(getCurrentRolloutStage()).toBe(2);
    expect(isAiReviewWriteEnabled()).toBe(true);

    setRolloutStageForTest(3);
    expect(getCurrentRolloutStage()).toBe(3);
    expect(isStructuredPatchEnabled()).toBe(true);

    setRolloutStageForTest(null);
    expect(getCurrentRolloutStage()).toBe(1);
  });

  test('P1-防 fail-open：非法只读配置回退阶段默认只读，禁止解除只读锁定', () => {
    // 非法值测试
    const invalidValues = ['invalid', '', '0', '1', 'undefined', 'null', 'yes', 'no'];
    for (const val of invalidValues) {
      localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', val);
      expect(isDisciplinePanelReadOnly()).toBe(true);
    }

    // 仅显式 'false' 才能在阶段 1 解除只读
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'false');
    expect(isDisciplinePanelReadOnly()).toBe(false);

    // 显式 'true' 保持只读
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'true');
    expect(isDisciplinePanelReadOnly()).toBe(true);
  });

  test('P1-防 fail-open：写权限开关收到非法配置时回退阶段默认，禁止放行', () => {
    // 阶段 1 下，非法配置必须维持 false
    localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', 'invalid');
    localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', 'foo');
    localStorage.setItem('SR_MONTHLY_SUMMARY_ENABLED', 'bar');

    expect(isAiReviewWriteEnabled()).toBe(false);
    expect(isStructuredPatchEnabled()).toBe(false);
    expect(isMonthlySummaryEnabled()).toBe(false);

    // 显式配置 'true' 能够单独打开
    localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', 'true');
    expect(isAiReviewWriteEnabled()).toBe(true);
  });

  test('面板总开关在显式配置 false 时安全关闭，非法值回退默认开启', () => {
    localStorage.setItem('SR_DISCIPLINE_PANEL_ENABLED', 'false');
    expect(isDisciplinePanelEnabled()).toBe(false);

    localStorage.setItem('SR_DISCIPLINE_PANEL_ENABLED', 'true');
    expect(isDisciplinePanelEnabled()).toBe(true);

    localStorage.setItem('SR_DISCIPLINE_PANEL_ENABLED', 'invalid');
    expect(isDisciplinePanelEnabled()).toBe(true);
  });

  test('随着灰度阶段递进，未显式配置时按阶段逐步安全放行', () => {
    // Stage 2: 仅放行 AI 复核写操作，总控面板处置写操作仍受只读保护
    localStorage.setItem('SR_ROLLOUT_STAGE', '2');
    expect(isDisciplinePanelReadOnly()).toBe(true);
    expect(isAiReviewWriteEnabled()).toBe(true);
    expect(isStructuredPatchEnabled()).toBe(false);
    expect(isMonthlySummaryEnabled()).toBe(false);

    // Stage 3: 放行结构化统一闭环 patch 与总控面板写操作
    localStorage.setItem('SR_ROLLOUT_STAGE', '3');
    expect(isDisciplinePanelReadOnly()).toBe(false);
    expect(isAiReviewWriteEnabled()).toBe(true);
    expect(isStructuredPatchEnabled()).toBe(true);
    expect(isMonthlySummaryEnabled()).toBe(false);

    // Stage 4: 月报摘要放行
    localStorage.setItem('SR_ROLLOUT_STAGE', '4');
    expect(isMonthlySummaryEnabled()).toBe(true);
  });

  test('isMonthlySummaryEnabled 优先采纳 engineConfigVal 显式布尔值', () => {
    expect(isMonthlySummaryEnabled(true)).toBe(true);
    expect(isMonthlySummaryEnabled(false)).toBe(false);
  });
});
