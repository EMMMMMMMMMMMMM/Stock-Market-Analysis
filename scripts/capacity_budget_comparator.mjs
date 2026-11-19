/**
 * 量化行情数据底座 P0-04 研究池、容量预算与 G0 准入裁定报告比对器及隔离压测 SQL 契约
 * 纯逻辑模块：规范化比对研究池分母、容量预算、停止条件、本机隔离SQLite压测约束与G0阻塞裁定
 */

export const BENCHMARK_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE md_capture (
  capture_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  source_time INTEGER,
  request_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  raw_ref TEXT NOT NULL,
  shape TEXT NOT NULL,
  granularity_seconds INTEGER,
  status TEXT NOT NULL CHECK (status IN ('received','validated','rejected')),
  CHECK (received_at >= request_at)
);
CREATE INDEX idx_md_capture_source_time ON md_capture(source,received_at);
CREATE TABLE md_price_point (
  instrument_id TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  interval_end INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  price_u INTEGER NOT NULL CHECK (price_u > 0),
  avg_u INTEGER,
  volume_raw INTEGER CHECK (volume_raw >= 0),
  volume_unit TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  capture_id TEXT NOT NULL REFERENCES md_capture(capture_id),
  PRIMARY KEY (instrument_id,trade_date,interval_end,source_id,revision),
  CHECK (available_at >= first_seen_at)
) WITHOUT ROWID;
CREATE INDEX idx_md_point_asof ON md_price_point(trade_date,available_at,instrument_id);
`;

/**
 * 严格比对两个 P0-04 容量预算与 G0 准入裁定报告的核心稳定字段
 */
export function compareCapacityBudgetReports(reportA, reportB, baselineAudit) {
  const diffs = [];
  if (!reportA || typeof reportA !== 'object' || !reportB || typeof reportB !== 'object') {
    return { matched: false, diffs: ['比对报告为空或无效'] };
  }

  const requiredTopKeys = [
    'meta', 'universeAndScope', 'operationalParameters', 'capacityModel',
    'sqliteBenchmark', 'g0GateDecision', 'p1NodeBlockers', 'upstreamDigests', 'protectedDataAudit',
  ];
  for (const key of requiredTopKeys) {
    if (!(key in reportA)) diffs.push(`报告缺少必要顶层字段: ${key}`);
  }
  if (diffs.length > 0) return { matched: false, diffs };

  const metaFields = [
    'purpose', 'readOnlyInput', 'monthlySubscriptionBudgetCny', 'purchaseAllowed',
    'liveTradingAuthorized', 'personalRiskAuthorized', 'proposalTreatedAsMeasured', 'sqlSpeedEquatedToMarketTimeliness',
  ];
  for (const f of metaFields) {
    if (reportA.meta?.[f] !== reportB.meta?.[f]) {
      diffs.push(`元数据契约 ${f} 不匹配: ${reportA.meta?.[f]} vs ${reportB.meta?.[f]}`);
    }
  }

  if (JSON.stringify(reportA.universeAndScope ?? {}) !== JSON.stringify(reportB.universeAndScope ?? {})) {
    diffs.push('研究池与对照分母定义 universeAndScope 不匹配');
  }
  if (JSON.stringify(reportA.operationalParameters ?? {}) !== JSON.stringify(reportB.operationalParameters ?? {})) {
    diffs.push('运行参数与停止条件 operationalParameters 不匹配');
  }
  if (JSON.stringify(reportA.capacityModel ?? {}) !== JSON.stringify(reportB.capacityModel ?? {})) {
    diffs.push('容量估算模型 capacityModel 不匹配');
  }

  const benchA = reportA.sqliteBenchmark ?? {};
  const benchB = reportB.sqliteBenchmark ?? {};
  const benchStableKeys = [
    'isolatedInTempDir', 'tempDirCleanedUp', 'productionWriteCount', 'sqlSpeedProvesMarketTimeliness',
    'journalMode', 'tablesTested', 'sampleCaptureCount', 'samplePricePointRows',
    'queryIterations', 'integrityCheck', 'foreignKeyCheck',
  ];
  for (const k of benchStableKeys) {
    if (JSON.stringify(benchA[k]) !== JSON.stringify(benchB[k])) {
      diffs.push(`SQLite压测稳定字段 ${k} 不匹配: ${JSON.stringify(benchA[k])} vs ${JSON.stringify(benchB[k])}`);
    }
  }
  for (const metric of ['insertBatchMs', 'pointQueryP50Ms', 'pointQueryP95Ms', 'pointQueryP99Ms', 'dbFileBytes']) {
    if (typeof benchA[metric] !== 'number' || !Number.isFinite(benchA[metric]) || benchA[metric] < 0) {
      diffs.push(`SQLite压测指标 ${metric} 非法或缺失: ${benchA[metric]}`);
    }
  }

  const g0A = reportA.g0GateDecision ?? {};
  const g0B = reportB.g0GateDecision ?? {};
  const g0Keys = [
    'g0Passed', 'status', 'allowEnterP1BulkIngest', 'canSubmitP0PassToEnterP1',
    'executionChainAction', 'blockedDownstreamNodes', 'permittedScope', 'blockingGaps',
  ];
  for (const k of g0Keys) {
    if (JSON.stringify(g0A[k]) !== JSON.stringify(g0B[k])) {
      diffs.push(`G0准入裁定字段 ${k} 不匹配: ${JSON.stringify(g0A[k])} vs ${JSON.stringify(g0B[k])}`);
    }
  }

  if (JSON.stringify(reportA.p1NodeBlockers ?? []) !== JSON.stringify(reportB.p1NodeBlockers ?? [])) {
    diffs.push('P1节点门禁阻断清单 p1NodeBlockers 不匹配');
  }
  if (JSON.stringify(reportA.upstreamDigests ?? {}) !== JSON.stringify(reportB.upstreamDigests ?? {})) {
    diffs.push('上游P0报告哈希摘要 upstreamDigests 不匹配');
  }
  if (baselineAudit && baselineAudit.noOriginalDataMutation !== true) {
    diffs.push(`受保护数据发生篡改: discrepancies=${baselineAudit.discrepancies?.length || 0}`);
  }

  return { matched: diffs.length === 0, diffs };
}
