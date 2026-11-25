/**
 * StockRadar 本地数据服务（Express）
 * 账户/交易数据存 JSON 文件（data/account.json），每次写操作动态落盘同步
 * P3-1 起新增：自选股 watchlist / 预警 alerts / 引擎状态 engine / 盘后日报 reports，
 * 并引导常驻引擎 engine.mjs（动态 import 前端 indicators.ts，Node ≥23.6 原生 TS 剥离）
 */
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3210;
const TEST_INSTANCE_TOKEN = process.env.TEST_INSTANCE_TOKEN || null;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'account.json');
const WB_FILE = path.join(DATA_DIR, 'workbench.json');
const WATCH_FILE = path.join(DATA_DIR, 'watchlist.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const ENGINE_FILE = path.join(DATA_DIR, 'engine.json');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');

/**
 * 启动时加载 server/.env（存在则解析 KEY=VALUE 注入 process.env，不引入 dotenv 依赖）
 * 运行参数从本地配置加载；DeepSeek密钥由独立模块从系统钥匙串读取
 */
(function loadEnv() {
  const envFile = path.join(__dirname, '.env');
  try {
    if (!fs.existsSync(envFile)) return;
    for (const line of fs.readFileSync(envFile, 'utf-8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const val = m[2].replace(/^["']|["']$/g, '');
      if (!(m[1] in process.env)) process.env[m[1]] = val;
    }
  } catch (err) {
    console.error('[server] .env 读取失败（忽略）：', err.message);
  }
})();

/** 空数据结构 */
const EMPTY = { accounts: [], trades: [] };

/** 读取数据文件（不存在则初始化） */
function load() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(EMPTY, null, 2), 'utf-8');
      return { ...EMPTY };
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      trades: Array.isArray(parsed.trades) ? parsed.trades : [],
    };
  } catch (err) {
    console.error('[server] 数据文件读取失败，使用空数据重建：', err.message);
    return { ...EMPTY };
  }
}

/** 写操作后动态同步落盘 */
function save(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf-8');
}

const app = express();
const { createSettingsRouter, rejectIsolatedModelSettings } = require('./llm/settingsRouter');
const { isIsolatedBackendMode } = require('./llm/isolation');
const { createLlmRouter } = require('./llm/router');
const { hideSensitiveErrors } = require('./llm/errors');
const isolatedLlm = isIsolatedBackendMode();
app.use(rejectIsolatedModelSettings);
app.use(cors());
if (isolatedLlm) {
  app.use(createLlmRouter());
  app.use(hideSensitiveErrors);
}
app.use(express.json());
const { createEtfHoldingsRouter } = require('./etfHoldingsRouter');
const { createAnnouncementsRouter } = require('./companyAnnouncementsRouter');
app.use('/api', createAnnouncementsRouter());
const { createDetailMarketRouter } = require('./detailMarketRouter');
app.use(createDetailMarketRouter());
app.use(createEtfHoldingsRouter());
const marketPanelsRouter = require('./marketPanelsRouter');
app.use(marketPanelsRouter);
const { createMinutesStreamRouter } = require('./minutesStreamRouter');
let minuteFetchers;
app.use(createMinutesStreamRouter({
  fetchMinute: (...args) => (minuteFetchers ||= import('./remoteMinutes.mjs')).then((m) => m.fetchMinute(...args)),
  fetchMinuteKLine: (...args) => (minuteFetchers ||= import('./remoteMinutes.mjs')).then((m) => m.fetchMinuteKLine(...args)),
  klt5ToDayItems: (...args) => (minuteFetchers ||= import('./remoteMinutes.mjs')).then((m) => m.klt5ToDayItems(...args)),
}));
const quantRouter = require('./quant/router');
app.use(quantRouter);
const shortTermRouter = require('./shortTerm/router');
app.use(shortTermRouter);
const { startShortTermScheduler, stopShortTermScheduler } = require('./shortTerm/scheduler');
const { telemetryRouter } = require('./telemetryRouter');
app.use(telemetryRouter);
const { createNeonRouter } = require('./db/neonRouter');
app.use(createNeonRouter());

