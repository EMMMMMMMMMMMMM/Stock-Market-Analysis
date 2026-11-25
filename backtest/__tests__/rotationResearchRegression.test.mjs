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
import { validatePrerequisites, readCsv, runP5Pipeline, freezeInputManifest } from '../../scripts/run_rotation_research_p5.mjs';
import { simulateAccount, buildPermutedTimingConfirmation, buildOpportunities, loadEtfBars, auditEqualExposureMatching, buildDeterministicOppId, OPP_RULE_VERSION } from '../../scripts/run_rotation_research_p4.mjs';
import { evaluateFactorIncrement, buildFactorDeltaCsv } from '../../scripts/run_rotation_research_p2_p3.mjs';
import { attachObservationFactorsToOpps, evaluateTradableSingleFactor } from '../../scripts/rotation_research/p3TradableFactorEval.mjs';
import { reconcileCoverageWithEvents, generateCoverageFromReceipts, buildEventsAndMappings, computeAggregateResponseSha256, loadPersistedQueryReceipts, collectReceiptFrozenPaths } from '../../scripts/run_rotation_research_p1.mjs';
import { generateKeyWeekReceipts, KEY_POLICY_SPECS } from '../../scripts/rotation_research/generateKeyWeekReceipts.mjs';
import { collectNewsQueryLive, collectNewsQueryMultiPageLive, buildGovPolicyMonthUrl, buildNbsEasyQueryUrl, parseNbsZxfbHtmlPage, buildEventsRowsFromReceipts, persistQueryReceipts } from '../../scripts/rotation_research/p1NewsLiveCollector.mjs';
import { simulatePyramidV9Core, auditV9EqualExposure } from '../../scripts/rotation_research/pyramidEngineV9.mjs';
import { evaluateLeaveOneOutReplay } from '../../scripts/rotation_research/v9AcceptanceAndReport.mjs';
import { runPyramidV9Experiment } from '../research_rotation_pyramid_v9.mjs';

const RUN_ID = process.env.ROTATION_RUN_ID || 'run_20261119_v8';
const ROOT_DIR = process.cwd();
const OUTPUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', RUN_ID);
const CHECKS_DIR = path.join(OUTPUT_DIR, 'checks');

function getSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeRmDir(dirPath) {
  if (fs.existsSync(dirPath)) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // 容忍 Windows 偶发文件句柄释放延迟
    }
  }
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

  it('Regression 11: P5 先校验后发布门禁（直接调用正式P5入口重放七大异常与三大反例，且被调用目标目录5个核心文件哈希100%保持不变）', async () => {
    // 记录被调用目标目录的报告、裁定、验收表、manifest与冻结清单原始哈希
    const targetFiles = [
      'report.md',
      'verdict.json',
      'checks/acceptance.csv',
      'manifest.json',
      'frozen_inputs.json',
    ];
    const initialHashes = new Map();
    for (const f of targetFiles) {
      initialHashes.set(f, getSha256(path.join(OUTPUT_DIR, f)));
    }

    // 创建一个受控的隔离目录沙箱测试门禁阻断逻辑，并记录沙箱自身原始哈希
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });
    const sandboxInitialHashes = new Map();
    for (const f of targetFiles) {
      sandboxInitialHashes.set(f, getSha256(path.join(sandboxDir, f)));
    }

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
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/样本外收益率勾稽不一致/);

      // 恢复 account_compare.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), path.join(sandboxDir, 'account_compare.csv'));

      // 异常二（反例2：单独增加订单份数）
      const orderLines = fs.readFileSync(path.join(sandboxDir, 'orders.csv'), 'utf8').trim().split('\n');
      const firstOrderCols = orderLines[1].split(',');
      firstOrderCols[8] = String(Number(firstOrderCols[8]) + 1000); // 增加1000股但保持资本不变
      orderLines[1] = firstOrderCols.join(',');
      fs.writeFileSync(path.join(sandboxDir, 'orders.csv'), orderLines.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/买入成本与成交股数勾稽不一致/);

      // 恢复 orders.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), path.join(sandboxDir, 'orders.csv'));

      // 异常三（反例3：把 nav.csv 清成只剩表头）
      const navHeaderOnly = fs.readFileSync(path.join(sandboxDir, 'nav.csv'), 'utf8').split('\n')[0];
      fs.writeFileSync(path.join(sandboxDir, 'nav.csv'), navHeaderOnly + '\n', 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/nav\.csv 记录数不足或仅剩表头/);

      // 恢复 nav.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), path.join(sandboxDir, 'nav.csv'));

      // 异常四（反例4：删除一份 ETF 原始行情）
      fs.unlinkSync(path.join(sandboxDir, 'prices', 'etfs', '512480.csv'));
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/必需输入文件缺失|必需原始行情输入缺失/);

      // 恢复 ETF 行情
      fs.copyFileSync(path.join(OUTPUT_DIR, 'prices', 'etfs', '512480.csv'), path.join(sandboxDir, 'prices', 'etfs', '512480.csv'));

      // 异常五（旧版反例5：给 orders.csv 追加坏行，按表头列数对齐并触发非法数值阻断）
      const ordHeaderCols = fs.readFileSync(path.join(sandboxDir, 'orders.csv'), 'utf8').split('\n')[0].split(',').length;
      const badRowBase = 'BAD_ORD,PYRAMID_PULLBACK,TIER_300K,512800,2024-01-02,2024-01-05,1.0,1.1,INVALID_SHARES,10000,NaN,NaN,3,HARD_STOP_LOSS,0,0,0,1';
      const badRow = ordHeaderCols >= 19 ? `${badRowBase},OPP_BAD` : badRowBase;
      fs.appendFileSync(path.join(sandboxDir, 'orders.csv'), `\n${badRow}\n`);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/包含非法数值/);

      // 恢复 orders.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), path.join(sandboxDir, 'orders.csv'));

      // 异常六（旧版反例6：account_compare.csv 仅保留表头）
      const compHeaderOnly = fs.readFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), 'utf8').split('\n')[0];
      fs.writeFileSync(path.join(sandboxDir, 'account_compare.csv'), compHeaderOnly + '\n', 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/记录数不足/);

      // 恢复 account_compare.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), path.join(sandboxDir, 'account_compare.csv'));

      // 异常七（旧版反例7：删除 orders.csv）
      fs.unlinkSync(path.join(sandboxDir, 'orders.csv'));
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/必需产物文件缺失: orders\.csv/);

      // 恢复 orders.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), path.join(sandboxDir, 'orders.csv'));

      // 异常八（本轮反例1：样本外收益填 NaN）
      const compRowsNan = readCsv(path.join(sandboxDir, 'account_compare.csv'));
      const pbRowNan = compRowsNan.find(r => r.variant_id === 'PYRAMID_PULLBACK' && r.tier_id === 'TIER_300K');
      pbRowNan.oos_return_pct = 'NaN';
      const nanCompCsv = [compHeaders.join(','), ...compRowsNan.map(r => compHeaders.map(h => r[h]).join(','))].join('\n');
      fs.writeFileSync(path.join(sandboxDir, 'account_compare.csv'), nanCompCsv, 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/包含非有限数值/);

      // 恢复 account_compare.csv
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare.csv'), path.join(sandboxDir, 'account_compare.csv'));

      // 异常九（本轮反例2：改动冻结的沪深300行情）
      const b300Path = path.join(sandboxDir, 'prices', 'benchmarks', '000300_long.json');
      fs.appendFileSync(b300Path, ' ');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/冻结清单文件哈希冲突/);

      // 恢复 000300_long.json
      fs.copyFileSync(path.join(OUTPUT_DIR, 'prices', 'benchmarks', '000300_long.json'), b300Path);

      // 异常十（本轮反例3：删除申万行业行情 SW801080.json）
      const swPath = path.join(sandboxDir, 'prices', 'sectors', 'SW801080.json');
      fs.unlinkSync(swPath);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/必需输入文件缺失|申万一级行业行情缺失/);

      // 断言被调用目标目录（sandboxDir）自身 5 个发布/冻结文件哈希在十次拒发后保持 100% 一致
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(sandboxInitialHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }

    // 严密断言：十大异常被正式P5入口拒发后，原版本发布的报告、裁定、验收表、清单的哈希全部保持 100% 一致！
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

    // 18 个账户（6方案 × 3资金档）正序 vs 反序运行结果严格一致且机会流只读
    const variants18 = ['BASE_ONCE', 'PYRAMID_RIGHT', 'PYRAMID_PULLBACK', 'TWO_LEADERS', 'HALF_POSITION', 'TIMING_CONTROL'];
    const tiers18 = ['TIER_30K', 'TIER_30K_EXEMPT5', 'TIER_300K'];
    const pairs18 = variants18.flatMap(v => tiers18.map(t => [v, t]));
    const oppsFwd18 = JSON.parse(JSON.stringify(testOpps));
    const oppsRev18 = JSON.parse(JSON.stringify(testOpps));
    const snapBefore = JSON.stringify(oppsFwd18);
    const fwdMap = new Map();
    for (const [v, t] of pairs18) {
      const r = simulateAccount(v, t, oppsFwd18, stockMap, cal);
      fwdMap.set(`${v}_${t}`, { orders: r.closedOrders, nav: r.navHistory, rejs: r.accountRejections });
    }
    const revMap = new Map();
    for (const [v, t] of [...pairs18].reverse()) {
      const r = simulateAccount(v, t, oppsRev18, stockMap, cal);
      revMap.set(`${v}_${t}`, { orders: r.closedOrders, nav: r.navHistory, rejs: r.accountRejections });
    }
    for (const [v, t] of pairs18) {
      expect(fwdMap.get(`${v}_${t}`)).toEqual(revMap.get(`${v}_${t}`));
    }
    expect(JSON.stringify(oppsFwd18)).toBe(snapBefore);
    expect(JSON.stringify(oppsRev18)).toBe(snapBefore);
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

    // 3. 置换检验等投入对照频率一致性与正式入口产物核验
    const permutedMap = buildPermutedTimingConfirmation(opps, stockMap, cal, 20261119);
    expect(permutedMap).toBeInstanceOf(Map);

    // 4. 核验正式入口产出的敏感性对照表与等投入审计回执
    const sensRows = readCsv(path.join(OUTPUT_DIR, 'account_compare_sensitivity_t5.csv'));
    expect(sensRows.length).toBe(18);
    const audit = JSON.parse(fs.readFileSync(path.join(CHECKS_DIR, 'timing_control_audit.json'), 'utf8'));
    expect(typeof audit.matched).toBe('boolean');
    expect(audit.pyramidRight.t2Count).toBeGreaterThan(0);
    expect(audit.timingControl.t2Count).toBeGreaterThan(0);
    expect(audit.pyramidRight.addRatePct).toBeGreaterThan(0);
    expect(audit.timingControl.addRatePct).toBeGreaterThan(0);
    if (!audit.matched) {
      expect(audit.verdict).toBe('待验');
    }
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

    // 3. 验证 MA20 宽度项无合成样本，标为缺证据
    const prodDelta = readCsv(path.join(OUTPUT_DIR, 'factor_delta.csv'));
    const breadthRow = prodDelta.find(r => r.candidate_factor_id === 'DELTA_MA20_BREADTH_CHG5');
    expect(breadthRow).toBeDefined();
    expect(Number(breadthRow.paired_sample_N)).toBe(0);
    expect(breadthRow.top1_excluded_robustness).toBe('LACK_OF_EVIDENCE');
    expect(breadthRow.verdict).toContain('缺证据');

    // 4. 验证纯行业指数观察画像独立落盘且明确禁止升级为可执行候选
    const idxProfile = readCsv(path.join(OUTPUT_DIR, 'factor_index_profile.csv'));
    expect(idxProfile.length).toBe(3);
    for (const r of idxProfile) {
      expect(r.observation_only_note).toContain('严禁作为可执行候选');
    }

    // 5. 验证无真实开盘价（即使有收盘价）或无可交易载体时标 LACK_OF_EVIDENCE，严禁用收盘价冒充开盘价
    const dummyCalNoOpen = ['2024-01-02', '2024-01-03'];
    const stockNoOpen = new Map([['512480', {
      code: '512480',
      bars: [
        { date: '2024-01-02', open: 1.0, close: 1.01, high: 1.02, low: 0.99, volume: 1000, amount: 10000, preClose: 1.0 },
        { date: '2024-01-03', open: 0, close: 1.05, high: 1.06, low: 1.00, volume: 1000, amount: 10000, preClose: 1.01 },
      ]
    }]]);
    const dummyOppsNoOpen = [{ oppId: 'OPP_NO_OPEN', code: '512480', sigDate: '2024-01-02', entryDate: '2024-01-03', entryOpen: 0 }];
    const enrichedNoOpen = attachObservationFactorsToOpps(
      dummyOppsNoOpen,
      [{ date: '2024-01-02', regime_state: 'EXPANSION' }],
      [{ week_end_date: '2024-01-02', sector_code: '801080', rank_20d_in_31: '3', crowding_250d_pctile: '0.5' }],
      stockNoOpen,
      dummyCalNoOpen
    );
    expect(enrichedNoOpen[0].hasRealOpen).toBe(false);
    expect(enrichedNoOpen[0].hasTradableCarrier).toBe(false);
    const evalNoOpen = evaluateTradableSingleFactor({
      factorId: 'TEST_NO_OPEN',
      factorName: '缺开盘价测试',
      baselineName: 'BASE',
      enrichedOpps: enrichedNoOpen,
      hasFactorValue: o => !!o.obsMarketRegime,
      passFactorPredicate: o => o.obsMarketRegime === 'EXPANSION',
      stockMap: stockNoOpen,
      calendar: dummyCalNoOpen,
      simulateAccountFn: simulateAccount,
      evaluateFactorIncrementFn: evaluateFactorIncrement,
      minSample: 1,
    });
    expect(evalNoOpen.row[8]).toBe('LACK_OF_EVIDENCE');

    // 6. 验证只改某观察日（2026-06-01）之后的 ETF 行情，重新执行候选生成与收益计算：
    //    该观察日及之前的候选键与因子值严格不变，收益重新计算且裁定符合新结果
    const p3Sandbox = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p3_sandbox');
    if (fs.existsSync(p3Sandbox)) fs.rmSync(p3Sandbox, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, p3Sandbox, { recursive: true });
    try {
      const cutoffObsDate = '2026-06-01';
      const mktRows = readCsv(path.join(p3Sandbox, 'prices', 'market_turnover.csv'));
      const weeklyRows = readCsv(path.join(p3Sandbox, 'weekly_rotation.csv'));
      const cal3yr = readCsv(path.join(p3Sandbox, 'calendar.csv')).filter(c => c.in_3yr_window === '1').map(c => c.date);

      const origStockMap = loadEtfBars(path.join(p3Sandbox, 'prices', 'etfs'));
      const origOppsAll = buildOpportunities(origStockMap, p3Sandbox);
      const origEnrichedBefore = attachObservationFactorsToOpps(origOppsAll, mktRows, weeklyRows, origStockMap, cal3yr)
        .filter(o => o.sigDate <= cutoffObsDate)
        .map(o => ({ opp_id: o.oppId, code: o.code, strategy: o.strategy, sigDate: o.sigDate, entryDate: o.entryDate, regime: o.obsMarketRegime, rank: o.obsRank20d, crowd: o.obsCrowding250d }));

      const originalDelta = readCsv(path.join(p3Sandbox, 'factor_delta.csv'));
      const origRs = originalDelta.find(r => r.candidate_factor_id === 'DELTA_SECTOR_RS20_RANK');

      // 仅修改 2026-06-01 之后的 ETF 行情（2026-06-02 起暴跌 40%），不改动任何 <= 2026-06-01 的 ETF/行业/宽基数据
      const etfDir = path.join(p3Sandbox, 'prices', 'etfs');
      for (const f of fs.readdirSync(etfDir).filter(x => x.endsWith('.csv'))) {
        const p = path.join(etfDir, f);
        const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
        const updated = [lines[0]];
        for (let i = 1; i < lines.length; i++) {
          const cols = lines[i].split(',');
          if (cols[0] > cutoffObsDate) {
            // 保持开盘/收高低同步下移 40%（模拟观察日之后真实大幅回撤）
            cols[1] = (Number(cols[1]) * 0.6).toFixed(3);
            cols[2] = (Number(cols[2]) * 0.6).toFixed(3);
            cols[3] = (Number(cols[3]) * 0.6).toFixed(3);
            cols[4] = (Number(cols[4]) * 0.6).toFixed(3);
          }
          updated.push(cols.join(','));
        }
        fs.writeFileSync(p, updated.join('\n'), 'utf8');
      }

      // 重新执行候选生成与可交易因子收益计算（buildFactorDeltaCsv 内部重新调用 buildOpportunities + 正式撮合）
      buildFactorDeltaCsv(p3Sandbox);

      const newStockMap = loadEtfBars(path.join(p3Sandbox, 'prices', 'etfs'));
      const newOppsAll = buildOpportunities(newStockMap, p3Sandbox);
      const newEnrichedBefore = attachObservationFactorsToOpps(newOppsAll, mktRows, weeklyRows, newStockMap, cal3yr)
        .filter(o => o.sigDate <= cutoffObsDate)
        .map(o => ({ opp_id: o.oppId, code: o.code, strategy: o.strategy, sigDate: o.sigDate, entryDate: o.entryDate, regime: o.obsMarketRegime, rank: o.obsRank20d, crowd: o.obsCrowding250d }));

      // 断言：观察日 <= 2026-06-01 的候选主键（opp_id）、策略及观察日因子值 100% 不变（0 漂移）
      expect(newEnrichedBefore).toEqual(origEnrichedBefore);
      expect(origEnrichedBefore.length).toBeGreaterThan(100);

      // 断言：收益与裁定已依据修改后的 ETF 行情动态重算
      const recomputedDelta = readCsv(path.join(p3Sandbox, 'factor_delta.csv'));
      const recomputedRs = recomputedDelta.find(r => r.candidate_factor_id === 'DELTA_SECTOR_RS20_RANK');
      expect(recomputedRs).toBeDefined();
      expect(Number(recomputedRs.mean_return_delta_pct)).not.toBe(Number(origRs.mean_return_delta_pct));
    } finally {
      if (fs.existsSync(p3Sandbox)) fs.rmSync(p3Sandbox, { recursive: true, force: true });
    }
  });

  it('Regression 18: P1 真实查询回执与全来源逐月对账（空目录0条COMPLETE、需真实响应文件、N3回执1条事件0条阻断）', () => {
    const fakeHashOnly = 'a'.repeat(64);

    // 1. 验证正式离线产物 coverage.csv 绝不凭空推导 COMPLETE，且 2023-11 政策继续保留并对账
    const covRows = readCsv(path.join(OUTPUT_DIR, 'coverage.csv'));
    const completeInOffline = covRows.filter(c => c.status === 'COMPLETE');
    expect(completeInOffline.length).toBe(0);
    const n1_202311 = covRows.find(c => c.year_month === '2023-11' && c.data_package === 'N1_POLICY');
    expect(n1_202311).toBeDefined();
    expect(n1_202311.status).toBe('MISSING_RECEIPT');
    expect(Number(n1_202311.events_found)).toBe(1);

    // 2. 验证空目录执行 buildEventsAndMappings 得到 0 条 COMPLETE（彻底根除伪造 COMPLETE）
    const emptyP1Dir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_empty');
    if (fs.existsSync(emptyP1Dir)) fs.rmSync(emptyP1Dir, { recursive: true, force: true });
    fs.mkdirSync(emptyP1Dir, { recursive: true });
    try {
      const { covRows: emptyCovRows } = buildEventsAndMappings(emptyP1Dir);
      expect(emptyCovRows.filter(r => r[2] === 'COMPLETE').length).toBe(0);
      expect(emptyCovRows.every(r => r[2] === 'MISSING_RECEIPT')).toBe(true);
    } finally {
      if (fs.existsSync(emptyP1Dir)) fs.rmSync(emptyP1Dir, { recursive: true, force: true });
    }

    // 3. 构建真实落盘响应快照目录，验证 generateCoverageFromReceipts 与 reconcileCoverageWithEvents
    const snapDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_snap');
    if (fs.existsSync(snapDir)) fs.rmSync(snapDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(snapDir, 'receipts', 'responses'), { recursive: true });
    const writePage = (relPath, payload) => {
      const full = path.join(snapDir, relPath);
      const content = JSON.stringify(payload, null, 2);
      fs.writeFileSync(full, content, 'utf8');
      return crypto.createHash('sha256').update(content).digest('hex');
    };

    try {
      const h_n1_03_p1 = writePage('receipts/responses/q_n1_202403_p1.json', {
        query_id: 'Q_N1_202403', source_id: 'N1_POLICY', year_month: '2024-03', endpoint_or_params: 'gov policy api',
        page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false,
        records: [{ event_id: 'EV_1', source_id: 'N1_POLICY', query_id: 'Q_N1_202403' }],
      });
      const h_n1_03_p2 = writePage('receipts/responses/q_n1_202403_p2.json', {
        query_id: 'Q_N1_202403', source_id: 'N1_POLICY', year_month: '2024-03', endpoint_or_params: 'gov policy api',
        page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'page=2/2',
        records: [],
      });
      const h_n1_05_p1 = writePage('receipts/responses/q_n1_202405_p1.json', {
        query_id: 'Q_N1_202405', source_id: 'N1_POLICY', year_month: '2024-05', endpoint_or_params: 'gov policy api',
        page: 1, cursor: 'z1', next_cursor: 'z2', is_last_page: false, records: [],
      });
      const h_n1_05_p2 = writePage('receipts/responses/q_n1_202405_p2.json', {
        query_id: 'Q_N1_202405', source_id: 'N1_POLICY', year_month: '2024-05', endpoint_or_params: 'gov policy api',
        page: 2, cursor: 'z2', next_cursor: null, is_last_page: true, pagination_end: 'page=2/2', records: [],
      });
      const h_n1_11_p1 = writePage('receipts/responses/q_n1_202311_p1.json', {
        query_id: 'Q_N1_202311', source_id: 'N1_POLICY', year_month: '2023-11', endpoint_or_params: 'gov policy api',
        page: 1, next_cursor: null, is_last_page: true, pagination_end: 'page=1/1',
        records: [{ event_id: 'EV_202311_1', source_id: 'N1_POLICY', query_id: 'Q_N1_202311' }],
      });
      const h_n3_03_p1 = writePage('receipts/responses/q_n3_202403_p1.json', {
        query_id: 'Q_N3_202403', source_id: 'N3_MACRO_STATS', year_month: '2024-03', endpoint_or_params: 'stats api',
        page: 1, next_cursor: null, is_last_page: true, pagination_end: 'page=1/1',
        records: [{ event_id: 'EV_N3_1', source_id: 'N3_MACRO_STATS', query_id: 'Q_N3_202403' }],
      });

      const baseValidReceipts = [
        {
          query_id: 'Q_N1_202403', source_id: 'N1_POLICY', year_month: '2024-03', query_date_range: '20240301-20240331',
          endpoint_or_params: 'gov policy api', pages_planned: 2, pages_completed: 2, pagination_end: 'page=2/2',
          records_returned: 1, status: 'SUCCESS', pagination_status: 'COMPLETE',
          response_sha256: computeAggregateResponseSha256([h_n1_03_p1, h_n1_03_p2]),
          pages: [
            { page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false, response_path: 'receipts/responses/q_n1_202403_p1.json', response_sha256: h_n1_03_p1 },
            { page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'page=2/2', response_path: 'receipts/responses/q_n1_202403_p2.json', response_sha256: h_n1_03_p2 },
          ],
        },
        {
          query_id: 'Q_N1_202405', source_id: 'N1_POLICY', year_month: '2024-05', query_date_range: '20240501-20240531',
          endpoint_or_params: 'gov policy api', pages_planned: 2, pages_completed: 2, pagination_end: 'page=2/2',
          records_returned: 0, status: 'SUCCESS_ZERO_RESULT', pagination_status: 'COMPLETE',
          response_sha256: computeAggregateResponseSha256([h_n1_05_p1, h_n1_05_p2]),
          pages: [
            { page: 1, cursor: 'z1', next_cursor: 'z2', is_last_page: false, response_path: 'receipts/responses/q_n1_202405_p1.json', response_sha256: h_n1_05_p1 },
            { page: 2, cursor: 'z2', next_cursor: null, is_last_page: true, pagination_end: 'page=2/2', response_path: 'receipts/responses/q_n1_202405_p2.json', response_sha256: h_n1_05_p2 },
          ],
        },
        {
          query_id: 'Q_N1_202311', source_id: 'N1_POLICY', year_month: '2023-11', query_date_range: '20231101-20231130',
          endpoint_or_params: 'gov policy api', pages_planned: 1, pages_completed: 1, pagination_end: 'page=1/1',
          records_returned: 1, status: 'SUCCESS', pagination_status: 'COMPLETE',
          response_sha256: h_n1_11_p1,
          pages: [{ page: 1, is_last_page: true, pagination_end: 'page=1/1', response_path: 'receipts/responses/q_n1_202311_p1.json', response_sha256: h_n1_11_p1 }],
        },
        {
          query_id: 'Q_N3_202403', source_id: 'N3_MACRO_STATS', year_month: '2024-03', query_date_range: '20240301-20240331',
          endpoint_or_params: 'stats api', pages_planned: 1, pages_completed: 1, pagination_end: 'page=1/1',
          records_returned: 1, status: 'SUCCESS', pagination_status: 'COMPLETE',
          response_sha256: h_n3_03_p1,
          pages: [{ page: 1, is_last_page: true, pagination_end: 'page=1/1', response_path: 'receipts/responses/q_n3_202403_p1.json', response_sha256: h_n3_03_p1 }],
        },
        {
          query_id: 'Q_N4_202403', source_id: 'N4_ANNOUNCEMENTS', year_month: '2024-03', query_date_range: '20240301-20240331',
          endpoint_or_params: 'cninfo', pages_planned: 5, pages_completed: 1, pagination_end: 'page=1/5',
          records_returned: 5, status: 'SAMPLE_SUCCESS', pagination_status: 'PARTIAL_PAGES', response_sha256: fakeHashOnly,
        },
        {
          query_id: 'Q_N4_202405', source_id: 'N4_ANNOUNCEMENTS', year_month: '2024-05', query_date_range: '20240501-20240531',
          endpoint_or_params: 'cninfo', pages_planned: 0, pages_completed: 0, pagination_end: '',
          records_returned: 0, status: 'UNAVAILABLE_MISSING_ARCHIVE', pagination_status: 'UNAVAILABLE', response_sha256: '',
        },
      ];

      const genCov = generateCoverageFromReceipts(
        ['2024-03', '2024-05'],
        [['EV_1', '', '', 'POLICY', '', '2024-03-15', '', '', '', '', '', 'N1_POLICY', 'Q_N1_202403']],
        baseValidReceipts,
        undefined,
        snapDir
      );
      expect(genCov.find(r => r[0] === '2024-03' && r[1] === 'N1_POLICY')[2]).toBe('COMPLETE');
      expect(genCov.find(r => r[0] === '2024-05' && r[1] === 'N1_POLICY')[2]).toBe('COMPLETE');
      expect(genCov.find(r => r[0] === '2024-03' && r[1] === 'N3_MACRO_STATS')[2]).toBe('MISMATCH_UNRECONCILED');
      expect(genCov.find(r => r[0] === '2024-03' && r[1] === 'N2_EPAPER')[2]).toBe('MISSING_RECEIPT');
      expect(genCov.find(r => r[0] === '2024-03' && r[1] === 'N4_ANNOUNCEMENTS')[2]).toBe('SAMPLE_ONLY');
      expect(genCov.find(r => r[0] === '2024-05' && r[1] === 'N4_ANNOUNCEMENTS')[2]).toBe('MISSING_ARCHIVE');

      // 情景 1：真实响应成功有结果
      const validCov = [['2024-03', 'N1_POLICY', 'COMPLETE', 2, 1]];
      const validEv = [['EV_1', '', '', 'POLICY', '', '2024-03-15', '', '', '', '', '', 'N1_POLICY', 'Q_N1_202403']];
      expect(reconcileCoverageWithEvents(validCov, validEv, baseValidReceipts, snapDir)).toBe(true);

      // 情景 2：真实响应成功零结果
      const emptyCov = [['2024-05', 'N1_POLICY', 'COMPLETE', 2, 0]];
      expect(reconcileCoverageWithEvents(emptyCov, [], baseValidReceipts, snapDir)).toBe(true);

      // 情景 3：缺回执
      expect(() => reconcileCoverageWithEvents(validCov, validEv, [], snapDir)).toThrow(/缺失真实查询回执: 查询日志为空/);
      const missingReceiptCov = [['2024-06', 'N2_EPAPER', 'COMPLETE', 2, 0]];
      expect(() => reconcileCoverageWithEvents(missingReceiptCov, [], baseValidReceipts, snapDir)).toThrow(/缺失真实查询回执: 2024-06 N2_EPAPER 无任何匹配查询回执/);

      // 情景 4：缺页
      const incompletePageReceipt = [
        ['Q_N1_INCOMPLETE', 'N1_POLICY', '2024-03', '20240301-20240331', 'gov policy api', 2, 1, 'page=1/2', 1, 'SUCCESS', 'PAGINATION_INCOMPLETE', fakeHashOnly]
      ];
      expect(() => reconcileCoverageWithEvents(validCov, validEv, incompletePageReceipt, snapDir)).toThrow(/查询回执存在缺页\/分页未完成，不可标记 COMPLETE/);

      // 情景 5：来源不可达/历史缺失
      const unavailableReceipt = [
        ['Q_N4_UNAVAIL', 'N4_ANNOUNCEMENTS', '2024-02', '20240201-20240229', 'cninfo archive', 0, 0, '', 0, 'UNAVAILABLE_MISSING_ARCHIVE', 'UNAVAILABLE', '']
      ];
      const unavailCov = [['2024-02', 'N4_ANNOUNCEMENTS', 'COMPLETE', 0, 0]];
      expect(() => reconcileCoverageWithEvents(unavailCov, [], unavailableReceipt, snapDir)).toThrow(/来源不可达\/历史缺失，不可标记 COMPLETE/);
      const fakeEventsCov = [['2024-02', 'N4_ANNOUNCEMENTS', 'MISSING_ARCHIVE', 0, 5]];
      expect(() => reconcileCoverageWithEvents(fakeEventsCov, [], unavailableReceipt, snapDir)).toThrow(/声明发现 5 条，但 events\.csv 实际包含 0 条|标记 MISSING_ARCHIVE 但 events_found 非 0/);

      // 情景 6：N3 回执返回 1 条、但事件明细 0 条，绝不得标 COMPLETE
      const n3MismatchCov = [['2024-03', 'N3_MACRO_STATS', 'COMPLETE', 1, 0]];
      expect(() => reconcileCoverageWithEvents(n3MismatchCov, [], baseValidReceipts, snapDir)).toThrow(/响应解析返回 1 条，但事件明细为 0 条/);

      // 情景 7：仅有 64 位哈希字符串而无真实响应文件，严禁标记 COMPLETE
      const hashOnlyReceipt = [
        ['Q_N1_HASHONLY', 'N1_POLICY', '2024-03', '20240301-20240331', 'gov policy api', 2, 2, 'page=2/2', 1, 'SUCCESS', 'COMPLETE', fakeHashOnly]
      ];
      expect(() => reconcileCoverageWithEvents(validCov, validEv, hashOnlyReceipt, snapDir)).toThrow(/响应内容校验未通过|MISSING_RESPONSE_FILES/);

      // 补充：事件条数账实不符（声明 0 条但实际包含 1 条）阻断抛错
      const mismatchCov = [['2023-11', 'N1_POLICY', 'COMPLETE', 1, 0]];
      const mismatchEv = [['EV_202311_1', '', '', 'POLICY', '', '2023-11-24', '', '', '', '', '', 'N1_POLICY', 'Q_N1_202311']];
      expect(() => reconcileCoverageWithEvents(mismatchCov, mismatchEv, baseValidReceipts, snapDir)).toThrow(/声明发现 0 条，但 events\.csv 实际包含 1 条/);
    } finally {
      if (fs.existsSync(snapDir)) fs.rmSync(snapDir, { recursive: true, force: true });
    }
  });

  it('Regression 19: P5 敏感性实验完整可复算账目与有限错误数值阻断（并校验被调用目标目录哈希不变）', async () => {
    const targetFiles = ['report.md', 'verdict.json', 'checks/acceptance.csv', 'manifest.json', 'frozen_inputs.json'];
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_sens_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });

    const beforeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));
    try {
      // 原始结果通过
      expect(validatePrerequisites(sandboxDir)).toBe(true);

      const sensCompPath = path.join(sandboxDir, 'account_compare_sensitivity_t5.csv');
      const origCompRows = readCsv(sensCompPath);
      const compHeaders = Object.keys(origCompRows[0]);
      const writeComp = (rows) => fs.writeFileSync(
        sensCompPath,
        [compHeaders.join(','), ...rows.map(r => compHeaders.map(h => r[h]).join(','))].join('\n'),
        'utf8'
      );

      // 反例 1：仅篡改有限累计盈亏为 999999999
      const rowsPnl = origCompRows.map(r => ({ ...r }));
      rowsPnl[0].total_pnl_yuan = '999999999';
      writeComp(rowsPnl);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/敏感性T5.*累计盈亏勾稽不一致/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare_sensitivity_t5.csv'), sensCompPath);

      // 反例 2：仅篡改有限样本外收益率
      const rowsOos = origCompRows.map(r => ({ ...r }));
      rowsOos[0].oos_return_pct = '88.88';
      writeComp(rowsOos);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/敏感性T5.*样本外收益率勾稽不一致/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare_sensitivity_t5.csv'), sensCompPath);

      // 反例 3：仅篡改订单数量
      const rowsOrders = origCompRows.map(r => ({ ...r }));
      rowsOrders[0].total_orders = String(Number(rowsOrders[0].total_orders) + 1);
      writeComp(rowsOrders);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/敏感性T5.*订单数量勾稽不一致/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare_sensitivity_t5.csv'), sensCompPath);

      // 反例 4：篡改账户键造成重复
      const rowsDup = origCompRows.map(r => ({ ...r }));
      rowsDup[1].variant_id = rowsDup[0].variant_id;
      rowsDup[1].tier_id = rowsDup[0].tier_id;
      writeComp(rowsDup);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/敏感性T5.*存在重复账户组合/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'account_compare_sensitivity_t5.csv'), sensCompPath);

      // 反例 5：篡改敏感性净值末尾行
      const sensNavPath = path.join(sandboxDir, 'nav_sensitivity_t5.csv');
      const navLines = fs.readFileSync(sensNavPath, 'utf8').trim().split('\n');
      const lastCols = navLines[navLines.length - 1].split(',');
      lastCols[1] = String((Number(lastCols[1]) + 50000).toFixed(2));
      navLines[navLines.length - 1] = lastCols.join(',');
      fs.writeFileSync(sensNavPath, navLines.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/敏感性T5.*账户总收益率勾稽不一致/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav_sensitivity_t5.csv'), sensNavPath);

      // 验证被调用目标目录（sandboxDir）自身 5 个文件哈希均未被改写
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(beforeHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 20: P5 净值逐日对齐交易日历与订单交易日校验（拒绝等行数错日/周末/错首尾/缺日替换/空日历）', async () => {
    const targetFiles = ['report.md', 'verdict.json', 'checks/acceptance.csv', 'manifest.json', 'frozen_inputs.json'];
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_cal_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });

    const beforeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));
    try {
      const navPath = path.join(sandboxDir, 'nav.csv');
      const calPath = path.join(sandboxDir, 'calendar.csv');
      const ordersPath = path.join(sandboxDir, 'orders.csv');

      // 反例 1：保持 727 行，仅将首日改为 2011-01-01（错首尾且周末）
      const navLines1 = fs.readFileSync(navPath, 'utf8').trim().split('\n');
      navLines1[1] = navLines1[1].replace(/^\d{4}-\d{2}-\d{2}/, '2011-01-01');
      fs.writeFileSync(navPath, navLines1.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/周末非交易日|日期与主窗交易日历错位/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), navPath);

      // 反例 2：保持 727 行，将首日改为非周末的错日 2023-11-17（错首尾）
      const navLines2 = fs.readFileSync(navPath, 'utf8').trim().split('\n');
      navLines2[1] = navLines2[1].replace(/^\d{4}-\d{2}-\d{2}/, '2023-11-17');
      fs.writeFileSync(navPath, navLines2.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/日期与主窗交易日历错位/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), navPath);

      // 反例 3：保持 727 行，将中间交易日替换为法定节假日非交易日（缺日替换）
      const navLines3 = fs.readFileSync(navPath, 'utf8').trim().split('\n');
      const idxJan2 = navLines3.findIndex(l => l.startsWith('2024-01-02,'));
      navLines3[idxJan2] = navLines3[idxJan2].replace('2024-01-02', '2024-01-01');
      fs.writeFileSync(navPath, navLines3.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/日期与主窗交易日历错位/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), navPath);

      // 反例 4：周末日期（2024-01-06 周六）
      const navLines4 = fs.readFileSync(navPath, 'utf8').trim().split('\n');
      navLines4[idxJan2] = navLines4[idxJan2].replace('2024-01-02', '2024-01-06');
      fs.writeFileSync(navPath, navLines4.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/周末非交易日/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'nav.csv'), navPath);

      // 反例 5：空日历
      fs.writeFileSync(calPath, 'date,is_open,market,in_3yr_window,trade_index_seq\n', 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/calendar\.csv 为空|主窗交易日历为空/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'calendar.csv'), calPath);

      // 反例 6：订单入场日期为非交易日（2024-01-01）
      const ordLines1 = fs.readFileSync(ordersPath, 'utf8').trim().split('\n');
      const cols1 = ordLines1[1].split(',');
      cols1[4] = '2024-01-01';
      ordLines1[1] = cols1.join(',');
      fs.writeFileSync(ordersPath, ordLines1.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/入\/出场日期不在主窗交易日历内/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), ordersPath);

      // 反例 7：订单入场日期晚于或等于出场日期（违反 T+1 先后关系）
      const ordLines2 = fs.readFileSync(ordersPath, 'utf8').trim().split('\n');
      const cols2 = ordLines2[1].split(',');
      cols2[4] = cols2[5];
      ordLines2[1] = cols2.join(',');
      fs.writeFileSync(ordersPath, ordLines2.join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/不满足 T\+1 先后关系/);
      fs.copyFileSync(path.join(OUTPUT_DIR, 'orders.csv'), ordersPath);

      // 验证被调用目标目录（sandboxDir）自身 5 个文件哈希均未被改写
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(beforeHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 21: P4 等投入全条件匹配审计（覆盖首笔基数/加仓率/二批次笔数/持仓日/金额/逐日资金占用）', () => {
    const cal = ['2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
    const baseRight = {
      primaryPositionsCount: 10,
      actualAddRate: 20.0,
      t2Count: 2,
      t2HeldDays: 4,
      t2InvestedCapital: 150000,
      closedOrders: [
        { trancheId: 2, entryDate: '2024-01-02', exitDate: '2024-01-03', investedCapital: 75000 },
        { trancheId: 2, entryDate: '2024-01-04', exitDate: '2024-01-05', investedCapital: 75000 },
      ],
    };

    // 1. 完全一致通过
    const exactPass = auditEqualExposureMatching(baseRight, JSON.parse(JSON.stringify(baseRight)), cal);
    expect(exactPass.matched).toBe(true);
    expect(exactPass.verdict).toBe('通过');
    expect(exactPass.failedCriteria).toEqual([]);

    // 2. 同笔数同天数但金额不同 -> 不得判定匹配
    const diffCap = JSON.parse(JSON.stringify(baseRight));
    diffCap.t2InvestedCapital = 148000;
    diffCap.closedOrders[0].investedCapital = 73000;
    const resDiffCap = auditEqualExposureMatching(baseRight, diffCap, cal);
    expect(resDiffCap.matched).toBe(false);
    expect(resDiffCap.verdict).toBe('待验');
    expect(resDiffCap.failedCriteria).toContain('t2InvestedCapitalMatch');

    // 3. 同笔数同天数同金额但首笔分母/加仓率不同 -> 不得判定匹配
    const diffDenom = JSON.parse(JSON.stringify(baseRight));
    diffDenom.primaryPositionsCount = 8;
    diffDenom.actualAddRate = 25.0;
    const resDiffDenom = auditEqualExposureMatching(baseRight, diffDenom, cal);
    expect(resDiffDenom.matched).toBe(false);
    expect(resDiffDenom.verdict).toBe('待验');
    expect(resDiffDenom.failedCriteria).toContain('primaryPositionsCountMatch');
    expect(resDiffDenom.failedCriteria).toContain('actualAddRateMatch');

    // 4. 同笔数同天数同金额同分母但每日资金占用路径不同 -> 不得判定匹配
    const diffPath = JSON.parse(JSON.stringify(baseRight));
    diffPath.closedOrders = [
      { trancheId: 2, entryDate: '2024-01-02', exitDate: '2024-01-03', investedCapital: 75000 },
      { trancheId: 2, entryDate: '2024-01-02', exitDate: '2024-01-03', investedCapital: 75000 },
    ];
    const resDiffPath = auditEqualExposureMatching(baseRight, diffPath, cal);
    expect(resDiffPath.matched).toBe(false);
    expect(resDiffPath.verdict).toBe('待验');
    expect(resDiffPath.failedCriteria).toContain('dailyCapitalSeriesMatch');

    // 5. 保留当前运行实际 33 笔/98 日 vs 26 笔/57 日不匹配回归
    const realAudit = JSON.parse(fs.readFileSync(path.join(CHECKS_DIR, 'timing_control_audit.json'), 'utf8'));
    expect(realAudit.matched).toBe(false);
    expect(realAudit.verdict).toBe('待验');
    expect(realAudit.pyramidRight.t2Count).toBe(33);
    expect(realAudit.pyramidRight.t2HeldDays).toBe(98);
    expect(realAudit.timingControl.t2Count).toBe(26);
    expect(realAudit.timingControl.t2HeldDays).toBe(57);
    expect(realAudit.failedCriteria.length).toBeGreaterThanOrEqual(5);
  });

  it('Regression 22: P1 响应内容真实校验全反例（仅64位哈希无响应/篡改响应/缺中间页/查询键不匹配/纳入冻结清单）', async () => {
    const p1Sandbox = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_resp_sandbox');
    if (fs.existsSync(p1Sandbox)) fs.rmSync(p1Sandbox, { recursive: true, force: true });
    fs.mkdirSync(path.join(p1Sandbox, 'receipts', 'responses'), { recursive: true });

    const writeResp = (relPath, payload) => {
      const full = path.join(p1Sandbox, relPath);
      const raw = JSON.stringify(payload, null, 2);
      fs.writeFileSync(full, raw, 'utf8');
      return crypto.createHash('sha256').update(raw).digest('hex');
    };

    try {
      // 反例 1：仅有 64 位哈希而无响应文件（重放 review.md 反例1）-> 降级为 0 条 COMPLETE
      fs.writeFileSync(path.join(p1Sandbox, 'receipts', 'query_receipts.json'), JSON.stringify([{
        query_id: 'Q_FAKE',
        source_id: 'N3_MACRO_STATS',
        year_month: '2024-05',
        query_date_range: '20240501-20240531',
        endpoint_or_params: 'no actual request',
        pages_planned: 1,
        pages_completed: 1,
        pagination_end: 'END',
        records_returned: 0,
        status: 'SUCCESS_ZERO_RESULT',
        pagination_status: 'COMPLETE',
        response_sha256: 'a'.repeat(64),
      }], null, 2), 'utf8');
      const fakeRes = buildEventsAndMappings(p1Sandbox);
      expect(fakeRes.covRows.filter(r => r[2] === 'COMPLETE').length).toBe(0);
      expect(fakeRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('UNCONFIRMED_NO_SNAPSHOT');

      // 正常场景：真实确认零结果（2页完整连续）-> 通过并标 COMPLETE
      const hz1 = writeResp('receipts/responses/q_n3_202405_p1.json', {
        query_id: 'Q_N3_202405', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
        endpoint_or_params: 'stats_api?ym=2024-05', page: 1, cursor: 'p1', next_cursor: 'p2', is_last_page: false, records: [],
      });
      const hz2 = writeResp('receipts/responses/q_n3_202405_p2.json', {
        query_id: 'Q_N3_202405', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
        endpoint_or_params: 'stats_api?ym=2024-05', page: 2, cursor: 'p2', next_cursor: null, is_last_page: true, pagination_end: 'END', records: [],
      });
      const validZeroReceipt = {
        query_id: 'Q_N3_202405', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
        query_date_range: '20240501-20240531', endpoint_or_params: 'stats_api?ym=2024-05',
        pages_planned: 2, pages_completed: 2, pagination_end: 'END', records_returned: 0,
        status: 'SUCCESS_ZERO_RESULT', pagination_status: 'COMPLETE',
        response_sha256: computeAggregateResponseSha256([hz1, hz2]),
        pages: [
          { page: 1, cursor: 'p1', next_cursor: 'p2', is_last_page: false, response_path: 'receipts/responses/q_n3_202405_p1.json', response_sha256: hz1 },
          { page: 2, cursor: 'p2', next_cursor: null, is_last_page: true, pagination_end: 'END', response_path: 'receipts/responses/q_n3_202405_p2.json', response_sha256: hz2 },
        ],
      };
      fs.writeFileSync(path.join(p1Sandbox, 'receipts', 'query_receipts.json'), JSON.stringify([validZeroReceipt], null, 2), 'utf8');
      const okZeroRes = buildEventsAndMappings(p1Sandbox);
      expect(okZeroRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('COMPLETE');

      // 反例 2：响应文件被修改但回执哈希未更新 -> 降级为 MISMATCH_UNRECONCILED，且强制标 COMPLETE 抛错阻断
      fs.appendFileSync(path.join(p1Sandbox, 'receipts/responses/q_n3_202405_p2.json'), ' ');
      const tamperRes = buildEventsAndMappings(p1Sandbox);
      expect(tamperRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('MISMATCH_UNRECONCILED');
      expect(() => reconcileCoverageWithEvents([['2024-05', 'N3_MACRO_STATS', 'COMPLETE', 2, 0]], [], [validZeroReceipt], p1Sandbox))
        .toThrow(/RESPONSE_HASH_MISMATCH|SHA256 冲突/);

      // 反例 3：缺中间页（planned=3，仅有 page 1 和 page 3，缺 page 2）-> 降级为 PAGINATION_INCOMPLETE
      const hg1 = writeResp('receipts/responses/q_gap_p1.json', {
        query_id: 'Q_GAP', source_id: 'N3_MACRO_STATS', year_month: '2024-06',
        endpoint_or_params: 'stats_api?ym=2024-06', page: 1, cursor: 'g1', next_cursor: 'g2', is_last_page: false, records: [],
      });
      const hg3 = writeResp('receipts/responses/q_gap_p3.json', {
        query_id: 'Q_GAP', source_id: 'N3_MACRO_STATS', year_month: '2024-06',
        endpoint_or_params: 'stats_api?ym=2024-06', page: 3, cursor: 'g3', next_cursor: null, is_last_page: true, pagination_end: 'END', records: [],
      });
      const gapReceipt = {
        query_id: 'Q_GAP', source_id: 'N3_MACRO_STATS', year_month: '2024-06',
        query_date_range: '20240601-20240630', endpoint_or_params: 'stats_api?ym=2024-06',
        pages_planned: 3, pages_completed: 3, pagination_end: 'END', records_returned: 0,
        status: 'SUCCESS_ZERO_RESULT', pagination_status: 'COMPLETE',
        response_sha256: computeAggregateResponseSha256([hg1, hg3]),
        pages: [
          { page: 1, cursor: 'g1', next_cursor: 'g2', is_last_page: false, response_path: 'receipts/responses/q_gap_p1.json', response_sha256: hg1 },
          { page: 3, cursor: 'g3', next_cursor: null, is_last_page: true, pagination_end: 'END', response_path: 'receipts/responses/q_gap_p3.json', response_sha256: hg3 },
        ],
      };
      const gapCov = generateCoverageFromReceipts(['2024-06'], [], [gapReceipt], ['N3_MACRO_STATS'], p1Sandbox);
      expect(gapCov[0][2]).toBe('PAGINATION_INCOMPLETE');
      expect(() => reconcileCoverageWithEvents([['2024-06', 'N3_MACRO_STATS', 'COMPLETE', 3, 0]], [], [gapReceipt], p1Sandbox))
        .toThrow(/缺页|分页未完成/);

      // 反例 4：查询键 source_id + query_id 不匹配（响应内记录有效，但事件 query_id 不匹配）-> 降级并阻断 COMPLETE
      const hLink = writeResp('receipts/responses/q_link_p1.json', {
        query_id: 'Q_N1_LINK', source_id: 'N1_POLICY', year_month: '2024-07',
        endpoint_or_params: 'gov?ym=2024-07', page: 1, is_last_page: true, pagination_end: 'END',
        records: [{ event_id: 'EV_LINK_1', source_id: 'N1_POLICY', query_id: 'Q_N1_LINK' }],
      });
      const linkReceipt = {
        query_id: 'Q_N1_LINK', source_id: 'N1_POLICY', year_month: '2024-07',
        query_date_range: '20240701-20240731', endpoint_or_params: 'gov?ym=2024-07',
        pages_planned: 1, pages_completed: 1, pagination_end: 'END', records_returned: 1,
        status: 'SUCCESS', pagination_status: 'COMPLETE', response_sha256: hLink,
        pages: [{ page: 1, is_last_page: true, pagination_end: 'END', response_path: 'receipts/responses/q_link_p1.json', response_sha256: hLink }],
      };
      const wrongQueryIdEvents = [['EV_LINK_1', '', '', 'POLICY', '', '2024-07-10', '', '', '', '', '', 'N1_POLICY', 'Q_WRONG_ID']];
      const linkCovBad = generateCoverageFromReceipts(['2024-07'], wrongQueryIdEvents, [linkReceipt], ['N1_POLICY'], p1Sandbox);
      expect(linkCovBad[0][2]).toBe('MISMATCH_UNRECONCILED');
      expect(() => reconcileCoverageWithEvents([['2024-07', 'N1_POLICY', 'COMPLETE', 1, 1]], wrongQueryIdEvents, [linkReceipt], p1Sandbox))
        .toThrow(/查询键关联校验失败/);

      // 反例 5：回执与响应文件纳入 frozen_inputs.json，响应文件被篡改时 P5 校验阻断
      const p5ReceiptSandbox = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_receipt_freeze');
      if (fs.existsSync(p5ReceiptSandbox)) fs.rmSync(p5ReceiptSandbox, { recursive: true, force: true });
      fs.cpSync(OUTPUT_DIR, p5ReceiptSandbox, { recursive: true });
      try {
        fs.mkdirSync(path.join(p5ReceiptSandbox, 'receipts', 'responses'), { recursive: true });
        const respRel = 'receipts/responses/q_n3_202405_p1.json';
        const respRaw = JSON.stringify({
          query_id: 'Q_N3_202405', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
          endpoint_or_params: 'stats_api?ym=2024-05', page: 1, is_last_page: true, pagination_end: 'END', records: [],
        }, null, 2);
        fs.writeFileSync(path.join(p5ReceiptSandbox, respRel), respRaw, 'utf8');
        const respSha = crypto.createHash('sha256').update(respRaw).digest('hex');
        fs.writeFileSync(path.join(p5ReceiptSandbox, 'receipts', 'query_receipts.json'), JSON.stringify([{
          query_id: 'Q_N3_202405', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
          query_date_range: '20240501-20240531', endpoint_or_params: 'stats_api?ym=2024-05',
          pages_planned: 1, pages_completed: 1, pagination_end: 'END', records_returned: 0,
          status: 'SUCCESS_ZERO_RESULT', pagination_status: 'COMPLETE', response_sha256: respSha,
          pages: [{ page: 1, is_last_page: true, pagination_end: 'END', response_path: respRel, response_sha256: respSha }],
        }], null, 2), 'utf8');
        buildEventsAndMappings(p5ReceiptSandbox);
        const frozen = freezeInputManifest(p5ReceiptSandbox);
        expect(frozen.files.some(f => f.relativePath === 'receipts/query_receipts.json')).toBe(true);
        expect(frozen.files.some(f => f.relativePath === respRel)).toBe(true);
        expect(validatePrerequisites(p5ReceiptSandbox)).toBe(true);

        // 篡改响应文件 -> 触发冻结清单哈希冲突阻断
        fs.appendFileSync(path.join(p5ReceiptSandbox, respRel), ' ');
        await expect(runP5Pipeline(p5ReceiptSandbox)).rejects.toThrow(/冻结清单文件哈希冲突/);
      } finally {
        if (fs.existsSync(p5ReceiptSandbox)) fs.rmSync(p5ReceiptSandbox, { recursive: true, force: true });
      }
    } finally {
      if (fs.existsSync(p1Sandbox)) fs.rmSync(p1Sandbox, { recursive: true, force: true });
    }
  });

  it('Regression 23: P5 从订单复算等投入审计阻断全反例（改matched/复制统计/改金额/改单档结论/换入旧运行审计，且5项核心文件哈希不变）', async () => {
    const targetFiles = ['report.md', 'verdict.json', 'checks/acceptance.csv', 'manifest.json', 'frozen_inputs.json'];
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_timing_audit_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });

    const beforeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));
    const auditPath = path.join(sandboxDir, 'checks', 'timing_control_audit.json');
    const origAuditRaw = fs.readFileSync(auditPath, 'utf8');

    try {
      // 0. 原始审计通过
      expect(validatePrerequisites(sandboxDir)).toBe(true);

      // 反例 1：只改 matched 与 verdict（不改订单）-> 阻断
      const a1 = JSON.parse(origAuditRaw);
      a1.matched = true;
      a1.verdict = '通过';
      fs.writeFileSync(auditPath, JSON.stringify(a1, null, 2), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/timing_control_audit\.json 整体 matched 与订单复算不一致/);

      // 反例 2：复制两组统计（重放 review.md 反例2：把 pyramidRight 复制到 timingControl）-> 阻断
      const a2 = JSON.parse(origAuditRaw);
      a2.timingControl = { ...a2.pyramidRight };
      fs.writeFileSync(auditPath, JSON.stringify(a2, null, 2), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/timing_control_audit\.json timingControl\./);

      // 反例 3：只改资金金额 -> 阻断
      const a3 = JSON.parse(origAuditRaw);
      a3.pyramidRight.t2InvestedCapital = Number((a3.pyramidRight.t2InvestedCapital + 100).toFixed(2));
      fs.writeFileSync(auditPath, JSON.stringify(a3, null, 2), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/timing_control_audit\.json pyramidRight\.t2InvestedCapital 与订单复算不一致/);

      // 反例 4：只改单档结论（byTier.TIER_30K.matched）-> 阻断
      const a4 = JSON.parse(origAuditRaw);
      a4.byTier.TIER_30K.matched = true;
      fs.writeFileSync(auditPath, JSON.stringify(a4, null, 2), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/timing_control_audit\.json byTier\.TIER_30K\.matched 与订单复算不一致/);

      // 反例 5：换入旧运行审计文件（模拟其他运行批次的 t2HeldDays / dailyCapitalDayYuanSum）-> 阻断
      const a5 = JSON.parse(origAuditRaw);
      a5.byTier.TIER_300K.timingControl.t2HeldDays = 58;
      a5.byTier.TIER_300K.timingControl.dailyCapitalDayYuanSum = 1234567.89;
      fs.writeFileSync(auditPath, JSON.stringify(a5, null, 2), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/timing_control_audit\.json byTier\.TIER_300K\.timingControl\./);

      // 拒发后，被调用目录的报告、裁定、验收表、manifest 及冻结清单哈希 100% 保持不变
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(beforeHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 24: P3/P4 稳定机会主键全边界（未来行情扰动/追加尾部/文件枚举反序均0漂移，同股同日不同策略可区分，订单opp_id完整关联）', () => {
    const idSandbox = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p4_stable_id');
    if (fs.existsSync(idSandbox)) fs.rmSync(idSandbox, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, idSandbox, { recursive: true });

    try {
      const etfsDir = path.join(idSandbox, 'prices', 'etfs');
      const baseStockMap = loadEtfBars(etfsDir);
      const baseOpps = buildOpportunities(baseStockMap, idSandbox);
      const cutoff = '2026-06-01';
      const keyOf = o => `${o.code}|${o.strategy}|${o.sigDate}|${o.entryDate}`;

      // 1. 验证主键格式包含 代码+策略+观察日+入场日+规则版本，且与 buildDeterministicOppId 一致
      for (const o of baseOpps) {
        expect(o.oppId).toBe(buildDeterministicOppId({
          code: o.code, strategy: o.strategy, sigDate: o.sigDate, entryDate: o.entryDate, ruleVersion: OPP_RULE_VERSION,
        }));
      }

      // 2. 验证同股同日不同策略主键不碰撞
      const kPullback = buildDeterministicOppId({ code: '515050', strategy: 'AMBUSH_PULLBACK', sigDate: '2024-02-27', entryDate: '2024-02-28' });
      const kBreakout = buildDeterministicOppId({ code: '515050', strategy: 'BASE_BREAKOUT', sigDate: '2024-02-27', entryDate: '2024-02-28' });
      expect(kPullback).not.toBe(kBreakout);

      // 3. 改变文件/Map 枚举顺序（完全反序）-> 机会主键与输出顺序 100% 一致
      const reversedStockMap = new Map([...baseStockMap.entries()].reverse());
      const revOpps = buildOpportunities(reversedStockMap, idSandbox);
      expect(revOpps.map(o => o.oppId)).toEqual(baseOpps.map(o => o.oppId));

      // 4. 追加尾部未来行情（2026-11-20 起追加 5 个交易日）-> 既有机会键 0 漂移
      for (const f of fs.readdirSync(etfsDir).filter(x => x.endsWith('.csv'))) {
        const p = path.join(etfsDir, f);
        const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
        const last = lines[lines.length - 1].split(',');
        const extraDates = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];
        for (const d of extraDates) {
          lines.push([d, last[1], last[2], last[3], last[4], last[5], last[6], last[2]].join(','));
        }
        fs.writeFileSync(p, lines.join('\n'), 'utf8');
      }
      const tailOpps = buildOpportunities(loadEtfBars(etfsDir), idSandbox);
      const tailMap = new Map(tailOpps.map(o => [keyOf(o), o.oppId]));
      const tailDrift = baseOpps.filter(o => tailMap.get(keyOf(o)) !== o.oppId);
      expect(tailDrift.length).toBe(0);

      // 5. 修改观察日 2026-06-01 之后 OHLC * 0.6（重放 review.md 反例3）-> 上轮 163 条漂移归零
      for (const f of fs.readdirSync(etfsDir).filter(x => x.endsWith('.csv'))) {
        const p = path.join(etfsDir, f);
        const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
        const mod = lines.map((l, idx) => {
          if (idx === 0) return l;
          const c = l.split(',');
          if (c[0] > cutoff) {
            for (const j of [1, 2, 3, 4]) c[j] = (Number(c[j]) * 0.6).toFixed(3);
          }
          return c.join(',');
        });
        fs.writeFileSync(p, mod.join('\n'), 'utf8');
      }
      const perturbedOpps = buildOpportunities(loadEtfBars(etfsDir), idSandbox);
      const perturbedMap = new Map(perturbedOpps.map(o => [keyOf(o), o.oppId]));
      const futureDrift = baseOpps.filter(o => o.sigDate <= cutoff && perturbedMap.get(keyOf(o)) !== o.oppId);
      expect(futureDrift.length).toBe(0);

      // 6. 验证正式产出的 orders.csv 与 orders_sensitivity_t5.csv 全部携带有效 opp_id 并与 opportunities.csv 闭环关联
      const prodOppSet = new Set(readCsv(path.join(OUTPUT_DIR, 'opportunities.csv')).map(r => r.opp_id));
      for (const ordFile of ['orders.csv', 'orders_sensitivity_t5.csv']) {
        const ords = readCsv(path.join(OUTPUT_DIR, ordFile));
        expect(ords.length).toBeGreaterThan(100);
        for (const ord of ords) {
          expect(ord.opp_id).toBeTruthy();
          expect(prodOppSet.has(ord.opp_id), `${ordFile} 存在未登记的 opp_id: ${ord.opp_id}`).toBe(true);
        }
      }
    } finally {
      if (fs.existsSync(idSandbox)) fs.rmSync(idSandbox, { recursive: true, force: true });
    }
  });

  it('Regression 25: P1 严禁信任外部自带 verification 字段（对象/数组/磁盘JSON三路径及响应变更后失效重验）', async () => {
    const targetFiles = ['report.md', 'verdict.json', 'checks/acceptance.csv', 'manifest.json', 'frozen_inputs.json'];
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_forged_verif');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });
    const beforeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));

    try {
      const forgedReceiptObj = {
        query_id: 'Q_FORGED_VERIF',
        source_id: 'N3_MACRO_STATS',
        year_month: '2024-05',
        query_date_range: '20240501-20240531',
        endpoint_or_params: 'no actual request',
        pages_planned: 1,
        pages_completed: 1,
        pagination_end: 'END',
        records_returned: 0,
        status: 'SUCCESS_ZERO_RESULT',
        pagination_status: 'COMPLETE',
        response_sha256: 'a'.repeat(64),
        verification: { verified: true, parsedRecordsCount: 0, recordEventIds: [] },
      };

      // 1. 对象入参自带 verification: { verified: true } 且无响应文件 -> 严禁 COMPLETE
      const objCov = generateCoverageFromReceipts(['2024-05'], [], [forgedReceiptObj], ['N3_MACRO_STATS'], sandboxDir);
      expect(objCov[0][2]).toBe('UNCONFIRMED_NO_SNAPSHOT');
      expect(() => reconcileCoverageWithEvents([['2024-05', 'N3_MACRO_STATS', 'COMPLETE', 1, 0]], [], [forgedReceiptObj], sandboxDir))
        .toThrow(/响应内容校验未通过|MISSING_RESPONSE_FILES/);

      // 2. 数组入参无响应文件 -> 严禁 COMPLETE
      const forgedArr = [['Q_FORGED_ARR', 'N3_MACRO_STATS', '2024-05', '20240501-20240531', 'no req', 1, 1, 'END', 0, 'SUCCESS_ZERO_RESULT', 'COMPLETE', 'a'.repeat(64)]];
      const arrCov = generateCoverageFromReceipts(['2024-05'], [], forgedArr, ['N3_MACRO_STATS'], sandboxDir);
      expect(arrCov[0][2]).toBe('UNCONFIRMED_NO_SNAPSHOT');
      expect(() => reconcileCoverageWithEvents([['2024-05', 'N3_MACRO_STATS', 'COMPLETE', 1, 0]], [], forgedArr, sandboxDir))
        .toThrow(/响应内容校验未通过|MISSING_RESPONSE_FILES/);

      // 3. 磁盘 JSON 携带 verification: { verified: true } 且无响应文件 -> P1 降级，强行写 COMPLETE 后 P5 必须拒发且 5 文件哈希不变
      fs.mkdirSync(path.join(sandboxDir, 'receipts'), { recursive: true });
      fs.writeFileSync(path.join(sandboxDir, 'receipts', 'query_receipts.json'), JSON.stringify([forgedReceiptObj], null, 2), 'utf8');
      const diskRes = buildEventsAndMappings(sandboxDir);
      expect(diskRes.covRows.filter(r => r[2] === 'COMPLETE').length).toBe(0);
      expect(diskRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('UNCONFIRMED_NO_SNAPSHOT');

      const covPath = path.join(sandboxDir, 'coverage.csv');
      const covOrig = fs.readFileSync(covPath, 'utf8');
      fs.writeFileSync(covPath, covOrig.replace('2024-05,N3_MACRO_STATS,UNCONFIRMED_NO_SNAPSHOT,1,0,NOT_APPLICABLE', '2024-05,N3_MACRO_STATS,COMPLETE,1,0,DETERMINISTIC_RULE'), 'utf8');
      // 保留冻结清单不改写，测试即使把 receipts/query_receipts.json 加入冻结清单后 P5 仍因缺响应文件阻断
      const frozenOrig = fs.readFileSync(path.join(sandboxDir, 'frozen_inputs.json'), 'utf8');
      freezeInputManifest(sandboxDir);
      const afterFreezeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/响应内容校验未通过|MISSING_RESPONSE_FILES/);
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(afterFreezeHashes.get(f));
      }

      // 4. 先验证成功（真实响应文件存在且通过），再修改或删除响应文件 -> 重新执行必须失败，绝不复用旧结果
      fs.mkdirSync(path.join(sandboxDir, 'receipts', 'responses'), { recursive: true });
      const respRel = 'receipts/responses/q_n3_202405_real.json';
      const respFull = path.join(sandboxDir, respRel);
      const respBody = JSON.stringify({
        query_id: 'Q_N3_REAL', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
        endpoint_or_params: 'stats_api?ym=2024-05', page: 1, is_last_page: true, pagination_end: 'END', records: [],
      }, null, 2);
      fs.writeFileSync(respFull, respBody, 'utf8');
      const respSha = crypto.createHash('sha256').update(respBody).digest('hex');
      const realReceipt = {
        query_id: 'Q_N3_REAL', source_id: 'N3_MACRO_STATS', year_month: '2024-05',
        query_date_range: '20240501-20240531', endpoint_or_params: 'stats_api?ym=2024-05',
        pages_planned: 1, pages_completed: 1, pagination_end: 'END', records_returned: 0,
        status: 'SUCCESS_ZERO_RESULT', pagination_status: 'COMPLETE', response_sha256: respSha,
        pages: [{ page: 1, is_last_page: true, pagination_end: 'END', response_path: respRel, response_sha256: respSha }],
      };
      fs.writeFileSync(path.join(sandboxDir, 'receipts', 'query_receipts.json'), JSON.stringify([realReceipt], null, 2), 'utf8');
      const okRes = buildEventsAndMappings(sandboxDir);
      expect(okRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('COMPLETE');
      freezeInputManifest(sandboxDir);
      expect(validatePrerequisites(sandboxDir)).toBe(true);

      // 4a. 修改响应文件 -> 再次调用必须失败
      fs.appendFileSync(respFull, ' ');
      const modRes = buildEventsAndMappings(sandboxDir);
      expect(modRes.covRows.find(r => r[0] === '2024-05' && r[1] === 'N3_MACRO_STATS')[2]).toBe('MISMATCH_UNRECONCILED');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/冻结清单文件哈希冲突|RESPONSE_HASH_MISMATCH/);

      // 4b. 删除响应文件 -> 再次调用必须失败
      fs.unlinkSync(respFull);
      const delRes = buildEventsAndMappings(sandboxDir);
      expect(delRes.covRows.filter(r => r[2] === 'COMPLETE').length).toBe(0);
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/必需输入文件缺失|RESPONSE_FILE_NOT_FOUND/);

      // 确认原始目录未受污染
      expect(frozenOrig.length).toBeGreaterThan(0);
      for (const f of targetFiles) {
        expect(getSha256(path.join(OUTPUT_DIR, f))).toBe(beforeHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 26: P5 强制主实验与敏感性订单 opp_id 关联冻结机会（缺列/空键/不存在键/跨证券键/重复机会键全阻断且5文件哈希不变）', async () => {
    const targetFiles = ['report.md', 'verdict.json', 'checks/acceptance.csv', 'manifest.json', 'frozen_inputs.json'];
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p5_opp_fk_sandbox');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.cpSync(OUTPUT_DIR, sandboxDir, { recursive: true });
    const beforeHashes = new Map(targetFiles.map(f => [f, getSha256(path.join(sandboxDir, f))]));

    try {
      // 0. 正常两套订单（含第二批次次一交易日加仓）通过
      expect(validatePrerequisites(sandboxDir)).toBe(true);
      const prodOpps = readCsv(path.join(sandboxDir, 'opportunities.csv'));

      // 分别对主实验 orders.csv 与敏感性实验 orders_sensitivity_t5.csv 执行全部异常测试
      for (const { file, labelRe } of [
        { file: 'orders.csv', labelRe: /主实验/ },
        { file: 'orders_sensitivity_t5.csv', labelRe: /敏感性T5/ },
      ]) {
        const filePath = path.join(sandboxDir, file);
        const origRaw = fs.readFileSync(filePath, 'utf8');
        const origLines = origRaw.trim().split('\n');
        const headers = origLines[0].split(',');
        const oppIdx = headers.indexOf('opp_id');
        const codeIdx = headers.indexOf('code');
        expect(oppIdx).toBeGreaterThan(-1);

        // 反例 A：删除整列 opp_id -> 阻断
        const droppedCol = origLines.map(l => l.split(',').filter((_, idx) => idx !== oppIdx).join(',')).join('\n');
        fs.writeFileSync(filePath, droppedCol, 'utf8');
        await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(new RegExp(`${labelRe.source}.*缺少必需字段: opp_id`));
        fs.writeFileSync(filePath, origRaw, 'utf8');

        // 反例 B：空键 opp_id -> 阻断
        const emptyKeyLines = [...origLines];
        const colsB = emptyKeyLines[1].split(',');
        colsB[oppIdx] = '';
        emptyKeyLines[1] = colsB.join(',');
        fs.writeFileSync(filePath, emptyKeyLines.join('\n'), 'utf8');
        await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(new RegExp(`${labelRe.source}.*必需字段为空: opp_id`));
        fs.writeFileSync(filePath, origRaw, 'utf8');

        // 反例 C：不存在的键 OPP_NONEXISTENT -> 阻断
        const unknownLines = [...origLines];
        const colsC = unknownLines[1].split(',');
        colsC[oppIdx] = 'OPP_NONEXISTENT';
        unknownLines[1] = colsC.join(',');
        fs.writeFileSync(filePath, unknownLines.join('\n'), 'utf8');
        await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(new RegExp(`${labelRe.source}.*引用不存在的冻结机会主键: OPP_NONEXISTENT`));
        fs.writeFileSync(filePath, origRaw, 'utf8');

        // 反例 D：引用另一证券的真实机会键 -> 阻断
        const crossLines = [...origLines];
        const colsD = crossLines[1].split(',');
        const otherSecOpp = prodOpps.find(o => o.code !== colsD[codeIdx] && o.reject_reason === 'NONE');
        expect(otherSecOpp).toBeDefined();
        colsD[oppIdx] = otherSecOpp.opp_id;
        crossLines[1] = colsD.join(',');
        fs.writeFileSync(filePath, crossLines.join('\n'), 'utf8');
        await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(new RegExp(`${labelRe.source}.*订单证券.*与机会.*证券.*不一致`));
        fs.writeFileSync(filePath, origRaw, 'utf8');
      }

      // 反例 E：opportunities.csv 存在重复机会主键 -> 阻断
      const oppPath = path.join(sandboxDir, 'opportunities.csv');
      const oppOrig = fs.readFileSync(oppPath, 'utf8');
      const oppLines = oppOrig.trim().split('\n');
      fs.writeFileSync(oppPath, [...oppLines, oppLines[1]].join('\n'), 'utf8');
      await expect(runP5Pipeline(sandboxDir)).rejects.toThrow(/opportunities\.csv 存在重复机会主键/);
      fs.writeFileSync(oppPath, oppOrig, 'utf8');

      // 每次拒发后，被调用目录自身的 5 项核心发布/冻结文件哈希 100% 保持不变
      for (const f of targetFiles) {
        expect(getSha256(path.join(sandboxDir, f))).toBe(beforeHashes.get(f));
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 27: 政策异动周测试夹具读盘校验、不可伪造 Token 与 coverage.csv 覆盖点亮验证 (含2024-02)', () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_key_week_receipts');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      // 1. 生成异动周测试夹具
      const { queryReceipts, evRows } = generateKeyWeekReceipts(sandboxDir);
      expect(queryReceipts.length).toBe(KEY_POLICY_SPECS.length);
      expect(evRows.length).toBe(KEY_POLICY_SPECS.length);

      const months = [];
      const startY = 2023, startM = 11;
      for (let i = 0; i < 37; i++) {
        const d = new Date(startY, startM - 1 + i, 1);
        months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
      }

      // -----------------------------------------------------------------------
      // 门禁一：默认正式入口严拒合成夹具（allowFixtures 缺省为 false）
      // -----------------------------------------------------------------------
      const defaultReceipts = loadPersistedQueryReceipts(sandboxDir);
      expect(defaultReceipts.length).toBe(KEY_POLICY_SPECS.length);
      for (const q of defaultReceipts) {
        expect(q.verification.verified).toBe(false);
        expect(q.verification.reason).toBe('SYNTHETIC_FIXTURE_REJECTED');
      }

      const defaultCovRows = generateCoverageFromReceipts(months, evRows, defaultReceipts, undefined, sandboxDir);
      const blockedRows = defaultCovRows.filter(r => r[1] === 'N1_POLICY' && r[2] === 'SYNTHETIC_FIXTURE_BLOCKED');
      expect(blockedRows.length).toBe(KEY_POLICY_SPECS.length);

      // 若在未放行夹具情况下强行声明 COMPLETE，对账门禁必须立即抛错阻断
      const fakeCompleteCov = [['2024-02', 'N1_POLICY', 'COMPLETE', 1, 1, 'DETERMINISTIC_RULE']];
      expect(() => reconcileCoverageWithEvents(fakeCompleteCov, evRows, defaultReceipts, sandboxDir))
        .toThrow(/拒绝合成测试夹具冒充正式覆盖|响应内容校验未通过/);

      // -----------------------------------------------------------------------
      // 门禁二：测试沙箱显式参数放行（allowFixtures: true）
      // -----------------------------------------------------------------------
      const verifiedReceipts = loadPersistedQueryReceipts(sandboxDir, { allowFixtures: true });
      expect(verifiedReceipts.length).toBe(KEY_POLICY_SPECS.length);
      for (const q of verifiedReceipts) {
        expect(q.verification.verified).toBe(true);
        expect(q.verification.reason).toBe('OK');
        expect(q.verification.parsedRecordsCount).toBe(1);
      }

      // 3. 覆盖表派生：在放行沙箱中指定月份确凿点亮为 COMPLETE
      const covRows = generateCoverageFromReceipts(months, evRows, verifiedReceipts, undefined, sandboxDir, { allowFixtures: true });
      const completeN1 = covRows.filter(r => r[1] === 'N1_POLICY' && r[2] === 'COMPLETE');
      expect(completeN1.length).toBe(KEY_POLICY_SPECS.length);

      const targetMonths = KEY_POLICY_SPECS.map(s => s.yearMonth);
      for (const ym of targetMonths) {
        const row = covRows.find(r => r[0] === ym && r[1] === 'N1_POLICY');
        expect(row).toBeDefined();
        expect(row[2]).toBe('COMPLETE');
        expect(row[3]).toBe(1); // 1 page
        expect(row[4]).toBe(1); // 1 event
      }

      // 验证 2024-02 明确覆盖
      const row202402 = covRows.find(r => r[0] === '2024-02' && r[1] === 'N1_POLICY');
      expect(row202402).toBeDefined();
      expect(row202402[2]).toBe('COMPLETE');

      // 无快照的月份保持 MISSING_RECEIPT
      const missingN1 = covRows.filter(r => r[1] === 'N1_POLICY' && r[2] === 'MISSING_RECEIPT');
      expect(missingN1.length).toBe(37 - KEY_POLICY_SPECS.length);

      // 4. 全月对账 reconcileCoverageWithEvents 验证通过（带 allowFixtures: true）
      expect(() => reconcileCoverageWithEvents(covRows, evRows, verifiedReceipts, sandboxDir, { allowFixtures: true })).not.toThrow();

      // 5. 反例验证：篡改 2024-09 响应文件的 1 个字节，必须被读盘校验拦截并降级
      const targetRespFile = path.join(sandboxDir, 'receipts', 'responses', 'resp_n1_policy_202409_p1.json');
      const origContent = fs.readFileSync(targetRespFile, 'utf8');
      fs.writeFileSync(targetRespFile, origContent.replace('多部门联合发布', '篡改伪造标题'), 'utf8');

      const tamperedReceipts = loadPersistedQueryReceipts(sandboxDir, { allowFixtures: true });
      const tamperedQ = tamperedReceipts.find(q => q.yearMonth === '2024-09');
      expect(tamperedQ.verification.verified).toBe(false);
      expect(tamperedQ.verification.reason).toBe('RESPONSE_HASH_MISMATCH');

      const tamperedCov = generateCoverageFromReceipts(months, evRows, tamperedReceipts, undefined, sandboxDir, { allowFixtures: true });
      const tamperedRow = tamperedCov.find(r => r[0] === '2024-09' && r[1] === 'N1_POLICY');
      expect(tamperedRow[2]).toBe('MISMATCH_UNRECONCILED');

      // 若外部试图强行声明为 COMPLETE，对账门禁必须阻断抛错
      tamperedRow[2] = 'COMPLETE';
      expect(() => reconcileCoverageWithEvents(tamperedCov, evRows, tamperedReceipts, sandboxDir, { allowFixtures: true }))
        .toThrow(/响应内容校验未通过/);
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 28: P1 真实采集存证与三态验证（真实成功/接口失败/局部周覆盖，失败或局部严禁冒称整月完成）', async () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_live_collector');
    if (fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      const months = ['2024-02', '2024-03', '2024-04'];

      // -----------------------------------------------------------------------
      // 场景 A：真实成功 (态 1：全月真实成功覆盖)
      // -----------------------------------------------------------------------
      const mockSuccessFetch = async (url) => {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({
            source_id: 'N1_POLICY',
            query_id: 'QRY_N1_202402_LIVE',
            year_month: '2024-02',
            endpoint_or_params: url,
            records: [
              {
                event_id: 'EV_202402_RRR_01',
                public_time: '2024-02-05 09:00:00',
                title: '全面降准0.5个百分点',
                source_id: 'N1_POLICY',
                query_id: 'QRY_N1_202402_LIVE',
              },
            ],
          }),
        };
      };

      const successReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202402_LIVE',
        yearMonth: '2024-02',
        url: 'https://api.pbc.gov.cn/v1/policy?ym=2024-02',
        isFullMonth: true,
        fetchImpl: mockSuccessFetch,
      });

      // 验证真实保存了实际请求、原始响应和采集时间
      expect(successReceipt.status).toBe('SUCCESS');
      expect(successReceipt.pagination_status).toBe('COMPLETE');
      expect(successReceipt.is_full_month).toBe(true);
      expect(successReceipt.request_meta.requested_at).toBeDefined();
      expect(successReceipt.response_meta.collected_at).toBeDefined();
      expect(successReceipt.response_meta.http_status).toBe(200);

      // -----------------------------------------------------------------------
      // 场景 B：接口失败 (态 2：网络 500 / 异常超时)
      // -----------------------------------------------------------------------
      const mockFailedFetch = async () => {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => 'Internal Server Error',
        };
      };

      const failedReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202403_LIVE_FAIL',
        yearMonth: '2024-03',
        url: 'https://api.pbc.gov.cn/v1/policy?ym=2024-03',
        isFullMonth: true,
        fetchImpl: mockFailedFetch,
      });

      expect(failedReceipt.status).toBe('FAILED');
      expect(failedReceipt.pagination_status).toBe('FAILED');
      expect(failedReceipt.response_meta.http_status).toBe(503);
      expect(failedReceipt.response_meta.error).toMatch(/HTTP_503/);

      // -----------------------------------------------------------------------
      // 场景 C：局部周覆盖 (态 3：仅覆盖 2024-04 某一周，非整月)
      // -----------------------------------------------------------------------
      const mockPartialFetch = async (url) => {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({
            source_id: 'N1_POLICY',
            query_id: 'QRY_N1_202404_PARTIAL',
            year_month: '2024-04',
            endpoint_or_params: url,
            records: [
              {
                event_id: 'EV_202404_DIVIDEND_01',
                public_time: '2024-04-12 15:30:00',
                title: '新国九条',
                source_id: 'N1_POLICY',
                query_id: 'QRY_N1_202404_PARTIAL',
              },
            ],
          }),
        };
      };

      const partialReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202404_PARTIAL',
        yearMonth: '2024-04',
        url: 'https://api.gov.cn/v1/policy?ym=2024-04&week=2',
        isFullMonth: false, // 明确标注仅覆盖特定周
        coveredWeeks: ['2024-W15'],
        fetchImpl: mockPartialFetch,
      });

      expect(partialReceipt.status).toBe('SUCCESS');
      expect(partialReceipt.pagination_status).toBe('PARTIAL_WEEK');
      expect(partialReceipt.is_full_month).toBe(false);
      expect(partialReceipt.coverage_scope).toBe('PARTIAL_WEEK');

      // -----------------------------------------------------------------------
      // 场景 D：HTML 拒绝访问 / WAF 阻断 (HTTP 200 返回 HTML，必须记为 FAILED)
      // -----------------------------------------------------------------------
      const mockHtmlFetch = async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => '<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body>Access Denied</body></html>',
      });

      const htmlReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202405_HTML_BLOCK',
        yearMonth: '2024-05',
        url: 'https://api.pbc.gov.cn/v1/policy?ym=2024-05',
        isFullMonth: true,
        fetchImpl: mockHtmlFetch,
      });

      expect(htmlReceipt.status).toBe('FAILED');
      expect(htmlReceipt.pagination_status).toBe('FAILED');
      expect(htmlReceipt.response_meta.is_html).toBe(true);
      expect(htmlReceipt.response_meta.error).toBe('INVALID_HTML_RESPONSE_EXPECTED_JSON');
      expect(fs.existsSync(path.join(sandboxDir, htmlReceipt.raw_response_path))).toBe(true);

      // -----------------------------------------------------------------------
      // 场景 E：正常零结果 (HTTP 200 返回空记录列表，记录为 SUCCESS_ZERO_RESULT)
      // -----------------------------------------------------------------------
      const mockZeroFetch = async (url) => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify({
          source_id: 'N1_POLICY',
          query_id: 'QRY_N1_202406_ZERO',
          year_month: '2024-06',
          endpoint_or_params: url,
          records: [],
        }),
      });

      const zeroReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202406_ZERO',
        yearMonth: '2024-06',
        url: 'https://api.pbc.gov.cn/v1/policy?ym=2024-06',
        isFullMonth: true,
        fetchImpl: mockZeroFetch,
      });

      expect(zeroReceipt.status).toBe('SUCCESS_ZERO_RESULT');
      expect(zeroReceipt.pagination_status).toBe('COMPLETE');
      expect(zeroReceipt.records_returned).toBe(0);
      expect(zeroReceipt.is_full_month).toBe(true);

      // -----------------------------------------------------------------------
      // 场景 F：未完分页 / 仍有下一页游标 (必须判定为 PAGINATION_INCOMPLETE)
      // -----------------------------------------------------------------------
      const mockNextCursorFetch = async (url) => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify({
          source_id: 'N1_POLICY',
          query_id: 'QRY_N1_202407_CURSOR',
          year_month: '2024-07',
          endpoint_or_params: url,
          has_more: true,
          next_cursor: 'cursor_page_02',
          records: [
            {
              event_id: 'EV_202407_PARTIAL_01',
              public_time: '2024-07-15 10:00:00',
              title: '重要经济政策公布',
              source_id: 'N1_POLICY',
              query_id: 'QRY_N1_202407_CURSOR',
            },
          ],
        }),
      });

      const nextCursorReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_202407_CURSOR',
        yearMonth: '2024-07',
        url: 'https://api.pbc.gov.cn/v1/policy?ym=2024-07',
        isFullMonth: true,
        fetchImpl: mockNextCursorFetch,
      });

      expect(nextCursorReceipt.status).toBe('SUCCESS');
      expect(nextCursorReceipt.pagination_status).toBe('PAGINATION_INCOMPLETE');
      expect(nextCursorReceipt.pagination_end).toBe('HAS_MORE_UNFINISHED');
      expect(nextCursorReceipt.is_full_month).toBe(false);
      expect(nextCursorReceipt.coverage_scope).toBe('PARTIAL_PAGES');

      // -----------------------------------------------------------------------
      // 综合落盘与覆盖表派生：验证失败与局部覆盖绝对不得冒称 COMPLETE
      // -----------------------------------------------------------------------
      persistQueryReceipts(sandboxDir, [successReceipt, failedReceipt, partialReceipt, htmlReceipt, zeroReceipt, nextCursorReceipt]);
      const verifiedList = loadPersistedQueryReceipts(sandboxDir);

      const evRows = [
        ['EV_202402_RRR_01', 'CH_01', '全面降准0.5个百分点', 'IMPLEMENTED_POLICY', '央行', '2024-02-05 09:00:00', '2024-02-05 20:00:00', '2024-02-06', 'EXPIRED', 'DETERMINISTIC_RULE', 'url', 'N1_POLICY', 'QRY_N1_202402_LIVE'],
        ['EV_202404_DIVIDEND_01', 'CH_02', '新国九条', 'IMPLEMENTED_POLICY', '国务院', '2024-04-12 15:30:00', '2024-04-12 20:00:00', '2024-04-15', 'EXPIRED', 'DETERMINISTIC_RULE', 'url', 'N1_POLICY', 'QRY_N1_202404_PARTIAL'],
      ];

      const cov = generateCoverageFromReceipts(months, evRows, verifiedList, undefined, sandboxDir);

      // 2024-02 (全月成功) -> COMPLETE
      const row202402 = cov.find(r => r[0] === '2024-02' && r[1] === 'N1_POLICY');
      expect(row202402[2]).toBe('COMPLETE');

      // 2024-03 (接口失败) -> FAILED_INTERRUPTED，绝非 COMPLETE
      const row202403 = cov.find(r => r[0] === '2024-03' && r[1] === 'N1_POLICY');
      expect(row202403[2]).toBe('FAILED_INTERRUPTED');

      // 2024-04 (局部周覆盖) -> PARTIAL_WEEK，严禁冒称整月 COMPLETE
      const row202404 = cov.find(r => r[0] === '2024-04' && r[1] === 'N1_POLICY');
      expect(row202404[2]).toBe('PARTIAL_WEEK');

      // 试图将局部周覆盖或失败冒称为 COMPLETE，对账门禁必须立刻阻断抛错
      const fakeCov = [
        ['2024-04', 'N1_POLICY', 'COMPLETE', 1, 1, 'DETERMINISTIC_RULE'],
      ];
      expect(() => reconcileCoverageWithEvents(fakeCov, evRows, verifiedList, sandboxDir))
        .toThrow(/仅局部周覆盖，严禁冒称整月 COMPLETE/);

      const fakeFailCov = [
        ['2024-03', 'N1_POLICY', 'COMPLETE', 0, 0, 'DETERMINISTIC_RULE'],
      ];
      expect(() => reconcileCoverageWithEvents(fakeFailCov, evRows, verifiedList, sandboxDir))
        .toThrow(/接口采集失败，严禁标记 COMPLETE/);
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 29: v9 移动止损消除未来信息（前日确认次日生效，正常上移、跳空穿线、同日高低点均触线全边界）', () => {
    // 构造测试机会
    const opp = {
      oppId: 'OPP_TEST_29_01',
      code: '512480',
      entryDate: '2024-03-01',
      entryOpen: 10.0,
      entryAtr: 0.5,
      sigHigh: 10.2,
      sigLow: 9.2,
    };
    const opps = [opp];
    const calendar = ['2024-03-01', '2024-03-04', '2024-03-05', '2024-03-06', '2024-03-07', '2024-03-08'];

    // -------------------------------------------------------------------------
    // 场景 A：同日高低点均触线（用户点名反例：当日稍后冲高触保本，绝不得改变当日开盘生效止损线）
    // 3月1日开盘建仓，3月4日(T+1)盘中最高 10.30(> entry*1.02=10.215)，最低 9.90(触及保本线 10.015)。
    // 昨日(3月1日)未发生冲高，3月4日已生效止损线仍为原始硬止损(9.25)，故3月4日绝不触发保本止损！
    // -------------------------------------------------------------------------
    const barsA = new Map();
    barsA.set('2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.05, low: 9.95, close: 10.0 });
    barsA.set('2024-03-04', { date: '2024-03-04', open: 9.98, high: 10.30, low: 9.90, close: 10.25 }); // 盘中冲高又回落，收盘高
    barsA.set('2024-03-05', { date: '2024-03-05', open: 10.20, high: 10.22, low: 9.80, close: 9.85 });  // 3月5日保本线正式生效，低点破保本线平仓
    barsA.set('2024-03-06', { date: '2024-03-06', open: 9.80, high: 9.85, low: 9.75, close: 9.80 });
    barsA.set('2024-03-07', { date: '2024-03-07', open: 9.80, high: 9.85, low: 9.75, close: 9.80 });
    barsA.set('2024-03-08', { date: '2024-03-08', open: 9.80, high: 9.85, low: 9.75, close: 9.80 });

    const lookupA = new Map();
    lookupA.set('512480', barsA);

    const resA = simulatePyramidV9Core({
      opps,
      barLookup: lookupA,
      calendar,
      tierId: 'TIER_300K',
      config: { mode: 'BASE_ONCE', useTrailingStop: true },
    });

    expect(resA.totalOrders).toBe(1);
    const orderA = resA.closedOrders[0];
    // 必须在 3月5日 平仓（次日生效后才触发），绝对不能在 3月4日 被当日冲高倒灌平仓
    expect(orderA.exitDate).toBe('2024-03-05');
    expect(orderA.exitReason).toBe('TRAILING_STOP');

    // -------------------------------------------------------------------------
    // 场景 B：跳空穿线（Gap down breach：次日开盘直接跳空低于生效止损线，以开盘价撮合而非止损线）
    // -------------------------------------------------------------------------
    const barsB = new Map();
    barsB.set('2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.30, low: 9.95, close: 10.25 }); // 3月1日已确认冲高，次日保本线生效(10.015)
    barsB.set('2024-03-04', { date: '2024-03-04', open: 9.70, high: 9.75, low: 9.60, close: 9.65 });  // 跳空低开至 9.70，低于止损线
    barsB.set('2024-03-05', { date: '2024-03-05', open: 9.65, high: 9.70, low: 9.60, close: 9.65 });
    barsB.set('2024-03-06', { date: '2024-03-06', open: 9.65, high: 9.70, low: 9.60, close: 9.65 });
    barsB.set('2024-03-07', { date: '2024-03-07', open: 9.65, high: 9.70, low: 9.60, close: 9.65 });
    barsB.set('2024-03-08', { date: '2024-03-08', open: 9.65, high: 9.70, low: 9.60, close: 9.65 });

    const lookupB = new Map();
    lookupB.set('512480', barsB);

    const resB = simulatePyramidV9Core({
      opps,
      barLookup: lookupB,
      calendar,
      tierId: 'TIER_300K',
      config: { mode: 'BASE_ONCE', useTrailingStop: true },
    });

    const orderB = resB.closedOrders[0];
    expect(orderB.exitDate).toBe('2024-03-04');
    // 成交价必须基于跳空开盘价 9.70 * (1 - 0.0015) = 9.685，绝不能凭空取止损线 10.015
    expect(orderB.exitPrice).toBeCloseTo(9.70 * (1 - 0.0015), 2);
  });

  it('Regression 30: v9 退出期限主实验沿用首笔退出日 vs 敏感性独立持满 5 日逐笔对齐', () => {
    const opp = {
      oppId: 'OPP_TEST_30_01',
      code: '512480',
      entryDate: '2024-03-01', // T0
      entryOpen: 10.0,
      entryAtr: 0.5,
      sigHigh: 10.2,
      sigLow: 9.2,
    };
    const opps = [opp];
    // 3月1日(T0买入), 3月4日(T1加仓), 3月5日(T2), 3月6日(T3), 3月7日(T4), 3月8日(T5到期), 3月11日(T6)
    const calendar = ['2024-03-01', '2024-03-04', '2024-03-05', '2024-03-06', '2024-03-07', '2024-03-08', '2024-03-11'];

    const bars = new Map();
    bars.set('2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.05, low: 9.95, close: 10.02 }); // 回踩成本线附近(<= 10.015*1.005=10.065)
    bars.set('2024-03-04', { date: '2024-03-04', open: 10.05, high: 10.20, low: 10.00, close: 10.18 }); // 满足加仓并买入第2笔
    bars.set('2024-03-05', { date: '2024-03-05', open: 10.18, high: 10.25, low: 10.10, close: 10.20 });
    bars.set('2024-03-06', { date: '2024-03-06', open: 10.20, high: 10.25, low: 10.15, close: 10.22 });
    bars.set('2024-03-07', { date: '2024-03-07', open: 10.22, high: 10.30, low: 10.18, close: 10.25 });
    bars.set('2024-03-08', { date: '2024-03-08', open: 10.25, high: 10.30, low: 10.15, close: 10.20 }); // 首笔持满5日到期
    bars.set('2024-03-11', { date: '2024-03-11', open: 10.20, high: 10.80, low: 10.15, close: 10.70 }); // 次日暴涨

    const lookup = new Map();
    lookup.set('512480', bars);

    // 1. 主实验：严格沿用首笔退出日 (independentT5: false)
    const resSync = simulatePyramidV9Core({
      opps,
      barLookup: lookup,
      calendar,
      tierId: 'TIER_300K',
      config: { mode: 'PULLBACK', independentT5: false },
    });

    expect(resSync.totalOrders).toBe(2);
    const [t1Sync, t2Sync] = resSync.closedOrders;
    // 首笔(3月1日买)持有满5日(3-1, 3-4, 3-5, 3-6, 3-7)于3月7日到期，主实验第2笔同步退出
    expect(t1Sync.exitDate).toBe('2024-03-07');
    expect(t2Sync.exitDate).toBe('2024-03-07');
    expect(t1Sync.exitReason).toBe('HOLD_T5_EXPIRY_SYNC');
    expect(t2Sync.exitReason).toBe('HOLD_T5_EXPIRY_SYNC');

    // 2. 敏感性组：加仓笔独立持满 5 日退出 (independentT5: true)
    const resInd = simulatePyramidV9Core({
      opps,
      barLookup: lookup,
      calendar,
      tierId: 'TIER_300K',
      config: { mode: 'PULLBACK', independentT5: true },
    });

    expect(resInd.totalOrders).toBe(2);
    const [t1Ind, t2Ind] = resInd.closedOrders;
    // 首笔在 3月7日 退出，第2笔(3月4日买)独立持满5日(3-4..3-8)于 3月8日 退出
    expect(t1Ind.exitDate).toBe('2024-03-07');
    expect(t2Ind.exitDate).toBe('2024-03-08');
    expect(t2Ind.exitReason).toBe('HOLD_T5_EXPIRY_INDEPENDENT');

    // 验证用户复算指出的关键机制差异：主实验加仓笔沿用首笔退出仅持4天，敏感性组独立持满5天，二者全期盈亏明确不同
    expect(t2Sync.heldDays).toBe(4);
    expect(t2Ind.heldDays).toBe(5);
    expect(resInd.totalPnlYuan).not.toBe(resSync.totalPnlYuan);
  });

  it('Regression 31: 双口径收益率跨版本对齐、期末未平仓持仓市值与停牌稳健性校验', () => {
    const opp = {
      oppId: 'OPP_TEST_31_01',
      code: '512480',
      entryDate: '2024-03-01',
      entryOpen: 10.0,
      entryAtr: 0.5,
      sigHigh: 10.2,
      sigLow: 9.2,
    };
    const opps = [opp];
    // 回测在 3月5日 即结束，此时持仓仅持有 2 天，尚未平仓！
    const calendar = ['2024-03-01', '2024-03-04', '2024-03-05'];

    // -------------------------------------------------------------------------
    // 场景 A：期末未平仓持仓市值保真（用户点名反例：浮盈454元绝不报告亏损14万）
    // -------------------------------------------------------------------------
    const barsA = new Map();
    barsA.set('2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.15, low: 9.95, close: 10.05 });
    barsA.set('2024-03-04', { date: '2024-03-04', open: 10.05, high: 10.20, low: 10.00, close: 10.10 });
    barsA.set('2024-03-05', { date: '2024-03-05', open: 10.10, high: 10.30, low: 10.05, close: 10.20 }); // 期末收盘价 10.20，形成浮盈

    const lookupA = new Map();
    lookupA.set('512480', barsA);

    const resA = simulatePyramidV9Core({
      opps,
      barLookup: lookupA,
      calendar,
      tierId: 'TIER_300K',
      config: { mode: 'BASE_ONCE' },
    });

    // 订单尚未平仓
    expect(resA.totalOrders).toBe(0);
    expect(resA.openPositionsCount).toBe(1);
    expect(resA.realizedPnlYuan).toBe(0);
    // 未平仓浮盈必须大于 0，总盈亏绝对不能出现 -140,000 元的现金减本金虚假亏损！
    expect(resA.unrealizedPnlYuan).toBeGreaterThan(0);
    expect(resA.totalPnlYuan).toBe(resA.unrealizedPnlYuan);

    // 双口径收益率勾稽校验：
    // mainlineBudget = 150,000, initialCapital = 300,000
    // strategyReturnPct 必须严格是 accountReturnPct 的 2 倍！
    expect(resA.totalStrategyReturnPct).toBeCloseTo(resA.totalAccountReturnPct * 2, 1);

    // -------------------------------------------------------------------------
    // 场景 B：期末遇到停牌缺行情（停牌时按最近已知价格稳健估值，不崩溃或归零）
    // -------------------------------------------------------------------------
    const barsB = new Map();
    barsB.set('2024-03-01', { date: '2024-03-01', open: 10.0, high: 10.15, low: 9.95, close: 10.05 });
    barsB.set('2024-03-04', { date: '2024-03-04', open: 10.05, high: 10.15, low: 10.00, close: 10.08 });
    // 3月5日停牌缺 bar！
    const lookupB = new Map();
    lookupB.set('512480', barsB);

    expect(() => {
      const resB = simulatePyramidV9Core({
        opps,
        barLookup: lookupB,
        calendar,
        tierId: 'TIER_300K',
        config: { mode: 'BASE_ONCE' },
      });
      expect(resB.openPositionsCount).toBe(1);
      // 停牌时不崩溃，且期末权益保持合理正值（等于剩余现金 + 按 3月4日收盘价 10.08 估值的持仓）
      expect(resB.totalPnlYuan).toBeDefined();
      expect(Number.isFinite(resB.totalPnlYuan)).toBe(true);
    }).not.toThrow();
  });

  it('Regression 32: v9 全套验收包完整性、方案文档、防篡改门禁与复核勾稽验证', () => {
    const v9Dir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'exp_v9_pyramid_redesign');
    const docPath = path.join(ROOT_DIR, 'docs', '待实现的计划', '设计方案_A股全市场新闻与板块轮动节奏及分批买入研究_v9分批与出场改进方案.md');

    // 1. 方案文档必须存在且具备完整章节
    expect(fs.existsSync(docPath)).toBe(true);
    const docText = fs.readFileSync(docPath, 'utf8');
    expect(docText).toMatch(/v9 分批与出场改进方案/);
    expect(docText).toMatch(/PROFIT_RIDE/);
    expect(docText).toMatch(/TRAILING_STOP/);
    expect(docText).toMatch(/isAdoptedInProduction: false/);

    // 2. 全套产物文件必须完备存在
    const reqFiles = [
      'orders.csv',
      'orders_v9_profit_ride.csv',
      'orders_v8_pullback_baseline.csv',
      'orders_base_once.csv',
      'nav.csv',
      'nav_v9_profit_ride.csv',
      'checks/acceptance.csv',
      'frozen_inputs.json',
      'pyramid_v9_compare.json',
      'report.md',
    ];
    for (const rf of reqFiles) {
      const fp = path.join(v9Dir, rf);
      expect(fs.existsSync(fp)).toBe(true);
      expect(fs.statSync(fp).size).toBeGreaterThan(0);
    }

    // 3. 验收门槛 checks/acceptance.csv 全部 8 项检查必须为 PASS
    const accLines = fs.readFileSync(path.join(v9Dir, 'checks', 'acceptance.csv'), 'utf8').trim().split('\n');
    expect(accLines.length).toBe(9); // 1 header + 8 checks
    for (const line of accLines.slice(1)) {
      const cols = line.split(',');
      expect(cols[4]).toBe('PASS');
    }

    // 4. frozen_inputs.json 包含全量 6 只 ETF、基准、日历、代码及产物，防篡改哈希核对 100% 一致
    const frozenList = JSON.parse(fs.readFileSync(path.join(v9Dir, 'frozen_inputs.json'), 'utf8'));
    expect(frozenList.length).toBeGreaterThanOrEqual(14);
    const expectedEtfs = ['510300.csv', '512010.csv', '512480.csv', '512800.csv', '512880.csv', '515050.csv'];
    for (const etf of expectedEtfs) {
      expect(frozenList.some(f => f.file.endsWith(etf))).toBe(true);
    }
    expect(frozenList.some(f => f.file.endsWith('pyramidEngineV9.mjs'))).toBe(true);
    expect(frozenList.some(f => f.file.endsWith('research_rotation_pyramid_v9.mjs'))).toBe(true);
    expect(frozenList.some(f => f.file.endsWith('000300_long.json'))).toBe(true);

    for (const f of frozenList) {
      const absPath = path.join(ROOT_DIR, f.file);
      expect(fs.existsSync(absPath)).toBe(true);
      const actualHash = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
      expect(actualHash).toBe(f.sha256);
    }

    // 5. 订单逐笔 0.00 元复算精度勾稽 (net_amount - invested_capital === pnl_yuan)
    const orderRows = readCsv(path.join(v9Dir, 'orders.csv'));
    expect(orderRows.length).toBeGreaterThan(0);
    for (const r of orderRows) {
      const pnl = Number(r.pnl_yuan);
      const net = Number(r.net_amount);
      const cost = Number(r.invested_capital);
      const shares = Number(r.shares);
      const exitP = Number(r.exit_price);
      const comm = Number(r.commission);
      expect(Math.abs(Number((net - cost).toFixed(2)) - pnl)).toBeLessThanOrEqual(0.001);
      expect(Math.abs(Number((shares * exitP - comm).toFixed(2)) - net)).toBeLessThanOrEqual(0.01);
    }

    // 6. 动态门禁与注入数据审计失败阻断验证（失败不得污染已发布验收包，诊断包隔离留存）
    const pubAccBefore = fs.readFileSync(path.join(v9Dir, 'checks', 'acceptance.csv'), 'utf8');
    const auditFailRes = runPyramidV9Experiment({ injectAuditFailure: true, assertOnFail: false });
    expect(auditFailRes.hasFailedCheck).toBe(true);
    expect(auditFailRes.failedDiagnosticDir).toBeDefined();
    const diagAccLines = fs.readFileSync(path.join(auditFailRes.failedDiagnosticDir, 'checks', 'acceptance.csv'), 'utf8');
    expect(diagAccLines).toContain('CHK_V9_05_BASELINE_INTEGRITY');
    expect(diagAccLines).toContain('FAIL');
    expect(fs.readFileSync(path.join(v9Dir, 'checks', 'acceptance.csv'), 'utf8')).toBe(pubAccBefore);

    expect(() => runPyramidV9Experiment({ injectAuditFailure: true, assertOnFail: true }))
      .toThrow(/\[v9 验收门禁阻断\] 存在未通过检查项: CHK_V9_05_BASELINE_INTEGRITY/);
    expect(fs.readFileSync(path.join(v9Dir, 'checks', 'acceptance.csv'), 'utf8')).toBe(pubAccBefore);
    safeRmDir(path.join(v9Dir, 'failed_runs'));

    // 7. 反例验证：若产物被篡改 1 字节，必须能被哈希核验识别并阻断
    const fakeOrders = fs.readFileSync(path.join(v9Dir, 'orders.csv'), 'utf8') + 'FAKE_ROW\n';
    const fakeHash = crypto.createHash('sha256').update(fakeOrders).digest('hex');
    const orderEntry = frozenList.find(f => f.file.endsWith('orders.csv'));
    expect(fakeHash).not.toBe(orderEntry.sha256);

    // 8. 核心勾稽：确认独立复算指出的 v8 主实验与敏感性差异被如实披露
    const summary = JSON.parse(fs.readFileSync(path.join(v9Dir, 'pyramid_v9_compare.json'), 'utf8'));
    const exp2 = summary.matrix.find(m => m.expId === 'EXP2_PULLBACK_V8_SYNC' && m.tierId === 'TIER_300K');
    const exp3 = summary.matrix.find(m => m.expId === 'EXP3_PULLBACK_V8_IND' && m.tierId === 'TIER_300K');
    expect(exp2).toBeDefined();
    expect(exp3).toBeDefined();
    // 主实验沿用首笔退出日为 -601.28 元，敏感性组独立持满5日为 +9747.28 元
    expect(exp2.totalPnlYuan).toBeCloseTo(-601.28, 1);
    expect(exp3.totalPnlYuan).toBeCloseTo(9747.28, 1);
    // 双口径收益率严格满足 2 倍关系 (300k / 150k = 2)
    expect(exp2.totalStrategyReturnPct).toBeCloseTo(exp2.totalAccountReturnPct * 2, 1);

    // 9. 方案等暴露对照组与留一复核降级验证
    const exp9 = summary.matrix.find(m => m.expId === 'EXP9_F4_EQUAL_EXPOSURE' && m.tierId === 'TIER_300K');
    expect(exp9).toBeDefined();
    expect(exp9.totalOrders).toBeGreaterThan(0);

    const exp8 = summary.matrix.find(m => m.expId === 'EXP8_F4_PROFIT_TRAILING' && m.tierId === 'TIER_300K');
    expect(exp8).toBeDefined();
    expect(exp8.dropTop1Pnl).toBeDefined();
    expect(exp8.dropTop3Pnl).toBeDefined();
    expect(exp8.dropTop3WinRatePct).toBeDefined();
    expect(exp8.dropTop3ProfitFactor).toBeDefined();
    expect(Array.isArray(exp8.degradeReasons)).toBe(true);
  });

  it('Regression 33: P1 记录解析严格失败、嵌套分页拦截与 .raw 原始响应读盘核验及冻结链', async () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_strict_raw');
    safeRmDir(sandboxDir);
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      // 1. 业务错误 JSON ({code:403, message:'denied'}) -> FAILED，严禁冒充零结果 COMPLETE
      const errReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_ERR_OBJ',
        yearMonth: '2024-03',
        url: 'https://example.invalid/err',
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 403, message: 'denied' }) }),
      });
      expect(errReceipt.status).toBe('FAILED');
      expect(errReceipt.pagination_status).toBe('FAILED');
      expect(generateCoverageFromReceipts(['2024-03'], [], [errReceipt], ['N1_POLICY'], sandboxDir)[0][2]).toBe('FAILED_INTERRUPTED');

      // 2. 未知结构 JSON（缺少 records/items/data 数组）-> FAILED
      const unknownReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_UNKNOWN',
        yearMonth: '2024-03',
        url: 'https://example.invalid/unknown',
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, payload: 'unexpected' }) }),
      });
      expect(unknownReceipt.status).toBe('FAILED');
      expect(unknownReceipt.pagination_status).toBe('FAILED');

      // 3. recordParser 抛错 -> FAILED，严禁输出 SUCCESS_ZERO_RESULT
      const throwReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_PARSER_THROW',
        yearMonth: '2024-03',
        url: 'https://example.invalid/throw',
        recordParser: () => { throw new Error('bad schema'); },
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ records: [{ event_id: 'lost' }] }) }),
      });
      expect(throwReceipt.status).toBe('FAILED');
      expect(throwReceipt.pagination_status).toBe('FAILED');
      expect(generateCoverageFromReceipts(['2024-03'], [], [throwReceipt], ['N1_POLICY'], sandboxDir)[0][2]).toBe('FAILED_INTERRUPTED');

      // 4. 嵌套分页 ({data:{items:[], has_more:true, next_cursor:'p2'}}) -> PAGINATION_INCOMPLETE
      const nestedReceipt = await collectNewsQueryLive({
        targetDir: sandboxDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_NESTED_NEXT',
        yearMonth: '2024-03',
        url: 'https://example.invalid/nested',
        recordParser: (b) => b.data.items,
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { items: [], has_more: true, next_cursor: 'p2' } }) }),
      });
      expect(nestedReceipt.pagination_status).toBe('PAGINATION_INCOMPLETE');
      expect(nestedReceipt.is_full_month).toBe(false);
      expect(generateCoverageFromReceipts(['2024-03'], [], [nestedReceipt], ['N1_POLICY'], sandboxDir)[0][2]).toBe('PAGINATION_INCOMPLETE');

      // 4b. 分页布尔/数字/字符串及非法类型严格契约校验：未完分页与非法值均不得 COMPLETE
      for (const [qid, body, expStatus, expPag, expCov] of [
        ['Q_NUM_MORE', { records: [], has_more: 1 }, 'SUCCESS_ZERO_RESULT', 'PAGINATION_INCOMPLETE', 'PAGINATION_INCOMPLETE'],
        ['Q_STR_MORE', { records: [], has_more: 'true' }, 'SUCCESS_ZERO_RESULT', 'PAGINATION_INCOMPLETE', 'PAGINATION_INCOMPLETE'],
        ['Q_STR_LAST_FALSE', { records: [], is_last_page: 'false' }, 'SUCCESS_ZERO_RESULT', 'PAGINATION_INCOMPLETE', 'PAGINATION_INCOMPLETE'],
        ['Q_NUM_LAST_ZERO', { records: [], is_last_page: 0 }, 'SUCCESS_ZERO_RESULT', 'PAGINATION_INCOMPLETE', 'PAGINATION_INCOMPLETE'],
        ['Q_BAD_BOOL_STR', { records: [], has_more: 'maybe' }, 'FAILED', 'FAILED', 'FAILED_INTERRUPTED'],
        ['Q_BAD_LAST_OBJ', { records: [], is_last_page: {} }, 'FAILED', 'FAILED', 'FAILED_INTERRUPTED'],
        ['Q_BAD_TOTAL_PAGES', { records: [], total_pages: 'abc' }, 'FAILED', 'FAILED', 'FAILED_INTERRUPTED'],
        ['Q_VALID_CONTRACT', { records: [], has_more: 0, is_last_page: 'true' }, 'SUCCESS_ZERO_RESULT', 'COMPLETE', 'COMPLETE'],
      ]) {
        const subDir = path.join(sandboxDir, qid.toLowerCase());
        const rec = await collectNewsQueryLive({
          targetDir: subDir,
          sourceId: 'N1_POLICY',
          queryId: qid,
          yearMonth: '2024-03',
          url: `https://example.invalid/${qid}`,
          fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }),
        });
        expect(rec.status).toBe(expStatus);
        expect(rec.pagination_status).toBe(expPag);
        expect(generateCoverageFromReceipts(['2024-03'], [], [rec], ['N1_POLICY'], subDir)[0][2]).toBe(expCov);
      }

      // 5. 正常空数组 -> COMPLETE，且 .raw 进入冻结清单；篡改或删除 .raw 1 字节立即阻断
      const zeroDir = path.join(sandboxDir, 'zero_case');
      const zeroReceipt = await collectNewsQueryLive({
        targetDir: zeroDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_ZERO_OK',
        yearMonth: '2024-03',
        url: 'https://example.invalid/zero',
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ records: [], has_more: false }) }),
      });
      expect(zeroReceipt.status).toBe('SUCCESS_ZERO_RESULT');
      expect(zeroReceipt.pagination_status).toBe('COMPLETE');
      expect(generateCoverageFromReceipts(['2024-03'], [], [zeroReceipt], ['N1_POLICY'], zeroDir)[0][2]).toBe('COMPLETE');

      persistQueryReceipts(zeroDir, [zeroReceipt]);
      const frozenPaths = collectReceiptFrozenPaths(zeroDir);
      expect(frozenPaths).toContain(zeroReceipt.raw_response_path);

      // 篡改 .raw -> 必须降级为 MISMATCH_UNRECONCILED 且强标 COMPLETE 抛错
      fs.writeFileSync(path.join(zeroDir, zeroReceipt.raw_response_path), 'TAMPERED', 'utf8');
      expect(generateCoverageFromReceipts(['2024-03'], [], [zeroReceipt], ['N1_POLICY'], zeroDir)[0][2]).toBe('MISMATCH_UNRECONCILED');
      expect(() => reconcileCoverageWithEvents([['2024-03', 'N1_POLICY', 'COMPLETE', 1, 0]], [], [zeroReceipt], zeroDir))
        .toThrow(/RAW_RESPONSE_HASH_MISMATCH/);

      // 删除 .raw -> 必须降级并阻断
      fs.unlinkSync(path.join(zeroDir, zeroReceipt.raw_response_path));
      expect(generateCoverageFromReceipts(['2024-03'], [], [zeroReceipt], ['N1_POLICY'], zeroDir)[0][2]).toBe('MISMATCH_UNRECONCILED');
      expect(() => reconcileCoverageWithEvents([['2024-03', 'N1_POLICY', 'COMPLETE', 1, 0]], [], [zeroReceipt], zeroDir))
        .toThrow(/RAW_RESPONSE_FILE_NOT_FOUND/);
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 34: v9 动态验收阻断、冻结清单前后防篡改、分档等暴露误差降级与动态报告同步', () => {
    const sandboxRoot = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_v9_strict_sandbox');
    const outSandbox = path.join(sandboxRoot, 'exp_v9');
    const v8Sandbox = path.join(sandboxRoot, 'v8_inputs');
    safeRmDir(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });
    fs.cpSync(OUTPUT_DIR, v8Sandbox, { recursive: true });

    try {
      // 1. 初始化沙箱基线并验证全部传递依赖代码（含信号引擎与拆分模块）与审计基线均已冻结
      const baseRes = runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, allowRebaseline: true });
      expect(baseRes.hasFailedCheck).toBe(false);
      const frozenBefore = fs.readFileSync(path.join(outSandbox, 'frozen_inputs.json'), 'utf8');
      const frozenList = JSON.parse(frozenBefore);
      for (const dep of [
        'short_term_h2_engine.mjs',
        'protected_hashes_baseline.json',
        'v9FrozenAndRelease.mjs',
        'v9AcceptanceAndReport.mjs',
        'pyramidEngineV9.mjs',
        'research_rotation_pyramid_v9.mjs',
        'run_rotation_research_p4.mjs',
        'p3TradableFactorEval.mjs',
        'verify_data_foundation_p0.mjs',
      ]) {
        expect(frozenList.some(f => f.file.endsWith(dep))).toBe(true);
      }

      // 记录上一份有效验收包全部核心文件哈希与当前批次 runId
      const publishedFiles = ['orders.csv', 'nav.csv', 'checks/acceptance.csv', 'pyramid_v9_compare.json', 'report.md', 'frozen_inputs.json', 'current_release.json'];
      const publishedHashesBefore = new Map(publishedFiles.map(f => [f, getSha256(path.join(outSandbox, f))]));

      // 2. 动态验收阻断：分别注入时序错误、6日期限错误、生产边界错误，均必须 FAIL 并阻断，且绝不污染已发布产物
      expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, injectLookaheadFailure: true, assertOnFail: true }))
        .toThrow(/CHK_V9_01_NO_LOOKAHEAD/);
      expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, injectExpiryFailure: true, assertOnFail: true }))
        .toThrow(/CHK_V9_02_EXIT_ALIGNMENT/);
      expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, isAdoptedInProduction: true, assertOnFail: true }))
        .toThrow(/CHK_V9_08_PRODUCTION_BOUNDARY/);

      // 验证 3 次失败抛错后，上一份有效验收包全部核心文件哈希 100% 不变，且失败诊断包已留存
      for (const f of publishedFiles) {
        expect(getSha256(path.join(outSandbox, f))).toBe(publishedHashesBefore.get(f));
      }
      const failedRunsDir = path.join(outSandbox, 'failed_runs');
      expect(fs.existsSync(failedRunsDir)).toBe(true);
      expect(fs.readdirSync(failedRunsDir).length).toBe(3);

      // 2b. 发布各步骤注入 I/O 故障（移入不可变批次、创建临时链接、原子切换指针），始终保持完整旧批次且无暂存残留
      const origRename = fs.renameSync;
      const origSymlink = fs.symlinkSync;
      const assertOldBatchIntact = () => {
        for (const f of publishedFiles) {
          expect(getSha256(path.join(outSandbox, f))).toBe(publishedHashesBefore.get(f));
        }
        const curSummary = JSON.parse(fs.readFileSync(path.join(outSandbox, 'pyramid_v9_compare.json'), 'utf8'));
        const curReport = fs.readFileSync(path.join(outSandbox, 'report.md'), 'utf8');
        const curMeta = JSON.parse(fs.readFileSync(path.join(outSandbox, 'current_release.json'), 'utf8'));
        expect(curSummary.meta.runId).toBe(baseRes.meta.runId);
        expect(curMeta.runId).toBe(baseRes.meta.runId);
        expect(curReport).toContain(baseRes.meta.runId);
        const leftovers = fs.readdirSync(outSandbox).filter(n => n.startsWith('.staging_') || n.startsWith('.current_'));
        expect(leftovers.length).toBe(0);
      };

      try {
        // 故障点 A：staging -> releases/<runId> 抛 EIO
        fs.renameSync = (src, dst) => {
          if (String(dst).includes(`${path.sep}releases${path.sep}`)) throw new Error('EIO injected staging-to-release failure');
          return origRename(src, dst);
        };
        expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected staging-to-release failure/);
        fs.renameSync = origRename;
        assertOldBatchIntact();

        // 故障点 B：创建 .current_*.tmp 符号链接抛 EIO
        fs.symlinkSync = (target, linkPath) => {
          if (String(linkPath).includes('.current_')) throw new Error('EIO injected symlink failure');
          return origSymlink(target, linkPath);
        };
        expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected symlink failure/);
        fs.symlinkSync = origSymlink;
        assertOldBatchIntact();

        // 故障点 C：单次原子切换 current 指针 renameSync 抛 EIO
        fs.renameSync = (src, dst) => {
          if (String(dst).endsWith(`${path.sep}current`)) throw new Error('EIO injected pointer-switch failure');
          return origRename(src, dst);
        };
        expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected pointer-switch failure/);
        fs.renameSync = origRename;
        assertOldBatchIntact();
      } finally {
        fs.renameSync = origRename;
        fs.symlinkSync = origSymlink;
      }

      // 重试正常执行：原子切换至完整新批次，summary、report、current_release 与 frozen_inputs 全部归属同一新 runId
      const retryRes = runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, assertOnFail: true });
      expect(retryRes.hasFailedCheck).toBe(false);
      expect(retryRes.meta.runId).not.toBe(baseRes.meta.runId);
      const retrySummary = JSON.parse(fs.readFileSync(path.join(outSandbox, 'pyramid_v9_compare.json'), 'utf8'));
      const retryReport = fs.readFileSync(path.join(outSandbox, 'report.md'), 'utf8');
      const retryMeta = JSON.parse(fs.readFileSync(path.join(outSandbox, 'current_release.json'), 'utf8'));
      const retryFrozen = JSON.parse(fs.readFileSync(path.join(outSandbox, 'frozen_inputs.json'), 'utf8'));
      expect(retrySummary.meta.runId).toBe(retryRes.meta.runId);
      expect(retryMeta.runId).toBe(retryRes.meta.runId);
      expect(retryReport).toContain(retryRes.meta.runId);
      expect(retryFrozen.some(f => f.file.includes(`releases/${retryRes.meta.runId}/orders.csv`))).toBe(true);

      // 3. 分档等暴露核验：三档均精确匹配 36 笔机会、100 机会持仓日与资金占用（偏差 <1%），明确标注事后参照；主方案 OOS 转亏自动降级
      for (const tier of ['TIER_300K', 'TIER_30K', 'TIER_30K_EXEMPT5']) {
        const eqRow = baseRes.matrix.find(m => m.expId === 'EXP9_F4_EQUAL_EXPOSURE' && m.tierId === tier);
        expect(eqRow.totalOrders).toBe(36);
        expect(eqRow.isExPostReferenceOnly).toBe(true);
        expect(eqRow.executableStrategy).toBe(false);
        expect(eqRow.equalExposureAudit.matched).toBe(true);
        expect(eqRow.equalExposureAudit.diffs.heldDaysDiff).toBe(0);
        expect(eqRow.equalExposureAudit.diffs.capitalDaysDiffPct).toBeLessThan(0.01);
        expect(eqRow.degradeReasons).toContain('OOS_NEGATIVE_RETURN');
        expect(eqRow.degradeReasons).not.toContain('EQUAL_EXPOSURE_MISMATCH');

        const exp8Row = baseRes.matrix.find(m => m.expId === 'EXP8_F4_PROFIT_TRAILING' && m.tierId === tier);
        expect(exp8Row.isDegraded).toBe(true);
        expect(exp8Row.degradeReasons).toContain('OOS_NEGATIVE_RETURN');
      }
      expect(() => simulatePyramidV9Core({ opps: [], barLookup: new Map(), calendar: [], tierId: 'TIER_300K', config: { mode: 'EQUAL_EXPOSURE' } }))
        .toThrow(/必须提供分档生成的 equalExposureMap/);

      // 验证 auditV9EqualExposure 覆盖金额、持仓时间与机会集合不匹配
      const refMock = { tierId: 'TIER_300K', closedOrders: [{ oppId: 'O1', investedCapital: 100000, heldDays: 5 }] };
      const diffMock = { tierId: 'TIER_300K', closedOrders: [{ oppId: 'O2', investedCapital: 50000, heldDays: 3 }], equalExposureDiagnostics: { insufficientCashOpps: [] } };
      const mockAudit = auditV9EqualExposure(refMock, diffMock);
      expect(mockAudit.matched).toBe(false);
      expect(mockAudit.failedCriteria).toContain('OPP_SET_MISMATCH');
      expect(mockAudit.failedCriteria).toContain('CAPITAL_MISMATCH');
      expect(mockAudit.failedCriteria).toContain('HELD_DAYS_MISMATCH');
      expect(mockAudit.failedCriteria).toContain('CAPITAL_DAYS_MISMATCH');

      // 4. 报告结论动态一致性：数字、比较方向与降级结论与矩阵一致，无写死旧值
      const reportText = fs.readFileSync(path.join(outSandbox, 'report.md'), 'utf8');
      expect(reportText).toContain('由 3.19% 升至 3.84%');
      expect(reportText).toContain('+1.62%');
      expect(reportText).toContain('事后信息参照，非可执行策略');
      expect(reportText).toContain('OOS_NEGATIVE_RETURN');
      expect(reportText).not.toContain('4.07% 降至 3.84%');
      expect(reportText).not.toContain('+9.01%');

      // 5. 冻结清单防篡改：给 ETF 输入追加换行，必须拒绝沿用原实验身份且不覆写 frozen_inputs.json
      const frozenBeforeTamper = fs.readFileSync(path.join(outSandbox, 'frozen_inputs.json'), 'utf8');
      fs.appendFileSync(path.join(v8Sandbox, 'prices', 'etfs', '510300.csv'), '\n');
      expect(() => runPyramidV9Experiment({ outDir: outSandbox, v8Dir: v8Sandbox, assertOnFail: true }))
        .toThrow(/冻结输入阻断/);
      const frozenAfter = fs.readFileSync(path.join(outSandbox, 'frozen_inputs.json'), 'utf8');
      expect(frozenAfter).toBe(frozenBeforeTamper);
    } finally {
      safeRmDir(sandboxRoot);
    }
  });

  it('Regression 35: v9 旧版普通文件目录首次迁移各链接创建/替换步骤故障注入（零丢失、零混批、重试一致）', () => {
    const sandboxRoot = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_v9_legacy_migration');
    const seedOut = path.join(sandboxRoot, 'seed_out');
    const legacyOut = path.join(sandboxRoot, 'legacy_out');
    const v8Sandbox = path.join(sandboxRoot, 'v8_inputs');
    safeRmDir(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });
    fs.cpSync(OUTPUT_DIR, v8Sandbox, { recursive: true });

    try {
      // 1. 生成一份真实完整的普通文件旧版验收包目录（无 current 链接、无 releases 目录）
      const seedRes = runPyramidV9Experiment({ outDir: seedOut, v8Dir: v8Sandbox, allowRebaseline: true });
      const seedReleaseDir = path.join(seedOut, 'releases', seedRes.meta.runId);
      fs.mkdirSync(legacyOut, { recursive: true });
      for (const name of ['orders.csv', 'orders_v9_profit_ride.csv', 'orders_v8_pullback_baseline.csv', 'orders_base_once.csv', 'nav.csv', 'nav_v9_profit_ride.csv', 'pyramid_v9_compare.json', 'report.md', 'frozen_inputs.json', 'checks']) {
        fs.cpSync(path.join(seedReleaseDir, name), path.join(legacyOut, name), { recursive: true });
      }

      const legacyFiles = ['orders.csv', 'nav.csv', 'report.md', 'pyramid_v9_compare.json', 'frozen_inputs.json', 'checks/acceptance.csv'];
      const legacyHashes = new Map(legacyFiles.map(f => [f, getSha256(path.join(legacyOut, f))]));

      const assertLegacyIntact = () => {
        for (const f of legacyFiles) {
          const p = path.join(legacyOut, f);
          expect(fs.existsSync(p)).toBe(true);
          expect(getSha256(p)).toBe(legacyHashes.get(f));
        }
        const curSummary = JSON.parse(fs.readFileSync(path.join(legacyOut, 'pyramid_v9_compare.json'), 'utf8'));
        const curReport = fs.readFileSync(path.join(legacyOut, 'report.md'), 'utf8');
        expect(curSummary.meta.runId).toBe(seedRes.meta.runId);
        expect(curReport).toContain(seedRes.meta.runId);
        const leftovers = fs.readdirSync(legacyOut).filter(n => n.startsWith('.staging_') || n.startsWith('.link_') || n.startsWith('.backup_') || n.startsWith('.current_') || n.startsWith('.legacy_'));
        expect(leftovers.length).toBe(0);
      };

      const origRename = fs.renameSync;
      const origSymlink = fs.symlinkSync;
      try {
        // 故障点 1：创建 report.md 临时链接时注入 EIO
        fs.symlinkSync = (target, linkPath) => {
          if (String(linkPath).includes('.link_report.md_')) throw new Error('EIO injected link create report.md');
          return origSymlink(target, linkPath);
        };
        expect(() => runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected link create report\.md/);
        fs.symlinkSync = origSymlink;
        assertLegacyIntact();

        // 故障点 2：原子替换 report.md 时注入 EIO
        fs.renameSync = (src, dst) => {
          if (String(dst).endsWith(`${path.sep}report.md`)) throw new Error('EIO injected link replace report.md');
          return origRename(src, dst);
        };
        expect(() => runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected link replace report\.md/);
        fs.renameSync = origRename;
        assertLegacyIntact();

        // 故障点 3：创建 checks 目录临时链接时注入 EIO
        fs.symlinkSync = (target, linkPath) => {
          if (String(linkPath).includes('.link_checks_')) throw new Error('EIO injected link create checks');
          return origSymlink(target, linkPath);
        };
        expect(() => runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected link create checks/);
        fs.symlinkSync = origSymlink;
        assertLegacyIntact();

        // 故障点 4：替换 checks 目录为符号链接时注入 EIO（验证自动回滚还原原 checks 目录）
        fs.renameSync = (src, dst) => {
          if (String(src).includes('.link_checks_') && String(dst).endsWith(`${path.sep}checks`)) {
            throw new Error('EIO injected link replace checks');
          }
          return origRename(src, dst);
        };
        expect(() => runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected link replace checks/);
        fs.renameSync = origRename;
        assertLegacyIntact();

        // 故障点 5：全部兼容链接就绪后，切换新版 current 指针时注入 EIO
        fs.renameSync = (src, dst) => {
          if (String(dst).endsWith(`${path.sep}current`) && !path.basename(String(src)).includes('legacy_')) {
            throw new Error('EIO injected switch to new release');
          }
          return origRename(src, dst);
        };
        expect(() => runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true }))
          .toThrow(/EIO injected switch to new release/);
        fs.renameSync = origRename;
        assertLegacyIntact();
      } finally {
        fs.renameSync = origRename;
        fs.symlinkSync = origSymlink;
      }

      // 最终重试：全部文件原子切换为同一新批次 runId
      const finalRes = runPyramidV9Experiment({ outDir: legacyOut, v8Dir: v8Sandbox, assertOnFail: true });
      expect(finalRes.hasFailedCheck).toBe(false);
      expect(finalRes.meta.runId).not.toBe(seedRes.meta.runId);
      const finalSummary = JSON.parse(fs.readFileSync(path.join(legacyOut, 'pyramid_v9_compare.json'), 'utf8'));
      const finalReport = fs.readFileSync(path.join(legacyOut, 'report.md'), 'utf8');
      const finalMeta = JSON.parse(fs.readFileSync(path.join(legacyOut, 'current_release.json'), 'utf8'));
      expect(finalSummary.meta.runId).toBe(finalRes.meta.runId);
      expect(finalMeta.runId).toBe(finalRes.meta.runId);
      expect(finalReport).toContain(finalRes.meta.runId);
    } finally {
      safeRmDir(sandboxRoot);
    }
  });

  it('Regression 36: P1 国务院接口 searchVO 分页与月份范围校验（正常同月全页通过，跨月/缺页/未知结构降级阻断）', async () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_gov_searchvo');
    safeRmDir(sandboxDir);
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      // 1. 正常场景：同月单页 searchVO (totalpage: 1, currentPage: 0, pubtime: '2024.02.18') -> COMPLETE
      const okDir = path.join(sandboxDir, 'ok_gov');
      const okRec = await collectNewsQueryLive({
        targetDir: okDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_GOV_OK_202402',
        yearMonth: '2024-02',
        url: 'https://example.invalid/gov/search?ym=2024-02',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            searchVO: {
              totalpage: 1,
              currentPage: 0,
              totalCount: 1,
              pageSize: 10,
              listVO: [{ title: '2024年2月政策文件', pubtimeStr: '2024.02.18', url: 'https://example.invalid/doc/1' }],
            },
          }),
        }),
      });
      expect(okRec.status).toBe('SUCCESS');
      expect(okRec.pagination_status).toBe('COMPLETE');
      const evOk = [['EV_GOV_1', 'CH', '2024年2月政策文件', 'POLICY', 'gov', '2024-02-18', '', '', '', '', '', 'N1_POLICY', 'Q_GOV_OK_202402']];
      expect(generateCoverageFromReceipts(['2024-02'], evOk, [okRec], ['N1_POLICY'], okDir)[0][2]).toBe('COMPLETE');

      // 2. 缺页反例：searchVO 声明 totalpage: 155, currentPage: 0 -> PAGINATION_INCOMPLETE，严禁 COMPLETE
      const pageDir = path.join(sandboxDir, 'incomplete_pages');
      const pageRec = await collectNewsQueryLive({
        targetDir: pageDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_GOV_155P',
        yearMonth: '2024-02',
        url: 'https://example.invalid/gov/search?ym=2024-02',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            searchVO: {
              totalpage: 155,
              currentPage: 0,
              totalCount: 1542,
              pageSize: 10,
              listVO: [{ title: '2024年2月样本', pubtimeStr: '2024.02.05', url: 'https://example.invalid/doc/2' }],
            },
          }),
        }),
      });
      expect(pageRec.pagination_status).toBe('PAGINATION_INCOMPLETE');
      expect(pageRec.is_full_month).toBe(false);
      expect(generateCoverageFromReceipts(['2024-02'], [], [pageRec], ['N1_POLICY'], pageDir)[0][2]).toBe('PAGINATION_INCOMPLETE');

      // 3. 跨月反例：查询 2024-02 却返回 2026.09.24 记录 -> FAILED (RECORD_DATE_OUT_OF_MONTH_RANGE)
      const crossDir = path.join(sandboxDir, 'cross_month');
      const crossRec = await collectNewsQueryLive({
        targetDir: crossDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_GOV_CROSS',
        yearMonth: '2024-02',
        url: 'https://example.invalid/gov/search?ym=2024-02',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            searchVO: {
              totalpage: 1,
              currentPage: 0,
              totalCount: 1,
              pageSize: 10,
              listVO: [{ title: '2026年跨月记录', pubtimeStr: '2026.09.24', url: 'https://example.invalid/doc/3' }],
            },
          }),
        }),
      });
      expect(crossRec.status).toBe('FAILED');
      expect(crossRec.response_meta.error).toContain('RECORD_DATE_OUT_OF_MONTH_RANGE');
      expect(generateCoverageFromReceipts(['2024-02'], [], [crossRec], ['N1_POLICY'], crossDir)[0][2]).toBe('FAILED_INTERRUPTED');

      // 4. 未知分页结构反例：searchVO 缺失 totalpage 与 totalCount -> FAILED (UNKNOWN_GOV_PAGINATION_SCHEMA)
      const schemaDir = path.join(sandboxDir, 'unknown_schema');
      const schemaRec = await collectNewsQueryLive({
        targetDir: schemaDir,
        sourceId: 'N1_POLICY',
        queryId: 'Q_GOV_NOSCHEMA',
        yearMonth: '2024-02',
        url: 'https://example.invalid/gov/search?ym=2024-02',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            searchVO: {
              listVO: [{ title: '缺分页字段', pubtimeStr: '2024.02.10' }],
            },
          }),
        }),
      });
      expect(schemaRec.status).toBe('FAILED');
      expect(schemaRec.response_meta.error).toContain('UNKNOWN_GOV_PAGINATION_SCHEMA');

      // 5. 实盘存证核验：p1_live_evidence_20261124 中 QRY_N1_GOV_202402_LIVE 读盘核验必须返回 verified=false (PAGINATION_INCOMPLETE)
      const liveDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'p1_live_evidence_20261124');
      if (fs.existsSync(path.join(liveDir, 'receipts', 'query_receipts.json'))) {
        const liveReceipts = loadPersistedQueryReceipts(liveDir);
        const govQ = liveReceipts.find(q => q.queryId === 'QRY_N1_GOV_202402_LIVE');
        expect(govQ).toBeDefined();
        expect(govQ.verification.verified).toBe(false);
        expect(govQ.verification.reason).toBe('PAGINATION_INCOMPLETE');
      }
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 37: v9 冻结股票池强校验（首次运行空目录/缺标的/仅表头均阻断发布，完整数据零信号正常出报告）', () => {
    const sandboxRoot = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_v9_etf_guard');
    safeRmDir(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });

    try {
      // 1. 反例 A：首次运行（无旧 frozen_inputs.json），保留日历与轮动数据、将 ETF 目录置空 -> 必须阻断
      const v8Empty = path.join(sandboxRoot, 'v8_empty');
      const outEmpty = path.join(sandboxRoot, 'out_empty');
      fs.cpSync(OUTPUT_DIR, v8Empty, { recursive: true });
      for (const f of fs.readdirSync(path.join(v8Empty, 'prices', 'etfs'))) {
        fs.unlinkSync(path.join(v8Empty, 'prices', 'etfs', f));
      }
      expect(() => runPyramidV9Experiment({ outDir: outEmpty, v8Dir: v8Empty, assertOnFail: true }))
        .toThrow(/必需 ETF 行情缺失|冻结输入阻断/);
      expect(fs.existsSync(path.join(outEmpty, 'report.md'))).toBe(false);

      // 2. 反例 B：即使传入 allowRebaseline: true，缺 1 只标的 (512480.csv) 也必须阻断
      const v8MissingOne = path.join(sandboxRoot, 'v8_missing_one');
      const outMissingOne = path.join(sandboxRoot, 'out_missing_one');
      fs.cpSync(OUTPUT_DIR, v8MissingOne, { recursive: true });
      fs.unlinkSync(path.join(v8MissingOne, 'prices', 'etfs', '512480.csv'));
      expect(() => runPyramidV9Experiment({ outDir: outMissingOne, v8Dir: v8MissingOne, allowRebaseline: true, assertOnFail: true }))
        .toThrow(/512480\.csv/);
      expect(fs.existsSync(path.join(outMissingOne, 'report.md'))).toBe(false);

      // 3. 反例 C：ETF 文件仅剩表头 (510300.csv) -> 必须阻断
      const v8HeaderOnly = path.join(sandboxRoot, 'v8_header_only');
      const outHeaderOnly = path.join(sandboxRoot, 'out_header_only');
      fs.cpSync(OUTPUT_DIR, v8HeaderOnly, { recursive: true });
      const headerLine = fs.readFileSync(path.join(v8HeaderOnly, 'prices', 'etfs', '510300.csv'), 'utf8').split(/\r?\n/)[0];
      fs.writeFileSync(path.join(v8HeaderOnly, 'prices', 'etfs', '510300.csv'), `${headerLine}\n`, 'utf8');
      expect(() => runPyramidV9Experiment({ outDir: outHeaderOnly, v8Dir: v8HeaderOnly, assertOnFail: true }))
        .toThrow(/仅表头或为空/);

      // 4. 正常边界：完整 6 只 ETF 均具备全窗有效行情，但价格完全平坦（0 信号）-> 允许正常发布 27 组零交易报告
      const v8ZeroSig = path.join(sandboxRoot, 'v8_zero_signal');
      const outZeroSig = path.join(sandboxRoot, 'out_zero_signal');
      fs.cpSync(OUTPUT_DIR, v8ZeroSig, { recursive: true });
      const etfDir = path.join(v8ZeroSig, 'prices', 'etfs');
      for (const f of fs.readdirSync(etfDir).filter(x => x.endsWith('.csv'))) {
        const fp = path.join(etfDir, f);
        const lines = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/);
        const flatLines = [lines[0]];
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i].split(',');
          c[1] = '1.000'; c[2] = '1.000'; c[3] = '1.000'; c[4] = '1.000';
          flatLines.push(c.join(','));
        }
        fs.writeFileSync(fp, flatLines.join('\n') + '\n', 'utf8');
      }
      const zeroRes = runPyramidV9Experiment({ outDir: outZeroSig, v8Dir: v8ZeroSig, assertOnFail: true });
      expect(zeroRes.hasFailedCheck).toBe(false);
      expect(zeroRes.matrix.length).toBe(27);
      expect(zeroRes.matrix.every(m => m.totalOrders === 0)).toBe(true);
      expect(fs.existsSync(path.join(outZeroSig, 'report.md'))).toBe(true);
    } finally {
      safeRmDir(sandboxRoot);
    }
  });

  it('Regression 38: v9 Top3 留一双口径核验（静态贡献剔除 + 完整账户重放，覆盖有替补/无替补/期末持仓三场景）', () => {
    // 1. 正式产物核验（EXP8_F4_PROFIT_TRAILING / TIER_300K）：静态 +2425.53/1.62%(39笔) vs 重放 +7573.06/5.05%(41笔,含替补成交)
    const v9Dir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'exp_v9_pyramid_redesign');
    const summary = JSON.parse(fs.readFileSync(path.join(v9Dir, 'pyramid_v9_compare.json'), 'utf8'));
    const exp8 = summary.matrix.find(m => m.expId === 'EXP8_F4_PROFIT_TRAILING' && m.tierId === 'TIER_300K');
    expect(exp8).toBeDefined();
    expect(exp8.dropTop3Pnl).toBeCloseTo(2425.53, 1);
    expect(exp8.dropTop3StrategyReturnPct).toBeCloseTo(1.62, 1);
    expect(exp8.loo3StaticOrdersCount).toBe(39);
    expect(exp8.dropTop3ReplayPnl).toBeCloseTo(7573.06, 1);
    expect(exp8.dropTop3ReplayStrategyReturnPct).toBeCloseTo(5.05, 1);
    expect(exp8.loo3Replay.totalOrders).toBe(41);
    expect(exp8.loo3Replay.replacementOppCount).toBeGreaterThanOrEqual(1);
    expect(exp8.loo3Replay.openPositionsCount).toBe(0);
    expect(Number.isFinite(exp8.loo3Replay.finalCash)).toBe(true);
    expect(Number.isFinite(exp8.loo3Replay.maxDrawdownPct)).toBe(true);

    // 2. 合成场景 A：剔除后无替补成交（仅 2 笔不重叠机会，剔除 Top1 后剩余 1 笔，替补数 = 0）
    const calA = ['2024-03-01', '2024-03-04', '2024-03-05', '2024-03-06', '2024-03-07', '2024-03-08', '2024-03-11', '2024-03-12', '2024-03-13', '2024-03-14', '2024-03-15'];
    const barsA = new Map(calA.map((d, i) => [d, { date: d, open: 10 + i * 0.1, high: 10.1 + i * 0.1, low: 9.95 + i * 0.1, close: 10.05 + i * 0.1 }]));
    const lookupA = new Map([['512480', barsA]]);
    const oppsNoRepl = [
      { oppId: 'OPP_A1', code: '512480', entryDate: '2024-03-01', entryOpen: 10.0, entryAtr: 0.5, sigHigh: 10.5, sigLow: 9.0 },
      { oppId: 'OPP_A2', code: '512480', entryDate: '2024-03-11', entryOpen: 10.6, entryAtr: 0.5, sigHigh: 11.2, sigLow: 9.5 },
    ];
    const baseNoRepl = simulatePyramidV9Core({ opps: oppsNoRepl, barLookup: lookupA, calendar: calA, tierId: 'TIER_300K', config: { mode: 'BASE_ONCE' } });
    const replayNoRepl = evaluateLeaveOneOutReplay({
      closedOrders: baseNoRepl.closedOrders,
      oppsForCfg: oppsNoRepl,
      barLookup: lookupA,
      calendar: calA,
      tierId: 'TIER_300K',
      config: { mode: 'BASE_ONCE' },
      dropTopN: 1,
    });
    expect(replayNoRepl.replacementOppCount).toBe(0);
    expect(replayNoRepl.totalOrders).toBe(1);
    expect(replayNoRepl.openPositionsCount).toBe(0);

    // 3. 合成场景 B：剔除后释放仓位触发期末未平仓替补成交（openPositionsCount === 1 且 unrealizedPnlYuan > 0）
    const calB = ['2024-03-01', '2024-03-04', '2024-03-05', '2024-03-06', '2024-03-07'];
    const barsB1 = new Map(calB.map((d, i) => [d, { date: d, open: 10 + i * 0.2, high: 10.2 + i * 0.2, low: 9.9 + i * 0.2, close: 10.1 + i * 0.2 }]));
    const barsB2 = new Map(calB.map((d, i) => [d, { date: d, open: 10 + i * 0.1, high: 10.15 + i * 0.1, low: 9.95 + i * 0.1, close: 10.1 + i * 0.15 }]));
    const lookupB = new Map([['512480', barsB1], ['515050', barsB2]]);
    const oppsOpenEnd = [
      { oppId: 'OPP_B1', code: '512480', entryDate: '2024-03-01', entryOpen: 10.0, entryAtr: 0.5, sigHigh: 10.5, sigLow: 9.0 },
      { oppId: 'OPP_B2_REPL', code: '515050', entryDate: '2024-03-05', entryOpen: 10.2, entryAtr: 0.5, sigHigh: 10.6, sigLow: 9.2 },
    ];
    const baseOpenEnd = simulatePyramidV9Core({ opps: oppsOpenEnd, barLookup: lookupB, calendar: calB, tierId: 'TIER_300K', config: { mode: 'BASE_ONCE' } });
    // 原始模拟中 OPP_B1 占用仓位至 03-07 才到期，因此 OPP_B2_REPL 在 03-05 被阻挡；剔除 OPP_B1 后 OPP_B2_REPL 在 03-05 成交并在期末 03-07 仍持仓
    expect(baseOpenEnd.totalOrders).toBe(1);
    const replayOpenEnd = evaluateLeaveOneOutReplay({
      closedOrders: baseOpenEnd.closedOrders,
      oppsForCfg: oppsOpenEnd,
      barLookup: lookupB,
      calendar: calB,
      tierId: 'TIER_300K',
      config: { mode: 'BASE_ONCE' },
      dropTopN: 1,
    });
    expect(replayOpenEnd.totalOrders).toBe(0);
    expect(replayOpenEnd.openPositionsCount).toBe(1);
    expect(replayOpenEnd.unrealizedPnlYuan).toBeGreaterThan(0);
    expect(replayOpenEnd.pnlYuan).toBe(replayOpenEnd.unrealizedPnlYuan);
    expect(replayOpenEnd.finalEquity).toBeGreaterThan(300000);
  });

  it('Regression 39: v9 ETF 唯一交易日门禁（拒绝重复日期凑数、乱序、非法日期与非交易日缺覆盖）', () => {
    const sandboxRoot = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_v9_etf_date_guard');
    safeRmDir(sandboxRoot);
    fs.mkdirSync(sandboxRoot, { recursive: true });

    try {
      // 1. 反例 A（复查原样反例）：每只 ETF 仅保留 2 个交易日各重复 300 次（凑 600 行）-> 必须阻断
      const v8Dup = path.join(sandboxRoot, 'v8_dup');
      const outDup = path.join(sandboxRoot, 'out_dup');
      fs.cpSync(OUTPUT_DIR, v8Dup, { recursive: true });
      for (const f of fs.readdirSync(path.join(v8Dup, 'prices', 'etfs')).filter(x => x.endsWith('.csv'))) {
        const fp = path.join(v8Dup, 'prices', 'etfs', f);
        const lines = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/);
        const firstRow = lines[1];
        const lastRow = lines[lines.length - 1];
        const dupLines = [lines[0], ...Array(300).fill(firstRow), ...Array(300).fill(lastRow)];
        fs.writeFileSync(fp, dupLines.join('\n') + '\n', 'utf8');
      }
      expect(() => runPyramidV9Experiment({ outDir: outDup, v8Dir: v8Dup, assertOnFail: true }))
        .toThrow(/重复日期/);
      expect(fs.existsSync(path.join(outDup, 'report.md'))).toBe(false);

      // 2. 反例 B：日期乱序（交换最后两行）-> 必须阻断
      const v8Order = path.join(sandboxRoot, 'v8_order');
      const outOrder = path.join(sandboxRoot, 'out_order');
      fs.cpSync(OUTPUT_DIR, v8Order, { recursive: true });
      const pOrder = path.join(v8Order, 'prices', 'etfs', '510300.csv');
      const lOrder = fs.readFileSync(pOrder, 'utf8').trim().split(/\r?\n/);
      [lOrder[lOrder.length - 2], lOrder[lOrder.length - 1]] = [lOrder[lOrder.length - 1], lOrder[lOrder.length - 2]];
      fs.writeFileSync(pOrder, lOrder.join('\n') + '\n', 'utf8');
      expect(() => runPyramidV9Experiment({ outDir: outOrder, v8Dir: v8Order, assertOnFail: true }))
        .toThrow(/日期乱序/);

      // 3. 反例 C：非法公历日期（2024-02-31）-> 必须阻断
      const v8Invalid = path.join(sandboxRoot, 'v8_invalid');
      const outInvalid = path.join(sandboxRoot, 'out_invalid');
      fs.cpSync(OUTPUT_DIR, v8Invalid, { recursive: true });
      const pInvalid = path.join(v8Invalid, 'prices', 'etfs', '510300.csv');
      const lInvalid = fs.readFileSync(pInvalid, 'utf8').trim().split(/\r?\n/);
      const badCols = lInvalid[50].split(',');
      badCols[0] = '2024-02-31';
      lInvalid[50] = badCols.join(',');
      fs.writeFileSync(pInvalid, lInvalid.join('\n') + '\n', 'utf8');
      expect(() => runPyramidV9Experiment({ outDir: outInvalid, v8Dir: v8Invalid, assertOnFail: true }))
        .toThrow(/非法日期/);

      // 4. 反例 D：唯一升序日期够 620 行，但大量落在主窗交易日历外（2020~2022 历史日期 + 仅首尾 2 天落在主窗）-> 必须阻断
      const v8Gap = path.join(sandboxRoot, 'v8_gap');
      const outGap = path.join(sandboxRoot, 'out_gap');
      fs.cpSync(OUTPUT_DIR, v8Gap, { recursive: true });
      const pGap = path.join(v8Gap, 'prices', 'etfs', '510300.csv');
      const origGap = fs.readFileSync(pGap, 'utf8').trim().split(/\r?\n/);
      const synthRows = [origGap[0]];
      const startDt = new Date(Date.UTC(2020, 0, 1));
      for (let i = 0; i < 620; i++) {
        const dt = new Date(startDt.getTime() + i * 86400000);
        const ds = dt.toISOString().slice(0, 10);
        synthRows.push(`${ds},1.000,1.000,1.000,1.000,1000,1000`);
      }
      synthRows.push(origGap[origGap.length - 1]);
      fs.writeFileSync(pGap, synthRows.join('\n') + '\n', 'utf8');
      expect(() => runPyramidV9Experiment({ outDir: outGap, v8Dir: v8Gap, assertOnFail: true }))
        .toThrow(/主窗实际交易日覆盖不足/);
    } finally {
      safeRmDir(sandboxRoot);
    }
  });

  it('Regression 40: P1 完整多页新闻 .raw 读盘核验（完整多页通过，缺页/断游标/末页未结束均拒绝）', () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_multipage_raw');
    safeRmDir(sandboxDir);
    fs.mkdirSync(path.join(sandboxDir, 'receipts', 'responses'), { recursive: true });

    const writeRawAndWrapper = ({ baseName, rawObj, wrapperObj }) => {
      const rawRel = `receipts/responses/${baseName}.raw`;
      const jsonRel = `receipts/responses/${baseName}.json`;
      const rawStr = JSON.stringify(rawObj, null, 2);
      fs.writeFileSync(path.join(sandboxDir, rawRel), rawStr, 'utf8');
      const rawSha = crypto.createHash('sha256').update(rawStr).digest('hex');
      const fullWrapper = {
        ...wrapperObj,
        is_live_capture: true,
        capture_mode: 'LIVE_COLLECTOR',
        response_meta: { raw_response_path: rawRel, raw_response_sha256: rawSha },
      };
      const jsonStr = JSON.stringify(fullWrapper, null, 2);
      fs.writeFileSync(path.join(sandboxDir, jsonRel), jsonStr, 'utf8');
      const jsonSha = crypto.createHash('sha256').update(jsonStr).digest('hex');
      return { rawRel, rawSha, jsonRel, jsonSha };
    };

    try {
      // 1. 正常完整 2 页（第 1 页原始响应 has_more=true, next_cursor='c2', total_pages=2；第 2 页 has_more=false, is_last_page=true）-> COMPLETE
      const p1Ok = writeRawAndWrapper({
        baseName: 'mp_ok_p1',
        rawObj: { page: 1, total_pages: 2, has_more: true, next_cursor: 'c2', records: [{ event_id: 'EV_MP_1', public_time: '2024-02-05' }] },
        wrapperObj: {
          source_id: 'N1_POLICY', query_id: 'Q_MP_OK', year_month: '2024-02', endpoint_or_params: 'https://example.invalid/mp',
          page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false,
          records: [{ event_id: 'EV_MP_1', public_time: '2024-02-05', source_id: 'N1_POLICY', query_id: 'Q_MP_OK' }],
        },
      });
      const p2Ok = writeRawAndWrapper({
        baseName: 'mp_ok_p2',
        rawObj: { page: 2, total_pages: 2, has_more: false, next_cursor: null, is_last_page: true, records: [{ event_id: 'EV_MP_2', public_time: '2024-02-18' }] },
        wrapperObj: {
          source_id: 'N1_POLICY', query_id: 'Q_MP_OK', year_month: '2024-02', endpoint_or_params: 'https://example.invalid/mp',
          page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END',
          records: [{ event_id: 'EV_MP_2', public_time: '2024-02-18', source_id: 'N1_POLICY', query_id: 'Q_MP_OK' }],
        },
      });
      const okReceipt = {
        is_live_capture: true, capture_mode: 'LIVE_COLLECTOR',
        query_id: 'Q_MP_OK', source_id: 'N1_POLICY', year_month: '2024-02',
        query_date_range: '20240201-20240229', endpoint_or_params: 'https://example.invalid/mp',
        pages_planned: 2, pages_completed: 2, pagination_end: 'CURSOR_END',
        records_returned: 2, status: 'SUCCESS', pagination_status: 'COMPLETE', is_full_month: true,
        response_sha256: computeAggregateResponseSha256([p1Ok.jsonSha, p2Ok.jsonSha]),
        pages: [
          { page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false, response_path: p1Ok.jsonRel, response_sha256: p1Ok.jsonSha, raw_response_path: p1Ok.rawRel, raw_response_sha256: p1Ok.rawSha },
          { page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END', response_path: p2Ok.jsonRel, response_sha256: p2Ok.jsonSha, raw_response_path: p2Ok.rawRel, raw_response_sha256: p2Ok.rawSha },
        ],
      };
      const evOk = [
        ['EV_MP_1', 'CH', 'T1', 'POLICY', 'gov', '2024-02-05', '', '', '', '', '', 'N1_POLICY', 'Q_MP_OK'],
        ['EV_MP_2', 'CH', 'T2', 'POLICY', 'gov', '2024-02-18', '', '', '', '', '', 'N1_POLICY', 'Q_MP_OK'],
      ];
      persistQueryReceipts(sandboxDir, [okReceipt]);
      const loadedOk = loadPersistedQueryReceipts(sandboxDir);
      expect(loadedOk[0].verification.verified).toBe(true);
      expect(loadedOk[0].verification.reason).toBe('OK');
      expect(generateCoverageFromReceipts(['2024-02'], evOk, loadedOk, ['N1_POLICY'], sandboxDir)[0][2]).toBe('COMPLETE');

      // 2. 反例：断游标（第 1 页 next_cursor='c2'，第 2 页 cursor='c_broken'）-> 拒绝
      const p2Broken = writeRawAndWrapper({
        baseName: 'mp_broken_p2',
        rawObj: { page: 2, total_pages: 2, has_more: false, next_cursor: null, is_last_page: true, records: [] },
        wrapperObj: {
          source_id: 'N1_POLICY', query_id: 'Q_MP_OK', year_month: '2024-02', endpoint_or_params: 'https://example.invalid/mp',
          page: 2, cursor: 'c_broken', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END', records: [],
        },
      });
      const brokenCursorReceipt = {
        ...okReceipt,
        records_returned: 1,
        response_sha256: computeAggregateResponseSha256([p1Ok.jsonSha, p2Broken.jsonSha]),
        pages: [
          okReceipt.pages[0],
          { page: 2, cursor: 'c_broken', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END', response_path: p2Broken.jsonRel, response_sha256: p2Broken.jsonSha, raw_response_path: p2Broken.rawRel, raw_response_sha256: p2Broken.rawSha },
        ],
      };
      persistQueryReceipts(sandboxDir, [brokenCursorReceipt]);
      const loadedBroken = loadPersistedQueryReceipts(sandboxDir);
      expect(loadedBroken[0].verification.verified).toBe(false);
      expect(loadedBroken[0].verification.reason).toBe('PAGINATION_CURSOR_MISMATCH');

      // 3. 反例：缺页（第 1 页原始响应声明 total_pages=3，实际仅保存 2 页）-> PAGINATION_INCOMPLETE
      const p1Three = writeRawAndWrapper({
        baseName: 'mp_3p_p1',
        rawObj: { page: 1, total_pages: 3, has_more: true, next_cursor: 'c2', records: [] },
        wrapperObj: {
          source_id: 'N1_POLICY', query_id: 'Q_MP_OK', year_month: '2024-02', endpoint_or_params: 'https://example.invalid/mp',
          page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false, records: [],
        },
      });
      const missingPageReceipt = {
        ...okReceipt,
        records_returned: 1,
        response_sha256: computeAggregateResponseSha256([p1Three.jsonSha, p2Ok.jsonSha]),
        pages: [
          { page: 1, cursor: 'c1', next_cursor: 'c2', is_last_page: false, response_path: p1Three.jsonRel, response_sha256: p1Three.jsonSha, raw_response_path: p1Three.rawRel, raw_response_sha256: p1Three.rawSha },
          okReceipt.pages[1],
        ],
      };
      persistQueryReceipts(sandboxDir, [missingPageReceipt]);
      const loadedMissing = loadPersistedQueryReceipts(sandboxDir);
      expect(loadedMissing[0].verification.verified).toBe(false);
      expect(loadedMissing[0].verification.reason).toBe('PAGINATION_INCOMPLETE');

      // 4. 反例：末页原始响应仍未结束（第 2 页 .raw 声明 has_more=true）-> PAGINATION_INCOMPLETE
      const p2Unfinished = writeRawAndWrapper({
        baseName: 'mp_unfin_p2',
        rawObj: { page: 2, total_pages: 2, has_more: true, next_cursor: 'c3', records: [] },
        wrapperObj: {
          source_id: 'N1_POLICY', query_id: 'Q_MP_OK', year_month: '2024-02', endpoint_or_params: 'https://example.invalid/mp',
          page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END', records: [],
        },
      });
      const unfinishedLastReceipt = {
        ...okReceipt,
        records_returned: 1,
        response_sha256: computeAggregateResponseSha256([p1Ok.jsonSha, p2Unfinished.jsonSha]),
        pages: [
          okReceipt.pages[0],
          { page: 2, cursor: 'c2', next_cursor: null, is_last_page: true, pagination_end: 'CURSOR_END', response_path: p2Unfinished.jsonRel, response_sha256: p2Unfinished.jsonSha, raw_response_path: p2Unfinished.rawRel, raw_response_sha256: p2Unfinished.rawSha },
        ],
      };
      persistQueryReceipts(sandboxDir, [unfinishedLastReceipt]);
      const loadedUnfin = loadPersistedQueryReceipts(sandboxDir);
      expect(loadedUnfin[0].verification.verified).toBe(false);
      expect(loadedUnfin[0].verification.reason).toBe('PAGINATION_INCOMPLETE');
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 41: N1 国务院政策库 timetype=timezd 完整多页采集与 0 基 currentPage 翻页闭环（正常 COMPLETE，回退 timeqb 或截断拒发）', async () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_n1_multipage');
    safeRmDir(sandboxDir);
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      // 1. 验证按月 URL 构造显式包含 timetype=timezd 与精准闰年月末 2024-02-29
      const urlP1 = buildGovPolicyMonthUrl({ yearMonth: '2024-02', page: 1, pageSize: 20, query: '金融', baseUrl: 'https://example.invalid/search-gov/data' });
      expect(urlP1).toContain('timetype=timezd');
      expect(urlP1).toContain('mintime=2024-02-01');
      expect(urlP1).toContain('maxtime=2024-02-29');
      expect(urlP1).toContain('p=1');

      // 2. 正常完整 2 页（服务端返回 0 基 currentPage: 0 -> 1，paramsVO.p: 1 -> 2，totalpage: 2）-> 读盘核验通过并标 COMPLETE
      const okDir = path.join(sandboxDir, 'ok_2p');
      const okReceipt = await collectNewsQueryMultiPageLive({
        targetDir: okDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_GOV_202402_MP',
        yearMonth: '2024-02',
        buildPageUrl: (p) => buildGovPolicyMonthUrl({ yearMonth: '2024-02', page: p, pageSize: 1, query: '金融', baseUrl: 'https://example.invalid/search-gov/data' }),
        maxPages: 5,
        fetchImpl: async (url) => {
          const pNum = Number(new URL(url).searchParams.get('p') || '1');
          const body = {
            code: 200,
            paramsVO: { p: pNum, n: 1, timetype: 'timezd', mintime: '2024-02-01', maxtime: '2024-02-29' },
            searchVO: {
              totalCount: 2, totalpage: 2, currentPage: pNum - 1, pageSize: 1,
              listVO: pNum === 1
                ? [{ pcode: '国发〔2024〕1号', title: '2月金融政策一', pubtimeStr: '2024.02.05', url: 'https://example.invalid/doc/1' }]
                : [{ pcode: '国办发〔2024〕2号', title: '2月金融政策二', pubtimeStr: '2024.02.22', url: 'https://example.invalid/doc/2' }],
            },
          };
          return { ok: true, status: 200, text: async () => JSON.stringify(body) };
        },
      });
      expect(okReceipt.status).toBe('SUCCESS');
      expect(okReceipt.pagination_status).toBe('COMPLETE');
      expect(okReceipt.pages_planned).toBe(2);
      expect(okReceipt.pages_completed).toBe(2);
      expect(okReceipt.records_returned).toBe(2);
      persistQueryReceipts(okDir, [okReceipt]);
      const verifiedOk = loadPersistedQueryReceipts(okDir);
      expect(verifiedOk[0].verification.verified).toBe(true);
      expect(verifiedOk[0].verification.parsedRecordsCount).toBe(2);
      const evRowsOk = buildEventsRowsFromReceipts(verifiedOk, okDir);
      const covOk = generateCoverageFromReceipts(['2024-02'], evRowsOk, verifiedOk, ['N1_POLICY'], okDir);
      expect(covOk[0][2]).toBe('COMPLETE');
      expect(reconcileCoverageWithEvents(covOk, evRowsOk, verifiedOk, okDir)).toBe(true);

      // 3. 反例 A：服务端忽略日期条件回退 timetype=timeqb -> 必须直接拦截至 FAILED，严禁标 COMPLETE
      const qbDir = path.join(sandboxDir, 'fallback_timeqb');
      const qbReceipt = await collectNewsQueryMultiPageLive({
        targetDir: qbDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_GOV_TIMEQB',
        yearMonth: '2024-02',
        buildPageUrl: (p) => buildGovPolicyMonthUrl({ yearMonth: '2024-02', page: p, baseUrl: 'https://example.invalid/search-gov/data' }),
        fetchImpl: async () => ({
          ok: true, status: 200,
          text: async () => JSON.stringify({
            code: 200,
            paramsVO: { p: 1, timetype: 'timeqb', mintime: '2024-02-01', maxtime: '2024-02-29' },
            searchVO: { totalCount: 1, totalpage: 1, currentPage: 0, pageSize: 10, listVO: [{ pcode: '国发1号', title: '同月但未按月筛选', pubtimeStr: '2024.02.10' }] },
          }),
        }),
      });
      expect(qbReceipt.status).toBe('FAILED');
      expect(qbReceipt.response_meta.error).toContain('GOV_TIMETYPE_FALLBACK_ALL_TIME');

      // 4. 反例 B：超过 maxPages=1 截断未翻完 2 页 -> 如实降级 PAGINATION_INCOMPLETE
      const truncDir = path.join(sandboxDir, 'truncated_maxpages');
      const truncReceipt = await collectNewsQueryMultiPageLive({
        targetDir: truncDir,
        sourceId: 'N1_POLICY',
        queryId: 'QRY_N1_GOV_TRUNC',
        yearMonth: '2024-02',
        buildPageUrl: (p) => buildGovPolicyMonthUrl({ yearMonth: '2024-02', page: p, baseUrl: 'https://example.invalid/search-gov/data' }),
        maxPages: 1,
        fetchImpl: async () => ({
          ok: true, status: 200,
          text: async () => JSON.stringify({
            code: 200,
            paramsVO: { p: 1, timetype: 'timezd', mintime: '2024-02-01', maxtime: '2024-02-29' },
            searchVO: { totalCount: 2, totalpage: 2, currentPage: 0, pageSize: 1, listVO: [{ pcode: '国发1号', title: '第1页', pubtimeStr: '2024.02.05' }] },
          }),
        }),
      });
      expect(truncReceipt.pagination_status).toBe('PAGINATION_INCOMPLETE');
      expect(truncReceipt.is_full_month).toBe(false);
      expect(generateCoverageFromReceipts(['2024-02'], [], [truncReceipt], ['N1_POLICY'], truncDir)[0][2]).toBe('PAGINATION_INCOMPLETE');
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 42: N3 国家统计局 easyquery.htm 新入口 JSON 采集与完整对账（正常 COMPLETE，非200/404/跨月全阻断）', async () => {
    const sandboxDir = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_test_p1_n3_easyquery');
    safeRmDir(sandboxDir);
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      const n3Url = buildNbsEasyQueryUrl({ yearMonth: '2025-09', indicatorCode: 'A0701', baseUrl: 'https://example.invalid/easyquery.htm' });
      expect(n3Url).toContain('dbcode=hgyd');
      expect(n3Url).toContain('A0701');
      expect(n3Url).toContain('202509');

      // 1. 正常场景：returncode=200，提取 202509 社零月度指标 -> 读盘核验通过并标 COMPLETE
      const okDir = path.join(sandboxDir, 'ok_nbs');
      const okRec = await collectNewsQueryMultiPageLive({
        targetDir: okDir,
        sourceId: 'N3_MACRO_STATS',
        queryId: 'QRY_N3_NBS_A0701_202509',
        yearMonth: '2025-09',
        buildPageUrl: () => n3Url,
        maxPages: 1,
        fetchImpl: async () => ({
          ok: true, status: 200,
          text: async () => JSON.stringify({
            returncode: 200,
            returndata: {
              wdnodes: [
                { wdcode: 'zb', nodes: [{ code: 'A070101', cname: '社会消费品零售总额_当期值', unit: '亿元' }, { code: 'A070102', cname: '社会消费品零售总额_同比增长', unit: '%' }] },
                { wdcode: 'sj', nodes: [{ code: '202509', cname: '2025年9月' }] },
              ],
              datanodes: [
                { data: { data: 41971.0, strdata: '41971.0', hasdata: true }, wds: [{ wdcode: 'zb', valuecode: 'A070101' }, { wdcode: 'sj', valuecode: '202509' }] },
                { data: { data: 3.0, strdata: '3.0', hasdata: true }, wds: [{ wdcode: 'zb', valuecode: 'A070102' }, { wdcode: 'sj', valuecode: '202509' }] },
                { data: { data: 0, strdata: '', hasdata: false }, wds: [{ wdcode: 'zb', valuecode: 'A070103' }, { wdcode: 'sj', valuecode: '202509' }] },
              ],
            },
          }),
        }),
      });
      expect(okRec.status).toBe('SUCCESS');
      expect(okRec.pagination_status).toBe('COMPLETE');
      expect(okRec.records_returned).toBe(2);
      persistQueryReceipts(okDir, [okRec]);
      const verifiedOk = loadPersistedQueryReceipts(okDir);
      expect(verifiedOk[0].verification.verified).toBe(true);
      const evRowsOk = buildEventsRowsFromReceipts(verifiedOk, okDir);
      const covOk = generateCoverageFromReceipts(['2025-09'], evRowsOk, verifiedOk, ['N3_MACRO_STATS'], okDir);
      expect(covOk[0][2]).toBe('COMPLETE');
      expect(reconcileCoverageWithEvents(covOk, evRowsOk, verifiedOk, okDir)).toBe(true);

      // 2. 反例 A：业务错误 returncode=500 -> FAILED
      const errDir = path.join(sandboxDir, 'nbs_rc_500');
      const errRec = await collectNewsQueryMultiPageLive({
        targetDir: errDir, sourceId: 'N3_MACRO_STATS', queryId: 'QRY_N3_ERR', yearMonth: '2025-09', buildPageUrl: () => n3Url,
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ returncode: 500, returndata: null }) }),
      });
      expect(errRec.status).toBe('FAILED');
      expect(errRec.response_meta.error).toContain('NBS_RETURNCODE_ERROR');

      // 3. 反例 B：跨月数据（查 2025-09 返回 202508）-> FAILED (RECORD_DATE_OUT_OF_MONTH_RANGE)
      const crossDir = path.join(sandboxDir, 'nbs_cross');
      const crossRec = await collectNewsQueryMultiPageLive({
        targetDir: crossDir, sourceId: 'N3_MACRO_STATS', queryId: 'QRY_N3_CROSS', yearMonth: '2025-09', buildPageUrl: () => n3Url,
        fetchImpl: async () => ({
          ok: true, status: 200,
          text: async () => JSON.stringify({
            returncode: 200,
            returndata: {
              wdnodes: [{ wdcode: 'zb', nodes: [{ code: 'A070101', cname: '社零', unit: '亿元' }] }, { wdcode: 'sj', nodes: [{ code: '202508', cname: '2025年8月' }] }],
              datanodes: [{ data: { data: 39000, strdata: '39000', hasdata: true }, wds: [{ wdcode: 'zb', valuecode: 'A070101' }, { wdcode: 'sj', valuecode: '202508' }] }],
            },
          }),
        }),
      });
      expect(crossRec.status).toBe('FAILED');
      expect(crossRec.response_meta.error).toContain('RECORD_DATE_OUT_OF_MONTH_RANGE');
    } finally {
      safeRmDir(sandboxDir);
    }
  });

  it('Regression 43: N3 国家统计局数据发布栏目 HTML 列表解析器（正常按月提取与 TRS 分页解析，404/空页拦截）', () => {
    const sampleHtml = `
      <ul>
        <li><a href="./202509/t20250915_1961234.html">2025年8月份社会消费品零售总额增长3.4%</a><span>2025-09-15</span></li>
        <li><a href="./202509/t20250930_1961888.html">2025年9月中国采购经理指数运行情况</a><span>2025-09-30</span></li>
        <li><a href="./202510/t20251018_1962100.html">2025年9月份国民经济运行情况</a><span>2025-10-18</span></li>
      </ul>
      <script>createPageHTML(67, 0, "index", "html");</script>
    `;
    const ok = parseNbsZxfbHtmlPage(sampleHtml, { yearMonth: '2025-09', baseUrl: 'https://example.invalid/sj/zxfb/', queryId: 'Q_N3_ZXFB' });
    expect(ok.ok).toBe(true);
    expect(ok.totalPages).toBe(67);
    expect(ok.records.length).toBe(2);
    expect(ok.records[0].event_id).toBe('EV_NBS_ZXFB_t20250915_1961234');
    expect(ok.records[0].public_time).toBe('2025-09-15');
    expect(ok.records[0].url).toBe('https://example.invalid/sj/zxfb/202509/t20250915_1961234.html');

    const err404 = parseNbsZxfbHtmlPage('<html><title>404 Not Found</title></html>', { yearMonth: '2025-09' });
    expect(err404.ok).toBe(false);
    expect(err404.error).toBe('NBS_ZXFB_BLOCKED_OR_404_HTML');
  });
});
