/**
 * V4.2 组合层引擎
 * 模式 A（对齐模式）：无资金池，逐笔净值聚合 — 数学结构与逐笔口径完全一致
 * 模式 B（组合模式）：资金池 + 并发容量 + Baseline Allocation + 被拒记录 — P1~P6 实验运行时
 *
 * 模式 A 等价性论证：同股不重叠按单股时间线独立判断，与逐股循环数学等价——
 *   事件按执行日全局排序后，同一股票的事件仍按 sig.i 升序处理（execDate 随 sig.i 递增），
 *   per-stock lastExitI 状态转移与逐股循环完全一致，跨股排序不影响单股状态机。
 *
 * 模式 B 资金语义（设计方案 §3.4 评审要点定案）：
 *   D1 满仓并发基准 K：每笔目标资金 = equity × SIZING[tier] / K（equity 取前一交易日 NAV）
 *   D2 T 层资金：w=1 对齐锚口径（T 单位 = 满额主仓资金，与该笔分级无关——对齐 combo 记账），
 *      T 买入占现金、卖出归还；现金不足时跳过该轮 T（不加杠杆）
 *   D3 现金不足：拒绝并记录机会成本（P4 才研究缩减系数）
 *
 * P2 行业暴露门控（批次 2，需求 §7~§8）：纯入场约束，不做持中强减——
 *   行业暴露 = 前一交易日收盘该行业持仓市值（主仓 + T 持仓，与指标口径一致）/ 前一交易日 NAV；
 *   新 B 信号若使（行业市值 + 当日已批准同行业资金 + 本笔目标资金）/ 前日 NAV 超上限 → 拒绝记「行业」。
 *   行业单位 = 东财 f127 规范化（industryMap.mjs 正式版）；拒绝顺序：同股 → 容量 → 行业 → 资金。
 *
 * P3 竞争排序（批次 3，需求 §9~§12）：同日多信号时的处理顺序（唯一改变变量，execDate 先到先得不变）——
 *   A 代码升序（Baseline Allocation，默认，与 P1/P2 完全一致）
 *   B ATR 等级优先（A→B→C，低波动高定仓级别先得资金）
 *   C = B + 信号新鲜度（execDate−信号周首日天数升序；正常信号同周同 gap，仅停牌股拉大）
 *   D = C + 组合暴露（前日行业市值/前日 NAV 升序，低暴露行业优先）
 *   末位一律代码升序保证全序可复现；排序键全部为执行时已知信息（tier/日历差/前日快照），
 *   无随机数、不依赖历史收益、不依赖未来信息（forecast 仅用于被拒归因，不参与排序）。
 *
 * P4 组合级资金分配（批次 4，需求 §13~§14）：基础仓位 A/B/C=1.0/0.7/0.4 不变，
 *   组合层只乘离散系数 1.00/0.75/0.50/0（保留/缩减/禁止新增，第一阶段禁止放大、禁止细粒度）——
 *   cashCoef（D3 现金缩减）：现金不足时按系数缩减成交（null=拒绝记「资金」，默认）；
 *   industryLadder（行业暴露阶梯）：前日行业暴露（含当日已批实际资金）/ 前日 NAV
 *     ≥ soft → ×0.75、≥ mid → ×0.50、≥ hard → 0（拒绝记「行业」，与 P2 口径一致）；
 *   positionsCoef（并发软压）：并发持仓 ≥ from 时新信号 × coef。
 *   设计决策：T 单位随本笔最终系数同缩（finalCoef = target/capital）——主仓缩减而 T 满额
 *   = 变相放大该笔 T 敞口，违反第一阶段「只研究风险压缩」原则；P4-0（全默认）系数恒 1，
 *   T 单位口径与批次 0~3 逐位一致（锚点保证）。
 *
 * P5 持仓健康度 → T 权限（批次 5，需求 §15~§17）：主仓与入场端全部不变，只改 T 层——
 *   healthGate {dd, coef}：T 买入触发日健康度 dd20（1 − 触发日收盘 / 近 20 根日K 最高价高点，
 *   3M 持仓健康度口径）> dd 时，该轮 T 单位 × coef（0=跳过该轮，0.5=减半）；
 *   判定在 tBuy 决策点（触发日收盘已知、次日开盘执行，无未来函数）；阈值先验固定
 *   7.5%/10% 忠实复用 3M 早退变体 B7/B10，不做穷举拟合；T 卖出按实际买入单位结算（tHeld.unit）；
 *   P5-0（healthGate=null）T 调度路径与 P4-0 逐位一致（锚点保证）。
 *
 * 最终生产口径总账补充（2026-09-09）：config.signalFilter 为诊断专用的可选入场过滤钩子，
 * 用于在不改动既有 P1~P6 默认路径的前提下叠加已验证生产过滤（如沪深300 MA40）。
 * 默认 null，既有批次复跑逐位不变；过滤函数只接收执行时已知的 sig/stock，不允许看未来收益。
 */