if (TEST_INSTANCE_TOKEN) {
  app.use((_req, res, next) => {
    res.setHeader('x-test-instance-token', TEST_INSTANCE_TOKEN);
    next();
  });
}

// 全量读取
app.get('/api/account', (_req, res) => {
  res.json(load());
});

// 新增账户
app.post('/api/account/accounts', (req, res) => {
  const db = load();
  const { id, name, total = 0, available = 0, frozen = 0 } = req.body || {};
  if (!id || !name) return res.status(400).json({ error: 'id 与 name 必填' });
  if (db.accounts.some((a) => a.id === id)) return res.status(409).json({ error: '账户已存在' });
  db.accounts.push({ id, name, total, available, frozen });
  save(db);
  res.status(201).json(db.accounts);
});

// 删除账户（同时删除该账户下的交易记录）
app.delete('/api/account/accounts/:id', (req, res) => {
  const db = load();
  db.accounts = db.accounts.filter((a) => a.id !== req.params.id);
  db.trades = db.trades.filter((t) => t.accountId !== req.params.id);
  save(db);
  res.json(db.accounts);
});

// 新增交易
app.post('/api/account/trades', (req, res) => {
  const db = load();
  const t = req.body || {};
  if (!t.id || !t.code || !t.direction) return res.status(400).json({ error: 'id/code/direction 必填' });
  db.trades.unshift(t);
  save(db);
  res.status(201).json(db.trades);
});

// 删除交易
app.delete('/api/account/trades/:id', (req, res) => {
  const db = load();
  db.trades = db.trades.filter((t) => t.id !== req.params.id);
  save(db);
  res.json(db.trades);
});

// 个股新闻代理（东财 np-listapi，浏览器直连在部分网络下被拦，经本地服务转发）
// 5/6/9 开头为沪市前缀 1.，其余（深市/北交所）为 0.
app.get('/api/news/:code', async (req, res) => {
  const code = req.params.code;
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'code 格式错误' });
  const m = /^[569]/.test(code) ? '1.' : '0.';
  const url = `https://np-listapi.eastmoney.com/comm/web/getListInfo?client=web&biz=web_news_list&mTypeAndCode=${m}${code}&pageSize=20&pageNumber=1&type=0`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
    });
    if (!r.ok) return res.status(502).json({ error: `上游 HTTP ${r.status}` });
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: `新闻接口不可达：${err.message}` });
  } finally {
    clearTimeout(timer);
  }
});

// ================= 交易工作台（P1-4）=================
// 数据存 data/workbench.json：今日计划 plans / 交易日记 diaries / 个股笔记 notes

/** 工作台空数据结构 */
const WB_EMPTY = { plans: [], diaries: [], notes: [] };

/** 读取工作台数据文件（不存在则初始化） */
function loadWb() {
  try {
    if (!fs.existsSync(WB_FILE)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(WB_FILE, JSON.stringify(WB_EMPTY, null, 2), 'utf-8');
      return { plans: [], diaries: [], notes: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(WB_FILE, 'utf-8'));
    return {
      plans: Array.isArray(parsed.plans) ? parsed.plans : [],
      diaries: Array.isArray(parsed.diaries) ? parsed.diaries : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
    };
  } catch (err) {
    console.error('[server] 工作台数据文件读取失败，使用空数据重建：', err.message);
    return { plans: [], diaries: [], notes: [] };
  }
}

/** 工作台写操作后动态同步落盘 */
function saveWb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(WB_FILE, JSON.stringify(db, null, 2), 'utf-8');
}

// 工作台全量读取
app.get('/api/workbench', (_req, res) => {
  res.json(loadWb());
});

