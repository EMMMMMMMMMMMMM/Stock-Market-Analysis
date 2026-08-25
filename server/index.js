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

app.listen(PORT, () => {
  console.log(`[StockRadar] 本地数据服务已启动：http://localhost:${PORT}`);
  console.log(`[StockRadar] 数据文件：${DATA_FILE}（写操作自动同步落盘）`);
});
