/**
 * 实盘收益兑现与执行纪律轻量观测模块 (telemetry.ts)
 * 纯指标统计与持久化，服务于总控与执行纪律健康度监控
 * 
 * 观测指标：
 * 1. panelLoadFails: 总控面板加载失败次数
 * 2. redOvernightCount: 红色信号未处理过夜次数
 * 3. closureActionFails: 结构化闭环动作失败次数
 * 4. pendingClosureCrossMonth: 待落定跨月数量
 */

export interface RealizationTelemetryData {
  panelLoadFails: number;
  redOvernightCount: number;
  closureActionFails: number;
  pendingClosureCrossMonth: number;
  lastUpdated: string;
}

const STORAGE_KEY = 'sr_realization_telemetry';

let memoryStore: Record<string, string> = {};

function getStorageItem(key: string): string | null {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    try {
      const val = globalThis.localStorage.getItem(key);
      if (val != null) return val;
    } catch {
      // 存储访问异常兜底
    }
  }
  return memoryStore[key] ?? null;
}

function setStorageItem(key: string, value: string): void {
  memoryStore[key] = value;
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    try {
      globalThis.localStorage.setItem(key, value);
    } catch {
      // 存储访问异常兜底
    }
  }
}

export function resetTelemetryForTest(): void {
  memoryStore = {};
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    try {
      globalThis.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // 忽略
    }
  }
}

export function getTelemetryData(): RealizationTelemetryData {
  try {
    const raw = getStorageItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        panelLoadFails: Number(parsed.panelLoadFails || 0),
        redOvernightCount: Number(parsed.redOvernightCount || 0),
        closureActionFails: Number(parsed.closureActionFails || 0),
        pendingClosureCrossMonth: Number(parsed.pendingClosureCrossMonth || 0),
        lastUpdated: parsed.lastUpdated || new Date().toISOString(),
      };
    }
  } catch {
    // 忽略异常，降级默认值
  }
  return {
    panelLoadFails: 0,
    redOvernightCount: 0,
    closureActionFails: 0,
    pendingClosureCrossMonth: 0,
    lastUpdated: new Date().toISOString(),
  };
}

export function setTelemetryMetric(
  metric: keyof Omit<RealizationTelemetryData, 'lastUpdated'>,
  value: number,
): void {
  try {
    const cur = getTelemetryData();
    cur[metric] = value;
    cur.lastUpdated = new Date().toISOString();
    setStorageItem(STORAGE_KEY, JSON.stringify(cur));
  } catch {
    // 存储异常保护
  }
}

export function recordTelemetryMetric(
  metric: keyof Omit<RealizationTelemetryData, 'lastUpdated'>,
  delta = 1,
): void {
  try {
    const cur = getTelemetryData();
    cur[metric] = (cur[metric] || 0) + delta;
    cur.lastUpdated = new Date().toISOString();
    setStorageItem(STORAGE_KEY, JSON.stringify(cur));
  } catch {
    // 存储异常保护
  }
}