// 新增今日计划项（text 必填）
app.post('/api/workbench/plans', (req, res) => {
  const db = loadWb();
  const p = req.body || {};
  if (!p.id || !p.text) return res.status(400).json({ error: 'id 与 text 必填' });
  db.plans.unshift(p);
  saveWb(db);
  res.status(201).json(db.plans);
});

// 更新计划项（文本/完成状态等部分字段合并）
app.put('/api/workbench/plans/:id', (req, res) => {
  const db = loadWb();
  const idx = db.plans.findIndex((p) => p.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: '计划项不存在' });
  db.plans[idx] = { ...db.plans[idx], ...(req.body || {}) };
  saveWb(db);
  res.json(db.plans);
});

// 删除计划项
app.delete('/api/workbench/plans/:id', (req, res) => {
  const db = loadWb();
  db.plans = db.plans.filter((p) => p.id !== req.params.id);
  saveWb(db);
  res.json(db.plans);
});

// 新增/覆盖交易日记（同日期同来源 upsert：手写与引擎自动日报并存，重复提交覆盖同来源那条）
app.post('/api/workbench/diaries', (req, res) => {
  const db = loadWb();
  const d = req.body || {};
  if (!d.id || !d.date) return res.status(400).json({ error: 'id 与 date 必填' });
  const src = d.source === 'auto' ? 'auto' : 'manual';
  const idx = db.diaries.findIndex((x) => x.date === d.date && (x.source ?? 'manual') === src);
  if (idx >= 0) {
    db.diaries[idx] = { ...d, source: src, id: db.diaries[idx].id };
  } else {
    db.diaries.unshift({ ...d, source: src });
  }
  db.diaries.sort((a, b) => (a.date < b.date ? 1 : -1));
  saveWb(db);
  res.status(201).json(db.diaries);
});

// 删除日记
app.delete('/api/workbench/diaries/:id', (req, res) => {
  const db = loadWb();
  db.diaries = db.diaries.filter((d) => d.id !== req.params.id);
  saveWb(db);
  res.json(db.diaries);
});

// 新增/覆盖个股笔记（按代码 upsert）
app.put('/api/workbench/notes/:code', (req, res) => {
  const db = loadWb();
  const n = req.body || {};
  if (n.code !== req.params.code) return res.status(400).json({ error: 'code 与路径不一致' });
  const idx = db.notes.findIndex((x) => x.code === req.params.code);
  if (idx >= 0) {
    db.notes[idx] = n;
  } else {
    db.notes.unshift(n);
  }
  saveWb(db);
  res.json(db.notes);
});

// 删除个股笔记
app.delete('/api/workbench/notes/:code', (req, res) => {
  const db = loadWb();
  db.notes = db.notes.filter((n) => n.code !== req.params.code);
  saveWb(db);
  res.json(db.notes);
});

// ================= 自选股 / 预警 / 引擎 / 日报存储（P3-1：服务端 source of truth） =================

/** 通用 JSON 文件读取：不存在或结构异常时用 defaultVal 重建 */
function loadJson(file, defaultVal, revive) {
  try {
    if (!fs.existsSync(file)) return JSON.parse(JSON.stringify(defaultVal));
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return revive(parsed);
  } catch (err) {
    console.error(`[server] ${path.basename(file)} 读取失败，使用空数据重建：`, err.message);
    return JSON.parse(JSON.stringify(defaultVal));
  }
}

/** 通用 JSON 文件写入（目录不存在则创建） */
function saveJson(file, db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(db, null, 2), 'utf8');
}

/** 自选股（stocks 与前端 StockInfo 一致，仅按 code 校验；groups 为自定义分组名列表，旧文件无此键时缺省返回，前端据此迁移） */
function loadWatchlist() {
  return loadJson(WATCH_FILE, { stocks: [] }, (p) => ({
    stocks: Array.isArray(p.stocks)
      ? p.stocks.filter((s) => s && typeof s.code === 'string' && /^\d{6}$/.test(s.code))
      : [],
    groups: Array.isArray(p.groups) ? p.groups : undefined,
  }));
}

