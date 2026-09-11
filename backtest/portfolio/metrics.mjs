/**
 * V4.2 账户级指标器 + §27 统一实验报告生成器
 * 输入：runModeB 输出（navSeries / closed / floating / rejected / signalStats / 成本累计）
 * 输出：§20 四类全表（收益/风险/组合结构/交易效率）+ IS/OOS/年度拆分 + 已平仓/浮动/MTM 区分
 *
 * 口径声明（报告引用）：
 * - 年化基于日历天数 365.25；最大回撤基于日频 NAV 峰谷
 * - 行业最大暴露 = 历史上单日「同行业持仓市值 / NAV」的最大值（f127 正式版行业映射，P2 起）
 * - 组合集中度 HHI = 每日 Σ(个股市值/持仓总市值)² 的均值（1=单票全仓，1/n=等权）
 * - 成本/滑点按名义成交额近似解耦（引擎 bookBuy/bookSell）
 */
import { OOS_END, stat } from './signals.mjs';
import { industryOf } from './industryMap.mjs';

const dayDiff = (a, b) => (new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000;

function maxDrawdownOf(series) {
  let peak = -Infinity, maxDD = 0, peakDate = '', troughDate = '', curPeakDate = '';
  for (const p of series) {
    if (p.nav > peak) { peak = p.nav; curPeakDate = p.date; }
    const dd = 1 - p.nav / peak;
    if (dd > maxDD) { maxDD = dd; peakDate = curPeakDate; troughDate = p.date; }
  }
  return { maxDD, peakDate, troughDate };
}

/** 从单一收益数组计算胜率/期望/PF（禁止拼接不同来源） */
function statFromReturns(returns) {
  if (!returns.length) return { n: 0, wr: null, mean: null, pf: null };
  return stat(returns);
}

/** 按指定提取器计算分段统计（每套指标的 wr/mean/PF 均来自同一收益数组） */
function tradeSegBy(list, extractor) {
  if (!list.length) return { n: 0, wr: null, mean: null, pf: null };
  const returns = list.map(extractor).filter((v) => v != null && Number.isFinite(v));
  return statFromReturns(returns);
}

/**
 * 五口径胜率总账（审计 P1 修复）
 * - mainOnly：主仓收益（netReturn），不含 T
 * - mainPlusTActual：主仓 + 实际 T 的人民币盈亏归一化（pnl / baseUnit）
 * - theoryCombo：主仓分级 + 全部计划 T（comboReturn）
 * - normalizedActual：实际盈亏 / 实际资金（pnl / capital）
 * - dollarPnl：人民币盈亏（pnl 绝对值）
 * 每套统计的胜率、期望、PF 均来自同一个收益数组，禁止拼接。
 *
 * 输入校验：任一交易字段非法直接抛错，禁止静默少算（二次修复 §3.2 决策）。
 * 测试与切片统计必须复用本函数，不得复制提取公式。
 */
export function computeAllCalibers(closed) {
  const SIZING = { A: 1.0, B: 0.7, C: 0.4 };
  closed.forEach((t, i) => {
    const tag = `第 ${i} 笔（${t.code ?? '?'} @ ${t.sigDate ?? '?'}）`;
    if (!Number.isFinite(t.netReturn)) throw new Error(`${tag} netReturn 非法：${t.netReturn}`);
    if (!Number.isFinite(t.comboReturn)) throw new Error(`${tag} comboReturn 非法：${t.comboReturn}`);
    if (!Number.isFinite(t.pnl)) throw new Error(`${tag} pnl 非法：${t.pnl}`);
    if (!Number.isFinite(t.capital) || t.capital <= 0) throw new Error(`${tag} capital 非法：${t.capital}`);
    if (!SIZING[t.tier]) throw new Error(`${tag} tier 非法：${t.tier}`);
  });
  return {
    mainOnly: tradeSegBy(closed, (t) => t.netReturn),
    mainPlusTActual: tradeSegBy(closed, (t) => t.pnl / (t.capital / SIZING[t.tier])),
    theoryCombo: tradeSegBy(closed, (t) => t.comboReturn),
    normalizedActual: tradeSegBy(closed, (t) => t.pnl / t.capital),
    dollarPnl: tradeSegBy(closed, (t) => t.pnl),
  };
}

export function computeMetrics(result) {
  const { navSeries, closed, floating, rejected, signalStats, config, turnover, costAmount, slipAmount } = result;
  const initial = config.initialCash;
  const first = navSeries[0], last = navSeries[navSeries.length - 1];

  /* ===== 收益类 ===== */
  const totalDays = dayDiff(first.date, last.date);
  const years = totalDays / 365.25;
  const totalReturn = last.nav / initial - 1;
  const annualReturn = Math.pow(1 + totalReturn, 1 / years) - 1;

  const oosStartIdx = navSeries.findIndex((n) => n.date >= OOS_END);
  const oosSeries = oosStartIdx > 0 ? navSeries.slice(oosStartIdx) : navSeries;
  const oosBase = oosStartIdx > 0 ? navSeries[oosStartIdx - 1].nav : initial;
  const oosTotalReturn = last.nav / oosBase - 1;
  const oosDays = dayDiff(oosSeries[0].date, last.date);
  const oosAnnualReturn = oosDays > 0 ? Math.pow(1 + oosTotalReturn, 365.25 / oosDays) - 1 : null;

  /* ===== 交易层统计：五口径分别计算 full/oos/is（审计 P1 修复）===== */
  const closedOos = closed.filter((t) => t.sigDate < OOS_END);
  const closedIs = closed.filter((t) => t.sigDate >= OOS_END);
  const calibersFull = computeAllCalibers(closed);
  const calibersOos = computeAllCalibers(closedOos);
  const calibersIs = computeAllCalibers(closedIs);
  const segFull = calibersFull.theoryCombo;
  const segOos = calibersOos.theoryCombo;
  const segIs = calibersIs.theoryCombo;

  /* ===== 风险类 ===== */
  const ddFull = maxDrawdownOf(navSeries);
  const ddOos = maxDrawdownOf(oosSeries);
  let maxConsecLoss = 0, cur = 0;
  for (const t of closed) { if (t.pnl <= 0) { cur++; maxConsecLoss = Math.max(maxConsecLoss, cur); } else cur = 0; }

  // 年度/月度收益（NAV 口径，段收益 = 段末 NAV / 段初基准 - 1，段初基准 = 上一段最后 NAV）
  const periodReturn = (keyFn) => {
    const out = [];
    let curKey = null, baseNav = initial, prevNav = initial;
    for (const p of navSeries) {
      const key = keyFn(p.date);
      if (key !== curKey) {
        if (curKey !== null) out.push({ period: curKey, ret: prevNav / baseNav - 1 });
        curKey = key;
        baseNav = prevNav;
      }
      prevNav = p.nav;
    }
    if (curKey !== null) out.push({ period: curKey, ret: prevNav / baseNav - 1 });
    return out;
  };
  const yearRets = periodReturn((d) => d.slice(0, 4));
  const monthRets = periodReturn((d) => d.slice(0, 7));
  const worstYear = yearRets.reduce((a, b) => (b.ret < a.ret ? b : a), { period: '-', ret: 0 });
  const worstMonth = monthRets.reduce((a, b) => (b.ret < a.ret ? b : a), { period: '-', ret: 0 });

  /* ===== 组合结构类 ===== */
  const posCounts = navSeries.map((n) => n.positions);
  const avgPositions = posCounts.reduce((a, b) => a + b, 0) / posCounts.length;
  const peakPositions = Math.max(...posCounts);
  const avgInvested = navSeries.reduce((a, n) => a + n.invested, 0) / navSeries.length;
  const peakInvested = Math.max(...navSeries.map((n) => n.invested));
  const capitalUtilization = navSeries.reduce((a, n) => a + (n.invested / n.nav), 0) / navSeries.length;

  let maxIndustryExposure = 0, maxIndustryName = '', maxIndustryDate = '';
  let hhiSum = 0, hhiCount = 0, hhiPeak = 0;
  for (const n of navSeries) {
    if (!n.holdings.length) continue;
    const byIndustry = new Map();
    for (const h of n.holdings) {
      const ind = industryOf(h.code);
      byIndustry.set(ind, (byIndustry.get(ind) ?? 0) + h.value);
    }
    for (const [ind, v] of byIndustry) {
      const exp = v / n.nav;
      if (exp > maxIndustryExposure) { maxIndustryExposure = exp; maxIndustryName = ind; maxIndustryDate = n.date; }
    }
    const total = n.invested;
    let hhi = 0;
    for (const h of n.holdings) hhi += (h.value / total) ** 2;
    hhiSum += hhi; hhiCount++;
    if (hhi > hhiPeak) hhiPeak = hhi;
  }

  /* ===== 交易效率类 ===== */
  const avgNav = navSeries.reduce((a, n) => a + n.nav, 0) / navSeries.length;
  const turnoverRate = turnover / avgNav / years;
  const rejectionRate = signalStats.events > 0
    ? (rejected.length) / signalStats.events : 0;

  /* ===== 已平仓 / 浮动 / MTM ===== */
  const realizedPnl = closed.reduce((a, t) => a + t.pnl, 0);
  // 浮动盈亏 = 主仓市值差 + 已实现 T 轮盈亏 + 持有中 T 仓市值差（与 NAV 口径对账一致）
  const floatingPnl = floating.reduce((a, t) => a + (t.marketValue - t.capital) + t.tPnl
    + (t.tMarketValue > 0 ? t.tMarketValue - t.tUnit : 0), 0);
  const mtmReturn = totalReturn;

  /* ===== 交易质量补充（含 T 层执行情况）===== */
  const tPlanned = closed.reduce((a, t) => a + t.tPlannedRounds, 0);
  const tExecuted = closed.reduce((a, t) => a + t.tRounds, 0);
  const tSkippedTotal = closed.reduce((a, t) => a + t.tSkipped, 0) + floating.reduce((a, t) => a + t.tSkipped, 0);

  /* ===== 年度拆分（交易层，theoryCombo 口径）===== */
  const byYear = new Map();
  for (const t of closed) {
    const y = t.sigDate.slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(t);
  }
  const yearly = [...byYear.entries()].map(([y, list]) => {
    const s = tradeSegBy(list, (t) => t.comboReturn);
    return { year: y, n: s.n, wr: s.wr, mean: s.mean, pnl: list.reduce((a, t) => a + t.pnl, 0) };
  });

  return {
    meta: { firstDate: first.date, lastDate: last.date, days: totalDays, years },
    returns: { totalReturn, annualReturn, oosTotalReturn, oosAnnualReturn, expectancy: segFull.mean, pf: segFull.pf, winRate: segFull.wr },
    risk: {
      maxDrawdown: ddFull.maxDD, maxDrawdownRange: `${ddFull.peakDate} ~ ${ddFull.troughDate}`,
      oosMaxDrawdown: ddOos.maxDD, calmar: ddFull.maxDD > 0 ? annualReturn / ddFull.maxDD : null,
      maxConsecutiveLosses: maxConsecLoss, worstYear, worstMonth,
    },
    structure: {
      avgPositions, peakPositions, avgInvested, peakInvested, capitalUtilization,
      maxIndustryExposure, maxIndustryName, maxIndustryDate,
      concentrationHHI: hhiCount ? hhiSum / hhiCount : null, concentrationHHIPeak: hhiPeak,
    },
    efficiency: {
      totalTrades: closed.length + floating.length, closedTrades: closed.length, floatingTrades: floating.length,
      rejectedSignals: rejected.length, rejectionRate,
      rejectedByReason: {
        同股重叠: signalStats.rejectedOverlap, 容量: signalStats.rejectedCapacity,
        行业: signalStats.rejectedIndustry ?? 0, 资金: signalStats.rejectedCash,
      },
      turnoverRate, turnoverAmount: turnover, costAmount, slipAmount,
    },
    segments: { full: segFull, oos: segOos, is: segIs },
    /* 五口径分段统计（审计 P1：mainOnly / mainPlusTActual / theoryCombo / normalizedActual / dollarPnl） */
    calibers: {
      mainOnly: { full: calibersFull.mainOnly, oos: calibersOos.mainOnly, is: calibersIs.mainOnly },
      mainPlusTActual: { full: calibersFull.mainPlusTActual, oos: calibersOos.mainPlusTActual, is: calibersIs.mainPlusTActual },
      theoryCombo: { full: calibersFull.theoryCombo, oos: calibersOos.theoryCombo, is: calibersIs.theoryCombo },
      normalizedActual: { full: calibersFull.normalizedActual, oos: calibersOos.normalizedActual, is: calibersIs.normalizedActual },
      dollarPnl: { full: calibersFull.dollarPnl, oos: calibersOos.dollarPnl, is: calibersIs.dollarPnl },
    },
    pnl: { realizedPnl, floatingPnl, mtmReturn },
    tLayer: { plannedRounds: tPlanned, executedRounds: tExecuted, skippedRounds: tSkippedTotal },
    yearly,
  };
}

/**
 * §27 统一实验报告生成器
 * experiment: { id, name, hypothesis, changedVar, paramSpace, sampleRange, conclusion, nextStage, failReason }
 * 其余指标从 metrics 自动填充
 */
export function buildReport(experiment, metrics, result) {
  const { config } = result;
  const pct = (v, d = 2) => v == null ? '—' : `${(v * 100).toFixed(d)}%`;
  const num = (v, d = 2) => v == null ? '—' : v.toFixed(d);
  const c = metrics.calibers ?? {};
  // 收益率口径与人民币口径必须使用不同格式化函数（二次修复 §3.3）
  const fmtReturn = (seg) => seg?.n ? `${seg.n}笔 胜率${pct(seg.wr, 0)} 期望${pct(seg.mean)} PF${num(seg.pf)}` : '0笔';
  const fmtDollar = (seg) => seg?.n ? `${seg.n}笔 胜率${pct(seg.wr, 0)} 平均盈亏${num(seg.mean)}元 PF${num(seg.pf)}` : '0笔';
  const segOf = (name, part) => c[name] ? (name === 'dollarPnl' ? fmtDollar(c[name][part]) : fmtReturn(c[name][part])) : '—';
  return {
    实验编号: experiment.id,
    实验名称: experiment.name,
    研究假设: experiment.hypothesis,
    基准: 'V4.1（371 笔研究口径基线，ISO 自然周聚合修正后）',
    唯一改变变量: experiment.changedVar,
    参数空间: experiment.paramSpace,
    样本范围: `${metrics.meta.firstDate} ~ ${metrics.meta.lastDate}（${num(metrics.meta.years, 1)} 年，49 股，data15tr 总回报复权）`,
    运行配置: { K: config.K, maxPositions: config.maxPositions, initialCash: config.initialCash, tWeight: config.tWeight, industryCap: config.industryCap ?? '∞', sortMode: config.sortMode ?? 'A', cashCoef: config.cashCoef ?? '拒绝', industryLadder: config.industryLadder ?? '关', positionsCoef: config.positionsCoef ?? '关', healthGate: config.healthGate ?? '关' },
    /* 五口径 IS/OOS/全周期（审计 P1：禁止拼接不同来源；dollarPnl 单位为元） */
    IS: {
      mainOnly: segOf('mainOnly', 'is'),
      mainPlusTActual: segOf('mainPlusTActual', 'is'),
      theoryCombo: segOf('theoryCombo', 'is'),
      normalizedActual: segOf('normalizedActual', 'is'),
      dollarPnl: segOf('dollarPnl', 'is'),
    },
    OOS: {
      mainOnly: segOf('mainOnly', 'oos'),
      mainPlusTActual: segOf('mainPlusTActual', 'oos'),
      theoryCombo: segOf('theoryCombo', 'oos'),
      normalizedActual: segOf('normalizedActual', 'oos'),
      dollarPnl: segOf('dollarPnl', 'oos'),
    },
    全周期: {
      mainOnly: segOf('mainOnly', 'full'),
      mainPlusTActual: segOf('mainPlusTActual', 'full'),
      theoryCombo: segOf('theoryCombo', 'full'),
      normalizedActual: segOf('normalizedActual', 'full'),
      dollarPnl: segOf('dollarPnl', 'full'),
    },
    交易数量: { 已平仓: metrics.efficiency.closedTrades, 浮动: metrics.efficiency.floatingTrades, 被拒: metrics.efficiency.rejectedSignals },
    资金利用率: pct(metrics.structure.capitalUtilization),
    年化: pct(metrics.returns.annualReturn),
    期望: pct(metrics.returns.expectancy),
    PF: num(metrics.returns.pf),
    口径说明: '期望与 PF 来自 theoryCombo（主仓分级+全部计划T）收益数组；dollarPnl 均值单位为元，不得按百分比解读；五口径明细见 IS/OOS/全周期字段',
    最大回撤: `${pct(metrics.risk.maxDrawdown)}（${metrics.risk.maxDrawdownRange}）`,
    Calmar: num(metrics.risk.calmar),
    最大连续亏损: `${metrics.risk.maxConsecutiveLosses} 笔`,
    年度最差收益: `${metrics.risk.worstYear.period} ${pct(metrics.risk.worstYear.ret)}`,
    月度最差收益: `${metrics.risk.worstMonth.period} ${pct(metrics.risk.worstMonth.ret)}`,
    平均持仓数量: num(metrics.structure.avgPositions, 1),
    峰值持仓数量: metrics.structure.peakPositions,
    行业最大暴露: `${metrics.structure.maxIndustryName} ${pct(metrics.structure.maxIndustryExposure)}（${metrics.structure.maxIndustryDate}，f127 正式版行业映射）`,
    组合集中度HHI: num(metrics.structure.concentrationHHI, 3),
    换手率: `${num(metrics.efficiency.turnoverRate, 1)} 倍/年`,
    成本后结果: `全部指标均为成本后口径；佣金及税费 ${Math.round(metrics.efficiency.costAmount).toLocaleString()}、滑点 ${Math.round(metrics.efficiency.slipAmount).toLocaleString()}，均已计入 NAV`,
    收益拆分: { 已平仓: Math.round(metrics.pnl.realizedPnl), 浮动: Math.round(metrics.pnl.floatingPnl), MTM收益率: pct(metrics.pnl.mtmReturn) },
    T层执行: { 计划轮次: metrics.tLayer.plannedRounds, 执行轮次: metrics.tLayer.executedRounds, 现金不足跳过: metrics.tLayer.skippedRounds },
    最优参数: experiment.optimalParam ?? '—',
    参数平原: experiment.plateau ?? '—',
    是否存在单年驱动: experiment.yearlyDriver ?? '—',
    是否存在单股驱动: experiment.stockDriver ?? '—',
    是否存在未来函数: '否（Baseline Allocation：execDate 先到先得 + 同日代码升序，无随机数，无未来信息）',
    结论: experiment.conclusion,
    是否进入下一阶段: experiment.nextStage,
    失败原因: experiment.failReason ?? '—',
  };
}
