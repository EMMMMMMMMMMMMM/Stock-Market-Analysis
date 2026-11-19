/**
 * 量化行情数据底座 P0-01 盘点报告核心稳定字段比对器
 * 纯逻辑函数：严密对比路径、量化库、WAL、表结构与行数、全部分钟来源与日期分布及保护基线
 */

/**
 * 比对新旧盘点报告核心稳定字段，返回全部差异项
 * 涵盖路径有效性与存在状态、量化库大小/哈希/WAL/表结构与行数、全部分钟来源与日期分布及保护基线
 * @param {object} existing 既有报告
 * @param {object} report 重算报告
 * @param {object} [baselineAudit] 基线审计结果
 * @returns {string[]} 差异描述数组
 */
export function compareInventoryReports(existing, report, baselineAudit) {
  const discrepancies = [];

  // 1. 路径核心维度 (paths)
  const existingEffectiveDir = existing.paths?.dataDir?.effectiveDir || existing.paths?.dataDir?.codeDefaultGeneral;
  if (existingEffectiveDir !== report.paths?.dataDir?.effectiveDir) {
    discrepancies.push(`数据目录有效路径漂移: 报告=${existingEffectiveDir}, 重算=${report.paths?.dataDir?.effectiveDir}`);
  }
  if (existing.paths?.dataDir?.actualDirExists !== report.paths?.dataDir?.actualDirExists) {
    discrepancies.push(`数据目录实际存在性漂移: 报告=${existing.paths?.dataDir?.actualDirExists}, 重算=${report.paths?.dataDir?.actualDirExists}`);
  }
  if (existing.paths?.quantDb?.codeDefaultPath !== report.paths?.quantDb?.codeDefaultPath) {
    discrepancies.push(`量化库默认路径漂移: 报告=${existing.paths?.quantDb?.codeDefaultPath}, 重算=${report.paths?.quantDb?.codeDefaultPath}`);
  }
  if (existing.paths?.quantDb?.actualFileExists !== report.paths?.quantDb?.actualFileExists) {
    discrepancies.push(`量化库存在性漂移: 报告=${existing.paths?.quantDb?.actualFileExists}, 重算=${report.paths?.quantDb?.actualFileExists}`);
  }
  if (existing.paths?.quantDb?.actualBytes !== report.paths?.quantDb?.actualBytes) {
    discrepancies.push(`量化库文件大小漂移: 报告=${existing.paths?.quantDb?.actualBytes}, 重算=${report.paths?.quantDb?.actualBytes}`);
  }
  if (existing.paths?.quantDb?.actualSha256 !== report.paths?.quantDb?.actualSha256) {
    discrepancies.push(`量化库SHA-256漂移: 报告=${existing.paths?.quantDb?.actualSha256}, 重算=${report.paths?.quantDb?.actualSha256}`);
  }
  if (existing.paths?.marketDbProposed?.proposedPath !== report.paths?.marketDbProposed?.proposedPath) {
    discrepancies.push(`拟议市场库路径漂移: 报告=${existing.paths?.marketDbProposed?.proposedPath}, 重算=${report.paths?.marketDbProposed?.proposedPath}`);
  }
  if (existing.paths?.marketDbProposed?.actualDirExists !== report.paths?.marketDbProposed?.actualDirExists) {
    discrepancies.push(`拟议市场库目录存在性漂移: 报告=${existing.paths?.marketDbProposed?.actualDirExists}, 重算=${report.paths?.marketDbProposed?.actualDirExists}`);
  }
  if (existing.paths?.marketDbProposed?.actualFileExists !== report.paths?.marketDbProposed?.actualFileExists) {
    discrepancies.push(`拟议市场库文件存在性漂移: 报告=${existing.paths?.marketDbProposed?.actualFileExists}, 重算=${report.paths?.marketDbProposed?.actualFileExists}`);
  }
  if (existing.paths?.marketDbProposed?.integrationStatus !== report.paths?.marketDbProposed?.integrationStatus) {
    discrepancies.push(`拟议市场库集成状态漂移: 报告=${existing.paths?.marketDbProposed?.integrationStatus}, 重算=${report.paths?.marketDbProposed?.integrationStatus}`);
  }

  // 2. 量化库结构与 WAL (quantDb)
  if (existing.quantDb?.sha256 !== report.quantDb?.sha256) {
    discrepancies.push(`量化库审计SHA-256漂移: 报告=${existing.quantDb?.sha256}, 重算=${report.quantDb?.sha256}`);
  }
  if (existing.quantDb?.bytes !== report.quantDb?.bytes) {
    discrepancies.push(`量化库字节数漂移: 报告=${existing.quantDb?.bytes}, 重算=${report.quantDb?.bytes}`);
  }
  if (existing.quantDb?.wal?.exists !== report.quantDb?.wal?.exists) {
    discrepancies.push(`WAL存在性漂移: 报告=${existing.quantDb?.wal?.exists}, 重算=${report.quantDb?.wal?.exists}`);
  }
  if (existing.quantDb?.wal?.sha256 !== report.quantDb?.wal?.sha256) {
    discrepancies.push(`WAL哈希漂移: 报告=${existing.quantDb?.wal?.sha256}, 重算=${report.quantDb?.wal?.sha256}`);
  }
  if (existing.quantDb?.sqlitePragma?.journalMode !== report.quantDb?.sqlitePragma?.journalMode) {
    discrepancies.push(`SQLite Journal Mode漂移: 报告=${existing.quantDb?.sqlitePragma?.journalMode}, 重算=${report.quantDb?.sqlitePragma?.journalMode}`);
  }
  if (existing.quantDb?.sqlitePragma?.headerFlagsConfirmedWal !== report.quantDb?.sqlitePragma?.headerFlagsConfirmedWal) {
    discrepancies.push(`SQLite WAL标志位漂移: 报告=${existing.quantDb?.sqlitePragma?.headerFlagsConfirmedWal}, 重算=${report.quantDb?.sqlitePragma?.headerFlagsConfirmedWal}`);
  }
  if (existing.quantDb?.marketFactsTablesFound !== report.quantDb?.marketFactsTablesFound) {
    discrepancies.push(`市场事实表存在性发现漂移: 报告=${existing.quantDb?.marketFactsTablesFound}, 重算=${report.quantDb?.marketFactsTablesFound}`);
  }

  // 量化库表结构与行数对比
  const existingTables = Array.isArray(existing.quantDb?.tables) ? existing.quantDb.tables : [];
  const reportTables = Array.isArray(report.quantDb?.tables) ? report.quantDb.tables : [];
  const existingTableMap = new Map(existingTables.map((t) => [t.name, t]));
  const reportTableMap = new Map(reportTables.map((t) => [t.name, t]));

  if (existingTables.length !== reportTables.length) {
    discrepancies.push(`量化库表数量漂移: 报告=${existingTables.length}, 重算=${reportTables.length}`);
  }
  for (const [name, expected] of reportTableMap.entries()) {
    const actual = existingTableMap.get(name);
    if (!actual) {
      discrepancies.push(`量化库缺少表: ${name}`);
    } else {
      if (actual.rows !== expected.rows) {
        discrepancies.push(`量化库表 ${name} 行数漂移: 报告=${actual.rows}, 重算=${expected.rows}`);
      }
      if (actual.isMarketFactsTable !== expected.isMarketFactsTable) {
        discrepancies.push(`量化库表 ${name} 市场事实属性漂移: 报告=${actual.isMarketFactsTable}, 重算=${expected.isMarketFactsTable}`);
      }
    }
  }
  for (const name of existingTableMap.keys()) {
    if (!reportTableMap.has(name)) {
      discrepancies.push(`量化库报告包含未重算表: ${name}`);
    }
  }

  // 3. 分钟文件盘点核心稳定字段 (legacyMinutes)
  if (existing.legacyMinutes?.minutesDir !== report.legacyMinutes?.minutesDir) {
    discrepancies.push(`分钟目录路径漂移: 报告=${existing.legacyMinutes?.minutesDir}, 重算=${report.legacyMinutes?.minutesDir}`);
  }
  if (existing.legacyMinutes?.fileCount !== report.legacyMinutes?.fileCount) {
    discrepancies.push(`分钟文件数漂移: 报告=${existing.legacyMinutes?.fileCount}, 重算=${report.legacyMinutes?.fileCount}`);
  }
  if (existing.legacyMinutes?.stockCount !== report.legacyMinutes?.stockCount) {
    discrepancies.push(`分钟标的数漂移: 报告=${existing.legacyMinutes?.stockCount}, 重算=${report.legacyMinutes?.stockCount}`);
  }
  if (existing.legacyMinutes?.parsedCount !== report.legacyMinutes?.parsedCount) {
    discrepancies.push(`分钟成功解析数漂移: 报告=${existing.legacyMinutes?.parsedCount}, 重算=${report.legacyMinutes?.parsedCount}`);
  }
  if (existing.legacyMinutes?.parseErrors !== report.legacyMinutes?.parseErrors) {
    discrepancies.push(`分钟解析错误数漂移: 报告=${existing.legacyMinutes?.parseErrors}, 重算=${report.legacyMinutes?.parseErrors}`);
  }
  if (existing.legacyMinutes?.firstTradeDate !== report.legacyMinutes?.firstTradeDate) {
    discrepancies.push(`最早交易日漂移: 报告=${existing.legacyMinutes?.firstTradeDate}, 重算=${report.legacyMinutes?.firstTradeDate}`);
  }
  if (existing.legacyMinutes?.lastTradeDate !== report.legacyMinutes?.lastTradeDate) {
    discrepancies.push(`最晚交易日漂移: 报告=${existing.legacyMinutes?.lastTradeDate}, 重算=${report.legacyMinutes?.lastTradeDate}`);
  }
  if (existing.legacyMinutes?.uniqueTradeDates !== report.legacyMinutes?.uniqueTradeDates) {
    discrepancies.push(`唯一交易日数漂移: 报告=${existing.legacyMinutes?.uniqueTradeDates}, 重算=${report.legacyMinutes?.uniqueTradeDates}`);
  }
  if (existing.legacyMinutes?.filesWithPointFirstSeenAt !== report.legacyMinutes?.filesWithPointFirstSeenAt) {
    discrepancies.push(`含有逐点首见时间戳文件数漂移: 报告=${existing.legacyMinutes?.filesWithPointFirstSeenAt}, 重算=${report.legacyMinutes?.filesWithPointFirstSeenAt}`);
  }

  // 来源与粒度分组比较
  const existingGroups = Array.isArray(existing.legacyMinutes?.groups) ? existing.legacyMinutes.groups : [];
  const reportGroups = Array.isArray(report.legacyMinutes?.groups) ? report.legacyMinutes.groups : [];
  const toGroupKey = (g) => `${g.source}|${g.granularity}|${g.pointsPerFile}`;
  const existingGroupMap = new Map(existingGroups.map((g) => [toGroupKey(g), g.files]));
  const reportGroupMap = new Map(reportGroups.map((g) => [toGroupKey(g), g.files]));

  if (existingGroups.length !== reportGroups.length) {
    discrepancies.push(`来源粒度分组数漂移: 报告=${existingGroups.length}, 重算=${reportGroups.length}`);
  }
  for (const [key, files] of reportGroupMap.entries()) {
    const actualFiles = existingGroupMap.get(key);
    if (actualFiles === undefined) {
      discrepancies.push(`缺少来源粒度分组: ${key}`);
    } else if (actualFiles !== files) {
      discrepancies.push(`来源粒度分组 ${key} 文件数漂移: 报告=${actualFiles}, 重算=${files}`);
    }
  }
  for (const key of existingGroupMap.keys()) {
    if (!reportGroupMap.has(key)) {
      discrepancies.push(`包含多余来源粒度分组: ${key}`);
    }
  }

  // 4. 受保护生产数据基线与零写入防护
  if (baselineAudit && baselineAudit.noOriginalDataMutation !== true) {
    discrepancies.push(`受保护数据发生变动: discrepanciesCount=${baselineAudit.discrepancies?.length || 0}`);
  }

  return discrepancies;
}