function saveWatchlist(db) { saveJson(WATCH_FILE, db); }

/** 预警（rules 规则 + events 触发记录 + pushedKeys 当日已推事件 key；事件上限 500 条与前端一致） */
function loadAlerts() {
  return loadJson(ALERTS_FILE, { rules: [], events: [], pushedKeys: { date: '', keys: [] } }, (p) => ({
    rules: Array.isArray(p.rules) ? p.rules.filter((r) => r && r.id && r.code && r.condition) : [],
    events: Array.isArray(p.events) ? p.events.filter((e) => e && e.id) : [],
    pushedKeys: p.pushedKeys && Array.isArray(p.pushedKeys.keys)
      ? { date: String(p.pushedKeys.date ?? ''), keys: p.pushedKeys.keys.filter((k) => typeof k === 'string') }
      : { date: '', keys: [] },
  }));
}

function saveAlerts(db) { saveJson(ALERTS_FILE, db); }

/** 引擎持久化状态（closeScanDate/lastReportDate/lastMinutesDate/lastMinutesAuditDate/lastSellProtoDate 防重启重扫，lastGrades 分级变动检测基准，sigKeys 信号终身去重，stopWatch 止损盯守棘轮状态） */
function loadEngineState() {
  return loadJson(ENGINE_FILE, { closeScanDate: '', lastReportDate: '', lastMinutesDate: '', lastMinutesAuditDate: '', lastGrades: {}, sigKeys: [] }, (p) => ({
    closeScanDate: String(p.closeScanDate ?? ''),
    lastReportDate: String(p.lastReportDate ?? ''),
    lastMinutesDate: String(p.lastMinutesDate ?? ''),
    lastMinutesAuditDate: String(p.lastMinutesAuditDate ?? ''),
    lastSellProtoDate: String(p.lastSellProtoDate ?? ''),
    lastGrades: p.lastGrades && typeof p.lastGrades === 'object' ? p.lastGrades : {},
    sigKeys: Array.isArray(p.sigKeys) ? p.sigKeys.filter((k) => typeof k === 'string') : [],
    stopWatch: p.stopWatch && typeof p.stopWatch === 'object'
      ? Object.fromEntries(Object.entries(p.stopWatch).filter(([, v]) =>
          v && typeof v.entryDate === 'string' && typeof v.lastStop === 'number'))
      : {},
    // 收益兑现总控阶段 4 灰度：月初自动日报摘要开关与棘轮防重
    monthlySummaryEnabled: p.monthlySummaryEnabled === true,
    lastExecSummaryMonth: typeof p.lastExecSummaryMonth === 'string' ? p.lastExecSummaryMonth : null,
  }));
}

function saveEngineState(db) { saveJson(ENGINE_FILE, db); }

/** 盘后日报存档（按日期 upsert，保留最近 90 期） */
function loadReports() {
  return loadJson(REPORTS_FILE, [], (p) => (Array.isArray(p) ? p.filter((r) => r && r.date) : []));
}

function saveReports(db) { saveJson(REPORTS_FILE, db); }

/* ================= 常驻盯盘引擎（P3-1c）与统一事件入口 ================= */

