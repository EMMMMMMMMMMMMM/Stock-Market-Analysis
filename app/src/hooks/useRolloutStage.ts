/**
 * 灰度阶段浏览器适配层与响应式 React Hook (useRolloutStage.ts)
 * 职责：
 * 1. 浏览器端 LocalStorage 适配：连接 Web Storage 与 core/rolloutStages 纯逻辑层；
 * 2. 应用内广播与跨窗口同步：提供带广播通知的 setRolloutStage 入口，并自动挂载至 window.setRolloutStage；
 * 3. 驱动 React 组件即时响应阶段变更与同窗口回滚。
 */

import { useState, useEffect } from 'react';
import {
  getCurrentRolloutStage,
  setRolloutStageStorageAdapter,
  type RolloutStage,
  type RolloutStageStorageAdapter,
} from '../core/rolloutStages';

export const ROLLOUT_STAGE_CHANGE_EVENT = 'rollout-stage-change';

/** 浏览器端 Web Storage 适配器实现 */
export const browserRolloutStorageAdapter: RolloutStageStorageAdapter = {
  getItem: (key: string): string | null => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    }
    return null;
  },
  setItem: (key: string, value: string): void => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // 忽略
      }
    }
  },
  removeItem: (key: string): void => {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略
      }
    }
  },
};

// 浏览器环境下自动激活 LocalStorage 适配器
if (typeof window !== 'undefined') {
  setRolloutStageStorageAdapter(browserRolloutStorageAdapter);
}

/** 广播阶段变更通知（供跨组件或同窗口即时响应） */
export function notifyRolloutStageChange(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(ROLLOUT_STAGE_CHANGE_EVENT));
    } catch {
      // 忽略
    }
  }
}

/**
 * 生产与运维设置灰度阶段统一入口（带同窗口广播）
 * 既写入 localStorage，又触发 ROLLOUT_STAGE_CHANGE_EVENT 应用内广播，
 * 解决同窗口直接修改 localStorage 不会触发原生 storage 事件的问题
 */
export function setRolloutStage(stage: RolloutStage): void {
  browserRolloutStorageAdapter.setItem?.('SR_ROLLOUT_STAGE', String(stage));
  notifyRolloutStageChange();
}

// 浏览器环境下挂载到 window，供开发者控制台、E2E 测试或运维直接调用
if (typeof window !== 'undefined') {
  (window as any).setRolloutStage = setRolloutStage;
}

export function useRolloutStage(): RolloutStage {
  const [stage, setStage] = useState<RolloutStage>(getCurrentRolloutStage);

  useEffect(() => {
    const handleUpdate = () => {
      setStage(getCurrentRolloutStage());
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', handleUpdate);
      window.addEventListener(ROLLOUT_STAGE_CHANGE_EVENT, handleUpdate);
      return () => {
        window.removeEventListener('storage', handleUpdate);
        window.removeEventListener(ROLLOUT_STAGE_CHANGE_EVENT, handleUpdate);
      };
    }
  }, []);

  return stage;
}
