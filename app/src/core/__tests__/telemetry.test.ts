import { describe, test, expect, beforeEach } from 'vitest';
import {
  getTelemetryData,
  recordTelemetryMetric,
  setTelemetryMetric,
  resetTelemetryForTest,
} from '../telemetry';

describe('telemetry · 实盘收益兑现与执行纪律轻量观测', () => {
  beforeEach(() => {
    resetTelemetryForTest();
  });

  test('默认值初始化正确', () => {
    const data = getTelemetryData();
    expect(data.panelLoadFails).toBe(0);
    expect(data.redOvernightCount).toBe(0);
    expect(data.closureActionFails).toBe(0);
    expect(data.pendingClosureCrossMonth).toBe(0);
    expect(data.lastUpdated).toBeDefined();
  });

  test('recordTelemetryMetric 能够累加指标并持久化', () => {
    recordTelemetryMetric('panelLoadFails', 1);
    recordTelemetryMetric('panelLoadFails', 2);
    recordTelemetryMetric('closureActionFails', 1);

    const data = getTelemetryData();
    expect(data.panelLoadFails).toBe(3);
    expect(data.closureActionFails).toBe(1);
    expect(data.redOvernightCount).toBe(0);
  });

  test('setTelemetryMetric 能够直接同步最新快照值', () => {
    setTelemetryMetric('redOvernightCount', 5);
    setTelemetryMetric('pendingClosureCrossMonth', 3);

    const data = getTelemetryData();
    expect(data.redOvernightCount).toBe(5);
    expect(data.pendingClosureCrossMonth).toBe(3);

    // 覆盖更新
    setTelemetryMetric('redOvernightCount', 2);
    expect(getTelemetryData().redOvernightCount).toBe(2);
  });
});