/** YYYY-MM-DD（本地时区） */
function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** YYYY-MM-DD HH:mm（本地时区） */
function timeStr(d = new Date()) {
  return `${dateStr(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 预警事件统一入口（前端 AlertEngine 与服务端引擎共用）：
 * - 带 key 的事件按「当日 key」去重（双引擎同 key 只创建一次，且创建成功即顺带推送）
 * - 不带 key 的事件仅入库不推送（模拟触发等纯记录场景）
 * 返回 { created, events }；入参不合法返回 { error }
 */
async function emitEvent(body) {
  const { key, event } = body || {};
  if (!event || typeof event.id !== 'string' || typeof event.code !== 'string' || typeof event.message !== 'string') {
    return { error: 'event.id/code/message 必填' };
  }
  const db = loadAlerts();
  const today = dateStr();
  if (db.pushedKeys.date !== today) db.pushedKeys = { date: today, keys: [] };
  if (key && db.pushedKeys.keys.includes(key)) return { created: false, events: db.events };
  if (db.events.some((e) => e.id === event.id)) return { created: false, events: db.events };
  const ev = { level: 'info', read: false, time: timeStr(), name: event.code, ...event };
  db.events.unshift(ev);
  db.events = db.events.slice(0, 500);
  if (key) db.pushedKeys.keys.push(key);
  saveAlerts(db);
  if (key) await sendPushText(`预警触发 · ${ev.name}`, `${ev.time} ${ev.message}`);
  return { created: true, events: db.events };
}

/** 按已保存配置推送一条文本（未开启返回提示文案，不抛错） */
async function sendPushText(title, desp) {
  const cfg = loadPush();
  if (!cfg.enabled) return '推送未开启';
  return sendPush(cfg, title, desp);
}

/**
 * 引擎加载（Node ≥23.6 原生 TS 剥离）：动态 import engine.mjs 并注入同进程存储/推送能力；
 * 加载失败仅标记引擎不可用（/api/engine/status 可查），主服务照常运行
 */
const engineReady = (async () => {
  if (process.env.DISABLE_ENGINE === 'true') {
    return null;
  }
  try {
    const { createEngine } = await import('./engine.mjs');
    const engine = createEngine({
      loadWatchlist, loadAlerts, emitEvent, sendPushText,
      loadEngineState, saveEngineState, loadReports, saveReports,
      loadAccount: load, loadWb, saveWb,
    });
    engine.start();
    return engine;
  } catch (err) {
    console.error('[server] 常驻引擎加载失败（主服务不受影响，预警/账户接口仍可用）：', err.message);
    return null;
  }
})();

// 自选股全量读取
app.get('/api/watchlist', (_req, res) => {
  res.json(loadWatchlist());
});

// 自选股全量替换（前端增删后整体上传；数据量小，整存整取最稳；groups 缺失时保留现有，防丢分组）
app.put('/api/watchlist', (req, res) => {
  const stocks = Array.isArray(req.body?.stocks)
    ? req.body.stocks.filter((s) => s && typeof s.code === 'string' && /^\d{6}$/.test(s.code))
    : null;
  if (!stocks) return res.status(400).json({ error: 'body.stocks 须为数组' });
  const groups = Array.isArray(req.body?.groups)
    ? [...new Set(req.body.groups
        .filter((g) => typeof g === 'string' && g.trim())
        .map((g) => g.trim()))].slice(0, 10)
    : loadWatchlist().groups;
  const db = { stocks, groups };
  saveWatchlist(db);
  res.json(db);
});

// 预警全量读取（rules + events；events 含服务端引擎触发的事件）
app.get('/api/alerts', (_req, res) => {
  res.json(loadAlerts());
});

// 预警规则全量替换（规则仅前端写入，引擎只读）
app.put('/api/alerts/rules', (req, res) => {
  const rules = Array.isArray(req.body?.rules)
    ? req.body.rules.filter((r) => r && r.id && r.code && r.condition)
    : null;
  if (!rules) return res.status(400).json({ error: 'body.rules 须为数组' });
  const db = loadAlerts();
  db.rules = rules;
  saveAlerts(db);
  res.json(db);
});

// 预警事件新增（前端/引擎统一入口）：key 当日去重 + 创建成功且推送开启时顺带推送
app.post('/api/alerts/events', async (req, res) => {
  const r = await emitEvent(req.body || {});
  if (r.error) return res.status(400).json(r);
  res.status(r.created ? 201 : 200).json(r);
});

// 预警事件批量合并（localStorage 迁移用：按 id 去重，规则仅在服务端为空时接收）
app.post('/api/alerts/migrate', (req, res) => {
  const db = loadAlerts();
  const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
  const events = Array.isArray(req.body?.events) ? req.body.events : [];
  if (db.rules.length === 0 && rules.length > 0) db.rules = rules.filter((r) => r && r.id && r.code && r.condition);
  const known = new Set(db.events.map((e) => e.id));
  for (const e of events) {
    if (e && e.id && !known.has(e.id)) { db.events.unshift(e); known.add(e.id); }
  }
  db.events.sort((a, b) => String(b.time ?? '').localeCompare(String(a.time ?? '')));
  db.events = db.events.slice(0, 500);
  saveAlerts(db);
  res.json(db);
});

// 预警事件标记已读（ids 精确标记或 all 全部已读）
app.put('/api/alerts/events/read', (req, res) => {
  const db = loadAlerts();
  const { ids, all } = req.body || {};
  if (all) {
    db.events = db.events.map((e) => ({ ...e, read: true }));
  } else if (Array.isArray(ids)) {
    const set = new Set(ids);
    db.events = db.events.map((e) => (set.has(e.id) ? { ...e, read: true } : e));
  } else {
    return res.status(400).json({ error: 'ids 数组或 all=true 必填其一' });
  }
  saveAlerts(db);
  res.json(db);
});

// 盘后日报列表（新→旧）
app.get('/api/reports', (_req, res) => {
  res.json(loadReports());
});

// 引擎运行状态（引擎未加载时 available=false）
app.get('/api/engine/status', async (_req, res) => {
  const m = await engineReady;
  const es = loadEngineState();
  const status = m ? m.getStatus() : {
    available: false,
    reason: process.env.DISABLE_ENGINE === 'true' ? '引擎已按环境配置显式禁用' : '引擎模块未加载（需 Node ≥23.6 原生 TS 剥离）',
    persisted: {
      closeScanDate: es.closeScanDate || null,
      lastMinutesDate: es.lastMinutesDate || null,
      lastMinutesAuditDate: es.lastMinutesAuditDate || null,
      lastMinutesAuditOk: typeof es.lastMinutesAuditOk === 'boolean' ? es.lastMinutesAuditOk : null,
      lastSellProtoDate: es.lastSellProtoDate || null,
    },
  };
  if (TEST_INSTANCE_TOKEN) {
    status.testInstanceToken = TEST_INSTANCE_TOKEN;
  }
  res.json(status);
});

// 手动触发引擎扫描（测试用：intraday 盘中扫描 / close 收盘扫描 / report 盘后日报）
app.post('/api/engine/scan', async (req, res) => {
  const m = await engineReady;
  if (!m) return res.status(503).json({ error: '服务端引擎未加载（需 Node ≥23.6）' });
  const type = req.body?.type ?? 'intraday';
  try {
    const summary = await m.manualScan(type);
    res.json({ ok: true, type, summary });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 轮动状态（银行×科技 20 日动量差，引擎每日 15:12 落盘；未生成时 available=false）
app.get('/api/rotation', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'rotation.json'), 'utf8')));
  } catch {
    res.json({ available: false });
  }
});

// 卖出协议状态（近期 S 信号的协议判定快照，引擎每日 15:12 落盘；未生成时 available=false）
app.get('/api/sell-protocol', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'sell_protocol.json'), 'utf8')));
  } catch {
    res.json({ available: false });
  }
});

// 轮动分类缓存（自选+持仓全集的侧别判定快照，引擎每日 15:12 落盘；未生成时 available=false）
app.get('/api/side-map', (_req, res) => {
  try {
    res.json(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'side_map_cache.json'), 'utf8')));
  } catch {
    res.json({ available: false });
  }
});

// 东财数据中心通用代理（datacenter-web 部分网络下浏览器直连失败时的降级链路）
// 前端组好 reportName/columns/filter 等完整参数，本接口仅原样转发并补东财自家 Referer
app.get('/api/dcenter', async (req, res) => {
  const qs = new URLSearchParams(req.query).toString();
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?${qs}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' },
    });
    if (!r.ok) return res.status(502).json({ error: `上游 HTTP ${r.status}` });
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: `数据中心接口不可达：${err.message}` });
  } finally {
    clearTimeout(timer);
  }
});

// 7×24 财经快讯代理（东财 np-weblist，响应无 CORS 头，浏览器直连被拦，经本地服务转发）
app.get('/api/fastnews', async (_req, res) => {
  const url = `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=30&req_trace=${Date.now()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://kuaixun.eastmoney.com/' },
    });
    if (!r.ok) return res.status(502).json({ error: `上游 HTTP ${r.status}` });
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: `快讯接口不可达：${err.message}` });
  } finally {
    clearTimeout(timer);
  }
});

