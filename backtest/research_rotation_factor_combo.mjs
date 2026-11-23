/**
 * research_rotation_factor_combo.mjs · A股轮动 v8 有效因子减法组合与延长持有期独立离线对照实验
 *
 * 边界声明：
 * 1. 严格只读消费 backtest/output_rotation_research/run_20261119_v8/ 冻结输入，零篡改 v8 任何文件；
 * 2. 产物独立落盘至 backtest/output_rotation_research/exp_v8_factor_combo/（JSON+MD，不新增 CSV）；
 * 3. 保持开盘→盘中→收盘物理时序、T+1、15bps 滑点、万2.5 佣金（3万档区分非免5/免5）、ETF 免印花税；
 * 4. 仅作离线量化研究对照，isAdoptedInProduction 严格为 false；单文件严格控制在 400 行以内。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEtfBars, buildOpportunities } from '../scripts/run_rotation_research_p4.mjs';
import { attachObservationFactorsToOpps } from '../scripts/rotation_research/p3TradableFactorEval.mjs';
import { verifyProtectedHashes } from '../scripts/verify_data_foundation_p0.mjs';

const ROOT_DIR = process.cwd();
const V8_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'run_20261119_v8');
const OUT_DIR = path.join(ROOT_DIR, 'backtest', 'output_rotation_research', 'exp_v8_factor_combo');
const OOS_SPLIT_DATE = '2025-11-20';

/** 简易只读 CSV 解析器 */
function readCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.replace(/^"|"$/g, '').trim());
  return lines.slice(1).map((line) => {
    const cols = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
    const obj = {};
    headers.forEach((h, i) => { obj[h] = cols[i]; });
    return obj;
  });
}

/** 预计算每只 ETF 按日期索引的 MA10 与行情映射（仅使用当日及之前收盘价） */
function buildBarLookup(stockMap) {
  const lookup = new Map();
  for (const [code, stock] of stockMap.entries()) {
    const byDate = new Map();
    const bars = stock.bars;
    for (let i = 0; i < bars.length; i++) {
      let ma10 = null;
      if (i >= 9) {
        let sum = 0;
        for (let k = i - 9; k <= i; k++) sum += bars[k].close;
        ma10 = sum / 10;
      }
      byDate.set(bars[i].date, { ...bars[i], ma10 });
    }
    lookup.set(code, byDate);
  }
  return lookup;
}

/**
 * 单主线 ETF 一次性建仓（BASE_ONCE）严格时序撮合引擎（支持扩展退出规则）
 * exitMode:
 * - 'FIXED_T5'    : 官方主口径（ATR硬止损 + T+3浮亏止损 + T+5收盘强平）
 * - 'EXTEND_T10'  : 延长持有至 T+10（保留 ATR 硬止损 + T+3 浮亏止损，盈利单持有至 T+10）
 * - 'TRAIL_MA10'  : T+5 后若站上 MA10 继续追踪持有，收盘跌破 MA10 或满 T+15 退出
 */
