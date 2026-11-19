/**
 * 隔离市场库（P2-03）不可变特征快照与按时点(asOf)逐位一致重放模块
 * 严格遵循设计方案 §3.3：使用白名单索引查询，不扫描全部原文 JSON；历史快照不因新点到来而改变
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSqlFile, queryJson, sqlVal } from './sqliteRunner.mjs';
import { getSeries, getMembership, getEvents } from './relationsAndQuery.mjs';

function sha256Json(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

/**
 * 基于严格截止时刻 decisionAtMs 构建并持久化不可变特征快照
 */
export function buildAndSaveFeatureSnapshot(dbPath, snapshotDir, opts) {
  const {
    decisionAtMs,
    definitionVersion = 'pilot_v1',
    instrumentIds = [],
    fromDate,
    toDate,
    granularity = '5m',
    boardId = null,
  } = opts;

  if (!Number.isFinite(decisionAtMs)) {
    throw new Error('decisionAtMs 必须是有效 UTC 毫秒时间戳');
  }
  if (!Array.isArray(instrumentIds) || instrumentIds.length === 0) {
    throw new Error('instrumentIds 不能为空');
  }

  const seriesRes = getSeries(dbPath, {
    instrumentIds,
    fromDate,
    toDate,
    granularity,
    asOfMs: decisionAtMs,
  });

  const membershipRes = boardId
    ? getMembership(dbPath, { boardId, asOfMs: decisionAtMs })
    : { quality: 'unavailable', missingReasons: ['board_not_specified'], rows: [] };

  const eventsRes = getEvents(dbPath, { instrumentIds, asOfMs: decisionAtMs });

  // 按每只标的汇总截至 decisionAtMs 的最后可见价格点与点数
  const byInstrument = {};
  for (const id of instrumentIds) {
    const pts = seriesRes.rows.filter((r) => r.instrument_id === id);
    const latest = pts.length > 0 ? pts[pts.length - 1] : null;
    byInstrument[id] = {
      pointCount: pts.length,
      latestPriceU: latest ? latest.price_u : null,
      latestIntervalEnd: latest ? latest.interval_end : null,
      latestAvailableAt: latest ? latest.available_at : null,
      captureIds: Array.from(new Set(pts.map((p) => p.capture_id))).sort(),
      eventCount: eventsRes.rows.filter((e) => e.instrument_id === id).length,
    };
  }

  const payload = {
    definitionVersion,
    decisionAtMs,
    granularity,
    boardId,
    boardMemberCount: membershipRes.rows.length,
    boardQuality: membershipRes.quality,
    seriesQuality: seriesRes.quality,
    eventsQuality: eventsRes.quality,
    featuresByInstrument: byInstrument,
  };

  const inputHash = sha256Json(payload);
  const snapshotId = `snap_${sha256Json({ definitionVersion, decisionAtMs, inputHash }).slice(0, 16)}`;
  const quality = seriesRes.rows.length > 0 ? (membershipRes.rows.length > 0 ? 'complete' : 'partial') : 'unavailable';

  fs.mkdirSync(snapshotDir, { recursive: true });
  const featuresRef = path.join(snapshotDir, `${snapshotId}.json`);
  if (!fs.existsSync(featuresRef)) {
    fs.writeFileSync(featuresRef, JSON.stringify({ snapshotId, inputHash, quality, ...payload }, null, 2) + '\n', {
      flag: 'wx',
      encoding: 'utf8',
    });
  }

  execSqlFile(dbPath, `
    INSERT OR IGNORE INTO md_feature_snapshot (snapshot_id, definition_version, decision_at, input_hash, features_ref, quality)
    VALUES (${sqlVal(snapshotId)}, ${sqlVal(definitionVersion)}, ${sqlVal(decisionAtMs)}, ${sqlVal(inputHash)}, ${sqlVal(featuresRef)}, ${sqlVal(quality)});
  `);

  return {
    snapshotId,
    definitionVersion,
    decisionAtMs,
    inputHash,
    featuresRef,
    quality,
    payload,
  };
}

/**
 * 逐位一致重放已封存快照（核对输入哈希与决策截止前特征是否逐位一致）
 */
export function replayFeatureSnapshot(dbPath, snapshotId) {
  const rows = queryJson(dbPath, `SELECT * FROM md_feature_snapshot WHERE snapshot_id=${sqlVal(snapshotId)};`);
  if (rows.length === 0) {
    throw new Error(`未找到已封存特征快照: ${snapshotId}`);
  }
  const meta = rows[0];
  if (!fs.existsSync(meta.features_ref)) {
    throw new Error(`特征快照文件缺失: ${meta.features_ref}`);
  }
  const saved = JSON.parse(fs.readFileSync(meta.features_ref, 'utf8'));
  const recomputedHash = sha256Json({
    definitionVersion: saved.definitionVersion,
    decisionAtMs: saved.decisionAtMs,
    granularity: saved.granularity,
    boardId: saved.boardId,
    boardMemberCount: saved.boardMemberCount,
    boardQuality: saved.boardQuality,
    seriesQuality: saved.seriesQuality,
    eventsQuality: saved.eventsQuality,
    featuresByInstrument: saved.featuresByInstrument,
  });

  if (recomputedHash !== meta.input_hash) {
    throw new Error(`特征快照输入哈希不一致: 期望 ${meta.input_hash}, 实际 ${recomputedHash}`);
  }

  return {
    snapshotId: meta.snapshot_id,
    bitExactMatched: true,
    inputHash: meta.input_hash,
    quality: meta.quality,
    saved,
  };
}