// 金十 7×24 快讯代理（jin10.com/flash_newest.js 为 JSONP 文本；其 CDN 响应含重复 Access-Control-Allow-Origin
// 头，浏览器会按 CORS 规范直接拒绝，node 侧转发无此问题）
app.get('/api/jin10', async (_req, res) => {
  const url = `https://www.jin10.com/flash_newest.js?t=${Date.now()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.jin10.com/' },
    });
    if (!r.ok) return res.status(502).type('text/plain').send(`上游 HTTP ${r.status}`);
    res.type('text/plain').send(await r.text());
  } catch (err) {
    res.status(502).type('text/plain').send(`金十接口不可达：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
});

// 两融余额代理（东财数据中心 datacenter-web，响应无 CORS 头，经本地服务转发；取最新一条）
app.get('/api/rzrq', async (_req, res) => {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ&columns=ALL&sortColumns=dim_date&sortTypes=-1&pageSize=1&pageNumber=1&source=WEB&client=WEB';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/' },
    });
    if (!r.ok) return res.status(502).json({ error: `上游 HTTP ${r.status}` });
    res.json(await r.json());
  } catch (err) {
    res.status(502).json({ error: `两融接口不可达：${err.message}` });
  } finally {
    clearTimeout(timer);
  }
});

// 大模型凭据、能力校验与流式代理独立维护。
if (!isolatedLlm) {
  app.use(createLlmRouter());
  app.use(createSettingsRouter());
}
app.use(hideSensitiveErrors);

