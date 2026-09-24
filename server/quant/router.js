/**
 * 轻量量化 + AI 分析闭环 v2.2 - Express 完整路由
 * 覆盖：快照保存读取、Outcome评测、历史相似样本、产业链、新闻与LLM解释
 */

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { insertSnapshot, getSnapshotById, querySnapshots } = require('./db');
const {
  saveOutcome,
  getOutcomeBySnapshotId,
  saveSignalLabel,
  querySimilarStats,
} = require('./outcome');
const { runEvaluationJob } = require('./evaluationJob');
const { resolveStockChain, getChainDetails } = require('./industryChainResolver');
const { fetchRelatedNews } = require('./newsAdapter');
const { explainSnapshot } = require('./llmService');

const BASELINE_FILE = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'market_turnover_baseline.json')
  : path.join(__dirname, '..', '..', 'data', 'market_turnover_baseline.json');

/** 1. 获取盘中成交量能基准表 */
router.get('/api/quant/baseline', (_req, res) => {
  try {
    if (fs.existsSync(BASELINE_FILE)) {
      const content = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8'));
      return res.json({ ok: true, data: content });
    }
    return res.json({ ok: false, error: 'BASELINE_NOT_FOUND', message: '尚未生成盘中基准数据' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 2. 提交并持久化 AnalysisSnapshot (append-only) */
router.post('/api/quant/snapshot', (req, res) => {
  try {
    const snapshot = req.body;
    if (!snapshot || !snapshot.snapshotId || !snapshot.conditionHash) {
      return res.status(400).json({ ok: false, error: 'INVALID_REQUEST', message: 'snapshotId 与 conditionHash 必填' });
    }

    const result = insertSnapshot(snapshot);
    return res.json({ ok: true, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'PERSISTENCE_ERROR', message: err.message });
  }
});

/** 3. 读取特定快照 */
router.get('/api/quant/snapshot/:id', (req, res) => {
  try {
    const snapshot = getSnapshotById(req.params.id);
    if (!snapshot) {
      return res.status(404).json({ ok: false, error: 'SNAPSHOT_NOT_FOUND', message: '快照不存在' });
    }
    return res.json({ ok: true, data: snapshot });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 4. 列表查询快照 */
router.get('/api/quant/snapshots', (req, res) => {
  try {
    const { stockCode, sectorCode, tradeDate, limit } = req.query;
    const list = querySnapshots({
      stockCode,
      sectorCode,
      tradeDate,
      limit: limit ? parseInt(limit, 10) : 50,
    });
    return res.json({ ok: true, data: list });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 5. 保存或更新 Outcome 评测结果 */
router.post('/api/quant/outcome', (req, res) => {
  try {
    const outcome = req.body;
    if (!outcome || !outcome.snapshotId || !outcome.status) {
      return res.status(400).json({ ok: false, error: 'INVALID_REQUEST', message: 'snapshotId 与 status 必填' });
    }
    const result = saveOutcome(outcome);
    return res.json({ ok: true, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'PERSISTENCE_ERROR', message: err.message });
  }
});

/** 6. 读取特定快照的 Outcome */
router.get('/api/quant/outcome/:snapshotId', (req, res) => {
  try {
    const outcome = getOutcomeBySnapshotId(req.params.snapshotId);
    if (!outcome) {
      return res.status(404).json({ ok: false, error: 'OUTCOME_NOT_FOUND', message: '评测结果尚未生成' });
    }
    return res.json({ ok: true, data: outcome });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 7. 保存特征分桶标签 */
router.post('/api/quant/signal-label', (req, res) => {
  try {
    const { label, tradeDate, stockCode } = req.body || {};
    if (!label || !label.snapshotId || !label.bucketHash) {
      return res.status(400).json({ ok: false, error: 'INVALID_REQUEST', message: 'label.snapshotId 与 bucketHash 必填' });
    }
    const tDate = tradeDate || label.tradeDate;
    const sCode = stockCode || label.stockCode;
    saveSignalLabel(label, tDate, sCode);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 8. 阶梯放宽历史相似样本统计查询 */
router.post('/api/quant/similar-samples', (req, res) => {
  try {
    const stats = querySimilarStats(req.body || {});
    return res.json({ ok: true, data: stats });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 9. 手动触发评测回补任务 */
router.post('/api/quant/eval-job/run', (req, res) => {
  try {
    const result = runEvaluationJob(req.body || {});
    return res.json({ ok: true, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 10. 产业链个股节点检索 */
router.get('/api/quant/chain/stock/:code', (req, res) => {
  try {
    const info = resolveStockChain(req.params.code);
    return res.json({ ok: true, data: info });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 11. 产业链全貌检索 */
router.get('/api/quant/chain/:id', (req, res) => {
  try {
    const info = getChainDetails(req.params.id);
    return res.json({ ok: true, data: info });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 12. 新闻关联列表检索 */
router.get('/api/quant/news/:code', async (req, res) => {
  try {
    const newsData = await fetchRelatedNews(req.params.code);
    return res.json({ ok: true, data: newsData });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** 13. LLM 解释接口 (支持降级与流式) */
const handleExplain = async (req, res) => {
  try {
    const { snapshotId, questionText, stream } = req.body || {};
    if (!snapshotId) {
      return res.status(400).json({ ok: false, error: 'INVALID_REQUEST', message: 'snapshotId 必填' });
    }

    if (stream) {
      await explainSnapshot({ snapshotId, questionText, stream: true, res });
      return;
    }

    const result = await explainSnapshot({ snapshotId, questionText, stream: false });
    return res.json({ ok: true, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
router.post('/api/quant/explain', handleExplain);

/** 14. 独立量化研究回测沙盒 */
const { runSandboxBacktest } = require('./backtest/engine');
router.post('/api/quant/backtest/run', (req, res) => {
  try {
    const result = runSandboxBacktest(req.body || {});
    return res.json({ ok: true, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