import { applyCooldown, BASE } from './signals.mjs';
import { buildWeekMaps } from '../weekKey.mjs';
import { simulateWeekly, tOverlay, tOverlayDetail } from './simulate.mjs';
import { industryOf } from './industryMap.mjs';

export function runModeA(stocks, tiers) {
  // 阶段 2: 事件化 — 收集全部 fired B 信号，按执行日（信号周次日）全局排序
  const events = [];
  const stockState = new Map();

  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const execBar = s.bars[sig.i + 1];
      events.push({
        code: s.code, name: s.name, sig,
        execDate: execBar.date, execIdx: sig.i + 1, entryRaw: execBar.open, stock: s,
      });
    }
    stockState.set(s.code, { lastExitI: -Infinity });
  }

  // 按执行日排序，同日按代码升序（显式、可复现、不用未来信息）
  events.sort((a, b) => {
    if (a.execDate !== b.execDate) return a.execDate < b.execDate ? -1 : 1;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });

  // 阶段 3: 日历推进 — 逐事件处理（模式 A 无资金池，仅同股不重叠）
  const trades = [];
  let skippedOverlap = 0, skippedHolding = 0;

  for (const ev of events) {
    const st = stockState.get(ev.code);
    if (ev.sig.i <= st.lastExitI) { skippedOverlap++; continue; }

    const tr = simulateWeekly(ev.stock.bars, ev.sig, ev.execIdx, ev.entryRaw, 2.5, 20);
    if (tr.status !== '成交') { skippedHolding++; continue; }

    st.lastExitI = tr.exitIdx;

    const t = {
      netReturn: tr.netReturn, touched1R: tr.touched1R,
      date: ev.sig.date, code: ev.code, name: ev.name,
      sig: ev.sig, s: ev.stock, tr, atrRatio: ev.sig.atrRatio,
    };
    t.tReturns = tOverlay(t);
    trades.push(t);
  }

  // 按信号日排序（与逐笔口径对齐）
  trades.sort((a, b) => (a.date < b.date ? -1 : 1));

  return { trades, stats: { events: events.length, skippedOverlap, skippedHolding } };
}

/* ==================== 模式 B：组合模式（资金池 + 容量 + 竞争） ==================== */

const SIZING_B = { A: 1.0, B: 0.7, C: 0.4 };
const T_ON_B = { A: true, B: true, C: false };
const TIER_ORDER = { A: 0, B: 1, C: 2 };

function tierOf(atrRatio) {
  return atrRatio == null ? 'B' : (atrRatio <= 0.053 ? 'A' : atrRatio > 0.069 ? 'C' : 'B');
}

/* P3 同日事件排序:基准 A 不进此函数(保持 Baseline 原序);B/C/D 依次叠加排序键,末位代码升序 */
function sortDayEvents(evs, mode, prevIndustryVal, prevNav) {
  const indExp = new Map();
  if (mode === 'D') {
    for (const ev of evs) {
      const ind = industryOf(ev.code);
      indExp.set(ev.code, (prevIndustryVal.get(ind) ?? 0) / prevNav);
    }
  }
  evs.sort((a, b) => {
    const ta = TIER_ORDER[a.tier], tb = TIER_ORDER[b.tier];
    if (ta !== tb) return ta - tb;                                       // ① ATR 等级 A→B→C
    if (mode !== 'B' && a.gapDays !== b.gapDays) return a.gapDays - b.gapDays; // ② 信号新鲜度
    if (mode === 'D') {
      const ea = indExp.get(a.code), eb = indExp.get(b.code);
      if (ea !== eb) return ea - eb;                                     // ③ 组合暴露(前日口径)
    }
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;              // 末位代码升序(全序可复现)
  });
}

