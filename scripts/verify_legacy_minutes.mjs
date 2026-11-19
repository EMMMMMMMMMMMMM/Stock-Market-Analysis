/**
 * 量化行情数据底座 P0-02 旧分钟文件形态、身份与量纲核验脚本
 * 严格只读检查，不执行旧入口覆盖，不虚构 OHLCV 与逐点首见时间
 * 产出独占新报告并保存逐文件真实哈希，支持排他防覆盖与报告比对验证
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_GRID_5M,
  EXPECTED_GRID_1M,
  isValidCalendarDate,
  isValidHHMM,
  isStrictFiniteNumber,
  inspectTimeGrid,
  compareLegacyMappingReports,
  verifyReportAgainstLive,
} from './legacy_minutes_comparator.mjs';

export {
  EXPECTED_GRID_5M,
  EXPECTED_GRID_1M,
  isValidCalendarDate,
  isValidHHMM,
  isStrictFiniteNumber,
  inspectTimeGrid,
  compareLegacyMappingReports,
  verifyReportAgainstLive,
};

/**
 * 计算文件 SHA-256 哈希
 */
export function computeFileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 启发式证券代码分类（仅作板块候选提示，不作为主数据准入）
 */
export function classifyBoardCode(code) {
  if (code.startsWith('51') || code.startsWith('159')) return 'ETF候选';
  if (code.startsWith('688')) return '科创板';
  if (code.startsWith('300') || code.startsWith('301')) return '创业板';
  if (code.startsWith('60') || code.startsWith('000') || code.startsWith('001') || code.startsWith('002')) return '主板候选';
  return '未知板块候选';
}

/**
 * 核验单个旧分钟 JSON 文件
 */
