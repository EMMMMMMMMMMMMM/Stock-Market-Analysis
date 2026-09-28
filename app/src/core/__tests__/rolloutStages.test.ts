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
  setRolloutStageStorageAdapter,
  resetRolloutStageStorageAdapter,
  DEFAULT_ROLLOUT_STAGE,
} from '../rolloutStages';
import {
  setRolloutStage,
  ROLLOUT_STAGE_CHANGE_EVENT,
  browserRolloutStorageAdapter,
} from '../../hooks/useRolloutStage';

describe('rolloutStages · 灰度阶段与特性开关强校验', () => {
  beforeEach(() => {
    localStorage.clear();
    setRolloutStageStorageAdapter(browserRolloutStorageAdapter);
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

  test('P1-阶段上限强约束：阶段 1 下任何单独开关均严禁突破只读上限，保证一键切回阶段 1 彻底只读', () => {
    setRolloutStageForTest(1);

    // 1. 即使显式设置 SR_DISCIPLINE_PANEL_READONLY='false'，阶段 1 也绝对禁止解除只读
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'false');
    expect(isDisciplinePanelReadOnly()).toBe(true);

    // 2. 即使显式设置 SR_AI_RISK_REVIEW_ENABLED='true'，阶段 1 也绝对禁止放行写入
    localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', 'true');
    expect(isAiReviewWriteEnabled()).toBe(false);

    // 3. 即使显式设置 SR_STRUCTURED_PATCH_ENABLED='true'，阶段 1 也绝对禁止放行扩展注入
    localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', 'true');
    expect(isStructuredPatchEnabled()).toBe(false);

    // 4. 非法值与空值同样维持安全只读锁定
    const invalidValues = ['invalid', '', '0', '1', 'undefined', 'null', 'yes', 'no'];
    for (const val of invalidValues) {
      localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', val);
      localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', val);
      localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', val);
      expect(isDisciplinePanelReadOnly()).toBe(true);
      expect(isAiReviewWriteEnabled()).toBe(false);
      expect(isStructuredPatchEnabled()).toBe(false);
    }
  });

  test('P1-阶段递进与独立降级：高阶段放行写权限，且支持各特性开关单独降级禁用', () => {
    // Stage 2: AI 复核放行，但总控面板处置与扩展 Patch 依然受阶段上限压制
    setRolloutStageForTest(2);
    localStorage.removeItem('SR_AI_RISK_REVIEW_ENABLED');
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'false');
    localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', 'true');

    expect(isAiReviewWriteEnabled()).toBe(true);
    expect(isDisciplinePanelReadOnly()).toBe(true); // 阶段 2 依然强制只读
    expect(isStructuredPatchEnabled()).toBe(false); // 阶段 2 依然禁用扩展回写

    // Stage 2 下允许单独降级 AI 复核
    localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', 'false');
    expect(isAiReviewWriteEnabled()).toBe(false);
    localStorage.removeItem('SR_AI_RISK_REVIEW_ENABLED');

    // Stage 3: 放行扩展回写与总控面板写操作
    setRolloutStageForTest(3);
    localStorage.removeItem('SR_DISCIPLINE_PANEL_READONLY');
    localStorage.removeItem('SR_STRUCTURED_PATCH_ENABLED');

    expect(isDisciplinePanelReadOnly()).toBe(false);
    expect(isAiReviewWriteEnabled()).toBe(true);
    expect(isStructuredPatchEnabled()).toBe(true);

    // Stage 3 下允许独立降级总控只读与扩展 Patch
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'true');
    expect(isDisciplinePanelReadOnly()).toBe(true);
    localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', 'false');
    expect(isStructuredPatchEnabled()).toBe(false);

    // 核心回滚验证：即使此时保留了各种开关，只要将阶段切回 1，瞬间全体只读锁死！
    setRolloutStageForTest(1);
    localStorage.setItem('SR_DISCIPLINE_PANEL_READONLY', 'false');
    localStorage.setItem('SR_AI_RISK_REVIEW_ENABLED', 'true');
    localStorage.setItem('SR_STRUCTURED_PATCH_ENABLED', 'true');
    expect(isDisciplinePanelReadOnly()).toBe(true);
    expect(isAiReviewWriteEnabled()).toBe(false);
    expect(isStructuredPatchEnabled()).toBe(false);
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

  test('setRolloutStage 生产广播入口能同步写入 localStorage 并触发广播通知，且挂载至 window.setRolloutStage', () => {
    let notified = false;
    const handler = () => {
      notified = true;
    };
    window.addEventListener(ROLLOUT_STAGE_CHANGE_EVENT, handler);

    // 1. 通过模块导出调用
    setRolloutStage(3);
    expect(localStorage.getItem('SR_ROLLOUT_STAGE')).toBe('3');
    expect(getCurrentRolloutStage()).toBe(3);
    expect(notified).toBe(true);

    // 2. 通过 window 全局对象调用（控制台/E2E环境）
    notified = false;
    (window as any).setRolloutStage(1);
    expect(localStorage.getItem('SR_ROLLOUT_STAGE')).toBe('1');
    expect(getCurrentRolloutStage()).toBe(1);
    expect(notified).toBe(true);

    window.removeEventListener(ROLLOUT_STAGE_CHANGE_EVENT, handler);
  });

  test('纯内存适配器与解耦：core 纯逻辑层默认纯内存工作，支持 resetRolloutStageStorageAdapter 隔离测试', () => {
    resetRolloutStageStorageAdapter();
    expect(getCurrentRolloutStage()).toBe(1);
    setRolloutStageForTest(2);
    expect(getCurrentRolloutStage()).toBe(2);
    expect(isAiReviewWriteEnabled()).toBe(true);
    resetRolloutStageStorageAdapter();
    expect(getCurrentRolloutStage()).toBe(1);
  });
});
