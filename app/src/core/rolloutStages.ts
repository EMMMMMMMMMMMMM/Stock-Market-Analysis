/**
 * 实盘收益兑现总控 · 灰度阶段与特性开关管理 (rolloutStages.ts)
 * 严格防范“未配置即开启”漏洞，确保第 1 轮只读灰度具备真正的写保护与回滚能力
 * 
 * 4 级灰度阶段：
 * 阶段 1 (默认): 只读总控面板上线，写操作默认受控禁用 (SR_DISCIPLINE_PANEL_READONLY=true)
 * 阶段 2: 放行 AI 人工复核写操作 (SR_AI_RISK_REVIEW_ENABLED)
 * 阶段 3: 放行结构化计划统一闭环 Patch 写入 (SR_STRUCTURED_PATCH_ENABLED)
 * 阶段 4: 放行月初自动日报执行纪律摘要 (monthlySummaryEnabled)
 */

export type RolloutStage = 1 | 2 | 3 | 4;

export const DEFAULT_ROLLOUT_STAGE: RolloutStage = 1;

function getStorageItem(key: string): string | null {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    try {
      return globalThis.localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  return null;
}

/** 获取当前系统所处的灰度阶段 (1~4，严格全等匹配，非法值一律安全回退默认阶段 1) */
export function getCurrentRolloutStage(): RolloutStage {
  const stageRaw = getStorageItem('SR_ROLLOUT_STAGE');
  if (stageRaw === '1') return 1;
  if (stageRaw === '2') return 2;
  if (stageRaw === '3') return 3;
  if (stageRaw === '4') return 4;
  return DEFAULT_ROLLOUT_STAGE;
}

/** 仅供测试环境显式注入与清理灰度阶段使用的安全接口 */
export function setRolloutStageForTest(stage: RolloutStage | null): void {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    try {
      if (stage == null) {
        globalThis.localStorage.removeItem('SR_ROLLOUT_STAGE');
      } else {
        globalThis.localStorage.setItem('SR_ROLLOUT_STAGE', String(stage));
      }
    } catch {
      // 忽略
    }
  }
}

/** 1. 总控面板是否渲染 (回滚总开关：显式设为 'false' 时完全关闭并阻断子组件挂载) */
export function isDisciplinePanelEnabled(): boolean {
  const raw = getStorageItem('SR_DISCIPLINE_PANEL_ENABLED');
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return true;
}

/** 2. 总控面板是否处于只读灰度中 (阶段 1~2 默认只读；若显式设为 'false' 则解除只读；非法配置回退阶段默认值) */
export function isDisciplinePanelReadOnly(): boolean {
  const raw = getStorageItem('SR_DISCIPLINE_PANEL_READONLY');
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // 未显式配置或非法配置时，阶段 1 与阶段 2 保持默认只读保护；阶段 3 起才放行总控面板写操作
  return getCurrentRolloutStage() <= 2;
}

/** 3. AI 人工复核写入是否放行 (阶段 2 起放行；阶段 1 默认只读保护；非法配置回退阶段默认值) */
export function isAiReviewWriteEnabled(): boolean {
  const raw = getStorageItem('SR_AI_RISK_REVIEW_ENABLED');
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // 未显式配置或非法配置时，阶段 2 及以上才允许写入
  return getCurrentRolloutStage() >= 2;
}

/** 4. 结构化统一闭环 patch 写入是否放行 (阶段 3 起放行；阶段 1~2 降级为旧兼容模式；非法配置回退阶段默认值) */
export function isStructuredPatchEnabled(): boolean {
  const raw = getStorageItem('SR_STRUCTURED_PATCH_ENABLED');
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // 未显式配置或非法配置时，阶段 3 及以上才允许统一写入
  return getCurrentRolloutStage() >= 3;
}

/** 5. 月初自动日报摘要写入是否放行 (阶段 4 起放行；非法配置回退阶段默认值) */
export function isMonthlySummaryEnabled(engineConfigVal?: boolean): boolean {
  if (typeof engineConfigVal === 'boolean') {
    return engineConfigVal;
  }
  const raw = getStorageItem('SR_MONTHLY_SUMMARY_ENABLED');
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return getCurrentRolloutStage() >= 4;
}
