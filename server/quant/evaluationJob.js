/**
 * 轻量量化 + AI 分析闭环 v2.2 - 收盘评测任务 (Evaluation Job)
 * 依据 23_中层 §4
 * 扫描未完成 (pending/partial) 的 Snapshot，依据最新日K线回补 T+N 收益与 MFE/MAE
 */

const { getDb } = require('./db');
const { saveOutcome, saveSignalLabel } = require('./outcome');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');

/**
 * 从本地缓存或数据目录读取股票日K线
 */
function loadDailyBars(stockCode) {
  // 检查常用日K线存放路径
  const possiblePaths = [
    path.join(DATA_DIR, 'daily', `${stockCode}.json`),
    path.join(DATA_DIR, 'kline', `${stockCode}.json`),
    path.join(DATA_DIR, 'stocks', `${stockCode}.json`),
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        const content = JSON.parse(fs.readFileSync(p, 'utf-8'));
        const list = Array.isArray(content) ? content : (content.bars || content.klines || []);
        if (list.length > 0) {
          return list.map((b) => ({
            tradeDate: b.tradeDate || b.date || b.day,
            open: +(b.open || b.o || 0),
            close: +(b.close || b.c || 0),
            high: +(b.high || b.h || 0),
            low: +(b.low || b.l || 0),
          })).filter((b) => b.tradeDate && b.close > 0);
        }
      } catch {
        // 忽略异常尝试下一个路径
      }
    }
  }
  return [];
}

/**
 * 执行一次评测回补任务
 */
function runEvaluationJob({ maxBatchSize = 100 } = {}) {
  const db = getDb();
  // 查找 pending 或 partial 的快照
  const pendingSnapshots = db.prepare(`
    SELECT * FROM analysis_snapshot
    WHERE evaluation_status IN ('pending', 'partial')
    ORDER BY trade_date ASC
    LIMIT ?
  `).all(maxBatchSize);

  let updatedCount = 0;
  let completedCount = 0;

  for (const row of pendingSnapshots) {
    const stockCode = row.stock_code;
    const tradeDate = row.trade_date;
    const basePrice = row.trigger_price;

    if (!stockCode || !basePrice || basePrice <= 0) continue;

    const bars = loadDailyBars(stockCode);
    if (!bars || bars.length === 0) continue;

    // 找到基准日及其后续的交易日
    const baseIdx = bars.findIndex((b) => b.tradeDate === tradeDate);
    if (baseIdx < 0) continue;

    const futureBars = bars.slice(baseIdx + 1);
    const n = futureBars.length;
    if (n === 0) continue;

    const getReturnAt = (idx) => {
      if (idx >= n) return null;
      return +(((futureBars[idx].close / basePrice) - 1) * 100).toFixed(2);
    };

    const return1d = getReturnAt(0);
    const return3d = getReturnAt(2);
    const return5d = getReturnAt(4);
    const return10d = getReturnAt(9);
    const return20d = getReturnAt(19);

    const computeMfeMae = (horizon) => {
      const len = Math.min(n, horizon);
      if (len === 0) return { mfe: null, mae: null };
      let maxHigh = -Infinity;
      let minLow = Infinity;
      for (let i = 0; i < len; i++) {
        if (futureBars[i].high > maxHigh) maxHigh = futureBars[i].high;
        if (futureBars[i].low < minLow) minLow = futureBars[i].low;
      }
      return {
        mfe: +(((maxHigh / basePrice) - 1) * 100).toFixed(2),
        mae: +(((minLow / basePrice) - 1) * 100).toFixed(2),
      };
    };

    const { mfe: mfe5d, mae: mae5d } = computeMfeMae(5);
    const { mfe: mfe20d, mae: mae20d } = computeMfeMae(20);

    const status = n >= 20 ? 'complete' : 'partial';

    saveOutcome({
      outcomeId: `oc_${row.snapshot_id}`,
      snapshotId: row.snapshot_id,
      stockCode,
      tradeDate,
      status,
      return1d,
      return3d,
      return5d,
      return10d,
      return20d,
      mfe5d,
      mae5d,
      mfe20d,
      mae20d,
      completedHorizon: Math.min(20, n),
      targetHorizon: 20,
      evaluationVersion: 'v2.2',
    });

    updatedCount++;
    if (status === 'complete') completedCount++;
  }

  return {
    scanned: pendingSnapshots.length,
    updated: updatedCount,
    completed: completedCount,
  };
}

module.exports = {
  runEvaluationJob,
  loadDailyBars,
};