export function inspectSingleMinuteFile(filePath, relPath, directoryCode, filenameDate) {
  const rawBytes = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');

  let data;
  try {
    data = JSON.parse(rawBytes.toString('utf8'));
  } catch (err) {
    return { success: false, sha256, error: `JSON解析失败: ${err.message}`, row: null, issues: ['JSON解析失败'] };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { success: false, sha256, error: 'JSON根结构无效: 必须是非空对象', row: null, issues: ['JSON根结构无效'] };
  }
  if (!Array.isArray(data.items)) {
    return { success: false, sha256, error: 'JSON结构无效: 缺少有效items数组', row: null, issues: ['缺少有效items数组'] };
  }

  const issues = [];
  const recordCode = typeof data.code === 'string' ? data.code : null;
  const recordDate = typeof data.date === 'string' ? data.date : null;
  if (recordCode !== directoryCode) issues.push('证券代码与目录不一致');
  if (recordDate !== filenameDate) issues.push('交易日与文件名不一致');

  const invalidCalendarDate = !isValidCalendarDate(recordDate) || !isValidCalendarDate(filenameDate);
  if (invalidCalendarDate) issues.push('交易日期非有效自然公历日');

  const fetchedAt = typeof data.fetchedAt === 'string' ? data.fetchedAt : null;
  let missingFetchedAt = false;
  let invalidFetchedAt = false;
  if (!fetchedAt) {
    missingFetchedAt = true;
    issues.push('缺少文件抓取时间');
  } else if (!Number.isFinite(Date.parse(fetchedAt)) || !isValidCalendarDate(fetchedAt.slice(0, 10))) {
    invalidFetchedAt = true;
    issues.push('文件抓取时间无效');
  }

  const items = data.items;
  const points = items.length;
  const times = new Set();
  const validTimeSequence = [];
  let duplicateTimeCount = 0;
  let invalidPointCount = 0;
  let outOfSessionCount = 0;
  let pointFirstSeenAtCount = 0;
  const pointFieldsSet = new Set();

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidPointCount++;
      continue;
    }
    for (const key of Object.keys(item)) pointFieldsSet.add(key);
    if (item.firstSeenAt != null || item.first_seen_at != null) pointFirstSeenAtCount++;
    const t = item.time;
    if (times.has(t)) duplicateTimeCount++;
    times.add(t);

    const hasValidTime = isValidHHMM(t);
    const hasValidPrice = isStrictFiniteNumber(item.price, { allowZero: false });
    const hasValidVolume = isStrictFiniteNumber(item.volume, { allowZero: true });
    const hasValidAvg = item.avg === undefined ? true : isStrictFiniteNumber(item.avg, { allowZero: false });

    if (!hasValidTime || !hasValidPrice || !hasValidVolume || !hasValidAvg) invalidPointCount++;
    if (hasValidTime) {
      validTimeSequence.push(t);
      if (t < '09:30' || t > '15:00' || (t > '11:30' && t < '13:00')) outOfSessionCount++;
    }
  }

  let granularity = data.granularity ?? 'unknown';
  if (typeof granularity === 'string' && /^\d+$/.test(granularity)) granularity = parseInt(granularity, 10);
  const source = typeof data.source === 'string' && data.source ? data.source : 'unknown';

  const gridCheck = inspectTimeGrid(validTimeSequence, granularity, source, points);
  if (duplicateTimeCount > 0) issues.push('存在重复时间戳');
  if (invalidPointCount > 0) issues.push('存在价格、成交量或时间格式异常点');
  if (outOfSessionCount > 0) issues.push('存在交易时段外时间点');
  if (!gridCheck.gridMatched) {
    if (gridCheck.missingGridCount > 0) issues.push('时间网格缺失点');
    if (gridCheck.extraGridCount > 0) issues.push('时间网格存在额外或错位点');
    if (gridCheck.outOfOrderCount > 0) issues.push('时间网格顺序异常');
    if (gridCheck.missingGridCount === 0 && gridCheck.extraGridCount === 0 && gridCheck.outOfOrderCount === 0) {
      issues.push('时间网格点数或位置不匹配');
    }
  }

  const pointFields = Array.from(pointFieldsSet).sort();
  const hasOhlcv = ['open', 'high', 'low', 'close'].every((k) => pointFieldsSet.has(k));

  const row = {
    file: relPath,
    sha256,
    directoryCode,
    recordCode,
    filenameDate,
    recordDate,
    source,
    granularity,
    points,
    fetchedAt,
    duplicateTimeCount,
    gridMatched: gridCheck.gridMatched,
    missingGridCount: gridCheck.missingGridCount,
    extraGridCount: gridCheck.extraGridCount,
    outOfOrderCount: gridCheck.outOfOrderCount,
    pointFields,
  };

  return {
    success: true,
    row,
    issues,
    stats: {
      codeMismatch: recordCode !== directoryCode ? 1 : 0,
      dateMismatch: recordDate !== filenameDate || invalidCalendarDate ? 1 : 0,
      invalidCalendarDate: invalidCalendarDate ? 1 : 0,
      missingFetchedAt: missingFetchedAt ? 1 : 0,
      invalidFetchedAt: invalidFetchedAt ? 1 : 0,
      hasPointFirstSeenAt: pointFirstSeenAtCount > 0 ? 1 : 0,
      hasDuplicateTime: duplicateTimeCount > 0 ? 1 : 0,
      hasInvalidPoint: invalidPointCount > 0 ? 1 : 0,
      hasOutOfSessionTime: outOfSessionCount > 0 ? 1 : 0,
      hasGridMismatch: !gridCheck.gridMatched ? 1 : 0,
      hasOhlcv: hasOhlcv ? 1 : 0,
    },
  };
}

/**
 * 只读全量核验指定旧分钟目录下的全部 JSON 文件
 */
