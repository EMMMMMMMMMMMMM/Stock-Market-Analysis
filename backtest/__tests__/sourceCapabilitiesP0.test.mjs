/**
 * 量化行情数据底座 P0-03 来源能力、真实小样本与使用范围核验定向单测
 * 覆盖四类行情与事件分离、配额许可费用核验、HTTP 200 不等于批量留存、比对器防篡改、排他写入与基线零污染
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  classifyG0SourceAdmission,
  buildSourceCapabilitiesReport,
  runSourceCapabilitiesP0,
  compareSourceCapabilitiesReports,
} from '../../scripts/verify_source_capabilities_p0.mjs';

describe('P0-03 来源能力、真实小样本与使用范围核验定向单测', () => {
  const rootDir = process.cwd();

  it('A1: 四类行情（1m点、1m OHLCV、5m、日线）及板块成员、公告、公司行为、交易日历严格分离且字段语义可复查', () => {
    const report = buildSourceCapabilitiesReport(rootDir);
    expect(report.categorySeparation.length).toBe(8);

    const byId = Object.fromEntries(report.categorySeparation.map((c) => [c.categoryId, c]));

    // 1m价格点 vs 1m OHLCV 严格区分
    expect(byId.minute_price_point_1m.shape).toBe('price_point');
    expect(byId.minute_price_point_1m.g0CategoryStatus).toBe('observation_only');
    expect(byId.minute_bar_1m_ohlcv.shape).toBe('ohlcv_bar');
    expect(byId.minute_bar_1m_ohlcv.g0CategoryStatus).toBe('observation_only');

    // 5m 与日线区分
    expect(byId.minute_bar_5m_ohlcv.granularity).toBe('5m_bar_48');
    expect(byId.daily_bar.granularity).toBe('1d');
    expect(byId.daily_bar.g0CategoryStatus).toBe('bounded_pilot_only');

    // 板块成员与公告、公司行为、日历
    expect(byId.sector_membership.pointFirstSeenAtStatus).toContain('2026_11_09');
    expect(byId.company_announcement.g0CategoryStatus).toBe('observation_only');
    expect(byId.corporate_action.g0CategoryStatus).toBe('unknown');
    expect(byId.trading_calendar.g0CategoryStatus).toBe('verified_available');
  });

  it('A2 & A3: 0元预算下各源配额、许可、费用逐项核验，HTTP 200 不等于批量留存许可，G0 不放行批量入库', () => {
    const report = buildSourceCapabilitiesReport(rootDir);

    expect(report.meta.monthlyBudgetCny).toBe(0);
    expect(report.meta.purchaseAllowed).toBe(false);
    expect(report.meta.bulkRetentionReleased).toBe(false);
    expect(report.meta.http200EquatedToBulkPermission).toBe(false);
    expect(report.meta.syntheticFixtureTreatedAsRealCapability).toBe(false);

    // 全部供应商均不得将 HTTP 200 等同于批量留存许可
    for (const p of report.providerPermissions) {
      expect(p.monthlyCostCny).toBe(0);
      expect(p.http200MeansBulkPermission).toBe(false);
    }

    const provMap = Object.fromEntries(report.providerPermissions.map((p) => [p.provider, p]));
    expect(provMap.eastmoney.g0AdmissionStatus).toBe('observation_only');
    expect(provMap.tencent.g0AdmissionStatus).toBe('observation_only');
    expect(provMap.baostock.g0AdmissionStatus).toBe('bounded_pilot_only');
    expect(provMap.tonghuashun_ifind.g0AdmissionStatus).toBe('unavailable');
    expect(provMap.tushare_minute_screen.g0AdmissionStatus).toBe('unavailable');

    // G0 来源准入结论
    expect(report.gate.g0SourceAdmissionReleased).toBe(false);
    expect(report.gate.approvedSourcesForBulkRetention).toEqual([]);
    expect(report.gate.intraday1mExecutionReleased).toBe(false);
    expect(report.gate.fullPoolCoverageVerified).toBe(false);
    expect(report.gate.intradayRealTimeArrivalVerified).toBe(false);
    expect(report.gate.liveTradingAuthorized).toBe(false);
    expect(report.gate.noOriginalDataMutation).toBe(true);
  });

  it('G0 准入分类器对各类状态映射准确', () => {
    expect(classifyG0SourceAdmission('local_manual_file', 'trading_calendar', 'verified_2026_current_file')).toBe(
      'verified_available',
    );
    expect(classifyG0SourceAdmission('baostock', 'stock_daily', 'sample_ok_pilot_candidate')).toBe(
      'bounded_pilot_only',
    );
    expect(classifyG0SourceAdmission('baostock', 'minute_bar_1m', 'frequency_rejected')).toBe('unavailable');
    expect(classifyG0SourceAdmission('cnindex', 'sector_members_history', 'requested_month_not_honored')).toBe(
      'unavailable',
    );
    expect(classifyG0SourceAdmission('eastmoney', 'sector_daily', 'probe_failed')).toBe('unknown');
    expect(classifyG0SourceAdmission('tencent', 'minute_bar_1m', 'sample_ok_limited_window')).toBe('observation_only');
  });

  it('比对器应当精准拦截伪造批量留存许可、篡改G0准入或修改历史证据哈希的报告', () => {
    const original = buildSourceCapabilitiesReport(rootDir);

    // 正常自比对通过
    expect(compareSourceCapabilitiesReports(original, original).matched).toBe(true);

    // 反例 1: 将 HTTP 200 伪造为批量留存许可通过
    const fakeHttp = structuredClone(original);
    fakeHttp.meta.http200EquatedToBulkPermission = true;
    expect(compareSourceCapabilitiesReports(fakeHttp, original).matched).toBe(false);

    // 反例 2: 将东财/腾讯 G0 状态篡改为 verified_available
    const fakeProv = structuredClone(original);
    fakeProv.providerPermissions[1].g0AdmissionStatus = 'verified_available';
    expect(compareSourceCapabilitiesReports(fakeProv, original).matched).toBe(false);

    // 反例 3: 篡改 G0 整批放行标志或宣称盘中一分钟已通过
    const fakeGate = structuredClone(original);
    fakeGate.gate.g0SourceAdmissionReleased = true;
    fakeGate.gate.intraday1mExecutionReleased = true;
    expect(compareSourceCapabilitiesReports(fakeGate, original).matched).toBe(false);

    // 反例 4: 篡改历史证据文件 SHA-256
    const fakeDigest = structuredClone(original);
    fakeDigest.historicalEvidenceDigests['backtest/output_data0/source_capabilities.json'] = '0'.repeat(64);
    expect(compareSourceCapabilitiesReports(fakeDigest, original).matched).toBe(false);
  });

  it('排他写入保护与 --verify 模式正常及异常拦截验证', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-p003-exclusive-'));
    const outPath = path.join(tempDir, 'source_capabilities_foundation_p0.json');

    try {
      const writeRes = runSourceCapabilitiesP0({ rootDir, outputFile: outPath });
      expect(writeRes.written).toBe(true);
      expect(fs.existsSync(outPath)).toBe(true);

      // 重复写入相同路径必须抛错拒绝覆盖
      expect(() => {
        runSourceCapabilitiesP0({ rootDir, outputFile: outPath });
      }).toThrowError(/拒绝覆盖: 独占新文件已存在/);

      // --verify 模式对合法落盘报告通过
      const verifyRes = runSourceCapabilitiesP0({ rootDir, verifyOnly: true, outputFile: outPath });
      expect(verifyRes.verified).toBe(true);

      // 篡改落盘报告后 --verify 必须抛错拒绝
      const tampered = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      tampered.gate.g0SourceAdmissionReleased = true;
      const tamperedPath = path.join(tempDir, 'tampered.json');
      fs.writeFileSync(tamperedPath, JSON.stringify(tampered));
      expect(() => {
        runSourceCapabilitiesP0({ rootDir, verifyOnly: true, outputFile: tamperedPath });
      }).toThrowError(/--verify 失败/);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
