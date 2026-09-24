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

/** 日期参数校验中间件：严格 YYYY-MM-DD，防路径穿越 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validateDateParam(req, res, next) {
  const { date } = req.params;
  if (date && !DATE_RE.test(date)) {
    return res.status(400).json({ error: `日期格式非法: ${date}，需 YYYY-MM-DD` });
  }
  next();
}
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'market_snapshots');
const VALIDATION_DIR = path.join(DATA_DIR, 'validation');

// 确保数据子目录存在
[SNAPSHOTS_DIR, VALIDATION_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// 历史盘中快照读取
router.get('/api/market/snapshots/:date', validateDateParam, (req, res) => {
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
router.post('/api/market/snapshots/:date', validateDateParam, (req, res) => {
  const { date } = req.params;
  const filePath = path.join(SNAPSHOTS_DIR, `${date}.json`);
  try {
    fs.writeFileSync(filePath, JSON.stringify(req.body || {}, null, 2), 'utf-8');
    res.json({ ok: true, date });
  } catch (err) {
    res.status(500).json({ error: `快照写入失败: ${err.message}` });
  }
});

// 历史盘中快照已有日期列表
router.get('/api/market/snapshots/dates', (_req, res) => {
  try {
    const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json'));
    const dates = files.map((f) => f.replace('.json', '')).sort().reverse();
    res.json({ ok: true, dates });
  } catch (err) {
    res.status(500).json({ error: `读取快照列表失败: ${err.message}` });
  }
});

// 手动触发即时快照抓取与落盘（便于测试与盘中补点）
router.post('/api/market/snapshots/trigger', async (req, res) => {
  try {
    const { captureAndSaveSnapshot } = require('./snapshotScheduler');
    const pointTime = req.body?.time || null;
    const force = req.body?.force === true;
    const result = await captureAndSaveSnapshot(pointTime, force);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: `触发快照失败: ${err.message}` });
  }
});

// 读取历史同时间点成交量能基准表
router.get('/api/market/turnover-baseline', (_req, res) => {
  const BASELINE_FILE = path.join(DATA_DIR, 'market_turnover_baseline.json');
  if (!fs.existsSync(BASELINE_FILE)) {
    try {
      const { generateTurnoverBaseline } = require('./generateTurnoverBaseline');
      const data = generateTurnoverBaseline();
      return res.json(data);
    } catch (err) {
      return res.status(404).json({ error: `基准文件未生成: ${err.message}` });
    }
  }
  try {
    const data = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: `基准文件解析失败: ${err.message}` });
  }
});

// 次日验证已有日期列表
router.get('/api/research/validation/dates', (_req, res) => {
  try {
    const files = fs.readdirSync(VALIDATION_DIR).filter((f) => f.endsWith('.json'));
    const dates = files.map((f) => f.replace('.json', '')).sort().reverse();
    res.json({ ok: true, dates });
  } catch (err) {
    res.status(500).json({ error: `读取验证列表失败: ${err.message}` });
  }
});

// 次日验证读取
router.get('/api/research/validation/:date', validateDateParam, (req, res) => {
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

// 次日验证手动保存/结算
router.post('/api/research/validation/:date', validateDateParam, (req, res) => {
  const { date } = req.params;
  const filePath = path.join(VALIDATION_DIR, `${date}.json`);
  try {
    fs.writeFileSync(filePath, JSON.stringify(req.body || {}, null, 2), 'utf-8');
    res.json({ ok: true, date });
  } catch (err) {
    res.status(500).json({ error: `验证记录写入失败: ${err.message}` });
  }
});

module.exports = router;