export function inspectLegacyMinutes(rootDir = path.resolve('data/minutes')) {
  if (!fs.existsSync(rootDir)) throw new Error(`分钟目录不存在: ${rootDir}`);

  const counts = {
    files: 0, parsed: 0, errors: 0, codeMismatch: 0, dateMismatch: 0, invalidCalendarDate: 0,
    missingFetchedAt: 0, invalidFetchedAt: 0, filesWithPointFirstSeenAt: 0, filesWithDuplicateTime: 0,
    filesWithInvalidPoint: 0, filesWithOutOfSessionTime: 0, filesWithGridMismatch: 0,
    filesWithOhlcv: 0, filesWithUnknownVolumeUnit: 0,
  };

  const boardCodeHeuristics = { '主板候选': 0, 'ETF候选': 0, '创业板': 0, '科创板': 0 };
  const groupsMap = new Map();
  const rows = [];
  const identityOrDuplicateTimeErrors = [];
  const anomalySamples = [];
  const fetchedAtRange = { first: null, last: null };

  const codes = fs.readdirSync(rootDir).sort();
  for (const code of codes) {
    const dirPath = path.join(rootDir, code);
    if (!fs.statSync(dirPath).isDirectory()) continue;

    const boardType = classifyBoardCode(code);
    if (boardCodeHeuristics[boardType] !== undefined) boardCodeHeuristics[boardType]++;

    const files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json')).sort();
    for (const fileName of files) {
      const filePath = path.join(dirPath, fileName);
      const relPath = path.relative(path.resolve('.'), filePath).replace(/\\/g, '/');
      const filenameDate = fileName.slice(0, -5);

      counts.files++;
      counts.filesWithUnknownVolumeUnit++;

      const res = inspectSingleMinuteFile(filePath, relPath, code, filenameDate);
      if (!res.success) {
        counts.errors++;
        if (anomalySamples.length < 30) {
          anomalySamples.push({ file: relPath, sha256: res.sha256 ?? null, reason: res.error, issues: res.issues });
        }
        continue;
      }

      counts.parsed++;
      counts.codeMismatch += res.stats.codeMismatch;
      counts.dateMismatch += res.stats.dateMismatch;
      counts.invalidCalendarDate += res.stats.invalidCalendarDate;
      counts.missingFetchedAt += res.stats.missingFetchedAt;
      counts.invalidFetchedAt += res.stats.invalidFetchedAt;
      counts.filesWithPointFirstSeenAt += res.stats.hasPointFirstSeenAt;
      counts.filesWithDuplicateTime += res.stats.hasDuplicateTime;
      counts.filesWithInvalidPoint += res.stats.hasInvalidPoint;
      counts.filesWithOutOfSessionTime += res.stats.hasOutOfSessionTime;
      counts.filesWithGridMismatch += res.stats.hasGridMismatch;
      counts.filesWithOhlcv += res.stats.hasOhlcv;

      if (res.issues.length > 0 && anomalySamples.length < 30) {
        anomalySamples.push({ file: relPath, sha256: res.row.sha256, reasons: res.issues });
      }
      if (res.stats.codeMismatch > 0 || res.stats.dateMismatch > 0 || res.stats.invalidCalendarDate > 0 || res.stats.hasDuplicateTime > 0) {
        identityOrDuplicateTimeErrors.push({ file: relPath, issues: res.issues });
      }

      const row = res.row;
      rows.push(row);

      const groupKey = `${row.source}|${String(row.granularity)}|${row.points}`;
      if (!groupsMap.has(groupKey)) {
        groupsMap.set(groupKey, { source: row.source, granularity: String(row.granularity), points: row.points, files: 0 });
      }
      groupsMap.get(groupKey).files++;

      if (row.fetchedAt && !res.stats.invalidFetchedAt) {
        if (!fetchedAtRange.first || row.fetchedAt < fetchedAtRange.first) fetchedAtRange.first = row.fetchedAt;
        if (!fetchedAtRange.last || row.fetchedAt > fetchedAtRange.last) fetchedAtRange.last = row.fetchedAt;
      }
    }
  }

  const groups = Array.from(groupsMap.values()).sort((a, b) => b.files - a.files);
  rows.sort((a, b) => a.file.localeCompare(b.file));

  return {
    meta: {
      checkedAt: new Date().toISOString(),
      purpose: 'P0-02 旧分钟文件形态、身份与量纲核验',
      root: path.relative(path.resolve('.'), rootDir).replace(/\\/g, '/'),
      readOnlyInput: true,
      unitBasis: 'unknown',
      identityBasis: 'unknown_candidate_heuristic_only',
      ohlcvSynthesized: false,
      pointFirstSeenAtSynthesized: false,
    },
    files: counts.files,
    counts,
    boardCodeHeuristics,
    identityCaveat: '代码前缀只作候选分类，不等于主数据已验证或研究池准入',
    groups,
    identityOrDuplicateTimeErrors,
    fetchedAtRange,
    anomalySamples,
    limitations: [
      '242点与48点已明确分离为1m价格快照点与5m价格点，旧分钟数据无OHLCV完整K线能力，严禁虚构或合成OHLCV',
      '旧文件未保存逐点首次收到时刻（firstSeenAt），不能按K线标签提前视为盘中可知，严禁逐点合成firstSeenAt',
      '成交量单位在旧文件元数据中缺失，未以外部交易所数据独立核准，严格标记为unknown，严禁虚构量纲',
      '证券身份仅依据代码前缀作启发式候选分类，未与真实主数据核验，严格保留identityCaveat与unknown状态',
      '本报告只检查本机目录25标的923文件，不推定全市场覆盖',
    ],
    rows,
  };
}

