/**
 * A股全市场新闻、板块轮动节奏及分批买入研究 · P0 阶段定向验收单测
 * 
 * 验收目标：
 * 1. 产物目录与文件完备性（protocol.json, sources.csv, universe.csv, factor_inventory.csv, source_probes.csv, acceptance.csv, sample_national_day_2025.json）；
 * 2. 协议冻结参数契约（37个月主窗、2012起长序列、20:00截点、3万/30万双资金档、5日主终点、政策两分法半衰期）；
 * 3. 因子盘点完整性（覆盖日线指标、3个策略分支、6个雷达维度、快照与日历、6项增量候选，三类抽象完备）；
 * 4. M1~M6 与 N1~N6 探针记录真实性与字段检测；
 * 5. 2025 国庆试取样例闭环（交易日历端点、原始点位、价格收益与超额、普通周对照、事后数据排除反例）；
 * 6. 验收表四态语义合法性（通过、部分可用、不通过、不适用）与证据链可追溯性。
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v8';
const ROOT_DIR = process.cwd();
const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');

describe('A股轮动研究 P0 启动与协议清单自动化验收', () => {
  it('1. P0-01 / P0-02: 产物文件完整且非空', () => {
    const requiredFiles = [
      path.join(OUTPUT_DIR, 'protocol.json'),
      path.join(OUTPUT_DIR, 'sources.csv'),
      path.join(OUTPUT_DIR, 'universe.csv'),
      path.join(OUTPUT_DIR, 'factor_inventory.csv'),
      path.join(CHECKS_DIR, 'source_probes.csv'),
      path.join(CHECKS_DIR, 'sample_national_day_2025.json'),
      path.join(CHECKS_DIR, 'acceptance.csv'),
    ];

    for (const f of requiredFiles) {
      expect(fs.existsSync(f), `必需产物文件不存在: ${f}`).toBe(true);
      const stat = fs.statSync(f);
      expect(stat.size, `文件不应为空: ${f}`).toBeGreaterThan(100);
    }
  });

  it('2. P0-02 & P0-04: protocol.json 冻结契约核验', () => {
    const raw = fs.readFileSync(path.join(OUTPUT_DIR, 'protocol.json'), 'utf8');
    const protocol = JSON.parse(raw);

    // 协议与窗口
    expect(protocol.protocolVersion).toBe('2.0.0');
    expect(protocol.runId).toBe(RUN_ID);
    expect(protocol.primaryResearchWindow.startDate).toBe('2023-11-20');
    expect(protocol.primaryResearchWindow.endDate).toBe('2026-11-19');
    expect(protocol.primaryResearchWindow.totalMonths).toBe(37);
    expect(protocol.primaryResearchWindow.splitBoundary).toBe('2025-11-19');

    // 10~15 年季节性长序列
    expect(protocol.longHorizonSeasonalityWindow.startDate).toBe('2012-01-01');
    expect(protocol.longHorizonSeasonalityWindow.endDate).toBe('2026-11-19');

    // 决策截点与终点
    expect(protocol.decisionCutoffTime).toBe('20:00:00 Asia/Shanghai');
    expect(protocol.primaryHoldingHorizon).toBe(5);
    expect(protocol.policyHalfLifeVariants.themePolicyHorizon).toBe(2);
    expect(protocol.policyHalfLifeVariants.themePolicySensitivity).toBe(3);
    expect(protocol.policyHalfLifeVariants.implementedPolicyDriftHorizon).toBe(10);

    // 双资金档
    expect(protocol.capitalTiers).toHaveLength(2);
    const tier30k = protocol.capitalTiers.find(t => t.tierId === 'TIER_30K');
    const tier300k = protocol.capitalTiers.find(t => t.tierId === 'TIER_300K');
    expect(tier30k.totalCapital).toBe(30000);
    expect(tier30k.mainlineBudget).toBe(15000);
    expect(tier30k.singleOrderBudget).toBe(7500);
    expect(tier30k.testMinimumCommission).toBe(true);
    expect(tier300k.totalCapital).toBe(300000);
    expect(tier300k.mainlineBudget).toBe(150000);
    expect(tier300k.singleOrderBudget).toBe(75000);
    expect(tier300k.testMinimumCommission).toBe(false);

    // 费用与开盘缺口
    expect(protocol.costSchedule.commissionRate).toBe(0.00025);
    expect(protocol.costSchedule.minCommissionYuan).toBe(5.0);
    expect(protocol.costSchedule.stampDutySellRateEtf).toBe(0.0);
    expect(protocol.costSchedule.stampDutySellRateStock).toBe(0.0005);
    expect(protocol.openGapCutoff.highOpenMaxRatio).toBe(0.03);
    expect(protocol.openGapCutoff.lowOpenMinRatio).toBe(-0.03);

    // 双基准与科技代理
    expect(protocol.benchmarks.map(b => b.code)).toEqual(['000300', '000985']);
    expect(protocol.techProxySector.primaryCode).toBe('801080');
    expect(protocol.techProxySector.sensitivityCode).toBe('801750');
  });

  it('3. P0-02: universe.csv 包含 31 个申万一级行业与双基准', () => {
    const lines = fs.readFileSync(path.join(OUTPUT_DIR, 'universe.csv'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(34); // 表头 + 2基准 + 31行业 + ETF

    const content = lines.join('\n');
    expect(content).toContain('000300');
    expect(content).toContain('000985');
    expect(content).toContain('801200'); // 申万商贸零售
    expect(content).toContain('801780'); // 申万银行
    expect(content).toContain('801080'); // 申万电子 (SW2021)
    expect(content).toContain('801880'); // 申万汽车 (SW2021)
    expect(content).toContain('801750'); // 申万计算机
    expect(content).toContain('510300'); // 沪深300ETF
  });

  it('4. P0-F01: factor_inventory.csv 因子盘点全面性核验', () => {
    const lines = fs.readFileSync(path.join(OUTPUT_DIR, 'factor_inventory.csv'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(28); // 1 header + >=27 factors

    const content = lines.join('\n');
    // 日线引擎 indicators
    expect(content).toContain('FAC_MA20');
    expect(content).toContain('FAC_ATR14');
    expect(content).toContain('FAC_POS60');
    expect(content).toContain('FAC_AMP20');

    // 策略分支
    expect(content).toContain('STRAT_BASE_BREAKOUT');
    expect(content).toContain('STRAT_AMBUSH_PULLBACK');
    expect(content).toContain('STRAT_AMBUSH_LOW_BASE');

    // 板块雷达维度
    expect(content).toContain('SECT_PRICE_SCORE');
    expect(content).toContain('SECT_WIDTH_SCORE');
    expect(content).toContain('SECT_FAKE_BOOM_GATE');

    // 候选快照与催化服务
    expect(content).toContain('CAND_MA20_FILTER');
    expect(content).toContain('CAT_REPORT_WINDOW');

    // 6 项新增候选因子预登记
    expect(content).toContain('DELTA_CATALYST_DAYS_LEFT');
    expect(content).toContain('DELTA_MA20_BREADTH_CHG5');
    expect(content).toContain('DELTA_SECTOR_RS20_RANK');
    expect(content).toContain('DELTA_MKT_TURNOVER_REGIME');
    expect(content).toContain('DELTA_SECTOR_CROWDING_SHARE');
    expect(content).toContain('DELTA_PRE_EVENT_RUNUP');
    expect(content).toContain('EXEC_OPEN_GAP_FILTER');
  });

  it('5. P0-03: source_probes.csv 覆盖 M1~M6 与 N1~N6 全部数据包', () => {
    const lines = fs.readFileSync(path.join(CHECKS_DIR, 'source_probes.csv'), 'utf8').trim().split('\n');
    expect(lines.length).toBe(13); // 1 header + 12 sources (M1~M6, N1~N6)

    const content = lines.join('\n');
    for (let m = 1; m <= 6; m++) {
      expect(content).toContain(`"M${m}"`);
    }
    for (let n = 1; n <= 6; n++) {
      expect(content).toContain(`"N${n}"`);
    }

    // 关键探针结论
    expect(content).toContain('3842.83'); // M3 基准值
    expect(content).toContain('6496'); // M2 申万全量日K
  });

  it('6. P0-05: sample_national_day_2025.json 国庆试取样例与事后排除反例闭环', () => {
    const raw = fs.readFileSync(path.join(CHECKS_DIR, 'sample_national_day_2025.json'), 'utf8');
    const sample = JSON.parse(raw);

    expect(sample.sampleId).toBe('SAMPLE_NATIONAL_DAY_2025_RETAIL');
    expect(sample.status).toBe('VERIFIED_SUCCESS');

    // 日历端点核验
    expect(sample.calendarAnchor.T_minus_10).toBe('2025-09-16');
    expect(sample.calendarAnchor.T_minus_5).toBe('2025-09-23');
    expect(sample.calendarAnchor.T0).toBe('2025-09-30');
    expect(sample.calendarAnchor.T_plus_1).toBe('2025-10-09');
    expect(sample.calendarAnchor.T_plus_5).toBe('2025-10-15');

    // 原始价格点位
    expect(sample.rawPrices['801200']['2025-09-16']).toBe(2442.88);
    expect(sample.rawPrices['801200']['2025-09-23']).toBe(2285.08);
    expect(sample.rawPrices['801200']['2025-09-30']).toBe(2297.25);
    expect(sample.rawPrices['000300']['2025-09-16']).toBe(4523.34);
    expect(sample.rawPrices['000300']['2025-09-30']).toBe(4640.69);

    // 收益与超额计算精度
    const overall = sample.returnsSummary.overall_T10_T0;
    expect(overall.swRetail_801200_pct).toBe(-5.96);
    expect(overall.csi300_000300_pct).toBe(2.59);
    expect(overall.csiAll_000985_pct).toBe(1.46);
    expect(overall.excessOverCSI300_pp).toBe(-8.55);
    expect(overall.excessOverCSIAll_pp).toBe(-7.42);

    // 普通周对照
    expect(sample.ordinaryTwoWeekControl.excessOverCSI300_pp).toBe(2.26);

    // 事后数据反例排除
    expect(sample.postHolidayDataExclusion.isLookAheadLeak).toBe(true);
    expect(sample.postHolidayDataExclusion.exclusionAction).toBe('STRICTLY_EXCLUDED_FROM_PRE_HOLIDAY_SCREENING');
    expect(sample.postHolidayDataExclusion.officialReleaseTimestamp).toBe('2025-11-14T10:00:00+08:00');
  });

  it('7. P0-06: acceptance.csv 满足四态语义与完整证据链', () => {
    const lines = fs.readFileSync(path.join(CHECKS_DIR, 'acceptance.csv'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(11); // 表头 + 10个检查项

    const validStages = new Set(['P0', 'P1', 'P2', 'P3', 'P4', 'P5']);
    const validStates = new Set(['通过', '部分可用', '不通过', '不适用']);
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(',').map(s => s.replace(/^"|"$/g, ''));
      expect(validStages.has(parts[0]), `阶段标记非法: ${parts[0]}`).toBe(true);
      expect(validStates.has(parts[5]), `非法状态语义: ${parts[5]}`).toBe(true);
      expect(parts[6].length, `证据链文件路径不能为空: ${parts[6]}`).toBeGreaterThan(0);
    }
  });
});
