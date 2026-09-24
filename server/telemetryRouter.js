/**
 * 服务端 Telemetry 观测事件路由与有界日志持久化 (telemetryRouter.js)
 * 职责：
 * 1. 接收前端上报的观测事件 (POST /api/telemetry/event) 并执行白名单与强类型校验；
 * 2. 区分 Counter (累计) 与 Gauge (当前值) 语义；
 * 3. 维护最多 200 条有界事件日志 (data/telemetry_events.json)；
 * 4. 提供查询接口 (GET /api/telemetry) 供生产健康度看板使用；
 * 5. 支持测试存储路径隔离注入，严禁测试代码触碰生产文件。
 */

const express = require('express');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DEFAULT_TELEMETRY_FILE = path.join(DATA_DIR, 'telemetry_events.json');
const MAX_EVENTS = 200;

/** 固定合法的 4 项生产观测指标及其对应类型白名单 */
const VALID_METRICS = {
  panelLoadFails: 'counter',
  closureActionFails: 'counter',
  redOvernightCount: 'gauge',
  pendingClosureCrossMonth: 'gauge',
};

let currentTelemetryFile = DEFAULT_TELEMETRY_FILE;
let cachedData = null;

function setTelemetryFilePath(customPath) {
  currentTelemetryFile = customPath || DEFAULT_TELEMETRY_FILE;
  cachedData = null;
}

function getTelemetryFilePath() {
  return currentTelemetryFile;
}

function loadTelemetryStore() {
  if (cachedData) return cachedData;
  try {
    if (fs.existsSync(currentTelemetryFile)) {
      const raw = fs.readFileSync(currentTelemetryFile, 'utf-8');
      const parsed = JSON.parse(raw);
      cachedData = {
        counters: parsed.counters || { panelLoadFails: 0, closureActionFails: 0 },
        gauges: parsed.gauges || { redOvernightCount: 0, pendingClosureCrossMonth: 0 },
        events: Array.isArray(parsed.events) ? parsed.events : [],
        lastUpdated: parsed.lastUpdated || new Date().toISOString(),
      };
      return cachedData;
    }
  } catch (e) {
    console.error('[telemetry] 读取遥测数据失败，使用默认值：', e.message);
  }
  cachedData = {
    counters: { panelLoadFails: 0, closureActionFails: 0 },
    gauges: { redOvernightCount: 0, pendingClosureCrossMonth: 0 },
    events: [],
    lastUpdated: new Date().toISOString(),
  };
  return cachedData;
}

function saveTelemetryStore(store) {
  const targetDir = path.dirname(currentTelemetryFile);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(currentTelemetryFile, JSON.stringify(store, null, 2), 'utf-8');
}

function resetTelemetryStoreForTest() {
  // 安全红线拦截：严禁在生产默认文件路径上调用测试清理！
  if (currentTelemetryFile === DEFAULT_TELEMETRY_FILE) {
    throw new Error('[安全拦截] 严禁在生产数据文件上执行 resetTelemetryStoreForTest，测试必须注入隔离临时文件路径！');
  }
  cachedData = {
    counters: { panelLoadFails: 0, closureActionFails: 0 },
    gauges: { redOvernightCount: 0, pendingClosureCrossMonth: 0 },
    events: [],
    lastUpdated: new Date().toISOString(),
  };
  try {
    if (fs.existsSync(currentTelemetryFile)) {
      fs.unlinkSync(currentTelemetryFile);
    }
  } catch {
    // 忽略
  }
}

const router = express.Router();

// 1. 上报遥测事件
router.post('/api/telemetry/event', (req, res) => {
  const { metric, kind, value = 1, entry, detail, timestamp, version } = req.body || {};

  // 1.1 校验 metric 是否在白名单中
  if (!metric || !Object.prototype.hasOwnProperty.call(VALID_METRICS, metric)) {
    return res.status(400).json({
      error: `metric 无效或未在白名单中。支持的指标：${Object.keys(VALID_METRICS).join(', ')}`,
    });
  }

  // 1.2 校验 kind 是否与白名单定义的指标类型一致
  const expectedKind = VALID_METRICS[metric];
  if (kind && kind !== expectedKind) {
    return res.status(400).json({
      error: `指标 ${metric} 期望类型为 ${expectedKind}，收到不兼容类型: ${kind}`,
    });
  }

  // 1.3 校验数值合法性：必须为有限正数/非负数
  const numValue = Number(value);
  if (!Number.isFinite(numValue) || numValue < 0) {
    return res.status(400).json({
      error: `value 必须为有限非负数值，收到: ${value}`,
    });
  }

  const currentStore = loadTelemetryStore();
  const eventTime = timestamp || new Date().toISOString();

  // 创建事务镜像副本：写盘成功后方原子替换内存缓存，防止持久化失败污染缓存状态
  const nextStore = {
    counters: { ...currentStore.counters },
    gauges: { ...currentStore.gauges },
    events: [...currentStore.events],
    lastUpdated: currentStore.lastUpdated,
  };

  if (expectedKind === 'gauge') {
    nextStore.gauges[metric] = numValue;
  } else {
    nextStore.counters[metric] = (nextStore.counters[metric] || 0) + numValue;
  }

  // 写入事件环形缓冲区（最多 200 条）
  const event = {
    timestamp: eventTime,
    metric,
    kind: expectedKind,
    value: numValue,
    entry: entry || 'general',
    detail: detail || '',
    version: version || '4.1',
  };

  nextStore.events.push(event);
  if (nextStore.events.length > MAX_EVENTS) {
    nextStore.events.splice(0, nextStore.events.length - MAX_EVENTS);
  }
  nextStore.lastUpdated = eventTime;

  try {
    saveTelemetryStore(nextStore);
    // 仅在写盘成功后替换缓存
    cachedData = nextStore;
  } catch (err) {
    console.error('[telemetry] 写入遥测持久化失败：', err.message);
    return res.status(500).json({ error: '遥测持久化失败', detail: err.message });
  }

  res.json({ ok: true, metric, kind: expectedKind, recordedValue: numValue });
});

// 2. 查询遥测统计与最近事件
router.get('/api/telemetry', (_req, res) => {
  const store = loadTelemetryStore();
  res.json({
    ok: true,
    counters: store.counters,
    gauges: store.gauges,
    lastUpdated: store.lastUpdated,
    eventCount: store.events.length,
    recentEvents: store.events.slice(-50),
  });
});

module.exports = {
  telemetryRouter: router,
  VALID_METRICS,
  loadTelemetryStore,
  saveTelemetryStore,
  resetTelemetryStoreForTest,
  setTelemetryFilePath,
  getTelemetryFilePath,
};
