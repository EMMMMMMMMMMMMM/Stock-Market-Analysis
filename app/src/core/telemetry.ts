/**
 * 实盘收益兑现与执行纪律轻量观测模块 (telemetry.ts)
 * 纯指标统计、持久化与异步事件上报，服务于总控与执行纪律生产健康度监控
 * 
 * 观测指标语义：
 * 1. panelLoadFails (Counter): 总控面板加载失败累计次数
 * 2. closureActionFails (Counter): 结构化闭环动作失败累计次数
 * 3. redOvernightCount (Gauge): 历史红色信号未处理过夜数量（瞬时当前值）
 * 4. pendingClosureCrossMonth (Gauge): 历史月份待落定计划数量（瞬时当前值）
 */

export interface RealizationTelemetryData {
  panelLoadFails: number;
  redOvernightCount: number;
  closureActionFails: number;
  pendingClosureCrossMonth: number;
  lastUpdated: string;
}

export type MetricKind = 'counter' | 'gauge';

export const METRIC_KINDS: Record<keyof Omit<RealizationTelemetryData, 'lastUpdated'>, MetricKind> = {
  panelLoadFails: 'counter',
  closureActionFails: 'counter',
  redOvernightCount: 'gauge',
  pendingClosureCrossMonth: 'gauge',
};

export interface TelemetryEvent {
  timestamp: string;
  metric: keyof Omit<RealizationTelemetryData, 'lastUpdated'>;
  kind: MetricKind;
  value: number;
  entry?: string;
  detail?: string;
  version?: string;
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

/** 异步向服务端发送事件日志（静默隔离异常，绝不影响前端 UI 与业务流程） */
async function sendTelemetryEventToServer(event: TelemetryEvent): Promise<void> {
  if (typeof globalThis !== 'undefined' && globalThis.fetch) {
    try {
      await globalThis.fetch('/api/telemetry/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      });
    } catch {
      // 观测上报异常捕获，保持静默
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

/** 设置瞬时点位值 (Gauge)，记录当前状态量 */
export function setTelemetryMetric(
  metric: 'redOvernightCount' | 'pendingClosureCrossMonth',
  value: number,
  entry = 'general',
  detail = '',
): void {
  try {
    const cur = getTelemetryData();
    cur[metric] = value;
    const now = new Date().toISOString();
    cur.lastUpdated = now;
    setStorageItem(STORAGE_KEY, JSON.stringify(cur));

    sendTelemetryEventToServer({
      timestamp: now,
      metric,
      kind: 'gauge',
      value,
      entry,
      detail,
      version: '4.1',
    });
  } catch {
    // 存储异常保护
  }
}

/** 累加递增计数 (Counter)，记录事件发生频次 */
export function recordTelemetryMetric(
  metric: 'panelLoadFails' | 'closureActionFails',
  delta = 1,
  entry = 'general',
  detail = '',
): void {
  try {
    const cur = getTelemetryData();
    const nextVal = (cur[metric] || 0) + delta;
    cur[metric] = nextVal;
    const now = new Date().toISOString();
    cur.lastUpdated = now;
    setStorageItem(STORAGE_KEY, JSON.stringify(cur));

    sendTelemetryEventToServer({
      timestamp: now,
      metric,
      kind: 'counter',
      value: delta,
      entry,
      detail,
      version: '4.1',
    });
  } catch {
    // 存储异常保护
  }
}
