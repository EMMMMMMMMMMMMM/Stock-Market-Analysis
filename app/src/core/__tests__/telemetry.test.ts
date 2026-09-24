import { describe, test, expect, beforeEach, vi } from 'vitest';
import {
  getTelemetryData,
  recordTelemetryMetric,
  setTelemetryMetric,
  resetTelemetryForTest,
  METRIC_KINDS,
} from '../telemetry';

describe('telemetry · 实盘收益兑现与执行纪律轻量观测', () => {
  beforeEach(() => {
    resetTelemetryForTest();
    vi.restoreAllMocks();
  });

  test('默认值初始化正确', () => {
    const data = getTelemetryData();
    expect(data.panelLoadFails).toBe(0);
    expect(data.redOvernightCount).toBe(0);
    expect(data.closureActionFails).toBe(0);
    expect(data.pendingClosureCrossMonth).toBe(0);
    expect(data.lastUpdated).toBeDefined();
  });

  test('指标语义映射表严格区分 Counter 与 Gauge', () => {
    expect(METRIC_KINDS.panelLoadFails).toBe('counter');
    expect(METRIC_KINDS.closureActionFails).toBe('counter');
    expect(METRIC_KINDS.redOvernightCount).toBe('gauge');
    expect(METRIC_KINDS.pendingClosureCrossMonth).toBe('gauge');
  });

  test('recordTelemetryMetric 能够累加 Counter 指标并异步上报', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchSpy;

    recordTelemetryMetric('panelLoadFails', 1, 'panel-init', '404 error');
    recordTelemetryMetric('panelLoadFails', 2);
    recordTelemetryMetric('closureActionFails', 1);

    const data = getTelemetryData();
    expect(data.panelLoadFails).toBe(3);
    expect(data.closureActionFails).toBe(1);
    expect(data.redOvernightCount).toBe(0);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/telemetry/event',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"kind":"counter"'),
      }),
    );
  });

  test('setTelemetryMetric 能够直接同步最新快照值 (Gauge) 并异步上报', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    globalThis.fetch = fetchSpy;

    setTelemetryMetric('redOvernightCount', 5);
    setTelemetryMetric('pendingClosureCrossMonth', 3);

    const data = getTelemetryData();
    expect(data.redOvernightCount).toBe(5);
    expect(data.pendingClosureCrossMonth).toBe(3);

    // 覆盖更新
    setTelemetryMetric('redOvernightCount', 2);
    expect(getTelemetryData().redOvernightCount).toBe(2);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/telemetry/event',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"kind":"gauge"'),
      }),
    );
  });

  test('服务端上报接口网络故障时保持静默隔离，不抛出异常', () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('网络中断 ECONNREFUSED'));
    expect(() => {
      recordTelemetryMetric('panelLoadFails', 1);
      setTelemetryMetric('redOvernightCount', 1);
    }).not.toThrow();
  });
});