// ==================== 预警推送（Server酱微信 / SMTP 邮件，配置存 data/push.json） ====================
const PUSH_FILE = path.join(DATA_DIR, 'push.json');
const PUSH_EMPTY = {
  enabled: false,
  channel: 'serverchan',                                  // 'serverchan' | 'smtp'
  serverchan: { key: '' },                                // Server酱 SendKey（微信推送）
  smtp: { host: '', port: 465, user: '', pass: '', from: '', to: '' }, // 邮件推送
};

// nodemailer 惰性加载：未安装时服务仍可启动，仅 SMTP 渠道不可用
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { /* 未执行 npm install 时忽略 */ }

/** 读取推送配置（字段缺省回退，结构异常时重建） */
function loadPush() {
  const base = JSON.parse(JSON.stringify(PUSH_EMPTY));
  try {
    if (!fs.existsSync(PUSH_FILE)) return base;
    const p = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf-8'));
    return {
      enabled: !!p.enabled,
      channel: p.channel === 'smtp' ? 'smtp' : 'serverchan',
      serverchan: { key: String(p.serverchan?.key ?? '') },
      smtp: { ...base.smtp, ...(p.smtp ?? {}) },
    };
  } catch (err) {
    console.error('[server] push.json 读取失败，使用空配置：', err.message);
    return base;
  }
}

function savePush(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(PUSH_FILE, JSON.stringify(cfg, null, 2), 'utf-8');
}