function simulateSingleEtfCombo({ opps, barLookup, calendar, tierId, exitMode }) {
  const is30k = tierId === 'TIER_30K' || tierId === 'TIER_30K_EXEMPT5';
  const initialCapital = is30k ? 30000 : 300000;
  const orderBudget = is30k ? 15000 : 150000; // 与官方 BASE_ONCE 一致
  const minCommission = tierId === 'TIER_30K' ? 5.0 : 0.0;
  const commissionRate = 0.00025;
  const slippage = 0.0015; // 15 bps

  let cash = initialCapital;
  let pos = null;
  const closedOrders = [];
  const navHistory = [];
  let totalMinCommLoss = 0;
  let heldDaysTotal = 0;

  const oppsByDate = new Map();
  for (const o of opps) {
    if (!oppsByDate.has(o.entryDate)) oppsByDate.set(o.entryDate, []);
    oppsByDate.get(o.entryDate).push(o);
  }

  const settleExit = (exitDate, rawPrice, exitReason) => {
    const exitPrice = rawPrice * (1 - slippage);
    const gross = pos.shares * exitPrice;
    const comm = Math.max(minCommission, gross * commissionRate);
    const netProceeds = gross - comm;
    cash += netProceeds;
    if (comm === 5.0 && gross * commissionRate < 5.0) {
      totalMinCommLoss += (5.0 - gross * commissionRate);
    }
    const mfePct = Number(((pos.maxHigh / pos.entryPrice - 1) * 100).toFixed(2));
    const maePct = Number(((pos.minLow / pos.entryPrice - 1) * 100).toFixed(2));
    const netReturn = Number((netProceeds / pos.totalCost - 1).toFixed(4));
    closedOrders.push({
      oppId: pos.oppId,
      code: pos.code,
      entryDate: pos.entryDate,
      exitDate,
      heldDays: pos.heldDays,
      exitReason,
      pnlYuan: Number((netProceeds - pos.totalCost).toFixed(2)),
      netReturn,
      mfePct,
      maePct,
    });
    pos = null;
  };

  for (const curDate of calendar) {
    // 阶段 1：09:30 开盘建仓（仅空仓时按排序择优买入 1 只 ETF）
    if (!pos) {
      const dayOpps = oppsByDate.get(curDate) || [];
      for (const opp of dayOpps) {
        if (opp.rejectReason) continue;
        const entryPrice = opp.entryOpen * (1 + slippage);
        const shares = Math.floor(orderBudget / entryPrice / 100) * 100;
        if (shares < 100) continue;
        const gross = shares * entryPrice;
        const comm = Math.max(minCommission, gross * commissionRate);
        const totalCost = gross + comm;
        if (cash < totalCost) continue;
        cash -= totalCost;
        if (comm === 5.0 && gross * commissionRate < 5.0) {
          totalMinCommLoss += (5.0 - gross * commissionRate);
        }
        pos = {
          oppId: opp.oppId,
          code: opp.code,
          entryDate: curDate,
          entryPrice,
          stopPrice: Math.max(entryPrice - 1.5 * opp.entryAtr, opp.sigLow),
          shares,
          totalCost,
          heldDays: 0,
          maxHigh: entryPrice,
          minLow: entryPrice,
          lastClose: opp.entryOpen,
        };
        break;
      }
    }

    // 阶段 2：盘中 ATR 硬止损（严格遵守 T+1：heldDays >= 1 才可卖出）
    if (pos) {
      const todayBar = barLookup.get(pos.code)?.get(curDate);
      if (todayBar) {
        pos.maxHigh = Math.max(pos.maxHigh, todayBar.high);
        pos.minLow = Math.min(pos.minLow, todayBar.low);
        if (pos.heldDays >= 1 && todayBar.low <= pos.stopPrice) {
          const rawExit = todayBar.open < pos.stopPrice ? todayBar.open : pos.stopPrice;
          settleExit(curDate, rawExit, 'HARD_STOP_LOSS');
        }
      }
    }

    // 阶段 3：15:00 收盘检查时间止损与到期/追踪退出
    if (pos) {
      pos.heldDays += 1;
      const todayBar = barLookup.get(pos.code)?.get(curDate);
      if (todayBar) {
        pos.lastClose = todayBar.close;
        if (pos.heldDays === 3 && todayBar.close < pos.entryPrice) {
          settleExit(curDate, todayBar.close, 'TIME_STOP_LOSS_T3');
        } else if (exitMode === 'FIXED_T5' && pos.heldDays >= 5) {
          settleExit(curDate, todayBar.close, 'HORIZON_T5_EXIT');
        } else if (exitMode === 'EXTEND_T10' && pos.heldDays >= 10) {
          settleExit(curDate, todayBar.close, 'HORIZON_T10_EXIT');
        } else if (exitMode === 'TRAIL_MA10' && pos.heldDays >= 5) {
          if (pos.heldDays >= 15) {
            settleExit(curDate, todayBar.close, 'HORIZON_T15_CAP_EXIT');
          } else if (todayBar.ma10 != null && todayBar.close < todayBar.ma10) {
            settleExit(curDate, todayBar.close, 'TRAIL_MA10_BREAK_EXIT');
          }
        }
      }
    }

    if (pos) heldDaysTotal++;
    const marketVal = pos ? pos.shares * pos.lastClose : 0;
    navHistory.push({ date: curDate, nav: Number((cash + marketVal).toFixed(2)) });
  }

  // 绩效与稳健性统计
  const totalOrders = closedOrders.length;
  const wins = closedOrders.filter((o) => o.pnlYuan > 0);
  const winRatePct = totalOrders > 0 ? Number(((wins.length / totalOrders) * 100).toFixed(2)) : 0;
  const totalPnlYuan = Number(closedOrders.reduce((s, o) => s + o.pnlYuan, 0).toFixed(2));
  const grossProfit = wins.reduce((s, o) => s + o.pnlYuan, 0);
  const grossLoss = Math.abs(closedOrders.filter((o) => o.pnlYuan <= 0).reduce((s, o) => s + o.pnlYuan, 0));
  const profitFactor = grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : (grossProfit > 0 ? 999 : 0);

  let peak = -Infinity;
  let maxDd = 0;
  for (const pt of navHistory) {
    if (pt.nav > peak) peak = pt.nav;
    const dd = peak > 0 ? (peak - pt.nav) / peak : 0;
    if (dd > maxDd) maxDd = dd;
  }
  const maxDrawdownPct = Number((maxDd * 100).toFixed(2));
  const finalNav = navHistory[navHistory.length - 1]?.nav || initialCapital;
  const accountTotalReturnPct = Number((((finalNav / initialCapital) - 1) * 100).toFixed(2));
  const strategyUtilReturnPct = Number(((totalPnlYuan / orderBudget) * 100).toFixed(2));

  const sortedByPnl = [...closedOrders].sort((a, b) => b.pnlYuan - a.pnlYuan);
  const top1 = sortedByPnl[0]?.pnlYuan > 0 ? sortedByPnl[0].pnlYuan : 0;
  const top3 = sortedByPnl.slice(0, 3).reduce((s, o) => s + (o.pnlYuan > 0 ? o.pnlYuan : 0), 0);
  const dropTop1Pnl = Number((totalPnlYuan - top1).toFixed(2));
  const dropTop3Pnl = Number((totalPnlYuan - top3).toFixed(2));

  const isOrders = closedOrders.filter((o) => o.exitDate < OOS_SPLIT_DATE);
  const oosOrders = closedOrders.filter((o) => o.exitDate >= OOS_SPLIT_DATE);
  const isPnl = isOrders.reduce((s, o) => s + o.pnlYuan, 0);
  const oosPnl = oosOrders.reduce((s, o) => s + o.pnlYuan, 0);
  const isReturnPct = Number(((isPnl / orderBudget) * 100).toFixed(2));
  const oosReturnPct = Number(((oosPnl / orderBudget) * 100).toFixed(2));
  const avgMfePct = totalOrders > 0 ? Number((closedOrders.reduce((s, o) => s + o.mfePct, 0) / totalOrders).toFixed(2)) : 0;
  const avgMaePct = totalOrders > 0 ? Number((closedOrders.reduce((s, o) => s + o.maePct, 0) / totalOrders).toFixed(2)) : 0;

  return {
    tierId,
    exitMode,
    totalOrders,
    isOrdersCount: isOrders.length,
    oosOrdersCount: oosOrders.length,
    winRatePct,
    profitFactor,
    maxDrawdownPct,
    accountTotalReturnPct,
    strategyUtilReturnPct,
    totalPnlYuan,
    minCommLossYuan: Number(totalMinCommLoss.toFixed(2)),
    exposurePct: Number(((heldDaysTotal / calendar.length) * 100).toFixed(2)),
    avgMfePct,
    avgMaePct,
    dropTop1Pnl,
    dropTop3Pnl,
    isReturnPct,
    oosReturnPct,
  };
}

