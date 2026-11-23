/**
 * P3 可交易载体因子增量检验与纯指数观察画像分离模块
 *
 * 职责边界：
 * 1. 将观察日（sigDate 收盘已知）的全市场 Regime、行业 20 日相对强弱、行业拥挤度分位，关联至冻结机会键与当时可交易 ETF；
 * 2. 在同一冻结机会母集上调用正式撮合 simulateAccount('BASE_ONCE', 'TIER_300K', ...) 对照基线与单因子过滤后的次日及之后扣费净收益；
 * 3. 无可交易载体、缺真实开盘价（严禁用收盘价冒充开盘价）或缺少交易日端点时，标记 LACK_OF_EVIDENCE（缺证据/样本不足）；
 * 4. 纯申万行业指数结果独立输出至 factor_index_profile.csv，仅标为观察画像，严禁升级为“可执行候选”。
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * 可交易 ETF -> 申万一级行业代码映射（SW2021）
 */
export const ETF_TO_SW_SECTOR = Object.freeze({
  '512480': '801080', // 芯片ETF -> 申万电子
  '515050': '801770', // 5G通信ETF -> 申万通信
  '512800': '801780', // 银行ETF -> 申万银行
  '512010': '801150', // 医药ETF -> 申万医药生物
  '512880': '801790', // 证券ETF -> 申万非银金融
  '510300': null,     // 沪深300宽基无对应单一申万行业
});

/**
 * 将观察日（<= sigDate）可知因子关联至冻结机会集，并校验可交易载体与真实开盘价/端点完整性
 * 严禁使用收盘价替代缺失开盘价
 */
export function attachObservationFactorsToOpps(opps, mktTurnoverRows, weeklyRotationRows, stockMap, calendar) {
  const mktByDate = new Map(mktTurnoverRows.map(r => [r.date, r]));
  const calSet = new Set(calendar);

  // 按行业建立按周升序排列的截面列表
  const weeklyBySector = new Map();
  for (const r of weeklyRotationRows) {
    if (!weeklyBySector.has(r.sector_code)) weeklyBySector.set(r.sector_code, []);
    weeklyBySector.get(r.sector_code).push(r);
  }
  for (const list of weeklyBySector.values()) {
    list.sort((a, b) => a.week_end_date.localeCompare(b.week_end_date));
  }

  return opps.map(opp => {
    const sigDate = opp.sigDate || opp.sig_date;
    const entryDate = opp.entryDate || opp.entry_date;
    const code = opp.code;
    const swSector = Object.prototype.hasOwnProperty.call(ETF_TO_SW_SECTOR, code) ? ETF_TO_SW_SECTOR[code] : null;

    // 校验可交易载体、真实开盘价及交易日端点（缺开盘价严禁回退收盘价）
    const stock = stockMap.get(code);
    const entryBar = stock?.bars.find(b => b.date === entryDate);
    const hasRealOpen = !!(entryBar && Number.isFinite(entryBar.open) && entryBar.open > 0);
    const hasValidEndpoints = calSet.has(sigDate) && calSet.has(entryDate) && entryDate > sigDate;
    const hasTradableCarrier = !!(stock && hasRealOpen && hasValidEndpoints);

    // 1. 观察日全市场成交额 Regime（严格取 <= sigDate）
    const mktRow = mktByDate.get(sigDate);
    const marketRegime = mktRow ? mktRow.regime_state : null;

    // 2. 观察日及之前最近一次周截面的行业 RS20 与拥挤度（严格 week_end_date <= sigDate）
    let rank20d = null;
    let crowding250d = null;
    if (swSector && weeklyBySector.has(swSector)) {
      const list = weeklyBySector.get(swSector);
      let latest = null;
      for (const w of list) {
        if (w.week_end_date <= sigDate) latest = w;
        else break;
      }
      if (latest) {
        const rNum = Number(latest.rank_20d_in_31);
        if (Number.isFinite(rNum)) rank20d = rNum;
        if (latest.crowding_250d_pctile !== 'UNKNOWN' && latest.crowding_250d_pctile !== '') {
          const cNum = Number(latest.crowding_250d_pctile);
          if (Number.isFinite(cNum)) crowding250d = cNum;
        }
      }
    }

    return {
      ...opp,
      swSector,
      hasTradableCarrier,
      hasRealOpen,
      hasValidEndpoints,
      obsMarketRegime: marketRegime,
      obsRank20d: rank20d,
      obsCrowding250d: crowding250d,
    };
  });
}