/** 按渠道发送一条推送；成功返回 null，失败返回错误文本（不抛异常，防止异步路由未捕获导致进程退出） */
async function sendPush(cfg, title, desp) {
  try {
    if (cfg.channel === 'smtp') {
      if (!nodemailer) return 'nodemailer 未安装（cd server && npm install）';
      const s = cfg.smtp;
      if (!s.host || !s.user || !s.pass || !s.to) return 'SMTP 配置不完整（host / 账号 / 密码 / 收件人）';
      const transporter = nodemailer.createTransport({
        host: s.host,
        port: Number(s.port) || 465,
        secure: (Number(s.port) || 465) === 465,
        auth: { user: s.user, pass: s.pass },
      });
      await transporter.sendMail({ from: s.from || s.user, to: s.to, subject: title, text: desp || title });
      return null;
    }
    const key = cfg.serverchan?.key ?? '';
    if (!key) return 'Server酱 SendKey 未填写';
    const r = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp: desp || title }).toString(),
    });
    const j = await r.json().catch(() => null);
    if (!j || j.code !== 0) return `Server酱返回异常：${JSON.stringify(j).slice(0, 200)}`;
    return null;
  } catch (err) {
    return `发送失败：${err.message}`;
  }
}

// 读取推送配置
app.get('/api/push/config', (_req, res) => {
  res.json(loadPush());
});

// 保存推送配置
app.put('/api/push/config', (req, res) => {
  const cfg = loadPush();
  const b = req.body || {};
  if (typeof b.enabled === 'boolean') cfg.enabled = b.enabled;
  if (b.channel === 'serverchan' || b.channel === 'smtp') cfg.channel = b.channel;
  if (b.serverchan && typeof b.serverchan.key === 'string') cfg.serverchan.key = b.serverchan.key.trim();
  if (b.smtp) {
    for (const k of ['host', 'user', 'pass', 'from', 'to']) {
      if (typeof b.smtp[k] === 'string') cfg.smtp[k] = b.smtp[k].trim();
    }
    if (Number.isFinite(+b.smtp.port)) cfg.smtp.port = +b.smtp.port;
  }
  savePush(cfg);
  res.json(cfg);
});

// 用已保存配置发送测试推送
app.post('/api/push/test', async (_req, res) => {
  const cfg = loadPush();
  if (!cfg.enabled) return res.status(400).json({ error: '推送未开启' });
  const err = await sendPush(cfg, 'StockRadar 测试推送', '推送链路配置成功，预警触发时会推送到该渠道。');
  if (err) return res.status(502).json({ error: err });
  res.json({ ok: true });
});

// 预警触发推送（前端预警引擎调用；未开启或服务不可达由调用方静默处理）
app.post('/api/push', async (req, res) => {
  const cfg = loadPush();
  if (!cfg.enabled) return res.status(403).json({ error: '推送未开启' });
  const { title, desp } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title 必填' });
  const err = await sendPush(cfg, String(title), String(desp ?? ''));
  if (err) return res.status(502).json({ error: err });
  res.json({ ok: true });
});

const onListening = () => {
  console.log(`[StockRadar] 本地数据服务已启动：http://localhost:${PORT}`);
  console.log(`[StockRadar] 数据文件：${DATA_FILE}（写操作自动同步落盘）`);
  try {
    const { startSnapshotScheduler } = require('./snapshotScheduler');
    startSnapshotScheduler();
  } catch (err) {
    console.error('[StockRadar] 快照调度器启动失败:', err.message);
  }
  try {
    // 依用户明确指令开启 P5 前向影子采集跟踪（liveTradingAuthorized 仍保持 false）
    startShortTermScheduler({ collectionEnabled: true });
  } catch (err) {
    console.error('[StockRadar] 短线调度器启动失败:', err.message);
  }
};

process.on('SIGTERM', () => {
  try { stopShortTermScheduler(); } catch (_) {}
});
process.on('SIGINT', () => {
  try { stopShortTermScheduler(); } catch (_) {}
});
if (isolatedLlm) app.listen(PORT, '127.0.0.1', onListening);
else app.listen(PORT, onListening);
