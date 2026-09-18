/**
 * 市场全景、水温与复盘反推路由（Express Router）
 * 包含：
 * - GET /api/market/snapshots/:date 历史盘中快照读取
 * - POST /api/research/trader-profile 反推速查结果持久化与提取
 * - GET /api/research/validation/:date 次日/多日验证读取
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const DATA_DIR = path.join(__dirname, '..', 'data');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'market_snapshots');
const VALIDATION_DIR = path.join(DATA_DIR, 'validation');

// 确保数据子目录存在
[SNAPSHOTS_DIR, VALIDATION_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// 历史盘中快照读取
router.get('/api/market/snapshots/:date', (req, res) => {
  const { date } = req.params;
  const filePath = path.join(SNAPSHOTS_DIR, `${date}.json`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: `未找到 ${date} 的市场快照` });
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: `快照解析失败: ${err.message}` });
  }
});

// 历史快照保存（收盘或定时触发）
router.post('/api/market/snapshots/:date', (req, res) => {
  const { date } = req.params;
  const filePath = path.join(SNAPSHOTS_DIR, `${date}.json`);
  try {
    fs.writeFileSync(filePath, JSON.stringify(req.body || {}, null, 2), 'utf-8');
    res.json({ ok: true, date });
  } catch (err) {
    res.status(500).json({ error: `快照写入失败: ${err.message}` });
  }
});

// 次日验证读取
router.get('/api/research/validation/:date', (req, res) => {
  const { date } = req.params;
  const filePath = path.join(VALIDATION_DIR, `${date}.json`);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: `未找到 ${date} 的验证数据` });
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: `验证文件解析失败: ${err.message}` });
  }
});

module.exports = router;