/**
 * 在同一冻结机会母集上通过正式撮合对比基线与单因子方案
 * 返回标准 factor_delta.csv 行，并附带共同样本数与被过滤机会数诊断信息
 */
export function evaluateTradableSingleFactor({
  factorId,
  factorName,
  baselineName,
  enrichedOpps,
  hasFactorValue,
  passFactorPredicate,
  stockMap,
  calendar,
  simulateAccountFn,
  evaluateFactorIncrementFn,
  minSample = 30,
}) {
  // 共同可用样本：必须具备可交易载体、真实开盘价、合法交易日端点，且观察日因子值非空
  const eligibleOpps = enrichedOpps.filter(o =>
    o.hasTradableCarrier && o.hasRealOpen && o.hasValidEndpoints && hasFactorValue(o)
  );

  // 缺可交易载体或可用样本不足时，严格标 LACK_OF_EVIDENCE
  if (eligibleOpps.length < minSample) {
    return {
      row: evaluateFactorIncrementFn({
        factorId,
        factorName,
        baselineName,
        treatmentReturns: [],
        controlReturns: [],
        minSample,
      }),
      commonOpportunities: eligibleOpps.length,
      filteredOutOpportunities: 0,
    };
  }

  // 在同一冻结机会母集上分别构建基线与单因子过滤机会流（不污染原对象）
  const baselineOpps = eligibleOpps.map(o => ({ ...o }));
  let filteredOutOpportunities = 0;
  const treatmentOpps = eligibleOpps.map(o => {
    if (!o.rejectReason && !passFactorPredicate(o)) {
      filteredOutOpportunities++;
      return { ...o, rejectReason: `FACTOR_FILTERED_${factorId}` };
    }
    return { ...o };
  });

  const resBase = simulateAccountFn('BASE_ONCE', 'TIER_300K', baselineOpps, stockMap, calendar);
  const resTreat = simulateAccountFn('BASE_ONCE', 'TIER_300K', treatmentOpps, stockMap, calendar);

  const treatRets = resTreat.closedOrders.map(o => Number((o.netReturn * 100).toFixed(2)));
  const baseRets = resBase.closedOrders.map(o => Number((o.netReturn * 100).toFixed(2)));

  const row = evaluateFactorIncrementFn({
    factorId,
    factorName,
    baselineName,
    treatmentReturns: treatRets,
    controlReturns: baseRets,
    minSample,
  });

  return {
    row,
    commonOpportunities: eligibleOpps.length,
    filteredOutOpportunities,
    treatmentClosedOrders: treatRets.length,
    baselineClosedOrders: baseRets.length,
  };
}

/**
 * 独立输出纯申万行业指数观察画像（factor_index_profile.csv）
 * 明确标注为纯观察画像，禁止作为“可执行候选”依据；缺失真实 openindex 时跳过不回退 closeindex
 */
