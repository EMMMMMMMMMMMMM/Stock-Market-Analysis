/**
 * 量化行情数据底座 P0-02 旧分钟文件核验纯逻辑辅助与报告比对器
 * 纯逻辑模块，负责时间网格定义、自然日与数值校验、规范化对比新旧盘点报告、识别伪造与篡改
 */

/**
 * 构建交易时段分钟时间网格
 * @param {number} stepMinutes 步长（1 或 5）
 * @param {boolean} includeStart 是否包含 09:30 与 13:00 起点（242点含起点，48点5分钟从09:35与13:05开始）
 * @returns {string[]}
 */
function buildTradingGrid(stepMinutes, includeStart) {
  const result = [];
  const morningStart = includeStart ? 9 * 60 + 30 : 9 * 60 + 30 + stepMinutes;
  const morningEnd = 11 * 60 + 30;
  for (let m = morningStart; m <= morningEnd; m += stepMinutes) {
    result.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  const afternoonStart = includeStart ? 13 * 60 : 13 * 60 + stepMinutes;
  const afternoonEnd = 15 * 60;
  for (let m = afternoonStart; m <= afternoonEnd; m += stepMinutes) {
    result.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  }
  return result;
}

export const EXPECTED_GRID_5M = Object.freeze(buildTradingGrid(5, false));
export const EXPECTED_GRID_1M = Object.freeze(buildTradingGrid(1, true));

/**
 * 严格校验 YYYY-MM-DD 是否为真实存在的自然公历日（拦截 2026-02-30 等非法日期）
 */
export function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [yStr, mStr, dStr] = dateStr.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * 严格校验 HH:mm 时分格式与合法数值范围（00:00 ~ 23:59，拦截 10:99 等）
 */
export function isValidHHMM(timeStr) {
  if (typeof timeStr !== 'string' || !/^\d{2}:\d{2}$/.test(timeStr)) return false;
  const hh = Number(timeStr.slice(0, 2));
  const mm = Number(timeStr.slice(3, 5));
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

/**
 * 严格校验数值字段（显式拒绝 null、undefined、布尔值、空串/空白串与非有限值）
 */
export function isStrictFiniteNumber(val, { allowZero = true } = {}) {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'object' || typeof val === 'symbol') {
    return false;
  }
  if (typeof val === 'string' && val.trim() === '') return false;
  if (typeof val !== 'number' && typeof val !== 'string') return false;
  const num = Number(val);
  if (!Number.isFinite(num)) return false;
  return allowZero ? num >= 0 : num > 0;
}

/**
 * 核验时间序列与预期网格是否一致（区分缺失点、额外/错位点与乱序，不伪造未知粒度为已知）
 */
export function inspectTimeGrid(itemTimes, granularity, source, points) {
  let expectedGrid = null;
  if (granularity === 5 || granularity === '5' || source === 'eastmoney-klt5' || source === 'tencent-mkline5') {
    expectedGrid = EXPECTED_GRID_5M;
  } else if (granularity === 1 || granularity === '1' || (granularity === 'unknown' && source === 'unknown') || points === 242) {
    expectedGrid = EXPECTED_GRID_1M;
  } else if (points === 48) {
    expectedGrid = EXPECTED_GRID_5M;
  }

  let outOfOrderCount = 0;
  for (let i = 1; i < itemTimes.length; i++) {
    if (itemTimes[i] < itemTimes[i - 1]) outOfOrderCount++;
  }
  if (!expectedGrid) {
    return { gridMatched: false, missingGridCount: 0, extraGridCount: points, outOfOrderCount };
  }

  const expectedSet = new Set(expectedGrid);
  const actualSet = new Set(itemTimes);
  let missingGridCount = 0;
  for (const t of expectedGrid) {
    if (!actualSet.has(t)) missingGridCount++;
  }
  let extraGridCount = 0;
  for (const t of itemTimes) {
    if (!expectedSet.has(t)) extraGridCount++;
  }

  const exactMatch =
    itemTimes.length === expectedGrid.length &&
    missingGridCount === 0 &&
    extraGridCount === 0 &&
    outOfOrderCount === 0 &&
    itemTimes.every((t, idx) => t === expectedGrid[idx]);

  return { gridMatched: exactMatch, missingGridCount, extraGridCount, outOfOrderCount };
}

/**
 * 严格比对两个核验报告的核心稳定字段与逐文件哈希
 */
export function compareLegacyMappingReports(reportA, reportB) {
  const diffs = [];
  if (!reportA || typeof reportA !== 'object' || !reportB || typeof reportB !== 'object') {
    return { matched: false, diffs: ['比对报告为空或无效'] };
  }

  const requiredTopSections = [
    'meta', 'files', 'counts', 'boardCodeHeuristics', 'identityCaveat',
    'groups', 'identityOrDuplicateTimeErrors', 'fetchedAtRange', 'anomalySamples', 'limitations', 'rows',
  ];
  for (const key of requiredTopSections) {
    if (!(key in reportA)) diffs.push(`报告缺少必要顶层字段: ${key}`);
  }
  if (diffs.length > 0) return { matched: false, diffs };

  const metaA = reportA.meta ?? {};
  const metaB = reportB.meta ?? {};
  const requiredMetaFields = [
    'purpose', 'root', 'readOnlyInput', 'unitBasis', 'identityBasis', 'ohlcvSynthesized', 'pointFirstSeenAtSynthesized',
  ];
  for (const field of requiredMetaFields) {
    if (metaA[field] !== metaB[field]) {
      diffs.push(`元数据契约 ${field} 不匹配: ${metaA[field]} vs ${metaB[field]}`);
    }
  }

  if (reportA.files !== reportB.files) {
    diffs.push(`文件总数不匹配: ${reportA.files} vs ${reportB.files}`);
  }

  const checkCounts = [
    'files', 'parsed', 'errors', 'codeMismatch', 'dateMismatch', 'invalidCalendarDate',
    'missingFetchedAt', 'invalidFetchedAt', 'filesWithPointFirstSeenAt', 'filesWithDuplicateTime',
    'filesWithInvalidPoint', 'filesWithOutOfSessionTime', 'filesWithGridMismatch', 'filesWithOhlcv', 'filesWithUnknownVolumeUnit',
  ];
  const compatZeroFields = new Set(['invalidCalendarDate', 'filesWithGridMismatch']);
  for (const c of checkCounts) {
    const valA = reportA.counts?.[c] === undefined && compatZeroFields.has(c) ? 0 : reportA.counts?.[c];
    const valB = reportB.counts?.[c] === undefined && compatZeroFields.has(c) ? 0 : reportB.counts?.[c];
    if (valA !== valB) {
      diffs.push(`统计字段 ${c} 不匹配: ${reportA.counts?.[c]} vs ${reportB.counts?.[c]}`);
    }
  }

  if (JSON.stringify(reportA.groups ?? []) !== JSON.stringify(reportB.groups ?? [])) {
    diffs.push('分组统计 groups 不匹配');
  }
  if (JSON.stringify(reportA.boardCodeHeuristics ?? {}) !== JSON.stringify(reportB.boardCodeHeuristics ?? {})) {
    diffs.push('板块候选统计 boardCodeHeuristics 不匹配');
  }
  if (reportA.identityCaveat !== reportB.identityCaveat) {
    diffs.push('证券身份提示 identityCaveat 不匹配');
  }

  const rangeA = reportA.fetchedAtRange ?? {};
  const rangeB = reportB.fetchedAtRange ?? {};
  if (rangeA.first !== rangeB.first || rangeA.last !== rangeB.last) {
    diffs.push(`抓取时间全局区间 fetchedAtRange 不匹配: [${rangeA.first}, ${rangeA.last}] vs [${rangeB.first}, ${rangeB.last}]`);
  }
  if (JSON.stringify(reportA.identityOrDuplicateTimeErrors ?? []) !== JSON.stringify(reportB.identityOrDuplicateTimeErrors ?? [])) {
    diffs.push('身份或重复时间异常列表 identityOrDuplicateTimeErrors 不匹配');
  }
  if (JSON.stringify(reportA.anomalySamples ?? []) !== JSON.stringify(reportB.anomalySamples ?? [])) {
    diffs.push('异常样本列表 anomalySamples 不匹配');
  }
  if (JSON.stringify(reportA.limitations ?? []) !== JSON.stringify(reportB.limitations ?? [])) {
    diffs.push('能力限制说明 limitations 不匹配');
  }

  const rowsA = Array.isArray(reportA.rows) ? reportA.rows : [];
  const rowsB = Array.isArray(reportB.rows) ? reportB.rows : [];
  if (rowsA.length !== rowsB.length) {
    diffs.push(`行级条数不匹配: ${rowsA.length} vs ${rowsB.length}`);
  } else {
    const mapB = new Map();
    for (const r of rowsB) {
      if (r && r.file) mapB.set(r.file, r);
    }
    const seenFilesA = new Set();
    for (const rA of rowsA) {
      if (!rA || typeof rA.file !== 'string' || !rA.file) {
        diffs.push('报告A中存在无效行');
        break;
      }
      if (seenFilesA.has(rA.file)) {
        diffs.push(`报告A中存在重复文件行: ${rA.file}`);
        break;
      }
      seenFilesA.add(rA.file);
      const rB = mapB.get(rA.file);
      if (!rB) {
        diffs.push(`报告B中缺失文件行: ${rA.file}`);
        if (diffs.length >= 15) break;
        continue;
      }
      if (rA.sha256 !== rB.sha256) diffs.push(`行 (${rA.file}) sha256 不匹配: ${rA.sha256} vs ${rB.sha256}`);
      if (rA.points !== rB.points) diffs.push(`行 (${rA.file}) points 不匹配: ${rA.points} vs ${rB.points}`);
      if (rA.source !== rB.source) diffs.push(`行 (${rA.file}) source 不匹配: ${rA.source} vs ${rB.source}`);
      if (rA.granularity !== rB.granularity) diffs.push(`行 (${rA.file}) granularity 不匹配: ${rA.granularity} vs ${rB.granularity}`);
      if (rA.directoryCode !== rB.directoryCode || rA.recordCode !== rB.recordCode) diffs.push(`行 (${rA.file}) 证券代码不匹配`);
      if (rA.filenameDate !== rB.filenameDate || rA.recordDate !== rB.recordDate) diffs.push(`行 (${rA.file}) 交易日期不匹配`);
      if (rA.fetchedAt !== rB.fetchedAt) diffs.push(`行 (${rA.file}) fetchedAt 不匹配: ${rA.fetchedAt} vs ${rB.fetchedAt}`);
      if (rA.duplicateTimeCount !== rB.duplicateTimeCount) diffs.push(`行 (${rA.file}) duplicateTimeCount 不匹配`);
      if ((rA.gridMatched ?? true) !== (rB.gridMatched ?? true)) diffs.push(`行 (${rA.file}) gridMatched 不匹配`);
      if ((rA.missingGridCount ?? 0) !== (rB.missingGridCount ?? 0) || (rA.extraGridCount ?? 0) !== (rB.extraGridCount ?? 0)) {
        diffs.push(`行 (${rA.file}) 时间网格缺失/额外点数不匹配`);
      }
      if (JSON.stringify(rA.pointFields ?? []) !== JSON.stringify(rB.pointFields ?? [])) {
        diffs.push(`行 (${rA.file}) pointFields 不匹配: ${JSON.stringify(rA.pointFields)} vs ${JSON.stringify(rB.pointFields)}`);
      }
      if (diffs.length >= 15) break;
    }
  }

  return { matched: diffs.length === 0, diffs };
}

/**
 * 校验已有报告与重算报告的比对结果
 */
export function verifyReportAgainstLive(existingReport, liveReport) {
  const cmp = compareLegacyMappingReports(existingReport, liveReport);
  if (!cmp.matched) {
    return {
      verified: false,
      reason: `报告重算比对发现不一致: ${cmp.diffs.slice(0, 3).join('; ')}`,
      diffs: cmp.diffs,
    };
  }
  return { verified: true, reason: null, diffs: [] };
}