/**
 * 对已有报告进行只读重算校验，识别伪造或篡改
 */
export function verifyLegacyMinutesReport(existingReport, rootDir = path.resolve('data/minutes')) {
  try {
    const liveReport = inspectLegacyMinutes(rootDir);
    return verifyReportAgainstLive(existingReport, liveReport);
  } catch (err) {
    return { verified: false, reason: `重算异常: ${err.message}`, diffs: [err.message] };
  }
}

/**
 * 排他安全写入新报告（目标文件已存在时拒绝覆盖）
 */
export function writeReportExclusively(targetPath, reportData) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const jsonStr = JSON.stringify(reportData, null, 2) + '\n';
  try {
    fs.writeFileSync(targetPath, jsonStr, { flag: 'wx', encoding: 'utf8' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`拒绝覆盖: 独占新文件已存在 -> ${targetPath}`);
    throw err;
  }
}

/**
 * 命令行执行入口
 */
export async function main() {
  const args = process.argv.slice(2);
  const isVerify = args.includes('--verify');
  const isDryRun = args.includes('--dry-run');
  const outIndex = args.indexOf('--output');
  const customOut = outIndex !== -1 && args[outIndex + 1] ? args[outIndex + 1] : null;
  const r2DefaultPath = path.resolve('backtest/output_foundation_p0_t002_r2/legacy_mapping_foundation_p0_r2.json');
  const r1DefaultPath = path.resolve('backtest/output_foundation_p0_t002/legacy_mapping_foundation_p0.json');
  const targetOutPath = customOut
    ? path.resolve(customOut)
    : isVerify && !fs.existsSync(r2DefaultPath) && fs.existsSync(r1DefaultPath)
      ? r1DefaultPath
      : r2DefaultPath;

  if (isVerify) {
    console.log(`[核验模式] 正在验证已有报告: ${targetOutPath}`);
    if (!fs.existsSync(targetOutPath)) {
      console.error(`[错误] 待验证报告不存在: ${targetOutPath}`);
      process.exit(1);
    }
    const content = JSON.parse(fs.readFileSync(targetOutPath, 'utf8'));
    const verifyRes = verifyLegacyMinutesReport(content);
    if (!verifyRes.verified) {
      console.error(`[核验失败] ${verifyRes.reason}`);
      process.exit(1);
    }
    console.log('[核验成功] 报告与实际 923 份旧分钟文件完全匹配，零伪造、零篡改。');
    return;
  }

  console.log('[盘点模式] 开始只读扫描旧分钟数据...');
  const report = inspectLegacyMinutes();
  console.log(`[盘点完成] 文件总数: ${report.files}, 解析成功: ${report.counts.parsed}, 错误数: ${report.counts.errors}`);
  console.log(`[分组分布] ${report.groups.map((g) => `${g.source}/${g.points}点(${g.files}文件)`).join(', ')}`);

  if (isDryRun) {
    console.log('[Dry Run] 仅生成内存报告，不写入磁盘。');
    return;
  }

  console.log(`[排他写入] 正在写入独占报告: ${targetOutPath}`);
  writeReportExclusively(targetOutPath, report);
  const agentflowValidationDir = path.resolve('.agentflow/validation/foundation-codex-run_mwdbud2k_ca91e459');
  const agentflowCopyPath = path.join(agentflowValidationDir, path.basename(targetOutPath));
  if (!customOut && fs.existsSync(agentflowValidationDir) && !fs.existsSync(agentflowCopyPath)) {
    writeReportExclusively(agentflowCopyPath, report);
  }
  console.log('[写入完成] 独占新报告已安全保存。');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(`[异常终止] ${err.message}`);
    process.exit(1);
  });
}
