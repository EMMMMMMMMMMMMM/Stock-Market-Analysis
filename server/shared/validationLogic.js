/**
 * 次日复盘量化验证纯逻辑（与 app/src/core/validation.ts 同源）
 * 此文件为服务端权威源，前端 validation.ts 的判据须与此保持严格一致
 * 修改判据时必须同步两端 + 同步更新单测
 */

/**
 * 核心量化验证裁定函数（§21.2 冻结判据）
 * @param {object} prev - 前日板块状态
 * @param {object} next - 次日收盘实际数据
 * @returns {{ outcome: string, reasons: string[], rankPct: number, changePct: number }}
 */
function evaluateValidationOutcome(prev, next) {
  const reasons = [];
  const prevLc = prev.lifecycle || prev.prevLifecycle || 'spreading';
  const prevScore = prev.score ?? prev.prevScore ?? 70;
  const isPrevMainline = prev.isMainline || prev.isMainlineCandidate || (prev.rank != null && prev.rank <= 5);
  const isPrevWeak = prevLc === 'diverging' || prevLc === 'retreating';
  const isPrevActive =
    prevLc === 'starting' ||
    prevLc === 'spreading' ||
    prevLc === 'accelerating' ||
    prevLc === 'surging' ||
    isPrevMainline;

  const changePct = next.changePct ?? 0;
  const rankPct = next.rankPct ?? 0.5;
  const upCount = next.upCount ?? 0;
  const downCount = next.downCount ?? 0;
  const totalMembers = upCount + downCount;
  const upRatio = totalMembers > 0 ? upCount / totalMembers : 0.5;

  // 核心股表现检查
  const coreList = next.coreStocks ?? [];
  const anyCoreRed = coreList.some((s) => s.changePct > 0);
  const anyCoreLimitDown = coreList.some((s) => s.isLimitDown || s.changePct <= -9.5);
  const anyCoreDeepDrop = coreList.some((s) => s.changePct <= -5.0);
  const anyCoreLimitUpOrAnti = coreList.some((s) => s.isLimitUp || s.changePct >= 7.0);

  // 领涨股冲高回落检查（设定 highPct >= 4.0% 过滤噪点）
  const leaderPullback = coreList.some((s) => {
    if (s.highPct && s.highPct >= 4.0 && s.changePct < s.highPct * 0.5) return true;
    return false;
  });

  // 1. 退潮判据（§21.2: 前日活跃状态，次日跌幅后30%且跌停≥1，或核心≤-5%）
  const retreatByRank = rankPct >= 0.70 && (next.limitDownCount ?? 0) >= 1;
  const retreatByCore = anyCoreDeepDrop && changePct < 0;
  if (isPrevActive && (retreatByRank || retreatByCore)) {
    if (retreatByRank) reasons.push(`次日跌幅分位数 (${(rankPct * 100).toFixed(0)}%) 位列后30%且出现跌停`);
    if (retreatByCore) reasons.push('板块核心股跌幅超 -5.0%，承接力显著断裂');
    return { outcome: 'retreat', rankPct, changePct, reasons };
  }

  // 2. 弱转强修复（§21.2: 前日分化/退潮，次日涨幅前20%或核心反包）
  if (isPrevWeak) {
    const repairByRank = rankPct <= 0.20 && changePct > 0;
    const repairByCore = anyCoreLimitUpOrAnti;
    if (repairByRank || repairByCore) {
      if (repairByRank) reasons.push(`前日分歧后次日涨幅分位数 (${(rankPct * 100).toFixed(0)}%) 进入前20%`);
      if (repairByCore) reasons.push('核心股强力反包或触及涨停，弱转强信号成立');
      return { outcome: 'repair', rankPct, changePct, reasons };
    }
  }

  // 3. 板块分化（§21.2: 上涨家数<40%，或炸板率≥30%，或领涨冲高回落）
  const brokenRate = next.brokenBoardRate ?? 0;
  const divByRatio = upRatio < 0.40;
  const divByBroken = brokenRate >= 0.30;
  if (isPrevActive && (divByRatio || divByBroken || leaderPullback)) {
    if (divByRatio) reasons.push(`次日上涨家数占比仅 ${(upRatio * 100).toFixed(0)}% (<40%)，内部扩散停滞`);
    if (divByBroken) reasons.push(`次日炸板率达到 ${(brokenRate * 100).toFixed(0)}% (≥30%)，短线兑现压力沉重`);
    if (leaderPullback) reasons.push('核心领涨股出现明显冲高回落，收盘涨幅不及高点一半');
    return { outcome: 'divergence', rankPct, changePct, reasons };
  }

  // 4. 主线延续（§21.2: 涨幅>0且前30%，核心收红未跌停）
  const contByRank = changePct > 0 && rankPct <= 0.30;
  const contByCore = (coreList.length === 0 || anyCoreRed) && !anyCoreLimitDown;
  if (isPrevMainline && contByRank && contByCore) {
    reasons.push(`次日涨幅 +${changePct.toFixed(2)}% (排名前 ${(rankPct * 100).toFixed(0)}%) 且核心股维持红盘承接`);
    return { outcome: 'continuation', rankPct, changePct, reasons };
  }

  // 5. 兜底判定
  if (anyCoreLimitDown || anyCoreDeepDrop) {
    reasons.push('核心成分股出现跌停或重挫 (≤-5%)，前排承接严重受损，归为承压分化');
    return { outcome: 'divergence', rankPct, changePct, reasons };
  }

  if (changePct >= 0) {
    reasons.push(`次日小幅收红 (+${changePct.toFixed(2)}%)，但强度未达强延续标准，归为良性震荡`);
    return { outcome: 'continuation', rankPct, changePct, reasons };
  } else {
    reasons.push(`次日走弱收绿 (${changePct.toFixed(2)}%)，前排开始承压分化`);
    return { outcome: 'divergence', rankPct, changePct, reasons };
  }
}

module.exports = { evaluateValidationOutcome };
