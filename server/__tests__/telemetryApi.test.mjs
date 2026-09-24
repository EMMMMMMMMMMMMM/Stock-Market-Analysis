import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const {
  telemetryRouter,
  loadTelemetryStore,
  resetTelemetryStoreForTest,
  setTelemetryFilePath,
} = require('../telemetryRouter.js');

test('server/telemetryRouter: 遥测数据接口与有界日志（隔离临时文件）', async (t) => {
  // 生成独立临时测试文件路径，严禁使用生产文件
  const testDir = path.join(os.tmpdir(), `telemetry_test_${Date.now()}`);
  const testFile = path.join(testDir, 'telemetry_test.json');

  // 测试环境注入
  setTelemetryFilePath(testFile);

  t.beforeEach(() => {
    resetTelemetryStoreForTest();
  });

  t.after(() => {
    try {
      if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
      if (fs.existsSync(testDir)) fs.rmdirSync(testDir);
    } catch {
      // 忽略清理异常
    }
    // 恢复默认生产路径
    setTelemetryFilePath(null);
  });

  // 辅助函数：模拟 Express POST
  const postEvent = (body) => new Promise((resolve) => {
    const req = { body };
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(data) {
        resolve({ status: this.statusCode, data });
      },
    };
    const layer = telemetryRouter.stack.find((s) => s.route && s.route.path === '/api/telemetry/event' && s.route.methods.post);
    assert.ok(layer, 'POST /api/telemetry/event 路由必须存在');
    layer.route.stack[0].handle(req, res);
  });

  await t.test('初始空数据具有合法的默认结构', () => {
    const store = loadTelemetryStore();
    assert.deepEqual(store.counters, { panelLoadFails: 0, closureActionFails: 0 });
    assert.deepEqual(store.gauges, { redOvernightCount: 0, pendingClosureCrossMonth: 0 });
    assert.equal(store.events.length, 0);
  });

  await t.test('POST /api/telemetry/event 能够累加 Counter 并更新 Gauge', async () => {
    // 1. 上报 Counter: panelLoadFails += 1
    const res1 = await postEvent({ metric: 'panelLoadFails', kind: 'counter', value: 1, entry: 'init' });
    assert.equal(res1.status, 200);

    // 2. 再次上报 Counter: panelLoadFails += 2
    await postEvent({ metric: 'panelLoadFails', kind: 'counter', value: 2, entry: 'retry' });

    // 3. 上报 Gauge: redOvernightCount = 5
    await postEvent({ metric: 'redOvernightCount', kind: 'gauge', value: 5 });

    const store = loadTelemetryStore();
    assert.equal(store.counters.panelLoadFails, 3);
    assert.equal(store.gauges.redOvernightCount, 5);
    assert.equal(store.events.length, 3);
  });

  await t.test('非法指标名称、kind不匹配或非有限数值时拒绝并返回 400 (P2-强校验)', async () => {
    // 1. 未知指标
    const r1 = await postEvent({ metric: 'unknownMetric', value: 1 });
    assert.equal(r1.status, 400);
    assert.match(r1.data.error, /未在白名单中/);

    // 2. kind 不匹配 (redOvernightCount 应为 gauge)
    const r2 = await postEvent({ metric: 'redOvernightCount', kind: 'counter', value: 1 });
    assert.equal(r2.status, 400);
    assert.match(r2.data.error, /期望类型为 gauge/);

    // 3. 非法数值 (负数)
    const r3 = await postEvent({ metric: 'panelLoadFails', value: -5 });
    assert.equal(r3.status, 400);
    assert.match(r3.data.error, /有限非负数值/);

    // 4. 非法数值 (NaN)
    const r4 = await postEvent({ metric: 'panelLoadFails', value: 'abc' });
    assert.equal(r4.status, 400);
    assert.match(r4.data.error, /有限非负数值/);
  });

  await t.test('超过 200 条事件时自动环形截断，维持有界日志', async () => {
    for (let i = 0; i < 220; i++) {
      await postEvent({ metric: 'panelLoadFails', kind: 'counter', value: 1, detail: `event_${i}` });
    }

    const store = loadTelemetryStore();
    assert.equal(store.events.length, 200, '事件日志必须截断在 200 条以内');
    assert.equal(store.events[199].detail, 'event_219', '最新的事件必须保留在末尾');
  });

  await t.test('GET /api/telemetry 返回汇总状态与最近事件', async () => {
    const getTelemetry = () => new Promise((resolve) => {
      const req = {};
      const res = { json: (data) => resolve(data) };
      const layer = telemetryRouter.stack.find((s) => s.route && s.route.path === '/api/telemetry' && s.route.methods.get);
      assert.ok(layer, 'GET /api/telemetry 路由必须存在');
      layer.route.stack[0].handle(req, res);
    });

    const data = await getTelemetry();
    assert.equal(data.ok, true);
    assert.ok('counters' in data);
    assert.ok('gauges' in data);
    assert.ok('recentEvents' in data);
  });

  await t.test('持久化写盘失败返回 500 时，缓存数据不被污染 (P2-事务隔离)', async () => {
    resetTelemetryStoreForTest();
    const initialStore = loadTelemetryStore();
    assert.equal(initialStore.counters.panelLoadFails, 0);

    // 将注入路径设为不可创建目录的非法路径以模拟写盘异常
    const dummyFile = path.join(testDir, 'existing_file.txt');
    fs.writeFileSync(dummyFile, 'hello');
    const impossiblePath = path.join(dummyFile, 'cannot_create_dir', 'telemetry.json');
    setTelemetryFilePath(impossiblePath);

    // 触发上报
    const res = await postEvent({ metric: 'panelLoadFails', kind: 'counter', value: 1 });
    assert.equal(res.status, 500);
    assert.match(res.data.error, /遥测持久化失败/);

    // 关键断言：写盘失败后，内存缓存绝不发生变更，未提交的更改被完全丢弃
    const storeAfterFail = loadTelemetryStore();
    assert.equal(storeAfterFail.counters.panelLoadFails, 0, '持久化失败后缓存中的 counter 不得增加');
    assert.equal(storeAfterFail.events.length, 0, '持久化失败后缓存中的 events 不得追加');

    // 恢复正常测试路径并清理
    setTelemetryFilePath(testFile);
    try { fs.unlinkSync(dummyFile); } catch {}
  });

  await t.test('未注入隔离路径时调用 resetTelemetryStoreForTest 必须被安全拦截 (P1-防删生产数据)', () => {
    setTelemetryFilePath(null); // 恢复为默认生产路径
    assert.throws(
      () => resetTelemetryStoreForTest(),
      /严禁在生产数据文件上执行/,
    );
    // 恢复测试路径供后续清理
    setTelemetryFilePath(testFile);
  });
});
