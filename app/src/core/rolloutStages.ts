/**
 * 实盘收益兑现总控 · 灰度阶段与特性开关管理 (rolloutStages.ts)
 * 严格防范“未配置即开启”与“单独开关突破阶段上限”漏洞，确保切回第 1 阶段具备绝对只读与可回滚能力
 *
 * 核心架构硬约束：
 * - 本模块位于 core/ 纯逻辑层，100% 纯 TS 纯逻辑，绝不依赖 React、DOM、window 或 Web Storage API；
 * - 存储读写通过 RolloutStageStorageAdapter 接口解耦环境，Node 服务端与测试环境默认纯内存运行；
 * - 浏览器端 LocalStorage 适配、应用内广播通知及全局函数挂载统一收敛于 hooks/useRolloutStage.ts。
 *
 * 阶段值作为写权限上限 (Ceiling)：
 * 阶段 1 (默认): 只读总控面板上线，写操作全部受控强制禁用，禁止任何单独开关绕过
 * 阶段 2: 放行 AI 人工复核写操作 (SR_AI_RISK_REVIEW_ENABLED，支持单独降级)
 * 阶段 3: 放行结构化计划开盘价快照扩展回写与总控处置操作 (SR_STRUCTURED_PATCH_ENABLED / SR_DISCIPLINE_PANEL_READONLY)
 * 阶段 4: 客户端感知月初自动日报执行纪律摘要 (服务端由 engine.json monthlySummaryEnabled 独立控制)
 */

export type RolloutStage = 1 | 2 | 3 | 4;

export const DEFAULT_ROLLOUT_STAGE: RolloutStage = 1;

/**
 * 灰度配置存储适配器接口（解耦存储实现，保证 core/ 纯逻辑层零 DOM / Web Storage 强依赖）
 */
export interface RolloutStageStorageAdapter {
  getItem(key: string): string | null;
  setItem?(key: string, value: string): void;
  removeItem?(key: string): void;
}

let inMemoryStore: Record<string, string> = {};

let activeAdapter: RolloutStageStorageAdapter = {
  getItem: (key) => inMemoryStore[key] ?? null,
  setItem: (key, value) => { inMemoryStore[key] = value; },
  removeItem: (key) => { delete inMemoryStore[key]; },
};

/** 注入环境存储适配器（由客户端浏览器适配层 hooks/useRolloutStage.ts 或单测按需注入） */
export function setRolloutStageStorageAdapter(adapter: RolloutStageStorageAdapter): void {
  activeAdapter = adapter;
}

/** 重置为纯内存默认适配器并清空内存数据（供测试隔离使用） */
export function resetRolloutStageStorageAdapter(): void {
  inMemoryStore = {};
  activeAdapter = {
    getItem: (key) => inMemoryStore[key] ?? null,
    setItem: (key, value) => { inMemoryStore[key] = value; },
    removeItem: (key) => { delete inMemoryStore[key]; },
  };
}

