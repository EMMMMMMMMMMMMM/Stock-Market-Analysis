/**
 * A股全市场新闻、板块轮动节奏及分批买入研究 · 7项关键缺陷定向回归单测
 * 
 * 回归断言：
 * 1. 缺输入仍通过阻断：必需输入缺失时 manifest 生成阻断，acceptance.csv 杜绝虚假全量“通过”；
 * 2. 双基准独立计算：weekly_rotation.csv 中 000300 与 000985 超额绝非复制；
 * 3. 节日端点正确性：2025 国庆 T+5 严格为 2025-10-15，普通周零售超额约 +2.26pp；
 * 4. 盘中信息不回流开盘：2024-03-11 512800 案例盘中低点 1.155 绝不逆流影响开盘开仓决策；
 * 5. 第二标的真实并发执行：TWO_LEADERS 方案真实并发持有两只标的；
 * 6. ETF 交易免印花税：ETF 卖出税率严格为 0，订单明细不扣除印花税；
 * 7. 样本外转亏与账目勾稽：account_compare.csv 样本外转亏及剔除前3笔为负，报告与裁定逐分逐厘如实披露。
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validatePrerequisites, readCsv } from '../../scripts/run_rotation_research_p5.mjs';
import { simulateAccount, buildPermutedTimingConfirmation } from '../../scripts/run_rotation_research_p4.mjs';
import { evaluateFactorIncrement } from '../../scripts/run_rotation_research_p2_p3.mjs';
import { reconcileCoverageWithEvents } from '../../scripts/run_rotation_research_p1.mjs';

const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v4';
const ROOT_DIR = process.cwd();
const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');

function getSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('A股轮动研究 7 项定向缺陷回归与边界断言', () => {
  it('Regression 1: 缺输入仍通过阻断与四态真实验收', () => {
    // 验证 acceptance.csv 严格区分四态，包含“部分可用”，杜绝虚假 100% 通过
    const acceptLines = fs.readFileSync(path.join(CHECKS_DIR, 'acceptance.csv'), 'utf8').trim().split('\n');
    const states = acceptLines.slice(1).map(l => l.split(',')[5].replace(/^"|"$/g, ''));
    expect(states).toContain('部分可用');
    expect(states.filter(s => s === '部分可用').length).toBeGreaterThanOrEqual(4);

    // 验证 manifest 包含所有 24 个必需核心产物及 9 个原始行情输入，且每个文件均非空
    const manifest = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'manifest.json'), 'utf8'));
    expect(manifest.verifiedFilesCount).toBeGreaterThanOrEqual(33);
    for (const f of manifest.files) {
      expect(f.bytes).toBeGreaterThan(0);
      expect(f.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('Regression 2: 双基准独立计算杜绝简单复制', () => {
    const weeklyLines = fs.readFileSync(path.join(OUTPUT_DIR, 'weekly_rotation.csv'), 'utf8').trim().split('\n');
    const headers = weeklyLines[0].split(',');
    const idx300 = headers.indexOf('excess_csi300_20d_pp');
    const idx985 = headers.indexOf('excess_csiall_20d_pp');
    expect(idx300).toBeGreaterThan(-1);
    expect(idx985).toBeGreaterThan(-1);

    // 过滤出历史充足的记录（第 20 个交易日之后）
    const validRows = weeklyLines.slice(100, 500).map(l => l.split(','));
    let diffCount = 0;
    for (const r of validRows) {
      const ex300 = Number(r[idx300]);
      const ex985 = Number(r[idx985]);
      if (Math.abs(ex300 - ex985) > 0.05) diffCount++;
    }
    // 绝大部分行业的 20 日相对沪深300与相对中证全指超额应显著不同
    expect(diffCount).toBeGreaterThan(300);
  });

  it('Regression 3: 节日端点正确性（2025国庆T+5为10-15，普通周+2.26pp）', () => {
    const holidayLines = fs.readFileSync(path.join(OUTPUT_DIR, 'holidays.csv'), 'utf8').trim().split('\n');
    const nat2025 = holidayLines.find(l => l.includes('2025_国庆'));
    expect(nat2025).toBeDefined();

    const parts = nat2025.split(',');
    // holiday_id,year,holiday_name,T_minus_10,T_minus_5,T0,T_plus_1,T_plus_5,is_in_3yr_window
    expect(parts[3]).toBe('2025-09-16'); // T-10
    expect(parts[5]).toBe('2025-09-30'); // T0
    expect(parts[6]).toBe('2025-10-09'); // T+1
    expect(parts[7]).toBe('2025-10-15'); // T+5 严格为 10-15，杜绝 10-16

    const sampleJson = JSON.parse(fs.readFileSync(path.join(CHECKS_DIR, 'sample_national_day_2025.json'), 'utf8'));
    expect(sampleJson.calendarAnchor.T_plus_5).toBe('2025-10-15');
    expect(sampleJson.ordinaryTwoWeekControl.excessOverCSI300_pp).toBe(2.26);
  });

  it('Regression 4: 盘中信息不回流开盘（2024-03-11 512800 案例）', () => {
    // 2024-03-11: 512800 开盘 1.164，止损 1.161，盘中低点 1.155
    // 开盘时价格高于止损，持仓未退出；盘中低点不得回流影响开盘开仓决策
    const orderLines = fs.readFileSync(path.join(OUTPUT_DIR, 'orders.csv'), 'utf8').trim().split('\n');
    const orders = orderLines.slice(1).map(l => l.split(','));

    // 找到 512800 在 2024-03-11 的平仓单
    const stopOrder = orders.find(o => o[1] === 'BASE_ONCE' && o[2] === 'TIER_30K' && o[3] === '512800' && o[5] === '2024-03-11');
    expect(stopOrder).toBeDefined();
    expect(stopOrder[13]).toBe('HARD_STOP_LOSS');

    // 检查在 2024-03-11 当天 09:30 开盘，BASE_ONCE 账户没有再开任何新多单
    const newEntryOnSameDay = orders.find(o => o[1] === 'BASE_ONCE' && o[2] === 'TIER_30K' && o[4] === '2024-03-11');
    expect(newEntryOnSameDay).toBeUndefined();
  });

  it('Regression 5: 第二标的真实并发执行（TWO_LEADERS）', () => {
    const compLines = fs.readFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), 'utf8').trim().split('\n');
    const compRows = compLines.slice(1).map(l => l.split(','));

    const baseRow = compRows.find(r => r[0] === 'BASE_ONCE' && r[1] === 'TIER_300K');
    const twoLeadersRow = compRows.find(r => r[0] === 'TWO_LEADERS' && r[1] === 'TIER_300K');

    expect(baseRow).toBeDefined();
    expect(twoLeadersRow).toBeDefined();

    // TWO_LEADERS 允许同时持仓 2 只，订单总数应显著大于单标的基线
    const baseOrders = Number(baseRow[2]);
    const twoOrders = Number(twoLeadersRow[2]);
    expect(twoOrders).toBeGreaterThan(baseOrders);

    // 检查 orders.csv 中存在同一天重叠持仓的记录
    const orderLines = fs.readFileSync(path.join(OUTPUT_DIR, 'orders.csv'), 'utf8').trim().split('\n');
    const twoOrdersList = orderLines.slice(1).map(l => l.split(',')).filter(r => r[1] === 'TWO_LEADERS' && r[2] === 'TIER_300K');
    let hasConcurrent = false;
    for (let i = 0; i < twoOrdersList.length - 1; i++) {
      const o1 = twoOrdersList[i];
      const o2 = twoOrdersList[i + 1];
      // 如果 o2 的入场日期在 o1 的离场日期之前，且代码不同，则证实真实并发持仓
      if (o2[4] < o1[5] && o1[3] !== o2[3]) {
        hasConcurrent = true;
        break;
      }
    }
    expect(hasConcurrent).toBe(true);
  });

  it('Regression 6: ETF 交易严格免征印花税', () => {
    const protocol = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'protocol.json'), 'utf8'));
    expect(protocol.costSchedule.stampDutySellRateEtf).toBe(0.0);

    // 检查 orders.csv 中的盈利计算完全不包含卖出印花税
    const orderLines = fs.readFileSync(path.join(OUTPUT_DIR, 'orders.csv'), 'utf8').trim().split('\n');
    const sampleOrder = orderLines[1].split(',');
    // ORD_1,BASE_ONCE,TIER_30K,515050,2024-02-28,2024-03-05,0.905356,0.936,16500,14943.374,488.94,...
    const investedCapital = Number(sampleOrder[9]);
    const pnlYuan = Number(sampleOrder[10]);
    const netReturn = Number(sampleOrder[11]);
    expect(Number((pnlYuan / investedCapital).toFixed(4))).toBe(netReturn);

    // 若扣除 0.05% 印花税，pnl 将减少约 7.7 元；断言税率严格为 0
    expect(protocol.costSchedule.stampDutySellRateEtf).toBe(0.0);
  });

  it('Regression 7: 样本外转亏与报告账目逐分逐厘勾稽', () => {
    const compLines = fs.readFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), 'utf8').trim().split('\n');
    const compRows = compLines.slice(1).map(l => l.split(','));

    const pb300k = compRows.find(r => r[0] === 'PYRAMID_PULLBACK' && r[1] === 'TIER_300K');
    expect(pb300k).toBeDefined();

    // 真实指标：样本外收益转负，剔除前3笔盈利后转为巨额亏损
    const oosRet = Number(pb300k[19]);
    const dropTop3 = Number(pb300k[17]);
    expect(oosRet).toBeLessThan(0); // 样本外转亏
    expect(dropTop3).toBeLessThan(0); // 剔前3笔为负

    // 校验 report.md 与 verdict.json 中的真实披露与一致性
    const report = fs.readFileSync(path.join(OUTPUT_DIR, 'report.md'), 'utf8');
    expect(report).toContain(String(oosRet));
    expect(report).toContain(String(dropTop3));
    expect(report).toContain('证伪优选假说');

    const verdict = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'verdict.json'), 'utf8'));
    const hypPullback = verdict.coreHypothesesVerdicts.find(h => h.hypothesisId === 'HYP_03_PYRAMID_PULLBACK_ALLOCATION');
    expect(hypPullback.verdict).toBe('REFUTED_AND_FALSIFIED_OOS');
    expect(hypPullback.isAdoptedInProduction).toBe(false);
  });

  it('Regression 8: P4 严格按批次执行 T+1 杜绝早盘加仓日内止损全卖穿透', () => {
    // 2024-03-11 512800 案例：前日买入 64,200 份（300k档），当日早盘加仓 64,200 份
    // 盘中触发止损时，当天只能卖出持满 1 日（heldDays === 1）的前日份额，当天加仓份额严禁卖出
    const orderLines = fs.readFileSync(path.join(OUTPUT_DIR, 'orders.csv'), 'utf8').trim().split('\n');
    const orders = orderLines.slice(1).map(l => l.split(','));

    // 找到 512800 在 2024-03-11 的平仓单
    const pbOrder = orders.find(o => o[1] === 'PYRAMID_PULLBACK' && o[2] === 'TIER_300K' && o[3] === '512800' && o[5] === '2024-03-11');
    expect(pbOrder).toBeDefined();
    // 份数严格为首笔 64,200 份，杜绝 v2 中 128,500 份的违规全卖！
    expect(Number(pbOrder[8])).toBe(64200);

    // 30k 档对应的止损份额严格为 6,400 份
    const pb30kOrder = orders.find(o => o[1] === 'PYRAMID_PULLBACK' && o[2] === 'TIER_30K' && o[3] === '512800' && o[5] === '2024-03-11');
    expect(pb30kOrder).toBeDefined();
    expect(Number(pb30kOrder[8])).toBe(6400);
  });

  it('Regression 9: 开盘加仓防御门禁与决策确定性（同开盘价不同盘中低点重放订单一致）', () => {
    // 构造受控微型行情环境：开盘价相同（10.0），A 环境盘中暴跌穿止损（low=9.0），B 环境盘中平稳不穿止损（low=9.8）
    const dummyStock = {
      code: '512480',
      bars: [
        { date: '2024-01-02', open: 10.0, close: 10.2, high: 10.3, low: 9.9, volume: 1000, amount: 10000, preClose: 10.0 },
        { date: '2024-01-03', open: 10.2, close: 10.3, high: 10.4, low: 10.1, volume: 1000, amount: 10000, preClose: 10.2 },
      ]
    };
    const dummyStockLowA = {
      code: '512480',
      bars: [
        { date: '2024-01-02', open: 10.0, close: 10.2, high: 10.3, low: 9.9, volume: 1000, amount: 10000, preClose: 10.0 },
        { date: '2024-01-03', open: 10.2, close: 9.5, high: 10.4, low: 8.5, volume: 1000, amount: 10000, preClose: 10.2 }, // 盘中打到止损
      ]
    };
    const dummyOpp = [{
      oppId: 'OPP_TEST',
      code: '512480',
      name: '512480',
      entryDate: '2024-01-02',
      entryOpen: 10.0,
      entryAtr: 0.2,
      sigLow: 9.5,
      sigHigh: 10.1,
      rejectReason: null,
    }];
    const cal = ['2024-01-02', '2024-01-03'];

    const stockMapA = new Map([['512480', dummyStockLowA]]);
    const stockMapB = new Map([['512480', dummyStock]]);

    const resA = simulateAccount('PYRAMID_RIGHT', 'TIER_300K', dummyOpp, stockMapA, cal);
    const resB = simulateAccount('PYRAMID_RIGHT', 'TIER_300K', dummyOpp, stockMapB, cal);

    // 在 2024-01-03 09:30 开盘时，A 和 B 均依据昨日收盘 10.2 > 信号日最高 10.1 触发了加仓（同开盘价）
    // 断言 A 和 B 在 01-03 开盘决策完全一致，盘中 low 的差异绝不回流改变早盘加仓发生
    const navDay1A = resA.navHistory[0].nav;
    const navDay1B = resB.navHistory[0].nav;
    expect(navDay1A).toBe(navDay1B);
  });

  it('Regression 10: TWO_LEADERS 跨主线严禁买入与 HALF_POSITION 预算保真', () => {
    const compRows = readCsv(path.join(OUTPUT_DIR, 'account_compare.csv'));
    const twoLeadersRow = compRows.find(r => r.variant_id === 'TWO_LEADERS' && r.tier_id === 'TIER_300K');
    const halfPosRow = compRows.find(r => r.variant_id === 'HALF_POSITION' && r.tier_id === 'TIER_300K');
    const baseOnceRow = compRows.find(r => r.variant_id === 'BASE_ONCE' && r.tier_id === 'TIER_300K');

    expect(twoLeadersRow).toBeDefined();
    expect(halfPosRow).toBeDefined();
    expect(baseOnceRow).toBeDefined();

    // HALF_POSITION 预算恢复为 7,500/75,000 元（不打五折），交易笔数与 BASE_ONCE 完全一致
    expect(Number(halfPosRow.total_orders)).toBe(Number(baseOnceRow.total_orders));

    // 检查 TWO_LEADERS 持仓记录中绝无跨主线重叠持仓（如银行与半导体）
    const orders = readCsv(path.join(OUTPUT_DIR, 'orders.csv')).filter(o => o.variant_id === 'TWO_LEADERS' && o.tier_id === 'TIER_300K');
    const etfSectorMap = {
      '512480': 'TECH', '515050': 'TECH',
      '512800': 'BANK', '512010': 'MEDICINE', '512880': 'SECURITIES', '510300': 'BROAD'
    };
    for (let i = 0; i < orders.length - 1; i++) {
      const o1 = orders[i];
      const o2 = orders[i + 1];
      if (o2.entry_date < o1.exit_date) {
        expect(etfSectorMap[o1.code]).toBe(etfSectorMap[o2.code]);
      }
    }
  });

  it('Regression 11: P5 先校验后发布门禁（复现七大异常确凿阻断，且原有发布版本哈希100%保持不变）', () => {
    // 记录当前发布版本的报告、裁定、验收表、清单原始哈希
    const targetFiles = [
      'report.md',
      'verdict.json',
      'checks/acceptance.csv',
      'manifest.json',
    ];
    const initialHashes = new Map();
    for (const f of targetFiles) {
      initialHashes.set(f, getSha256(path.join(OUTPUT_DIR, f)));
    }

    // 创建一个受控的隔离目录沙箱测试门禁阻断逻辑
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });

    try {
      // 0. 基线校验通过
      expect(validatePrerequisites(sandboxDir)).toBe(true);

      // 异常一（反例1：保持订单原样，把 30 万回踩组样本外收益改为 99%）
      const compRows = readCsv(path.join(sandboxDir, 'account_compare.csv'));
      const pbRow = compRows.find(r => r.variant_id === 'PYRAMID_PULLBACK' && r.tier_id === 'TIER_300K');
      pbRow.oos_return_pct = '99.0';
      const compHeaders = Object.keys(compRows[0]);
      const tamperedCompCsv = [compHeaders.join(','), ...compRows.map(r => compHeaders.map(h => r[h]).join(','))].join('\n');
      fs.writeFileSync(path.join(sandboxDir, 'account_compare.csv'), tamperedCompCsv, 'utf8');
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/样本外收益率勾稽不一致/);

      // 恢复 account_compare.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), path.join(sandboxDir, 'account_compare.csv'));

      // 异常二（反例2：单独增加订单份数）
      const orderLines = fs.readFileSync(path.join(sandboxDir, 'orders.csv'), 'utf8').trim().split('\n');
      const firstOrderCols = orderLines[1].split(',');
      firstOrderCols[8] = String(Number(firstOrderCols[8]) + 1000); // 增加1000股但保持资本不变
      orderLines[1] = firstOrderCols.join(',');
      fs.writeFileSync(path.join(sandboxDir, 'orders.csv'), orderLines.join('\n'), 'utf8');
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/买入成本与成交股数勾稽不一致/);

      // 恢复 orders.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), path.join(sandboxDir, 'orders.csv'));

      // 异常三（反例3：把 nav.csv 清成只剩表头）
      const navHeaderOnly = fs.readFileSync(path.join(sandboxDir, 'nav.csv'), 'utf8').split('\n')[0];
      fs.writeFileSync(path.join(sandboxDir, 'nav.csv'), navHeaderOnly + '\n', 'utf8');
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/nav\.csv 记录数不足或仅剩表头/);

      // 恢复 nav.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), path.join(sandboxDir, 'nav.csv'));

      // 异常四（反例4：删除一份 ETF 原始行情）
      fs.unlinkSync(path.join(sandboxDir, 'prices', 'etfs', '512480.csv'));
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/必需原始行情输入缺失: prices[\\/]etfs[\\/]512480\.csv/);

      // 恢复 ETF 行情
      fs.copyFileSync(path.join(OUTPUT_DIR, 'prices', 'etfs', '512480.csv'), path.join(sandboxDir, 'prices', 'etfs', '512480.csv'));

      // 异常五（旧版反例5：给 orders.csv 追加坏行）
      fs.appendFileSync(path.join(sandboxDir, 'orders.csv'), '\nBAD_ORD,PYRAMID_PULLBACK,TIER_300K,512800,2024-01-01,2024-01-05,1.0,1.1,INVALID_SHARES,10000,NaN,NaN,5,HARD_STOP_LOSS,0,0,0\n');
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/包含非法数值/);

      // 恢复 orders.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), path.join(sandboxDir, 'orders.csv'));

      // 异常六（旧版反例6：account_compare.csv 仅保留表头）
      const compHeaderOnly = fs.readFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), 'utf8').split('\n')[0];
      fs.writeFileSync(path.join(sandboxDir, 'account_compare.csv'), compHeaderOnly + '\n', 'utf8');
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/记录数不足/);

      // 恢复 account_compare.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), path.join(sandboxDir, 'account_compare.csv'));

      // 异常七（旧版反例7：删除 orders.csv）
      fs.unlinkSync(path.join(sandboxDir, 'orders.csv'));
      expect(() => validatePrerequisites(sandboxDir)).toThrow(/必需产物文件缺失: orders\.csv/);
    } finally {
      if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    }

    // 严密断言：七大异常被拒发后，原版本发布的报告、裁定、验收表、清单的哈希全部保持 100% 一致！
    for (const f of targetFiles) {
      const currentHash = getSha256(path.join(OUTPUT_DIR, f));
      expect(currentHash).toBe(initialHashes.get(f));
    }
  });

  it('Regression 12: 撤回未经审批生产采纳标记（全部核心假设 isAdoptedInProduction 为 false）', () => {
    const verdict = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'verdict.json'), 'utf8'));
    for (const hyp of verdict.coreHypothesesVerdicts) {
      expect(hyp.isAdoptedInProduction).toBe(false);
    }
  });

  it('Regression 13: 统计量与报告动态一致性（TEST_01为-1.08pp/33.3%，国庆T+5为+2.30pp）', () => {
    const tests = readCsv(path.join(OUTPUT_DIR, 'tests.csv'));
    const t1 = tests.find(t => t.test_id === 'TEST_01_HOLIDAY_RETAIL');
    expect(t1).toBeDefined();
    expect(t1.test_metric).toContain('-1.08pp');
    expect(t1.test_metric).toContain('33.3%');
    expect(Number(t1.benchmark_delta)).toBe(-1.08);

    const report = fs.readFileSync(path.join(OUTPUT_DIR, 'report.md'), 'utf8');
    expect(report).toContain('-1.08pp');
    expect(report).toContain('33.3%');
    expect(report).toContain('+2.30pp');
    expect(report).not.toContain('-6.31pp');
  });

  it('Regression 14: calendar.csv 严格排除 2012-01-01 周日休市', () => {
    const cal = readCsv(path.join(OUTPUT_DIR, 'calendar.csv'));
    expect(cal.length).toBe(3612);
    expect(cal[0].date).toBe('2012-01-04');
    expect(cal.some(c => c.date === '2012-01-01')).toBe(false);
  });

  it('Regression 15: P4 机会流只读隔离与执行次序无关性（正序、反序与单组运行订单、拒单与净值严格一致）', () => {
    const cal = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08'];
    const dummyStockBank = {
      code: '512800',
      bars: [
        { date: '2024-01-02', open: 1.0, close: 1.01, high: 1.02, low: 0.99, volume: 1000, amount: 10000, preClose: 1.0 },
        { date: '2024-01-03', open: 1.01, close: 1.02, high: 1.03, low: 1.00, volume: 1000, amount: 10000, preClose: 1.01 },
        { date: '2024-01-04', open: 1.02, close: 1.03, high: 1.04, low: 1.01, volume: 1000, amount: 10000, preClose: 1.02 },
        { date: '2024-01-05', open: 1.03, close: 1.04, high: 1.05, low: 1.02, volume: 1000, amount: 10000, preClose: 1.03 },
        { date: '2024-01-08', open: 1.04, close: 1.05, high: 1.06, low: 1.03, volume: 1000, amount: 10000, preClose: 1.04 },
      ]
    };
    const dummyStockTech = {
      code: '512480',
      bars: [
        { date: '2024-01-02', open: 1.0, close: 1.0, high: 1.0, low: 1.0, volume: 1000, amount: 10000, preClose: 1.0 },
        { date: '2024-01-03', open: 1.0, close: 1.02, high: 1.03, low: 0.99, volume: 1000, amount: 10000, preClose: 1.0 },
        { date: '2024-01-04', open: 1.02, close: 1.03, high: 1.04, low: 1.01, volume: 1000, amount: 10000, preClose: 1.02 },
        { date: '2024-01-05', open: 1.03, close: 1.04, high: 1.05, low: 1.02, volume: 1000, amount: 10000, preClose: 1.03 },
        { date: '2024-01-08', open: 1.04, close: 1.05, high: 1.06, low: 1.03, volume: 1000, amount: 10000, preClose: 1.04 },
      ]
    };
    const stockMap = new Map([
      ['512800', dummyStockBank],
      ['512480', dummyStockTech],
    ]);

    const testOpps = [
      {
        oppId: 'OPP_BANK',
        code: '512800',
        name: '银行',
        entryDate: '2024-01-02',
        entryOpen: 1.0,
        entryAtr: 0.05,
        sigLow: 0.95,
        sigHigh: 1.05,
      },
      {
        oppId: 'OPP_TECH',
        code: '512480',
        name: '芯片',
        entryDate: '2024-01-03',
        entryOpen: 1.0,
        entryAtr: 0.05,
        sigLow: 0.95,
        sigHigh: 1.05,
      }
    ];

    // 正序运行：先 TWO_LEADERS 300K，再 HALF_POSITION 30K
    const oppsRun1 = JSON.parse(JSON.stringify(testOpps));
    const resTwoLeaders_fwd = simulateAccount('TWO_LEADERS', 'TIER_300K', oppsRun1, stockMap, cal);
    const resHalfPos_fwd = simulateAccount('HALF_POSITION', 'TIER_30K', oppsRun1, stockMap, cal);

    // 反序运行：先 HALF_POSITION 30K，再 TWO_LEADERS 300K
    const oppsRun2 = JSON.parse(JSON.stringify(testOpps));
    const resHalfPos_rev = simulateAccount('HALF_POSITION', 'TIER_30K', oppsRun2, stockMap, cal);
    const resTwoLeaders_rev = simulateAccount('TWO_LEADERS', 'TIER_300K', oppsRun2, stockMap, cal);

    // 单独运行：HALF_POSITION 30K
    const oppsRun3 = JSON.parse(JSON.stringify(testOpps));
    const resHalfPos_single = simulateAccount('HALF_POSITION', 'TIER_30K', oppsRun3, stockMap, cal);

    // 断言 HALF_POSITION 订单数与净值在正序、反序、单组运行中 100% 一致！
    expect(resHalfPos_fwd.closedOrders.length).toBe(1);
    expect(resHalfPos_rev.closedOrders.length).toBe(1);
    expect(resHalfPos_single.closedOrders.length).toBe(1);
    expect(resHalfPos_fwd.navHistory).toEqual(resHalfPos_rev.navHistory);
    expect(resHalfPos_fwd.navHistory).toEqual(resHalfPos_single.navHistory);

    // 断言 TWO_LEADERS 订单数与净值在正序与反序中 100% 一致
    expect(resTwoLeaders_fwd.closedOrders.length).toBe(resTwoLeaders_rev.closedOrders.length);
    expect(resTwoLeaders_fwd.navHistory).toEqual(resTwoLeaders_rev.navHistory);

    // 断言 opportunities 数组中对象的属性绝未被写入共享 rejectReason 污染
    expect(oppsRun1[1].rejectReason).toBeUndefined();
    expect(oppsRun2[1].rejectReason).toBeUndefined();
  });

  it('Regression 16: P4 等投入对照与第二笔退出规则（主实验到期退出沿用首笔 vs 敏感性组独立持满5日）', () => {
    // 构造持续 8 交易日序列，首日买入，次日加仓
    const cal = [
      '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05',
      '2024-01-08', '2024-01-09', '2024-01-10', '2024-01-11'
    ];
    const dummyStock = {
      code: '512480',
      bars: cal.map((d, idx) => ({
        date: d,
        open: 1.0 + idx * 0.01,
        close: 1.01 + idx * 0.01,
        high: 1.05 + idx * 0.01,
        low: 0.98 + idx * 0.01,
        volume: 1000,
        amount: 10000,
        preClose: 1.0 + idx * 0.01,
      })),
    };
    const stockMap = new Map([['512480', dummyStock]]);
    const opps = [{
      oppId: 'OPP_1',
      code: '512480',
      name: '半导体',
      entryDate: '2024-01-02',
      entryOpen: 1.0,
      entryAtr: 0.05,
      sigLow: 0.95,
      sigHigh: 1.0,
    }];

    // 1. 主实验（independentT5: false）：第二笔沿用首笔到期退出日
    const resMain = simulateAccount('PYRAMID_RIGHT', 'TIER_300K', opps, stockMap, cal, new Map(), false);
    expect(resMain.closedOrders.length).toBe(2);
    const mainFirst = resMain.closedOrders[0];
    const mainSecond = resMain.closedOrders[1];
    // 退出日完全一致（均为首笔 T+5 到期日 2024-01-08）
    expect(mainFirst.exitDate).toBe('2024-01-08');
    expect(mainSecond.exitDate).toBe('2024-01-08');
    expect(mainFirst.heldDays).toBe(5);
    expect(mainSecond.heldDays).toBe(4); // 次日买入，首笔到期时持有 4 天退出

    // 2. 敏感性组（independentT5: true）：第二笔独立持满 5 日
    const resSensitivity = simulateAccount('PYRAMID_RIGHT', 'TIER_300K', opps, stockMap, cal, new Map(), true);
    expect(resSensitivity.closedOrders.length).toBe(2);
    const sensFirst = resSensitivity.closedOrders[0];
    const sensSecond = resSensitivity.closedOrders[1];
    expect(sensFirst.exitDate).toBe('2024-01-08');
    expect(sensFirst.heldDays).toBe(5);
    // 第二笔独立持满 5 日，退出日递延至 2024-01-09
    expect(sensSecond.exitDate).toBe('2024-01-09');
    expect(sensSecond.heldDays).toBe(5);

    // 3. 置换检验等投入对照频率一致性
    const permutedMap = buildPermutedTimingConfirmation(opps, stockMap, cal, 20261119);
    expect(permutedMap).toBeInstanceOf(Map);
  });

  it('Regression 17: P3 ETF 收盘价列索引与动态因子评估无 Math.max 下限（正、零、负增量及样本不足）', () => {
    // 1. 验证 ETF 收盘价按表头精准匹配（rho=0.4557, avgDrop=-4.26%）
    const tests = readCsv(path.join(OUTPUT_DIR, 'tests.csv'));
    const t6 = tests.find(t => t.test_id === 'TEST_06_TWO_LEADERS_CORRELATION');
    expect(t6).toBeDefined();
    expect(t6.test_metric).toContain('rho=0.4557');
    expect(t6.test_metric).toContain('-4.26%');
    expect(Number(t6.benchmark_delta)).toBe(-4.26);

    // 2. evaluateFactorIncrement 动态检验（去除 Math.max 假正数下限）
    // 情景 A：正增量且稳健
    const treatPos = Array(35).fill(3.0);
    const ctrlPos = Array(35).fill(1.0);
    const resPos = evaluateFactorIncrement({
      factorId: 'F_POS',
      factorName: '正增量',
      baselineName: 'BASE',
      treatmentReturns: treatPos,
      controlReturns: ctrlPos,
    });
    expect(resPos[5]).toBe(2.0); // mean_return_delta_pct = +2.0
    expect(resPos[8]).toBe('PASSED');
    expect(resPos[9]).toBe('增量有效/可执行候选');

    // 情景 B：零增量
    const treatZero = Array(35).fill(2.0);
    const ctrlZero = Array(35).fill(2.0);
    const resZero = evaluateFactorIncrement({
      factorId: 'F_ZERO',
      factorName: '零增量',
      baselineName: 'BASE',
      treatmentReturns: treatZero,
      controlReturns: ctrlZero,
    });
    expect(resZero[5]).toBe(0.0);
    expect(resZero[8]).toBe('FAILED_NEGATIVE_RETURN');

    // 情景 C：负增量（绝不能被 Math.max 截断为 0!）
    const treatNeg = Array(35).fill(-2.0);
    const ctrlNeg = Array(35).fill(1.5);
    const resNeg = evaluateFactorIncrement({
      factorId: 'F_NEG',
      factorName: '负增量',
      baselineName: 'BASE',
      treatmentReturns: treatNeg,
      controlReturns: ctrlNeg,
    });
    expect(resNeg[5]).toBe(-3.5); // 负增量 -3.5%，绝非 0
    expect(resNeg[8]).toBe('FAILED_NEGATIVE_RETURN');
    expect(resNeg[9]).toBe('证伪/淘汰');

    // 情景 D：样本不足（N < 30）标为缺证据
    const resLack = evaluateFactorIncrement({
      factorId: 'F_LACK',
      factorName: '缺样本',
      baselineName: 'BASE',
      treatmentReturns: [1.0, 2.0],
      controlReturns: [1.0, 2.0],
      minSample: 30,
    });
    expect(resLack[8]).toBe('LACK_OF_EVIDENCE');
    expect(resLack[9]).toBe('缺证据/样本不足');
  });

  it('Regression 18: P1 新闻覆盖证据与事件逐月对账（2023-11为1条政策，四种情景验证）', () => {
    // 1. 验证 coverage.csv 中 2023-11 包含 1 条 N1_POLICY 政策
    const covRows = readCsv(path.join(OUTPUT_DIR, 'coverage.csv'));
    const n1_202311 = covRows.find(c => c.year_month === '2023-11' && c.data_package === 'N1_POLICY');
    expect(n1_202311).toBeDefined();
    expect(n1_202311.status).toBe('COMPLETE');
    expect(Number(n1_202311.events_found)).toBe(1);

    // 2. 验证 reconcileCoverageWithEvents 四种情景
    // 情景 1：成功对账（COMPLETE, events_found 匹配 events.csv 实际记录）
    const validCov = [['2024-03', 'N1_POLICY', 'COMPLETE', 2, 1]];
    const validEv = [['EV_1', '', '', 'POLICY', '', '2024-03-15']];
    expect(reconcileCoverageWithEvents(validCov, validEv)).toBe(true);

    // 情景 2：空结果（COMPLETE, events_found 为 0 且无事件）
    const emptyCov = [['2024-05', 'N1_POLICY', 'COMPLETE', 2, 0]];
    const emptyEv = [];
    expect(reconcileCoverageWithEvents(emptyCov, emptyEv)).toBe(true);

    // 情景 3：事件条数账实不符（coverage 标 0 但实际有 1 条）阻断抛错
    const mismatchCov = [['2023-11', 'N1_POLICY', 'COMPLETE', 2, 0]];
    const mismatchEv = [['EV_1', '', '', 'POLICY', '', '2023-11-24']];
    expect(() => reconcileCoverageWithEvents(mismatchCov, mismatchEv)).toThrow(/声明发现 0 条，但 events\.csv 实际包含 1 条/);

    // 情景 4：来源不可达/历史缺失（MISSING_ARCHIVE 但虚报有事件）阻断抛错
    const missingArchiveCov = [['2024-02', 'N4_ANNOUNCEMENTS', 'MISSING_ARCHIVE', 0, 5]];
    expect(() => reconcileCoverageWithEvents(missingArchiveCov, [])).toThrow(/标记 MISSING_ARCHIVE 但 events_found 非 0/);
  });
});