/**
 * 模式 B 主循环
 * 阶段 1 预演：全部 fired B 信号逐笔预演退出与 T 现金流（纯价格驱动，与资金无关）
 * 阶段 2 事件化：execDate 全局排序，同日按代码升序（Baseline Allocation，不用未来信息）
 * 阶段 3 日历推进：全局交易日并集上逐日调度 T 现金流 / 退出结算 / 新信号 / NAV
 * 注：退出判定为周 K 收盘回看语义（simulateWeekly 同款）——退出周内持仓按市价估值，
 *     退出结算记在退出周 bar 最后交易日收盘后。
 */
export function runModeB(stocks, tiers, config = {}) {
  const K = config.K ?? 10;
  const maxPositions = config.maxPositions ?? Infinity;
  const initialCash = config.initialCash ?? 1_000_000;
  const tWeight = config.tWeight ?? 1.0;
  const industryCap = config.industryCap ?? Infinity;
  const sortMode = config.sortMode ?? 'A';
  const cashCoef = config.cashCoef ?? null;             // P4-D3:现金不足缩减系数(null=拒绝,0.75/0.5=按系数成交)
  const industryLadder = config.industryLadder ?? null; // P4:行业暴露阶梯 {soft,mid,hard} → 0.75/0.50/0
  const positionsCoef = config.positionsCoef ?? null;   // P4:并发软压 {from,coef}
  const healthGate = config.healthGate ?? null;         // P5:健康度门控 {dd,coef} 触发日 dd20>dd → T 单位×coef(0=跳过该轮)
  const signalFilter = config.signalFilter ?? null;     // 诊断专用:生产入场过滤(如 MA40),默认关闭不影响 P1~P6

  // 预计算：每根日 K 所属周 bar 索引 + 每周最后交易日索引（ISO 自然周，与 toWeekly 同一判定）
  for (const s of stocks) {
    const { weekOf, weekEnd } = buildWeekMaps(s.daily);
    s.weekOf = weekOf;
    s.weekEnd = weekEnd;
  }

  // 阶段 1+2：信号预演 + 事件化
  const events = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
      if (signalFilter && !signalFilter(sig, s)) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const execBar = s.bars[sig.i + 1];
      const tier = tierOf(sig.atrRatio);
      const gapDays = (new Date(execBar.date + 'T00:00:00') - new Date(sig.date + 'T00:00:00')) / 86400000;
      const ev = {
        code: s.code, name: s.name, sig, stock: s, tier, gapDays,
        execDate: execBar.date, entryRaw: execBar.open,
        forecast: simulateWeekly(s.bars, sig, sig.i + 1, execBar.open, 2.5, 20),
      };
      if (ev.forecast.status === '成交') {
        ev.tDetail = T_ON_B[tier] ? tOverlayDetail({ s, sig, tr: ev.forecast }) : { rounds: [], events: [] };
        ev.exitSettleDate = s.daily[s.weekEnd[ev.forecast.exitIdx]].date;
      } else {
        ev.tDetail = { rounds: [], events: [] }; // 持仓中不模拟 T（无退出边界，披露于报告）
      }
      events.push(ev);
    }
  }
  events.sort((a, b) => {
    if (a.execDate !== b.execDate) return a.execDate < b.execDate ? -1 : 1;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });

  const eventsByDate = new Map();
  for (const ev of events) {
    if (!eventsByDate.has(ev.execDate)) eventsByDate.set(ev.execDate, []);
    eventsByDate.get(ev.execDate).push(ev);
  }

  const calendarSet = new Set();
  for (const s of stocks) for (const b of s.daily) calendarSet.add(b.date);
  const calendar = [...calendarSet].sort();

  // 阶段 3：日历推进
  let cash = initialCash;
  const positions = [], closed = [], rejected = [], navSeries = [];
  const heldCodes = new Set();
  let prevNav = initialCash;
  let prevIndustryVal = new Map(); // 前一交易日收盘行业市值快照（P2 门控基数，④ 处每日重算）
  let sortReorderedDays = 0;       // P3:同日事件序相对代码升序发生重排的天数(作用面上限)
  const BUY_FACTOR = (1 + BASE.slippage) * (1 + BASE.buyCost);
  const SELL_FACTOR = (1 - BASE.slippage) * (1 - BASE.sellCost);
  let turnover = 0, costAmount = 0, slipAmount = 0;
  let coefFills = 0, cashReducedFills = 0; // P4:状态系数<1 的成交笔数 / 现金缩减成交笔数
  let tHealthSkipped = 0, tHealthReduced = 0; // P5:健康度门控跳过的 T 轮数 / 降权的 T 轮数
  // 记账辅助：按名义成交额拆分滑点与税费（近似解耦，口径披露于报告）
  const bookBuy = (amount) => { const n = amount / BUY_FACTOR; turnover += n; costAmount += n * BASE.buyCost; slipAmount += n * BASE.slippage; };
  const bookSell = (amount) => { const n = amount / SELL_FACTOR; turnover += n; costAmount += n * BASE.sellCost; slipAmount += n * BASE.slippage; };

  for (const d of calendar) {
    // 当日价格：更新活跃持仓的最近收盘（停牌沿用旧值）
    for (const pos of positions) {
      const s = pos.stock;
      const di = s.dateIdx.get(d);
      if (di != null) pos.lastClose = s.daily[di].close;
    }

    // ① 开盘：T 现金流调度（价格用预演事件自带值）；P5 健康度门控在 tBuy 决策点生效
    for (const pos of positions) {
      const evs = pos.tDetail.events;
      while (pos.tEvPtr < evs.length && evs[pos.tEvPtr].date <= d) {
        const ev = evs[pos.tEvPtr];
        if (ev.type === 'tBuy') {
          let unit = pos.tUnit;
          if (healthGate && ev.dd20 > healthGate.dd) {
            if (healthGate.coef === 0) {
              // 健康度下降 → 禁止该轮 T（跳过买入与对应卖出结算）
              pos.tSkipped++; pos.tEvPtr++; tHealthSkipped++;
              if (pos.tEvPtr < evs.length && evs[pos.tEvPtr].type === 'tSell') pos.tEvPtr++;
              continue;
            }
            unit = pos.tUnit * healthGate.coef; tHealthReduced++;
          }
          if (cash >= unit) {
            cash -= unit;
            bookBuy(unit);
            pos.tHeld = { buyNet: ev.price * BUY_FACTOR, unit };
            pos.tExecRounds++;
            pos.tEvPtr++;
          } else {
            pos.tSkipped++;
            pos.tEvPtr++;
            // 跳过本轮对应的 tSell（未买入则不结算）
            if (pos.tEvPtr < evs.length && evs[pos.tEvPtr].type === 'tSell') pos.tEvPtr++;
          }
        } else {
          if (pos.tHeld) {
            const sellNet = ev.price * SELL_FACTOR;
            const sellVal = pos.tHeld.unit * sellNet / pos.tHeld.buyNet;
            cash += sellVal;
            bookSell(sellVal);
            pos.tPnl += sellVal - pos.tHeld.unit;
            pos.tHeld = null;
          }
          pos.tEvPtr++;
        }
      }
    }

    // ② 开盘：新 B 信号执行（同股 → 容量 → 行业 → 资金）；P3 非 A 模式先按排序键重排同日事件
    const evs = eventsByDate.get(d);
    if (evs) {
      if (sortMode !== 'A' && evs.length >= 2) {
        const before = evs.map((e) => e.code).join(',');
        sortDayEvents(evs, sortMode, prevIndustryVal, prevNav);
        if (before !== evs.map((e) => e.code).join(',')) sortReorderedDays++;
      }
      const addedInd = new Map(); // 当日已成交同行业目标资金累计（同日多信号叠加判定用）
      for (const ev of evs) {
        if (heldCodes.has(ev.code)) { rejected.push({ ...rejectInfo(ev), reason: '同股重叠' }); continue; }
        if (positions.length >= maxPositions) { rejected.push({ ...rejectInfo(ev), reason: '容量' }); continue; }
        const capital = prevNav * SIZING_B[ev.tier] / K;
        // P4 组合系数:行业暴露阶梯(前日行业市值+当日已批实际资金)与并发软压,多机制取更严者
        let coef = 1.0;
        if (industryLadder) {
          const ind = industryOf(ev.code);
          const exp = ((prevIndustryVal.get(ind) ?? 0) + (addedInd.get(ind) ?? 0)) / prevNav;
          if (exp >= industryLadder.hard) coef = 0;
          else if (exp >= industryLadder.mid) coef = 0.5;
          else if (exp >= industryLadder.soft) coef = 0.75;
        }
        if (positionsCoef && positions.length >= positionsCoef.from) coef = Math.min(coef, positionsCoef.coef);
        if (coef === 0) { rejected.push({ ...rejectInfo(ev), reason: '行业' }); continue; }
        let target = capital * coef;
        let cashReduced = false;
        if (industryCap < Infinity) {
          const ind = industryOf(ev.code);
          const base = (prevIndustryVal.get(ind) ?? 0) + (addedInd.get(ind) ?? 0);
          if ((base + target) / prevNav > industryCap + 1e-9) {
            rejected.push({ ...rejectInfo(ev), reason: '行业' });
            continue;
          }
        }
        if (cash < target) {
          if (cashCoef == null) { rejected.push({ ...rejectInfo(ev), reason: '资金' }); continue; }
          const reduced = capital * cashCoef;
          if (cash >= reduced) { target = reduced; cashReduced = true; }
          else { rejected.push({ ...rejectInfo(ev), reason: '资金' }); continue; }
        }
        const finalCoef = target / capital;
        if (finalCoef < 1 - 1e-9) coefFills++;
        if (cashReduced) cashReducedFills++;
        if (industryCap < Infinity || industryLadder) {
          const ind = industryOf(ev.code);
          addedInd.set(ind, (addedInd.get(ind) ?? 0) + target);
        }
        const entryPriceNet = ev.entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
        cash -= target;
        bookBuy(target);
        const diToday = ev.stock.dateIdx.get(d);
        positions.push({
          code: ev.code, name: ev.name, stock: ev.stock, sig: ev.sig, tier: ev.tier,
          execDate: ev.execDate, sigDate: ev.sig.date, capital: target, entryPriceNet,
          netReturn: ev.forecast.status === '成交' ? ev.forecast.netReturn : null,
          mfeR: ev.forecast.mfeR ?? null, maeR: ev.forecast.maeR ?? null,
          weeksTo1R: ev.forecast.weeksTo1R ?? null,
          holdingWeeks: ev.forecast.status === '成交' ? ev.forecast.exitIdx - ev.sig.i : null,
          exitSettleDate: ev.exitSettleDate ?? null,
          exitReason: ev.forecast.status === '成交' ? ev.forecast.reason : '数据末端持仓中',
          touched1R: ev.forecast.touched1R ?? null,
          tDetail: ev.tDetail, tEvPtr: 0, tExecRounds: 0, tSkipped: 0, tPnl: 0, tHeld: null,
          tRoundsSum: ev.tDetail.rounds.reduce((a, b) => a + b, 0),
          tUnit: T_ON_B[ev.tier] ? prevNav * tWeight / K * finalCoef : 0,
          coef: finalCoef,
          lastClose: diToday != null ? ev.stock.daily[diToday].close : ev.entryRaw,
        });
        heldCodes.add(ev.code);
      }
    }

    // ③ 收盘：退出结算（退出周 bar 最后交易日）
    for (let i = positions.length - 1; i >= 0; i--) {
      const pos = positions[i];
      if (pos.exitSettleDate === d) {
        const exitVal = pos.capital * (1 + pos.netReturn);
        cash += exitVal;
        bookSell(exitVal);
        closed.push({
          code: pos.code, name: pos.name, tier: pos.tier,
          sigDate: pos.sigDate, execDate: pos.execDate, exitDate: d,
          netReturn: pos.netReturn, exitReason: pos.exitReason, touched1R: pos.touched1R,
          mfeR: pos.mfeR, maeR: pos.maeR, weeksTo1R: pos.weeksTo1R,
          holdingWeeks: pos.holdingWeeks,
          capital: pos.capital, mainPnl: exitVal - pos.capital,
          comboReturn: pos.netReturn * SIZING_B[pos.tier] + pos.tRoundsSum,
          coef: pos.coef,
          tPnl: pos.tPnl, tRounds: pos.tExecRounds, tPlannedRounds: pos.tDetail.rounds.length,
          tSkipped: pos.tSkipped,
          pnl: exitVal - pos.capital + pos.tPnl,
        });
        positions.splice(i, 1);
        heldCodes.delete(pos.code);
      }
    }

    // ④ NAV：cash + 持仓市值（主仓 + T 持仓按市价）；记录持仓明细供行业暴露/集中度计算
    let invested = 0;
    const holdings = [];
    for (const pos of positions) {
      const mainVal = pos.capital * pos.lastClose / pos.entryPriceNet;
      const tVal = pos.tHeld ? pos.tHeld.unit * pos.lastClose / pos.tHeld.buyNet : 0;
      invested += mainVal + tVal;
      holdings.push({ code: pos.code, value: mainVal + tVal });
    }
    const nav = cash + invested;
    navSeries.push({ date: d, nav, cash, invested, positions: positions.length, holdings });
    prevNav = nav;
    // 行业市值快照：次日 P2 门控基数（含 T 持仓，与指标口径一致）
    prevIndustryVal = new Map();
    for (const h of holdings) {
      const ind = industryOf(h.code);
      prevIndustryVal.set(ind, (prevIndustryVal.get(ind) ?? 0) + h.value);
    }
  }

  // 期末浮动持仓（数据末端未平仓）
  const floating = positions.map((pos) => ({
    code: pos.code, name: pos.name, tier: pos.tier,
    sigDate: pos.sigDate, execDate: pos.execDate,
    capital: pos.capital, marketValue: pos.capital * pos.lastClose / pos.entryPriceNet,
    coef: pos.coef,
    tPnl: pos.tPnl, tRounds: pos.tExecRounds, tPlannedRounds: pos.tDetail.rounds.length,
    tSkipped: pos.tSkipped, tUnit: pos.tUnit,
    tMarketValue: pos.tHeld ? pos.tUnit * pos.lastClose / pos.tHeld.buyNet : 0,
    exitReason: pos.exitReason,
  }));

  const signalStats = {
    events: events.length,
    filled: closed.length + floating.length,
    skippedHolding: events.filter((e) => e.forecast.status !== '成交').length,
    rejectedOverlap: rejected.filter((r) => r.reason === '同股重叠').length,
    rejectedCapacity: rejected.filter((r) => r.reason === '容量').length,
    rejectedIndustry: rejected.filter((r) => r.reason === '行业').length,
    rejectedCash: rejected.filter((r) => r.reason === '资金').length,
    coefFills,       // P4:组合系数<1 的成交笔数（行业阶梯/并发软压）
    cashReducedFills, // P4:现金缩减成交笔数（D3）
    tHealthSkipped,  // P5:健康度门控跳过的 T 轮数（coef=0）
    tHealthReduced,  // P5:健康度门控降权的 T 轮数（coef=0.5）
  };

  return {
    config: { K, maxPositions, initialCash, tWeight, industryCap, sortMode, cashCoef, industryLadder, positionsCoef, healthGate },
    navSeries, closed, floating, rejected, signalStats,
    sortStats: { mode: sortMode, reorderedDays: sortReorderedDays },
    turnover, costAmount, slipAmount,
  };
}

function rejectInfo(ev) {
  return {
    code: ev.code, name: ev.name, tier: ev.tier, execDate: ev.execDate, sigDate: ev.sig.date,
    status: ev.forecast.status,
    forecastCombo: ev.forecast.status === '成交'
      ? ev.forecast.netReturn * SIZING_B[ev.tier] + (T_ON_B[ev.tier] ? ev.tDetail.rounds.reduce((a, b) => a + b, 0) : 0)
      : null,
  };
}
