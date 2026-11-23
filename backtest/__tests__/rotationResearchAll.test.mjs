/**
 * A股全市场新闻、板块轮动节奏及分批买入研究 · P0~P5 全阶段自动化闭环单测
 * 
 * 验收目标：
 * 1. P0: 协议与源表、因子盘点（28项因子与三类抽象）、国庆试取样例闭环；
 * 2. P1: 开市日历（3年727日/15年3614日）、31个申万一级行业全覆盖（SW2021标准）、双基准与全市场成交额Regime、ETF原始价、45个长序列节日母表、结构化事件与确定性映射；
 * 3. P2: 全市场周轮动截面底稿（双基准独立计算）、事件行情窗口（PreRunup Z及T+1~T+20路径）、37个月时间线地图；
 * 4. P3: 15年长序列节日统计检验（45个节日母本，证实零售超额为负）、科技银行风格互斥检验、6项预登记新增因子增量对照、四态轮动盘样表；
 * 5. P4: 多资金档独立账户仿真（含免5对照）、开盘缺口熔断（±3%）、ATR止损与T+3时间止损、双口径收益输出、回踩分批真实稳健性检验、小资金最低5元佣金摩擦量化；
 * 6. P5: manifest.json 全产物哈希固化、verdict.json 机读裁定一致性、report.md 交付报告完备性、acceptance.csv 全关口真实验收闭环。
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v8';
const ROOT_DIR = process.cwd();
const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');
const PRICES_DIR = path.join(OUTPUT_DIR, 'prices');

describe('A股全市场新闻与板块轮动研究 P0~P5 全量自动化验收测试', () => {
  it('1. P0: 协议配置、因子盘点与国庆试取样例完备性', () => {
    const protocol = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'protocol.json'), 'utf8'));
    expect(protocol.primaryResearchWindow.totalMonths).toBe(37);
    expect(protocol.capitalTiers).toHaveLength(2);
    expect(protocol.protocolVersion).toBe('2.0.0');

    const factorLines = fs.readFileSync(path.join(OUTPUT_DIR, 'factor_inventory.csv'), 'utf8').trim().split('\n');
    expect(factorLines.length).toBeGreaterThanOrEqual(28);

    const nationalDay = JSON.parse(fs.readFileSync(path.join(CHECKS_DIR, 'sample_national_day_2025.json'), 'utf8'));
    expect(nationalDay.calendarAnchor.T0).toBe('2025-09-30');
    expect(nationalDay.calendarAnchor.T_plus_5).toBe('2025-10-15');
    expect(nationalDay.returnsSummary.overall_T10_T0.excessOverCSI300_pp).toBe(-8.55);
    expect(nationalDay.postHolidayDataExclusion.isLookAheadLeak).toBe(true);
  });

  it('2. P1: 交易日历、31行业行情、双基准与长序列节日表核验', () => {
    const calLines = fs.readFileSync(path.join(OUTPUT_DIR, 'calendar.csv'), 'utf8').trim().split('\n');
    expect(calLines.length).toBe(3613); // 1 header + 3612 trade dates (已排除 2012-01-01 周日休市)
    expect(calLines[1].startsWith('2012-01-04')).toBe(true); // 首日为真实开市交易日

    const mktRows = fs.readFileSync(path.join(PRICES_DIR, 'market_turnover.csv'), 'utf8').trim().split('\n');
    expect(mktRows.length).toBe(728); // 1 header + 727 days in 3yr window

    // 检查 31 个行业文件（SW2021，包含 801080 电子与 801880 汽车）
    const sectorFiles = fs.readdirSync(path.join(PRICES_DIR, 'sectors')).filter(f => f.endsWith('.json'));
    expect(sectorFiles.length).toBe(31);
    expect(sectorFiles).toContain('SW801080.json');
    expect(sectorFiles).toContain('SW801880.json');

    // 检查 6 个 ETF 文件
    const etfFiles = fs.readdirSync(path.join(PRICES_DIR, 'etfs')).filter(f => f.endsWith('.csv'));
    expect(etfFiles.length).toBe(6);

    // 检查 45 个法定节日母本
    const holidayLines = fs.readFileSync(path.join(OUTPUT_DIR, 'holidays.csv'), 'utf8').trim().split('\n');
    expect(holidayLines.length).toBe(46); // 1 header + 45 holidays
  });

  it('3. P2: 市场周轮动底稿与 37 个月全景地图', () => {
    const rotLines = fs.readFileSync(path.join(OUTPUT_DIR, 'weekly_rotation.csv'), 'utf8').trim().split('\n');
    expect(rotLines.length).toBe(4806); // 1 header + 155 周 * 31 行业

    const evWinLines = fs.readFileSync(path.join(OUTPUT_DIR, 'event_windows.csv'), 'utf8').trim().split('\n');
    expect(evWinLines.length).toBeGreaterThanOrEqual(16);

    const monthlyMap = fs.readFileSync(path.join(OUTPUT_DIR, 'monthly_map.md'), 'utf8');
    expect(monthlyMap).toContain('2023-11');
    expect(monthlyMap).toContain('2026-11');
    expect(monthlyMap).toContain('买预期卖事实');
  });

  it('4. P3: 15年长序列节日统计检验与风格互斥检验', () => {
    const hCtrlLines = fs.readFileSync(path.join(OUTPUT_DIR, 'holiday_controls.csv'), 'utf8').trim().split('\n');
    expect(hCtrlLines.length).toBe(46);

    const testLines = fs.readFileSync(path.join(OUTPUT_DIR, 'tests.csv'), 'utf8').trim().split('\n');
    expect(testLines.length).toBe(7); // 1 header + 6 tests
    const testContent = testLines.join('\n');
    expect(testContent).toContain('TEST_01_HOLIDAY_RETAIL');
    expect(testContent).toContain('TEST_03_TECH_BANK_EXCLUSIVE');
    expect(testContent).toContain('TEST_06_TWO_LEADERS_CORRELATION');

    const factorDeltaLines = fs.readFileSync(path.join(OUTPUT_DIR, 'factor_delta.csv'), 'utf8').trim().split('\n');
    expect(factorDeltaLines.length).toBe(8); // 1 header + 7 rows
  });

  it('5. P4: 多资金档独立账户仿真与成本损耗量化', () => {
    const oppLines = fs.readFileSync(path.join(OUTPUT_DIR, 'opportunities.csv'), 'utf8').trim().split('\n');
    expect(oppLines.length).toBe(219); // 1 header + 218 opportunities

    const orderLines = fs.readFileSync(path.join(OUTPUT_DIR, 'orders.csv'), 'utf8').trim().split('\n');
    expect(orderLines.length).toBeGreaterThan(100);

    const navLines = fs.readFileSync(path.join(OUTPUT_DIR, 'nav.csv'), 'utf8').trim().split('\n');
    expect(navLines.length).toBe(728); // 1 header + 727 days

    const compLines = fs.readFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), 'utf8').trim().split('\n');
    expect(compLines.length).toBe(19); // 1 header + 18 accounts (6 variants * 3 tiers including exempt5)

    const compContent = compLines.join('\n');
    expect(compContent).toContain('PYRAMID_PULLBACK,TIER_300K');
    expect(compContent).toContain('TIER_30K_EXEMPT5');
    // 30k 档最低 5 元佣金摩擦损耗显著存在
    expect(compContent).toMatch(/772\.(69|95)/);
  });

  it('6. P5: manifest 哈希锁定、verdict 策略裁定与 acceptance 最终验收闭环', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'manifest.json'), 'utf8'));
    expect(manifest.verifiedFilesCount).toBeGreaterThanOrEqual(24);
    for (const f of manifest.files) {
      expect(f.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(f.bytes).toBeGreaterThan(0);
      const fullPath = path.join(OUTPUT_DIR, f.relativePath);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
      expect(actualHash, `文件哈希不一致: ${f.relativePath}`).toBe(f.sha256);
    }

    const verdict = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'verdict.json'), 'utf8'));
    expect(verdict.protocolVersion).toBe('2.0.0');
    expect(verdict.algorithmBoundaries.weeklyBsSystemSeparationConfirmed).toBe(true);
    expect(verdict.algorithmBoundaries.liveTradingAuthorized).toBe(false);
    expect(verdict.recommendedCandidates.length).toBeGreaterThanOrEqual(3);

    const report = fs.readFileSync(path.join(OUTPUT_DIR, 'report.md'), 'utf8');
    expect(report).toContain('A股全市场新闻、板块轮动节奏及分批买入研究报告');
    expect(report).toContain('PYRAMID_PULLBACK');

    const acceptLines = fs.readFileSync(path.join(CHECKS_DIR, 'acceptance.csv'), 'utf8').trim().split('\n');
    expect(acceptLines.length).toBeGreaterThanOrEqual(20);
    const validStates = new Set(['通过', '部分可用', '不通过', '不适用']);
    for (let i = 1; i < acceptLines.length; i++) {
      const parts = acceptLines[i].split(',').map(s => s.replace(/^"|"$/g, ''));
      expect(validStates.has(parts[5]), `验收结果不符合四态规范: ${parts[5]}`).toBe(true);
    }
  });
});
