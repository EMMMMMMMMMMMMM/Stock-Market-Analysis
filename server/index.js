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
  db.trades = db.trades.filter((x) => x.id !== req.params.id);
  save(db);
  res.json(db.trades);
});

app.listen(PORT, () => {
  console.log(`[StockRadar] 本地数据服务已启动：http://localhost:${PORT}`);
  console.log(`[StockRadar] 数据文件：${DATA_FILE}（写操作自动同步落盘）`);
});