/** 运行全矩阵对照实验 */
export function runFactorComboExperiment() {
  const baselinePath = path.join(ROOT_DIR, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json');
  const stockMap = loadEtfBars(path.join(V8_DIR, 'prices', 'etfs'));
  const barLookup = buildBarLookup(stockMap);
  const b300 = JSON.parse(fs.readFileSync(path.join(V8_DIR, 'prices', 'benchmarks', '000300_long.json'), 'utf8'));
  const calendar = b300
    .map((b) => `${b.tradeDate.slice(0, 4)}-${b.tradeDate.slice(4, 6)}-${b.tradeDate.slice(6, 8)}`)
    .filter((d) => d >= '2023-11-20' && d <= '2026-11-19');

  const mktTurnoverRows = readCsv(path.join(V8_DIR, 'prices', 'market_turnover.csv'));
  const weeklyRows = readCsv(path.join(V8_DIR, 'weekly_rotation.csv'));

  // 使用临时内存构建机会流（绝不写回 V8_DIR）
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const baseOpps = buildOpportunities(stockMap, OUT_DIR);
  // 删除 buildOpportunities 顺手写的 opportunities.csv，遵守禁新增 CSV 规范
  const tmpOppCsv = path.join(OUT_DIR, 'opportunities.csv');
  if (fs.existsSync(tmpOppCsv)) fs.unlinkSync(tmpOppCsv);

  const enrichedOpps = attachObservationFactorsToOpps(baseOpps, mktTurnoverRows, weeklyRows, stockMap, calendar);

  // 定义 5 组预登记过滤组合（全部直接沿用 v8 冻结因子阈值，不做参数寻优）
  const filterSpecs = [
    {
      filterId: 'F0_BASELINE_ALL',
      label: '无因子基线 (v8 BASE_ONCE)',
      predicate: () => true,
    },
    {
      filterId: 'F1_RS20_ONLY',
      label: '仅 RS20 前25% (rank<=8)',
      predicate: (o) => o.obsRank20d != null && o.obsRank20d <= 8,
    },
    {
      filterId: 'F2_RS20_CROWD',
      label: 'RS20(<=8) + 低拥挤(<=0.8)',
      predicate: (o) => o.obsRank20d != null && o.obsRank20d <= 8 && o.obsCrowding250d != null && o.obsCrowding250d <= 0.8,
    },
    {
      filterId: 'F3_RS20_CROWD_EXPANSION',
      label: 'RS20(<=8) + 低拥挤(<=0.8) + 增量市(EXPANSION)',
      predicate: (o) => o.obsRank20d != null && o.obsRank20d <= 8 && o.obsCrowding250d != null && o.obsCrowding250d <= 0.8 && o.obsMarketRegime === 'EXPANSION',
    },
    {
      filterId: 'F4_RS20_CROWD_NON_SHRINK',
      label: 'RS20(<=8) + 低拥挤(<=0.8) + 非缩量(!SHRINKAGE)',
      predicate: (o) => o.obsRank20d != null && o.obsRank20d <= 8 && o.obsCrowding250d != null && o.obsCrowding250d <= 0.8 && o.obsMarketRegime != null && o.obsMarketRegime !== 'SHRINKAGE',
    },
  ];

  const exitModes = ['FIXED_T5', 'EXTEND_T10', 'TRAIL_MA10'];
  const tiers = ['TIER_30K', 'TIER_30K_EXEMPT5', 'TIER_300K'];
  const matrix = [];

  for (const spec of filterSpecs) {
    const filteredOpps = enrichedOpps.map((o) => {
      if (o.rejectReason) return { ...o };
      if (!o.hasTradableCarrier || !spec.predicate(o)) {
        return { ...o, rejectReason: `EXP_FILTERED_${spec.filterId}` };
      }
      return { ...o };
    });
    const activeOppsCount = filteredOpps.filter((o) => !o.rejectReason).length;

    for (const exitMode of exitModes) {
      for (const tierId of tiers) {
        const res = simulateSingleEtfCombo({ opps: filteredOpps, barLookup, calendar, tierId, exitMode });
        matrix.push({ filterId: spec.filterId, filterLabel: spec.label, activeOppsCount, ...res });
      }
    }
  }

  const protectedAudit = verifyProtectedHashes(baselinePath, ROOT_DIR);
  const summary = {
    meta: {
      generatedAt: new Date().toISOString(),
      sourceRunId: 'run_20261119_v8',
      oosSplitDate: OOS_SPLIT_DATE,
      isAdoptedInProduction: false,
      liveTradingAuthorized: false,
      protectedDataZeroMutation: protectedAudit.noOriginalDataMutation,
    },
    matrix,
  };

  fs.writeFileSync(path.join(OUT_DIR, 'combo_compare.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');

  // 生成易读的 Markdown 对照报告（聚焦 TIER_300K 与 TIER_30K 关键指标）
  const lines = [
    '# A股轮动 v8 有效因子减法组合与延长持有期对照实验报告',
    '',
    `> 只读消费 \`run_20261119_v8\` 冻结输入；样本内 \`< ${OOS_SPLIT_DATE}\`、样本外 \`>= ${OOS_SPLIT_DATE}\`；严格单主线 ETF 一次性建仓、15bps 滑点、ETF 免印花税。\`isAdoptedInProduction: false\`。`,
    '',
    '## 30万资金档（无最低5元佣金扭曲）全矩阵对照',
    '',
    '| 因子组合 | 退出方式 | 总笔数(IS/OOS) | 胜率 | PF | 最大回撤 | 累计盈亏(元) | IS收益 | OOS收益 | 剔除Top1(元) | 剔除Top3(元) |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const r of matrix.filter((x) => x.tierId === 'TIER_300K')) {
    lines.push(
      `| ${r.filterLabel} | ${r.exitMode} | ${r.totalOrders} (${r.isOrdersCount}/${r.oosOrdersCount}) | ${r.winRatePct}% | ${r.profitFactor} | ${r.maxDrawdownPct}% | ${r.totalPnlYuan} | ${r.isReturnPct}% | ${r.oosReturnPct}% | ${r.dropTop1Pnl} | ${r.dropTop3Pnl} |`,
    );
  }

  lines.push('', '## 3万资金档（非免5 vs 免5）关键对比', '', '| 因子组合 | 退出方式 | 档位 | 总笔数 | 累计盈亏(元) | 低消损耗(元) | OOS收益 | 剔除Top3(元) |', '| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: |');
  for (const r of matrix.filter((x) => x.tierId !== 'TIER_300K' && (x.filterId === 'F0_BASELINE_ALL' || x.filterId === 'F2_RS20_CROWD' || x.filterId === 'F3_RS20_CROWD_EXPANSION'))) {
    lines.push(
      `| ${r.filterLabel} | ${r.exitMode} | ${r.tierId} | ${r.totalOrders} | ${r.totalPnlYuan} | ${r.minCommLossYuan} | ${r.oosReturnPct}% | ${r.dropTop3Pnl} |`,
    );
  }

  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), lines.join('\n') + '\n', 'utf8');
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = runFactorComboExperiment();
  console.log('[v8 有效因子减法与退出对照实验完成]', {
    rows: res.matrix.length,
    protectedDataZeroMutation: res.meta.protectedDataZeroMutation,
    outDir: OUT_DIR,
  });
  for (const r of res.matrix.filter((x) => x.tierId === 'TIER_300K')) {
    console.log(
      `${r.filterId.padEnd(26)} | ${r.exitMode.padEnd(10)} | N=${String(r.totalOrders).padStart(2)}(${r.isOrdersCount}/${r.oosOrdersCount}) | WR=${String(r.winRatePct).padStart(5)}% | PF=${String(r.profitFactor).padStart(4)} | DD=${String(r.maxDrawdownPct).padStart(5)}% | PnL=${String(r.totalPnlYuan).padStart(9)} | IS=${String(r.isReturnPct).padStart(6)}% | OOS=${String(r.oosReturnPct).padStart(6)}% | -Top3=${String(r.dropTop3Pnl).padStart(9)}`,
    );
  }
}
