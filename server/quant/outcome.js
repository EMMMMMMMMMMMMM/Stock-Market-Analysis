/**
 * 轻量量化 + AI 分析闭环 v2.2 - 服务端 Outcome 评测存储与相似样本聚合检索
 * 依据 20_中层、21_中层、22_中层、23_中层
 */

const { getDb, updateSnapshotEvaluation } = require('./db');

/**
 * 保存或更新后验结果
 */
function saveOutcome(outcome) {
  const db = getDb();
  const now = new Date().toISOString();

  const stmt = db.prepare(`
    INSERT INTO evaluation_outcome (
      outcome_id, snapshot_id, stock_code, trade_date, status,
      return_1d, return_3d, return_5d, return_10d, return_20d,
      mfe_5d, mae_5d, mfe_20d, mae_20d,
      vs_market_5d, vs_sector_5d,
      completed_horizon, target_horizon, details_json,
      evaluation_version, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?
    )
    ON CONFLICT(snapshot_id) DO UPDATE SET
      status = excluded.status,
      return_1d = excluded.return_1d,
      return_3d = excluded.return_3d,
      return_5d = excluded.return_5d,
      return_10d = excluded.return_10d,
      return_20d = excluded.return_20d,
      mfe_5d = excluded.mfe_5d,
      mae_5d = excluded.mae_5d,
      mfe_20d = excluded.mfe_20d,
      mae_20d = excluded.mae_20d,
      vs_market_5d = excluded.vs_market_5d,
      vs_sector_5d = excluded.vs_sector_5d,
      completed_horizon = excluded.completed_horizon,
      details_json = excluded.details_json,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    outcome.outcomeId,
    outcome.snapshotId,
    outcome.stockCode || null,
    outcome.tradeDate,
    outcome.status,
    outcome.return1d ?? null,
    outcome.return3d ?? null,
    outcome.return5d ?? null,
    outcome.return10d ?? null,
    outcome.return20d ?? null,
    outcome.mfe5d ?? null,
    outcome.mae5d ?? null,
    outcome.mfe20d ?? null,
    outcome.mae20d ?? null,
    outcome.excessVsMarket5d ?? null,
    outcome.excessVsSector5d ?? null,
    outcome.completedHorizon || 0,
    outcome.targetHorizon || 20,
    JSON.stringify(outcome.details || {}),
    outcome.evaluationVersion || 'v2.2',
    now,
    now
  );

  // 同步更新快照表状态
  updateSnapshotEvaluation(outcome.snapshotId, outcome.status, outcome.outcomeId);
  return { ok: true, outcomeId: outcome.outcomeId };
}

/**
 * 读取特定快照的 Outcome
 */
function getOutcomeBySnapshotId(snapshotId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM evaluation_outcome WHERE snapshot_id = ?').get(snapshotId);
  if (!row) return null;

  return {
    outcomeId: row.outcome_id,
    snapshotId: row.snapshot_id,
    stockCode: row.stock_code,
    tradeDate: row.trade_date,
    status: row.status,
    return1d: row.return_1d,
    return3d: row.return_3d,
    return5d: row.return_5d,
    return10d: row.return_10d,
    return20d: row.return_20d,
    mfe5d: row.mfe_5d,
    mae5d: row.mae_5d,
    mfe20d: row.mfe_20d,
    mae20d: row.mae_20d,
    excessVsMarket5d: row.vs_market_5d,
    excessVsSector5d: row.vs_sector_5d,
    completedHorizon: row.completed_horizon,
    targetHorizon: row.target_horizon,
    evaluationVersion: row.evaluation_version,
    updatedAt: row.updated_at,
  };
}

/**
 * 保存特征分桶标签
 */
function saveSignalLabel(label, tradeDate, stockCode) {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO signal_label (
      snapshot_id, trade_date, stock_code, sector_stage, bucket_hash, features_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    label.snapshotId,
    tradeDate,
    stockCode || null,
    label.sectorStage || null,
    label.bucketHash,
    JSON.stringify({
      trigger: label.trigger,
      tags: label.tags,
      metricBuckets: label.metricBuckets,
      bucketVersion: label.bucketVersion,
    }),
    now
  );
}

/**
 * 计算数字数组的分位数与均值
 */
function computeStatsArray(arr) {
  if (!arr || arr.length === 0) return { avg: null, median: null, p25: null, p75: null, winRate: null };
  const sorted = [...arr].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, val) => acc + val, 0);
  const avg = +(sum / sorted.length).toFixed(2);
  const positiveCount = sorted.filter((v) => v > 0).length;
  const winRate = +((positiveCount / sorted.length) * 100).toFixed(1);

  const getPercentile = (p) => {
    const idx = (sorted.length - 1) * p;
    const lower = Math.floor(idx);
    const upper = Math.ceil(idx);
    const weight = idx - lower;
    if (lower === upper) return sorted[lower];
    return +(sorted[lower] * (1 - weight) + sorted[upper] * weight).toFixed(2);
  };

  return {
    avg,
    median: getPercentile(0.5),
    p25: getPercentile(0.25),
    p75: getPercentile(0.75),
    winRate,
  };
}

/**
 * 22_中层 & 23_中层：相似样本阶梯放宽检索 (R0 -> R1 -> R2 -> R3 -> R4)
 */
function querySimilarStats(query) {
  const db = getDb();
  const {
    trigger = 'stock',
    stage,
    rs5dBucket,
    volumeBucket,
    upRatioBucket,
    rankBucket,
    asOfDate,
    mode = 'live', // live 模式 strictly sample.tradeDate < asOfDate
  } = query;

  // 放宽层级定义 (22_中层 §5)
  const levels = [
    {
      level: 'R0',
      desc: '全条件严格匹配 (Trigger + Stage + RS + 量比 + 宽度 + 排名)',
      removed: [],
      match: { stage: true, rs: true, vol: true, up: true, rank: true },
    },
    {
      level: 'R1',
      desc: '放宽排名限制 (去 rank)',
      removed: ['rankBucket'],
      match: { stage: true, rs: true, vol: true, up: true, rank: false },
    },
    {
      level: 'R2',
      desc: '放宽成交量能限制 (去 rank, 去 volume)',
      removed: ['rankBucket', 'volumeBucket'],
      match: { stage: true, rs: true, vol: false, up: true, rank: false },
    },
    {
      level: 'R3',
      desc: '保留核心驱动 (Trigger + Stage + RS + 宽度)',
      removed: ['rankBucket', 'volumeBucket'],
      match: { stage: true, rs: true, vol: false, up: true, rank: false },
    },
    {
      level: 'R4',
      desc: '最小核心约束 (Trigger + Stage + RS)',
      removed: ['rankBucket', 'volumeBucket', 'upRatioBucket'],
      match: { stage: true, rs: true, vol: false, up: false, rank: false },
    },
  ];

  let selectedRows = [];
  let matchedLevel = levels[0];

  for (const lvl of levels) {
    let sql = `
      SELECT l.snapshot_id, l.trade_date, l.stock_code, l.features_json,
             o.return_3d, o.return_5d, o.return_10d, o.mfe_5d, o.mae_5d
      FROM signal_label l
      INNER JOIN evaluation_outcome o ON l.snapshot_id = o.snapshot_id
      WHERE o.return_5d IS NOT NULL
    `;
    const params = [];

    if (mode === 'live' && asOfDate) {
      sql += ' AND l.trade_date < ?';
      params.push(asOfDate);
    }

    if (stage && lvl.match.stage) {
      sql += ' AND l.sector_stage = ?';
      params.push(stage);
    }

    // 从 features_json 匹配各分桶字段
    if (rs5dBucket && lvl.match.rs) {
      sql += " AND json_extract(l.features_json, '$.metricBuckets.rs5dBucket') = ?";
      params.push(rs5dBucket);
    }
    if (volumeBucket && lvl.match.vol) {
      sql += " AND json_extract(l.features_json, '$.metricBuckets.volumeBucket') = ?";
      params.push(volumeBucket);
    }
    if (upRatioBucket && lvl.match.up) {
      sql += " AND json_extract(l.features_json, '$.metricBuckets.upRatioBucket') = ?";
      params.push(upRatioBucket);
    }
    if (rankBucket && lvl.match.rank) {
      sql += " AND json_extract(l.features_json, '$.metricBuckets.rankBucket') = ?";
      params.push(rankBucket);
    }

    sql += ' ORDER BY l.trade_date DESC LIMIT 300';
    const rows = db.prepare(sql).all(...params);

    if (rows.length >= 10 || lvl.level === 'R4') {
      selectedRows = rows;
      matchedLevel = lvl;
      break;
    }
  }

  const sampleSize = selectedRows.length;
  let sampleStatus = 'insufficient';
  if (sampleSize >= 100) sampleStatus = 'sufficient';
  else if (sampleSize >= 30) sampleStatus = 'fair';
  else if (sampleSize >= 10) sampleStatus = 'small';
  else sampleStatus = 'insufficient';

  // 若样本不足 10，不展示统计结论，防误导
  if (sampleSize < 10) {
    return {
      conditionHash: `ch_sim_${trigger}_${stage || 'all'}`,
      matchLevel: matchedLevel.level,
      matchLevelDesc: matchedLevel.desc,
      removedConditions: matchedLevel.removed,
      sampleSize,
      sampleStatus: 'insufficient',
      positiveRatio3d: null,
      positiveRatio5d: null,
      positiveRatio10d: null,
      avgReturn5d: null,
      medianReturn5d: null,
      p25Return5d: null,
      p75Return5d: null,
      avgMfe5d: null,
      avgMae5d: null,
      dateFrom: null,
      dateTo: null,
    };
  }

  const r3List = selectedRows.map((r) => r.return_3d).filter((v) => typeof v === 'number');
  const r5List = selectedRows.map((r) => r.return_5d).filter((v) => typeof v === 'number');
  const r10List = selectedRows.map((r) => r.return_10d).filter((v) => typeof v === 'number');
  const mfe5List = selectedRows.map((r) => r.mfe_5d).filter((v) => typeof v === 'number');
  const mae5List = selectedRows.map((r) => r.mae_5d).filter((v) => typeof v === 'number');

  const stats5 = computeStatsArray(r5List);
  const stats3 = computeStatsArray(r3List);
  const stats10 = computeStatsArray(r10List);

  const dates = selectedRows.map((r) => r.trade_date).sort();

  return {
    conditionHash: `ch_sim_${trigger}_${stage || 'all'}`,
    matchLevel: matchedLevel.level,
    matchLevelDesc: matchedLevel.desc,
    removedConditions: matchedLevel.removed,
    sampleSize,
    sampleStatus,
    positiveRatio3d: stats3.winRate,
    positiveRatio5d: stats5.winRate,
    positiveRatio10d: stats10.winRate,
    avgReturn5d: stats5.avg,
    medianReturn5d: stats5.median,
    p25Return5d: stats5.p25,
    p75Return5d: stats5.p75,
    avgMfe5d: mfe5List.length > 0 ? +(mfe5List.reduce((a, b) => a + b, 0) / mfe5List.length).toFixed(2) : null,
    avgMae5d: mae5List.length > 0 ? +(mae5List.reduce((a, b) => a + b, 0) / mae5List.length).toFixed(2) : null,
    dateFrom: dates[0] || null,
    dateTo: dates[dates.length - 1] || null,
  };
}

module.exports = {
  saveOutcome,
  getOutcomeBySnapshotId,
  saveSignalLabel,
  querySimilarStats,
};