function getStorageItem(key: string): string | null {
  try {
    return activeAdapter.getItem(key);
  } catch {
    return null;
  }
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

/** 仅供测试环境或应急操作显式注入与清理灰度阶段使用的纯逻辑安全接口 */
export function setRolloutStageForTest(stage: RolloutStage | null): void {
  try {
    if (stage == null) {
      activeAdapter.removeItem?.('SR_ROLLOUT_STAGE');
    } else {
      activeAdapter.setItem?.('SR_ROLLOUT_STAGE', String(stage));
    }
  } catch {
    // 忽略
  }
}

/** 1. 总控面板是否渲染 (回滚总开关：显式设为 'false' 时完全关闭并阻断子组件挂载) */
export function isDisciplinePanelEnabled(): boolean {
  const raw = getStorageItem('SR_DISCIPLINE_PANEL_ENABLED');
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return true;
}

/**
 * 2. 总控面板是否处于只读灰度中
 * 阶段值作为写权限上限 (Ceiling)：
 * - 阶段 1~2：强制保持只读 (true)，任何单独开关 (如 SR_DISCIPLINE_PANEL_READONLY='false') 均不得突破阶段只读上限
 * - 阶段 3 起：默认放行处置操作 (false)；支持显式配置 SR_DISCIPLINE_PANEL_READONLY='true' 进行独立降级锁定
 */
export function isDisciplinePanelReadOnly(): boolean {
  const stage = getCurrentRolloutStage();
  // 阶段 1 与阶段 2：强制只读保护，杜绝单独开关破防
  if (stage <= 2) {
    return true;
  }
  // 阶段 3 起放行写权限，允许显式 'true' 独立降级锁定
  const raw = getStorageItem('SR_DISCIPLINE_PANEL_READONLY');
  if (raw === 'true') return true;
  return false;
}

/**
 * 3. AI 人工复核写入是否放行
 * 阶段值作为写权限上限 (Ceiling)：
 * - 阶段 1：强制禁用写入 (false)，任何单独配置 (如 SR_AI_RISK_REVIEW_ENABLED='true') 均不得突破阶段防护
 * - 阶段 2 起：默认放行写入 (true)；支持显式配置 SR_AI_RISK_REVIEW_ENABLED='false' 进行独立降级禁用
 */
export function isAiReviewWriteEnabled(): boolean {
  const stage = getCurrentRolloutStage();
  // 阶段 1 强制禁用写入，保证一键切回阶段 1 即刻完全只读
  if (stage < 2) {
    return false;
  }
  // 阶段 2 起放行写入，允许显式 'false' 独立降级禁用
  const raw = getStorageItem('SR_AI_RISK_REVIEW_ENABLED');
  if (raw === 'false') return false;
  return true;
}

/**
 * 4. 结构化计划开盘价快照扩展回写 (execOpen) 是否放行
 *
 * 架构边界说明：
 * - 结构化基础闭环流转 (execStatus='filled'/'missed', done=true) 在阶段 1 核心地基中即已生效（杜绝普通 checkbox 篡改）；
 * - 本开关仅管控扩展属性 (如 context.liveOpen -> execOpen 快照) 是否注入；
 * - 阶段 1~2：强制禁用扩展回写 (false)，安全降级为基础闭环；
 * - 阶段 3 起：默认放行扩展回写 (true)；支持显式配置 SR_STRUCTURED_PATCH_ENABLED='false' 进行独立降级剥离。
 */
export function isStructuredPatchEnabled(): boolean {
  const stage = getCurrentRolloutStage();
  // 阶段 1~2 强制禁用扩展回写
  if (stage < 3) {
    return false;
  }
  // 阶段 3 起放行扩展回写，允许显式 'false' 独立降级剥离
  const raw = getStorageItem('SR_STRUCTURED_PATCH_ENABLED');
  if (raw === 'false') return false;
  return true;
}

/** 语义精准别名：阶段 3 仅管控开盘价快照扩展回写能力 */
export const isStructuredPatchExtendedEnabled = isStructuredPatchEnabled;

/**
 * 5. 月初自动日报摘要写入客户端感知
 *
 * 架构与回滚说明：
 * - 服务端运行在独立 Node 进程中，月初自动日报由 data/engine.json 中的 monthlySummaryEnabled 独立控制；
 * - 服务端独立回滚步骤：必须显式将 data/engine.json 中的 monthlySummaryEnabled 修改为 false 并保存；单纯重启引擎服务仍会读取文件中的 true，无法生效回滚；
 * - 本函数仅供前端组件感知月报特性状态：若服务端未透传 engineConfigVal，则受前端阶段上限 (stage >= 4) 约束。
 */
export function isMonthlySummaryEnabled(engineConfigVal?: boolean): boolean {
  if (typeof engineConfigVal === 'boolean') {
    return engineConfigVal;
  }
  const stage = getCurrentRolloutStage();
  if (stage < 4) {
    return false;
  }
  const raw = getStorageItem('SR_MONTHLY_SUMMARY_ENABLED');
  if (raw === 'false') return false;
  return true;
}