export function writeIndexObservationProfile(targetDir, weeklyRows, sectorsDir, evaluateFactorIncrementFn) {
  const sectorDailyBarsMap = new Map();
  if (fs.existsSync(sectorsDir)) {
    for (const f of fs.readdirSync(sectorsDir).filter(x => x.endsWith('.json'))) {
      const code = f.replace(/^SW|\.json$/g, '');
      const bars = JSON.parse(fs.readFileSync(path.join(sectorsDir, f), 'utf8'))
        .sort((a, b) => a.bargaindate.localeCompare(b.bargaindate));
      const idxMap = new Map();
      bars.forEach((b, idx) => idxMap.set(b.bargaindate, idx));
      sectorDailyBarsMap.set(code, { bars, idxMap });
    }
  }

  const bySector = new Map();
  for (const r of weeklyRows) {
    if (!bySector.has(r.sector_code)) bySector.set(r.sector_code, []);
    bySector.get(r.sector_code).push(r);
  }

  const pairedWeekly = [];
  for (const [sec, list] of bySector.entries()) {
    list.sort((a, b) => a.week_end_date.localeCompare(b.week_end_date));
    const dailyObj = sectorDailyBarsMap.get(sec);
    if (!dailyObj) continue;
    for (let i = 0; i < list.length - 1; i++) {
      const cur = list[i];
      const nxt = list[i + 1];
      const obsIdx = dailyObj.idxMap.get(cur.week_end_date);
      const nxtIdx = dailyObj.idxMap.get(nxt.week_end_date);
      if (obsIdx == null || nxtIdx == null || obsIdx + 1 > nxtIdx) continue;
      const entryBar = dailyObj.bars[obsIdx + 1];
      const exitBar = dailyObj.bars[nxtIdx];
      // 严禁用 closeindex 冒充缺失的 openindex
      const rawOpen = Number(entryBar.openindex);
      const rawClose = Number(exitBar.closeindex);
      if (!Number.isFinite(rawOpen) || rawOpen <= 0 || !Number.isFinite(rawClose) || rawClose <= 0) continue;
      const fwdIndexRet = Number((((rawClose / rawOpen) - 1) * 100).toFixed(2));
      pairedWeekly.push({ ...cur, fwdIndexRet });
    }
  }

  const specs = [
    {
      factorId: 'INDEX_PROFILE_REGIME',
      factorName: '全市场成交额状态（纯行业指数观察）',
      treat: pairedWeekly.filter(r => r.market_regime === 'EXPANSION').map(r => r.fwdIndexRet),
      ctrl: pairedWeekly.filter(r => r.market_regime !== 'EXPANSION').map(r => r.fwdIndexRet),
    },
    {
      factorId: 'INDEX_PROFILE_CROWDING',
      factorName: '行业成交占比拥挤度（纯行业指数观察）',
      treat: pairedWeekly.filter(r => r.crowding_250d_pctile !== 'UNKNOWN' && Number(r.crowding_250d_pctile) <= 0.8).map(r => r.fwdIndexRet),
      ctrl: pairedWeekly.filter(r => r.crowding_250d_pctile !== 'UNKNOWN' && Number(r.crowding_250d_pctile) > 0.8).map(r => r.fwdIndexRet),
    },
    {
      factorId: 'INDEX_PROFILE_RS20',
      factorName: '行业20日相对强弱排名（纯行业指数观察）',
      treat: pairedWeekly.filter(r => Number(r.rank_20d_in_31) <= 8).map(r => r.fwdIndexRet),
      ctrl: pairedWeekly.filter(r => Number(r.rank_20d_in_31) > 8).map(r => r.fwdIndexRet),
    },
  ];

  const headers = [
    'profile_id', 'factor_name', 'sample_N', 'win_rate_delta_pp',
    'mean_index_return_delta_pct', 'profit_factor_delta', 'max_drawdown_delta_pp',
    'observation_only_note'
  ];
  const rows = specs.map(sp => {
    const ev = evaluateFactorIncrementFn({
      factorId: sp.factorId,
      factorName: sp.factorName,
      baselineName: 'SW_INDEX_ONLY',
      treatmentReturns: sp.treat,
      controlReturns: sp.ctrl,
      minSample: 30,
    });
    return [
      ev[0], ev[1], ev[3], ev[4], ev[5], ev[6], ev[7],
      '纯行业指数观察画像（非可交易标的撮合，严禁作为可执行候选）'
    ];
  });

  const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
  fs.writeFileSync(path.join(targetDir, 'factor_index_profile.csv'), csv, 'utf8');
  return rows;
}
