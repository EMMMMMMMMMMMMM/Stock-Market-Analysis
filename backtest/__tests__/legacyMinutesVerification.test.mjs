/**
 * 量化行情数据底座 P0-02 旧分钟文件形态、身份与量纲核验定向单测
 * 覆盖实际 923 份文件盘点、自然公历日与时间网格、JSON null 与空值/布尔数值隔离、比对器完整稳定字段拦截、排他写入与基线保护
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  EXPECTED_GRID_5M,
  EXPECTED_GRID_1M,
  isValidCalendarDate,
  isValidHHMM,
  isStrictFiniteNumber,
  inspectTimeGrid,
  inspectSingleMinuteFile,
  inspectLegacyMinutes,
  verifyLegacyMinutesReport,
  classifyBoardCode,
  writeReportExclusively,
} from '../../scripts/verify_legacy_minutes.mjs';
import {
  compareLegacyMappingReports,
  verifyReportAgainstLive,
} from '../../scripts/legacy_minutes_comparator.mjs';

describe('P0-02 旧分钟文件形态、身份与量纲核验定向测试', () => {
  it('应当正确分类标的代码候选板块且不冒充主数据准入', () => {
    expect(classifyBoardCode('600519')).toBe('主板候选');
    expect(classifyBoardCode('000063')).toBe('主板候选');
    expect(classifyBoardCode('510300')).toBe('ETF候选');
    expect(classifyBoardCode('159949')).toBe('ETF候选');
    expect(classifyBoardCode('300750')).toBe('创业板');
    expect(classifyBoardCode('688981')).toBe('科创板');
    expect(classifyBoardCode('999999')).toBe('未知板块候选');
  });

  it('严格校验自然公历日、时分范围、严格有限数值及预期时间网格定义', () => {
    // 1. 自然公历日校验
    expect(isValidCalendarDate('2026-07-29')).toBe(true);
    expect(isValidCalendarDate('2024-02-29')).toBe(true); // 闰年
    expect(isValidCalendarDate('2026-02-29')).toBe(false); // 非闰年
    expect(isValidCalendarDate('2026-02-30')).toBe(false); // 不存在的自然日
    expect(isValidCalendarDate('2026-04-31')).toBe(false);
    expect(isValidCalendarDate('2026-13-01')).toBe(false);

    // 2. 时分 HH:mm 范围校验
    expect(isValidHHMM('09:30')).toBe(true);
    expect(isValidHHMM('15:00')).toBe(true);
    expect(isValidHHMM('10:99')).toBe(false);
    expect(isValidHHMM('24:00')).toBe(false);
    expect(isValidHHMM('9:30')).toBe(false);

    // 3. 严格数值校验（拒绝 null、空串、空白串与布尔值）
    expect(isStrictFiniteNumber(10.5, { allowZero: false })).toBe(true);
    expect(isStrictFiniteNumber(0, { allowZero: true })).toBe(true);
    expect(isStrictFiniteNumber(0, { allowZero: false })).toBe(false);
    expect(isStrictFiniteNumber(null, { allowZero: true })).toBe(false);
    expect(isStrictFiniteNumber(undefined, { allowZero: true })).toBe(false);
    expect(isStrictFiniteNumber(true, { allowZero: true })).toBe(false);
    expect(isStrictFiniteNumber(false, { allowZero: true })).toBe(false);
    expect(isStrictFiniteNumber('', { allowZero: true })).toBe(false);
    expect(isStrictFiniteNumber('   ', { allowZero: true })).toBe(false);

    // 4. 预期网格长度与边界
    expect(EXPECTED_GRID_5M.length).toBe(48);
    expect(EXPECTED_GRID_5M[0]).toBe('09:35');
    expect(EXPECTED_GRID_5M[23]).toBe('11:30');
    expect(EXPECTED_GRID_5M[24]).toBe('13:05');
    expect(EXPECTED_GRID_5M[47]).toBe('15:00');

    expect(EXPECTED_GRID_1M.length).toBe(242);
    expect(EXPECTED_GRID_1M[0]).toBe('09:30');
    expect(EXPECTED_GRID_1M[120]).toBe('11:30');
    expect(EXPECTED_GRID_1M[121]).toBe('13:00');
    expect(EXPECTED_GRID_1M[241]).toBe('15:00');
  });

  it('全量盘点实际 923 份旧分钟文件，核心统计、时间网格与分母完全契合', () => {
    const report = inspectLegacyMinutes();

    expect(report.files).toBe(923);
    expect(report.counts.files).toBe(923);
    expect(report.counts.parsed).toBe(923);
    expect(report.counts.errors).toBe(0);
    expect(report.counts.codeMismatch).toBe(0);
    expect(report.counts.dateMismatch).toBe(0);
    expect(report.counts.invalidCalendarDate).toBe(0);
    expect(report.counts.missingFetchedAt).toBe(0);
    expect(report.counts.invalidFetchedAt).toBe(0);
    expect(report.counts.filesWithGridMismatch).toBe(0);

    // A1 验收准则：242点与48点分开，不合成逐点 firstSeenAt 与 OHLCV
    expect(report.counts.filesWithPointFirstSeenAt).toBe(0);
    expect(report.counts.filesWithOhlcv).toBe(0);
    expect(report.counts.filesWithUnknownVolumeUnit).toBe(923);
    expect(report.meta.unitBasis).toBe('unknown');
    expect(report.meta.ohlcvSynthesized).toBe(false);
    expect(report.meta.pointFirstSeenAtSynthesized).toBe(false);

    // 25 只标的分布
    expect(report.boardCodeHeuristics['主板候选']).toBe(15);
    expect(report.boardCodeHeuristics['ETF候选']).toBe(6);
    expect(report.boardCodeHeuristics['创业板']).toBe(2);
    expect(report.boardCodeHeuristics['科创板']).toBe(2);

    // 三组来源与点数分布
    expect(report.groups).toEqual([
      { source: 'eastmoney-klt5', granularity: '5', points: 48, files: 718 },
      { source: 'tencent-mkline5', granularity: '5', points: 48, files: 106 },
      { source: 'unknown', granularity: 'unknown', points: 242, files: 99 },
    ]);

    expect(report.identityOrDuplicateTimeErrors).toEqual([]);
    expect(report.rows.length).toBe(923);
    expect(report.rows.every((r) => r.gridMatched === true)).toBe(true);
  });

  it('应当准确识别 Codex 预审全部边界样本（不存在自然日、删点47、分钟超范围10:99、同点数错位09:34、null/布尔价量、合法JSON null不中断全集）', () => {
    const seed = JSON.parse(fs.readFileSync('data/minutes/000063/2026-07-29.json', 'utf8'));
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-min-anomalies-'));

    try {
      // 1. 有效对照
      const okPath = path.join(tempDir, 'ok.json');
      fs.writeFileSync(okPath, JSON.stringify(seed));
      const okRes = inspectSingleMinuteFile(okPath, 'ok.json', '000063', '2026-07-29');
      expect(okRes.success).toBe(true);
      expect(okRes.issues).toEqual([]);
      expect(okRes.stats.hasGridMismatch).toBe(0);

      // 2. 不存在的自然日期（如 2026-02-30 与文件名同时一致）
      const badDateFixture = structuredClone(seed);
      badDateFixture.date = '2026-02-30';
      const badDatePath = path.join(tempDir, 'bad_date.json');
      fs.writeFileSync(badDatePath, JSON.stringify(badDateFixture));
      const badDateRes = inspectSingleMinuteFile(badDatePath, 'bad_date.json', '000063', '2026-02-30');
      expect(badDateRes.success).toBe(true);
      expect(badDateRes.issues).toContain('交易日期非有效自然公历日');
      expect(badDateRes.stats.invalidCalendarDate).toBe(1);
      expect(badDateRes.stats.dateMismatch).toBe(1);

      // 3. 缺少一个 5 分钟点（48 点删为 47 点）
      const missingPointFixture = structuredClone(seed);
      missingPointFixture.items.splice(5, 1);
      const missingPointPath = path.join(tempDir, 'missing_point.json');
      fs.writeFileSync(missingPointPath, JSON.stringify(missingPointFixture));
      const missingPointRes = inspectSingleMinuteFile(missingPointPath, 'missing_point.json', '000063', '2026-07-29');
      expect(missingPointRes.success).toBe(true);
      expect(missingPointRes.row.points).toBe(47);
      expect(missingPointRes.issues).toContain('时间网格缺失点');
      expect(missingPointRes.stats.hasGridMismatch).toBe(1);

      // 4. 分钟值超范围（10:99）
      const badMinuteFixture = structuredClone(seed);
      badMinuteFixture.items[5].time = '10:99';
      const badMinutePath = path.join(tempDir, 'bad_minute.json');
      fs.writeFileSync(badMinutePath, JSON.stringify(badMinuteFixture));
      const badMinuteRes = inspectSingleMinuteFile(badMinutePath, 'bad_minute.json', '000063', '2026-07-29');
      expect(badMinuteRes.success).toBe(true);
      expect(badMinuteRes.issues).toContain('存在价格、成交量或时间格式异常点');
      expect(badMinuteRes.stats.hasInvalidPoint).toBe(1);
      expect(badMinuteRes.stats.hasGridMismatch).toBe(1);

      // 5. 网格错位但总点数相同（09:35 替换为 09:34）
      const shiftedGridFixture = structuredClone(seed);
      shiftedGridFixture.items[0].time = '09:34';
      const shiftedGridPath = path.join(tempDir, 'shifted_grid.json');
      fs.writeFileSync(shiftedGridPath, JSON.stringify(shiftedGridFixture));
      const shiftedGridRes = inspectSingleMinuteFile(shiftedGridPath, 'shifted_grid.json', '000063', '2026-07-29');
      expect(shiftedGridRes.success).toBe(true);
      expect(shiftedGridRes.row.points).toBe(48);
      expect(shiftedGridRes.issues).toContain('时间网格缺失点');
      expect(shiftedGridRes.issues).toContain('时间网格存在额外或错位点');
      expect(shiftedGridRes.stats.hasGridMismatch).toBe(1);

      // 6. 空值/布尔/空白价格和成交量
      const nullValFixture = structuredClone(seed);
      nullValFixture.items[0].price = null;
      nullValFixture.items[0].volume = null;
      nullValFixture.items[1].price = '';
      nullValFixture.items[2].volume = true;
      const nullValPath = path.join(tempDir, 'null_val.json');
      fs.writeFileSync(nullValPath, JSON.stringify(nullValFixture));
      const nullValRes = inspectSingleMinuteFile(nullValPath, 'null_val.json', '000063', '2026-07-29');
      expect(nullValRes.success).toBe(true);
      expect(nullValRes.issues).toContain('存在价格、成交量或时间格式异常点');
      expect(nullValRes.stats.hasInvalidPoint).toBe(1);

      // 7. 混合正常文件、JSON语法损坏与合法 JSON null 文件时，不中断全集扫描且分母可对账
      const scanRoot = path.join(tempDir, 'scan_data');
      const codeDir = path.join(scanRoot, '000063');
      fs.mkdirSync(codeDir, { recursive: true });
      fs.writeFileSync(path.join(codeDir, '2026-07-28.json'), JSON.stringify({ ...seed, date: '2026-07-28' }));
      fs.writeFileSync(path.join(codeDir, '2026-07-29.json'), 'null');
      fs.writeFileSync(path.join(codeDir, '2026-07-30.json'), '{ broken json');

      const mixedReport = inspectLegacyMinutes(scanRoot);
      expect(mixedReport.files).toBe(3);
      expect(mixedReport.counts.files).toBe(3);
      expect(mixedReport.counts.parsed).toBe(1);
      expect(mixedReport.counts.errors).toBe(2);
      expect(mixedReport.anomalySamples.length).toBe(2);
      expect(mixedReport.anomalySamples.some((s) => s.reason.includes('JSON根结构无效'))).toBe(true);
      expect(mixedReport.anomalySamples.some((s) => s.reason.includes('JSON解析失败'))).toBe(true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('比对器应当精准拦截被篡改的盘点报告（含抓取时间前移、未知量纲/身份改已验证、价格点冒充OHLCV）', () => {
    const original = inspectLegacyMinutes();

    // 篡改 1: 文件总数
    const forgedFiles = structuredClone(original);
    forgedFiles.files = 916;
    expect(compareLegacyMappingReports(forgedFiles, original).matched).toBe(false);

    // 篡改 2: 伪造已合成逐点首见时刻
    const forgedSeen = structuredClone(original);
    forgedSeen.counts.filesWithPointFirstSeenAt = 10;
    expect(compareLegacyMappingReports(forgedSeen, original).matched).toBe(false);

    // 篡改 3: 篡改单行文件哈希
    const forgedHash = structuredClone(original);
    forgedHash.rows[0].sha256 = '0000000000000000000000000000000000000000000000000000000000000000';
    expect(compareLegacyMappingReports(forgedHash, original).matched).toBe(false);

    // 篡改 4 (Codex 预审反例 1): 抓取时间与已知边界前移至 1900 年
    const forgedFetchedAt = structuredClone(original);
    forgedFetchedAt.rows[0].fetchedAt = '1900-01-01T00:00:00.000Z';
    forgedFetchedAt.fetchedAtRange.first = '1900-01-01T00:00:00.000Z';
    expect(verifyLegacyMinutesReport(forgedFetchedAt).verified).toBe(false);

    // 篡改 5 (Codex 预审反例 2): 未知量纲和证券身份改为已验证
    const forgedMeta = structuredClone(original);
    forgedMeta.meta.unitBasis = 'shares';
    forgedMeta.meta.identityBasis = 'verified';
    expect(verifyLegacyMinutesReport(forgedMeta).verified).toBe(false);

    // 篡改 6 (Codex 预审反例 3): 价格点字段冒充完整 OHLCV
    const forgedOhlcv = structuredClone(original);
    forgedOhlcv.rows[0].pointFields = ['open', 'high', 'low', 'close', 'volume'];
    expect(verifyLegacyMinutesReport(forgedOhlcv).verified).toBe(false);

    // 边界：允许 rows 顺序合理重排但内容不变时通过，缺少顶层字段时拒绝
    const reordered = structuredClone(original);
    reordered.rows.reverse();
    expect(verifyReportAgainstLive(reordered, original).verified).toBe(true);
    expect(compareLegacyMappingReports({}, original).matched).toBe(false);
  });

  it('排他安全写入机制在目标文件存在时应当严格拒绝覆盖', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-min-exclusive-'));
    const testFile = path.join(tempDir, 'output.json');

    try {
      writeReportExclusively(testFile, { test: 1 });
      expect(fs.existsSync(testFile)).toBe(true);

      // 再次写入相同目标，应当抛出拒绝覆盖异常
      expect(() => {
        writeReportExclusively(testFile, { test: 2 });
      }).toThrowError(/拒绝覆盖: 独占新文件已存在/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('独占新报告 legacy_mapping_foundation_p0_r2.json 与历史 r1 报告均应当通过全量只读核验', () => {
    const r2Path = path.resolve('backtest/output_foundation_p0_t002_r2/legacy_mapping_foundation_p0_r2.json');
    const r1Path = path.resolve('backtest/output_foundation_p0_t002/legacy_mapping_foundation_p0.json');
    expect(fs.existsSync(r2Path)).toBe(true);
    expect(fs.existsSync(r1Path)).toBe(true);

    const liveReport = inspectLegacyMinutes();

    const r2Report = JSON.parse(fs.readFileSync(r2Path, 'utf8'));
    const verifyR2 = verifyReportAgainstLive(r2Report, liveReport);
    expect(verifyR2.verified).toBe(true);
    expect(verifyR2.diffs).toEqual([]);

    const r1Report = JSON.parse(fs.readFileSync(r1Path, 'utf8'));
    const verifyR1 = verifyReportAgainstLive(r1Report, liveReport);
    expect(verifyR1.verified).toBe(true);
    expect(verifyR1.diffs).toEqual([]);
  });

  it('受保护生产历史数据与 T001/T002 基线哈希保持 100% 零篡改', () => {
    const baselinePath = path.resolve(
      'backtest/output_foundation_p0_baseline/protected_hashes_baseline.json',
    );
    expect(fs.existsSync(baselinePath)).toBe(true);

    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    let checkedCount = 0;

    for (const [relPath, expectedHash] of Object.entries(baseline)) {
      expect(fs.existsSync(relPath)).toBe(true);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(relPath)).digest('hex');
      expect(actualHash).toBe(expectedHash);
      checkedCount++;
    }

    expect(checkedCount).toBe(991);
  });
});
