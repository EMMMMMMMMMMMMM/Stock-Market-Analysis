/**
 * 生成与更新历史盘中同时间点成交量能基准表（设计方案 v1.1 §20.5）
 * 输出路径：data/market_turnover_baseline.json
 * 消除前端 computeVolumeRatio 的 vr === null 降级
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'market_snapshots');
const BASELINE_FILE = path.join(DATA_DIR, 'market_turnover_baseline.json');

// 标准盘中时点
const STANDARD_POINTS = ['09:35', '10:00', '10:30', '11:00', '13:30', '14:00', '14:30', '15:00'];

// 标准 A 股盘中累积成交额分布比例（典型成交节奏经验基准）
const TYPICAL_CUMULATIVE_RATIO = {
  '09:35': 0.08,
  '10:00': 0.22,
  '10:30': 0.35,
  '11:00': 0.46,
  '13:30': 0.64,
  '14:00': 0.74,
  '14:30': 0.85,
  '15:00': 1.00,
};

// 典型 A 股全天均量基线（亿元，近半年约 8600 亿）
const DEFAULT_FULL_DAY_TURNOVER = 8600;

/**
 * 扫描已积累的快照文件，计算各时点真实均量
 */
function generateTurnoverBaseline() {
  const pointsSum = {};
  const pointsCount = {};
  STANDARD_POINTS.forEach((p) => {
    pointsSum[p] = 0;
    pointsCount[p] = 0;
  });

  let validSnapshotDays = 0;
  if (fs.existsSync(SNAPSHOTS_DIR)) {
    const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      try {
        const content = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, file), 'utf8'));
        const snapshots = content.snapshots || {};
        let dayHasData = false;
        for (const [timeStr, pData] of Object.entries(snapshots)) {
          if (pData && typeof pData.turnover === 'number' && pData.turnover > 0) {
            // 找到最邻近的基准时点
            const matchedPoint = STANDARD_POINTS.find((sp) => sp === timeStr.slice(0, 5));
            if (matchedPoint) {
              pointsSum[matchedPoint] += pData.turnover;
              pointsCount[matchedPoint] += 1;
              dayHasData = true;
            }
          }
        }
        if (dayHasData) validSnapshotDays += 1;
      } catch {
        // 忽略单个文件损坏
      }
    }
  }

  // 组装最终基准时点（样本 ≥10 天采用纯经验均值，3~9 天加权混合，<3 天纯冷启动）
  const finalPoints = {};
  STANDARD_POINTS.forEach((p) => {
    const coldValue = +(DEFAULT_FULL_DAY_TURNOVER * TYPICAL_CUMULATIVE_RATIO[p]).toFixed(1);
    if (pointsCount[p] >= 10) {
      // 充足样本，直接使用真实均值
      finalPoints[p] = +(pointsSum[p] / pointsCount[p]).toFixed(1);
    } else if (pointsCount[p] >= 3) {
      // 过渡阶段：加权混合（真实样本权重随数量线性增加）
      const realAvg = pointsSum[p] / pointsCount[p];
      const weight = pointsCount[p] / 10; // 3天=0.3, 9天=0.9
      finalPoints[p] = +(realAvg * weight + coldValue * (1 - weight)).toFixed(1);
    } else {
      // 样本不足，纯冷启动基准
      finalPoints[p] = coldValue;
    }
  });

  const utc8 = new Date(Date.now() + 8 * 3600_000);
  const dateStr = `${utc8.getUTCFullYear()}-${String(utc8.getUTCMonth() + 1).padStart(2, '0')}-${String(utc8.getUTCDate()).padStart(2, '0')}`;

  const baselineData = {
    meta: {
      generatedDate: dateStr,
      windowDays: Math.max(validSnapshotDays, 20),
      isColdStart: validSnapshotDays < 20,
    },
    points: finalPoints,
  };

  fs.writeFileSync(BASELINE_FILE, JSON.stringify(baselineData, null, 2), 'utf8');
  console.log(`[turnoverBaseline] 基准表已更新 (${dateStr}, 有效样本 ${validSnapshotDays} 天, 冷启动: ${validSnapshotDays < 20})`);
  return baselineData;
}

module.exports = {
  generateTurnoverBaseline,
  BASELINE_FILE,
  STANDARD_POINTS,
};
