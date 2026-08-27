/**
 * StockRadar 本地数据服务（Express）
 * 账户/交易数据存 JSON 文件（data/account.json），每次写操作动态落盘同步
 */
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const PORT = 3210;
const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'account.json');
const WB_FILE = path.join(DATA_DIR, 'workbench.json');

/**
 * 启动时加载 server/.env（存在则解析 KEY=VALUE 注入 process.env，不引入 dotenv 依赖）
 * LLM 的 DEEPSEEK_API_KEY 等敏感信息只落在此文件（已被 .gitignore 排除），前端与仓库均不出现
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
app.use(cors());
app.use(express.json());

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

// 新增/覆盖交易日记（同日期 upsert：重复提交当日日记则覆盖）
app.post('/api/workbench/diaries', (req, res) => {
  const db = loadWb();
  const d = req.body || {};
  if (!d.id || !d.date) return res.status(400).json({ error: 'id 与 date 必填' });
  const idx = db.diaries.findIndex((x) => x.date === d.date);
  if (idx >= 0) {
    db.diaries[idx] = { ...d, id: db.diaries[idx].id };
  } else {
    db.diaries.unshift(d);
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

// LLM 代理（OpenAI 兼容 /chat/completions，默认 DeepSeek）：key 只存在本地服务侧
// 入参 { messages: [{role, content}], temperature?, timeoutMs? }，成功返回 { content }
app.post('/api/llm', async (req, res) => {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) return res.status(503).json({ error: '未配置 DEEPSEEK_API_KEY（请在 server/.env 填入后重启服务）' });
  const { messages, temperature = 0.3, timeoutMs = 30000 } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0 || !messages.every((m) => m && typeof m.role === 'string' && typeof m.content === 'string')) {
    return res.status(400).json({ error: 'messages 格式错误' });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 60000));
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'deepseek-chat', messages, temperature, stream: false }),
    });
    if (!r.ok) {
      const t = await r.text();
      return res.status(502).json({ error: `DeepSeek HTTP ${r.status}：${t.slice(0, 200)}` });
    }
    const j = await r.json();
    const content = j.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return res.status(502).json({ error: 'DeepSeek 响应结构异常' });
    res.json({ content });
  } catch (err) {
    res.status(502).json({ error: `LLM 接口不可达：${err.message}` });
  } finally {
    clearTimeout(timer);
  }
});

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

app.listen(PORT, () => {
  console.log(`[StockRadar] 本地数据服务已启动：http://localhost:${PORT}`);
  console.log(`[StockRadar] 数据文件：${DATA_FILE}（写操作自动同步落盘）`);
});
