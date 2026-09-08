/**
 * V4.2 批次 6 · P6 相关性集中度 第一阶段:观察/统计/归因(需求 §18~§19)
 * 形态:纯观察——引擎零改动,复跑 P5-0 基座(N=8+cap∞+sortA+P4/P5 全默认),只读输出;
 *   不做任何门控/减仓/规则改动;静态全期相关系数仅作对照,不作结论(§18)。
 * 四个核心科学问题(设计方案 §3.3):
 *   Q1 预测力:ρ̄_w(t) 五分位分组 → 前向 20/60 日账户 vol/回撤/收益(60/120/250 三窗口互证)
 *   Q2 持续性:ρ̄_w 自相关(20/60 日 lag)+ 高相关状态留存率(60 日 <50% 则无操作价值)
 *   Q3 增量信息:并发分层(≤4/5~6/7~8)× ρ̄_w 高低,同层内前向风险差(P1 已用并发数)
 *   Q4 回撤归因:Top5 回撤事件——事件前相关性水平/同向下跌日占比/共同因子 vs 单票贡献分解
 * 交易层对照(P4/P5 教训必查):高相关期入场笔 vs 低相关期入场笔的 combo 表现。
 * 口径:ρᵢⱼ = 截至t-1 的 W 日滚动日收益 Pearson(两股共同交易日,W∈{60,120,250},主窗 120,
 *   不足 30 个共同样本的对剔除当日统计并计数);权重 = 持仓市值占比(主仓+T 并入同股);
 *   N_eff = 1/(Σwᵢ² + 2Σᵢ<ⱼ wᵢwⱼρᵢⱼ),缺对用当日 ρ̄ 填充;分位边界基于全期分布(描述性,披露)。
 * 锚点:复跑结果与 p5_health_t_gate.json P5-0 格逐位一致,不一致终止。
 * 输出:控制台摘要 + backtest/output_portfolio/p6_correlation.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, stat } from './signals.mjs';
import { runModeB } from './engine.mjs';
import { computeMetrics } from './metrics.mjs';

const BASE_CFG = { K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 1.0, industryCap: Infinity, sortMode: 'A' };
const WINDOWS = [60, 120, 250];
const MAIN_W = 120;
const FWD = [20, 60];
const MIN_PAIR_N = 30; // 相关系数最低共同样本数,不足剔除该对

const pct = (v, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const std = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); };
const fmtStat = (st) => (st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔');

/* ==================== Pearson(窗口收益对) ==================== */
function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : null;
}

/* ==================== 主流程:引擎复跑 + 锚点 ==================== */
console.log('===== V4.2 批次 6 · P6 相关性集中度 第一阶段(观察/统计/归因,引擎零改动)=====\n');
const stocks = loadStocks();
const tiers = computeTiers(stocks);
const result = runModeB(stocks, tiers, BASE_CFG);
const metrics = computeMetrics(result);

const p5 = JSON.parse(fs.readFileSync(path.resolve('backtest/output_portfolio/p5_health_t_gate.json'), 'utf8'));
const ref = p5.cells['P5-0'];
const ckItems = [
  ['totalReturn', metrics.returns.totalReturn, ref.returns.totalReturn],
  ['annualReturn', metrics.returns.annualReturn, ref.returns.annualReturn],
  ['maxDrawdown', metrics.risk.maxDrawdown, ref.risk.maxDrawdown],
  ['filled', result.signalStats.filled, ref.signalStats.filled],
];
const ckPass = ckItems.every(([, a, b]) => Math.abs(a - b) < 1e-9);
console.log(`【锚点】复跑 vs P5 落盘 P5-0: ${ckPass ? '✓ 逐位一致' : '✗ 不一致,终止'}`);
if (!ckPass) { ckItems.filter(([, a, b]) => Math.abs(a - b) >= 1e-9).forEach(([k, a, b]) => console.log(`  ${k}: ${a} vs ${b}`)); process.exit(1); }
console.log('');

const navSeries = result.navSeries;
const OOS_END = '2021-08-01';

/* ==================== 日收益矩阵(各股相邻收盘,映射到后一 bar 日期) ==================== */
const retMap = new Map(); // code → Map(date→ret)
for (const s of stocks) {
  const m = new Map();
  for (let i = 1; i < s.daily.length; i++) m.set(s.daily[i].date, s.daily[i].close / s.daily[i - 1].close - 1);
  retMap.set(s.code, m);
}

/* ==================== 历史同持仓对集合 + 共同日期序列预计算 ==================== */
const pairSet = new Set();
for (const day of navSeries) {
  const cs = day.holdings.map((h) => h.code).sort();
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) pairSet.add(`${cs[i]}|${cs[j]}`);
}
const pairSeq = new Map(); // pairKey → {dates[], ra[], rb[]}(共同交易日,升序)
for (const key of pairSet) {
  const [a, b] = key.split('|');
  const ma = retMap.get(a), mb = retMap.get(b);
  const dates = [], ra = [], rb = [];
  const [short, other] = ma.size <= mb.size ? [ma, mb] : [mb, ma];
  for (const [d, r] of short) { const r2 = other.get(d); if (r2 !== undefined) { dates.push(d); if (other === mb) { ra.push(r); rb.push(r2); } else { ra.push(r2); rb.push(r); } } }
  pairSeq.set(key, { dates, ra, rb });
}
// 滚动相关:截至 t-1 的最近 W 个共同样本(二分找上界)
const corrCache = new Map(); // key=`pair|t|W` → rho|null(单日内复用)
function rollingCorr(a, b, t, W) {
  const key = `${a}|${b}|${t}|${W}`;
  if (corrCache.has(key)) return corrCache.get(key);
  const seq = pairSeq.get(`${a < b ? a : b}|${a < b ? b : a}`);
  let rho = null;
  if (seq) {
    const { dates, ra, rb } = seq;
    let lo = 0, hi = dates.length - 1, ub = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (dates[m] < t) { ub = m; lo = m + 1; } else hi = m - 1; }
    const start = Math.max(0, ub - W + 1);
    if (ub - start + 1 >= MIN_PAIR_N) rho = pearson(ra.slice(start, ub + 1), rb.slice(start, ub + 1));
  }
  corrCache.set(key, rho);
  return rho;
}

/* ==================== 每日相关性集中度指标 ==================== */
function dayMetrics(holdings, t) {
  if (holdings.length < 2) return { n: holdings.length, byW: {} };
  const codes = holdings.map((h) => h.code);
  const total = holdings.reduce((s, h) => s + h.value, 0);
  const w = holdings.map((h) => h.value / total);
  const byW = {};
  for (const W of WINDOWS) {
    // 第一遍:算出每对相关系数
    const rhos = [];
    for (let i = 0; i < codes.length; i++) for (let j = i + 1; j < codes.length; j++) rhos.push({ i, j, r: rollingCorr(codes[i], codes[j], t, W) });
    const ok = rhos.filter((x) => x.r != null);
    if (!ok.length) { byW[W] = { rhoBar: null, nEff: null, corrMax: null, pairs: 0, missing: rhos.length }; continue; }
    let num = 0, den = 0, maxR = -Infinity;
    for (const x of ok) { const ww = w[x.i] * w[x.j]; num += ww * x.r; den += ww; if (x.r > maxR) maxR = x.r; }
    const rhoBar = num / den;
    // N_eff:缺对用当日 ρ̄ 填充(披露 missing)
    let cov = 0;
    for (let i = 0; i < codes.length; i++) {
      cov += w[i] * w[i];
      for (let j = i + 1; j < codes.length; j++) cov += 2 * w[i] * w[j] * (rhos.find((x) => x.i === i && x.j === j).r ?? rhoBar);
    }
    byW[W] = { rhoBar, nEff: cov > 0 ? 1 / cov : null, corrMax: maxR, pairs: ok.length, missing: rhos.length - ok.length };
  }
  return { n: holdings.length, byW };
}

const daily = []; // 有效日序列(date/positions/主窗与互证窗指标)
for (let k = 0; k < navSeries.length; k++) {
  const day = navSeries[k];
  const m = dayMetrics(day.holdings, day.date);
  if (day.holdings.length < 2) continue;
  const rec = { date: day.date, positions: day.positions, year: day.date.slice(0, 4) };
  for (const W of WINDOWS) rec[`w${W}`] = m.byW[W];
  rec.fwd = {};
  for (const H of FWD) {
    const end = k + H;
    if (end >= navSeries.length) { rec.fwd[H] = null; continue; }
    const rets = [];
    for (let q = k + 1; q <= end; q++) rets.push(navSeries[q].nav / navSeries[q - 1].nav - 1);
    let peak = -Infinity, maxDD = 0;
    for (let q = k; q <= end; q++) { const nav = navSeries[q].nav; if (nav > peak) peak = nav; maxDD = Math.max(maxDD, 1 - nav / peak); }
    rec.fwd[H] = { vol: std(rets) * Math.sqrt(250), maxDD, ret: navSeries[end].nav / navSeries[k].nav - 1 };
  }
  daily.push(rec);
}
const valid = daily.filter((d) => d.w120.rhoBar != null);
const singleDays = daily.length - valid.length + navSeries.filter((d) => d.holdings.length < 2).length;
console.log(`【基础面】交易日 ${navSeries.length} 天 | 持仓≥2 天 ${daily.length} | 主窗 120 有效 ${valid.length} 天(单持仓 ${navSeries.filter((d) => d.holdings.length < 2).length} 天,样本不足剔除 ${daily.length - valid.length} 天)`);
console.log(`历史同持仓股票对 ${pairSet.size} 对\n`);

// 全期分位边界(描述性统计用,披露)
function quantile(arr, q) { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(q * (s.length - 1))]; }
const QBOUNDS = {};
for (const W of WINDOWS) QBOUNDS[W] = [0.2, 0.4, 0.6, 0.8].map((q) => quantile(valid.filter((d) => d[`w${W}`].rhoBar != null).map((d) => d[`w${W}`].rhoBar), q));
const rhoAll120 = valid.map((d) => d.w120.rhoBar);
console.log(`【ρ̄_w 分布(主窗 120)】均值 ${mean(rhoAll120).toFixed(3)} | 中位 ${quantile(rhoAll120, 0.5).toFixed(3)} | P20 ${QBOUNDS[120][0].toFixed(3)} | P80 ${QBOUNDS[120][3].toFixed(3)}`);
const nEffAll = valid.map((d) => d.w120.nEff).filter((v) => v != null);
console.log(`【N_eff 分布(主窗 120)】均值 ${mean(nEffAll).toFixed(2)} | 中位 ${quantile(nEffAll, 0.5).toFixed(2)}(对照:平均并发 ${(navSeries.reduce((s, d) => s + d.positions, 0) / navSeries.length).toFixed(2)} 只)\n`);

/* ==================== Q1 预测力:五分位 × 前向窗口(三窗口互证) ==================== */
function groupStats(W, H, seg) {
  const rows = seg.filter((d) => d[`w${W}`].rhoBar != null && d.fwd[H] != null);
  if (!rows.length) return null;
  const b = QBOUNDS[W];
  const groups = [[], [], [], [], []];
  for (const d of rows) { const r = d[`w${W}`].rhoBar; groups[r <= b[0] ? 0 : r <= b[1] ? 1 : r <= b[2] ? 2 : r <= b[3] ? 3 : 4].push(d); }
  const g = groups.map((list) => ({
    n: list.length,
    rhoBar: mean(list.map((d) => d[`w${W}`].rhoBar)),
    vol: mean(list.map((d) => d.fwd[H].vol)),
    maxDD: mean(list.map((d) => d.fwd[H].maxDD)),
    ret: mean(list.map((d) => d.fwd[H].ret)),
  }));
  // 单调性:vol 与 maxDD 随组序单调恶化(Q5 vs Q1 差值)
  let monoVol = true, monoDD = true;
  for (let i = 1; i < 5; i++) { if (g[i].vol < g[i - 1].vol - 1e-9) monoVol = false; if (g[i].maxDD < g[i - 1].maxDD - 1e-9) monoDD = false; }
  return { groups: g, q5q1Vol: g[4].vol - g[0].vol, q5q1DD: g[4].maxDD - g[0].maxDD, q5q1Ret: g[4].ret - g[0].ret, monoVol, monoDD };
}
console.log('【Q1 预测力】ρ̄_w 五分位分组 → 前向账户风险(Q1=低相关组…Q5=高相关组)');
const q1 = {};
for (const W of WINDOWS) {
  q1[W] = {};
  for (const H of FWD) {
    const full = groupStats(W, H, valid);
    const isSeg = groupStats(W, H, valid.filter((d) => d.date >= OOS_END));
    const oosSeg = groupStats(W, H, valid.filter((d) => d.date < OOS_END));
    q1[W][H] = { full, is: isSeg, oos: oosSeg };
    const f = full;
    console.log(`  W${W}→前向${H}日: vol Q1 ${(f.groups[0].vol * 100).toFixed(1)}% → Q5 ${(f.groups[4].vol * 100).toFixed(1)}%(Δ${(f.q5q1Vol * 100).toFixed(1)}pp${f.monoVol ? ',单调' : ',非单调'}) | maxDD Q1 ${(f.groups[0].maxDD * 100).toFixed(1)}% → Q5 ${(f.groups[4].maxDD * 100).toFixed(1)}%(Δ${(f.q5q1DD * 100).toFixed(1)}pp${f.monoDD ? ',单调' : ',非单调'}) | ret Δ${(f.q5q1Ret * 100).toFixed(2)}pp | IS Δvol ${(isSeg.q5q1Vol * 100).toFixed(1)}pp / OOS Δvol ${(oosSeg.q5q1Vol * 100).toFixed(1)}pp`);
  }
}
console.log('');

/* ==================== Q2 持续性:自相关 + 高相关状态留存 ==================== */
const q2 = {};
for (const lag of [20, 60]) {
  const pairs = [];
  for (let i = 0; i < valid.length; i++) {
    const target = valid[i].date;
    const j = valid.findIndex((d, idx) => idx > i && (idx === valid.length - 1 || valid[idx + 1].date > addDays(target, lag)) && d.date >= addDays(target, lag));
    if (j > i) pairs.push([valid[i].w120.rhoBar, valid[j].w120.rhoBar]);
  }
  q2[lag] = { ac: pearson(pairs.map((p) => p[0]), pairs.map((p) => p[1])), n: pairs.length };
  console.log(`【Q2 持续性】lag ${lag} 日自相关 ρ=${q2[lag].ac.toFixed(3)}(n=${q2[lag].n})`);
}
// 高相关状态留存:当日 >P80,60 日后仍 >P60 的比例
function addDays(dateStr, n) { const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); }
const hiTh = QBOUNDS[120][3], q4Th = QBOUNDS[120][2];
let hi = 0, stay = 0, samples = [];
for (let i = 0; i < valid.length; i++) {
  if (valid[i].w120.rhoBar <= hiTh || valid[i].fwd[60] == null) continue;
  const tgt = addDays(valid[i].date, 60);
  const j = valid.findIndex((d, idx) => idx > i && (idx === valid.length - 1 || valid[idx + 1].date > tgt) && d.date >= tgt);
  if (j < 0) continue;
  hi++; if (valid[j].w120.rhoBar > q4Th) stay++;
  samples.push(valid[j].w120.rhoBar > q4Th);
}
q2.retention = { hi, stay, rate: hi ? stay / hi : null };
console.log(`  高相关状态(>P80)60 日后仍处 Q4+ 的留存率:${stay}/${hi} = ${pct(q2.retention.rate, 0)}(判据:<50% 则无操作价值)`);
const rhoP80All = mean(valid.filter((d) => d.w120.rhoBar > hiTh).map((d) => d.w120.rhoBar));
console.log(`  高相关状态全期占比 ${pct(valid.filter((d) => d.w120.rhoBar > hiTh).length / valid.length, 0)}(高相关组 ρ̄ 均值 ${rhoP80All.toFixed(3)})\n`);

/* ==================== Q3 增量信息:并发 × 相关双重分组(前向 60 日) ==================== */
const q3 = { layers: [] };
console.log('【Q3 增量信息】并发分层 × ρ̄_w 高低(层内中位数分高低,前向 60 日 vol/回撤)');
for (const [label, lo, hi] of [['≤4 只', 0, 4], ['5~6 只', 5, 6], ['7~8 只', 7, 99]]) {
  const rows = valid.filter((d) => d.positions >= lo && d.positions <= hi && d.fwd[60] != null && d.w120.rhoBar != null);
  if (rows.length < 40) { console.log(`  并发${label}: 样本 ${rows.length} 天不足,跳过`); continue; }
  const med = quantile(rows.map((d) => d.w120.rhoBar), 0.5);
  const lowG = rows.filter((d) => d.w120.rhoBar <= med), highG = rows.filter((d) => d.w120.rhoBar > med);
  const rec = {
    label, n: rows.length, rhoMed: med,
    low: { n: lowG.length, vol: mean(lowG.map((d) => d.fwd[60].vol)), maxDD: mean(lowG.map((d) => d.fwd[60].maxDD)), ret: mean(lowG.map((d) => d.fwd[60].ret)) },
    high: { n: highG.length, vol: mean(highG.map((d) => d.fwd[60].vol)), maxDD: mean(highG.map((d) => d.fwd[60].maxDD)), ret: mean(highG.map((d) => d.fwd[60].ret)) },
  };
  rec.dVol = rec.high.vol - rec.low.vol; rec.dDD = rec.high.maxDD - rec.low.maxDD; rec.dRet = rec.high.ret - rec.low.ret;
  q3.layers.push(rec);
  console.log(`  并发${label}(n=${rec.n},ρ̄中位${med.toFixed(3)}): 高相关 vol ${pct(rec.high.vol)} vs 低 ${pct(rec.low.vol)}(Δ${(rec.dVol * 100).toFixed(1)}pp) | maxDD Δ${(rec.dDD * 100).toFixed(1)}pp | ret Δ${(rec.dRet * 100).toFixed(2)}pp`);
}
// 横截面:ρ̄_w 与并发数的相关(高并发是否天然高相关)
const posArr = valid.map((d) => d.positions), rhoArr = valid.map((d) => d.w120.rhoBar);
q3.rhoVsPositions = pearson(posArr, rhoArr);
console.log(`  横截面:ρ̄_w 与并发数相关 ρ=${q3.rhoVsPositions.toFixed(3)}(若高并发天然高相关,增量信息存疑)\n`);

/* ==================== Q4 回撤归因:Top5 事件横截面分解 ==================== */
const events = [];
let peakIdx = 0, troughIdx = 0, inDD = false;
for (let i = 0; i < navSeries.length; i++) {
  const nav = navSeries[i].nav;
  if (nav >= navSeries[peakIdx].nav) {
    if (inDD && troughIdx > peakIdx) events.push({ peakIdx, troughIdx, depth: 1 - navSeries[troughIdx].nav / navSeries[peakIdx].nav });
    inDD = false; peakIdx = i;
  } else if (!inDD) { inDD = true; troughIdx = i; }
  else if (nav < navSeries[troughIdx].nav) troughIdx = i;
}
if (inDD) events.push({ peakIdx, troughIdx, depth: 1 - navSeries[troughIdx].nav / navSeries[peakIdx].nav });
events.sort((a, b) => b.depth - a.depth);
const top5 = events.slice(0, 5);
const baseRho = mean(rhoAll120), baseNEff = mean(nEffAll);
console.log('【Q4 回撤归因】Top5 回撤事件(峰日→谷底)');
const q4 = { events: [] };
for (const ev of top5) {
  const pk = navSeries[ev.peakIdx], tr = navSeries[ev.troughIdx];
  // 事件前 60 日 ρ̄_w/N_eff(含峰日,截至峰日已知)
  const pre = valid.filter((d) => d.date <= pk.date && d.date > addDays(pk.date, -60));
  const preRho = mean(pre.map((d) => d.w120.rhoBar)), preNEff = mean(pre.map((d) => d.w120.nEff).filter((v) => v != null));
  // 事件区间逐日分解:Σwᵢrᵢ 到个股,同向下跌日判定
  const contrib = new Map(); let coDD = 0, totalDD = 0, days = 0, coDays = 0;
  for (let k = ev.peakIdx + 1; k <= ev.troughIdx; k++) {
    const day = navSeries[k];
    if (day.holdings.length < 1) continue;
    days++;
    const tot = day.holdings.reduce((s, h) => s + h.value, 0);
    let dayRet = 0; const negs = [];
    for (const h of day.holdings) {
      const r = retMap.get(h.code)?.get(day.date) ?? 0;
      const c = (h.value / tot) * r;
      dayRet += c; contrib.set(h.code, (contrib.get(h.code) ?? 0) + c);
      if (c < 0) negs.push(h.code);
    }
    if (dayRet < 0) { totalDD += dayRet; if (day.holdings.length >= 3 && negs.length / day.holdings.length >= 0.8) { coDD += dayRet; coDays++; } }
  }
  const top = [...contrib.entries()].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([c, v]) => ({ code: c, name: stocks.find((s) => s.code === c)?.name, share: totalDD < 0 ? v / totalDD : null }));
  const rec = {
    peakDate: pk.date, troughDate: tr.date, depth: ev.depth, days: ev.troughIdx - ev.peakIdx,
    preRho60: preRho, preNEff60: preNEff, rhoVsBase: preRho != null ? preRho - baseRho : null,
    coDDShare: totalDD < 0 ? coDD / totalDD : null, coDays, coDaysShare: days ? coDays / days : null,
    topContrib: top,
  };
  q4.events.push(rec);
  console.log(`  ${pk.date}→${tr.date} 深 ${pct(ev.depth)}(${ev.troughIdx - ev.peakIdx} 日) | 前60日 ρ̄ ${preRho != null ? preRho.toFixed(3) : '—'} vs 基线 ${baseRho.toFixed(3)}(${preRho != null && preRho > baseRho ? '偏高' : '偏低'}) / N_eff ${preNEff != null ? preNEff.toFixed(2) : '—'} vs ${baseNEff.toFixed(2)} | 同向下跌日 ${coDays}/${days}(${pct(rec.coDaysShare, 0)}) 贡献回撤 ${pct(rec.coDDShare, 0)} | 最大贡献股:${top.map((t) => `${t.name ?? t.code} ${pct(t.share, 0)}`).join('、')}`);
}
console.log('');

/* ==================== 交易层对照:高/低相关期入场笔(P4/P5 教训必查) ==================== */
const hi75 = QBOUNDS[120][2], lo25 = QBOUNDS[120][0];
const byExec = new Map(valid.map((d) => [d.date, d.w120.rhoBar]));
const hiEntry = [], loEntry = [];
for (const t of result.closed) {
  const r = byExec.get(t.execDate);
  if (r == null) continue;
  if (r > hi75) hiEntry.push(t); else if (r <= lo25) loEntry.push(t);
}
const trades = {
  hi: { n: hiEntry.length, combo: stat(hiEntry.map((t) => t.comboReturn)), pnlMean: mean(hiEntry.map((t) => t.pnl)) },
  lo: { n: loEntry.length, combo: stat(loEntry.map((t) => t.comboReturn)), pnlMean: mean(loEntry.map((t) => t.pnl)) },
};
console.log('【交易层对照】入场日 ρ̄_w 高(P60+)/低(P20-) 的成交笔 combo 表现(浮动笔无退出边界,仅已平仓)');
console.log(`  高相关期入场:${fmtStat(trades.hi.combo)}(pnl 均 ${Math.round((trades.hi.pnlMean ?? 0) / 10000)}万) | 低相关期入场:${fmtStat(trades.lo.combo)}(pnl 均 ${Math.round((trades.lo.pnlMean ?? 0) / 10000)}万)\n`);

/* ==================== 年度拆分 + 困难环境(前向 60 日 vol 高低差符号) ==================== */
const yearly = [];
console.log('【年度拆分】各年内 ρ̄_w 高低半组的前向 60 日 vol 差(正=高相关更险,负=高相关更稳)');
for (const y of [...new Set(valid.map((d) => d.year))].sort()) {
  const rows = valid.filter((d) => d.year === y && d.fwd[60] != null);
  if (rows.length < 30) { yearly.push({ year: y, n: rows.length, skip: true }); continue; }
  const med = quantile(rows.map((d) => d.w120.rhoBar), 0.5);
  const lo = rows.filter((d) => d.w120.rhoBar <= med), hi = rows.filter((d) => d.w120.rhoBar > med);
  const dVol = mean(hi.map((d) => d.fwd[60].vol)) - mean(lo.map((d) => d.fwd[60].vol));
  const dDD = mean(hi.map((d) => d.fwd[60].maxDD)) - mean(lo.map((d) => d.fwd[60].maxDD));
  yearly.push({ year: y, n: rows.length, dVol, dDD });
  console.log(`  ${y}(n=${rows.length}): Δvol ${(dVol * 100).toFixed(1)}pp / ΔmaxDD ${(dDD * 100).toFixed(1)}pp ${dVol > 0 ? '(高相关更险)' : '(高相关更稳/平)'}`);
}
const hardYears = ['2015', '2018', ...[metrics.yearly.reduce((a, b) => (b.pnl < a.pnl ? b : a), { period: '0', pnl: 0 }).period]].filter((y, i, arr) => y !== '0' && arr.indexOf(y) === i);
console.log(`  困难环境年份:${hardYears.join('、')}(上述年度行即为其拆分)\n`);

/* ==================== 落盘 ==================== */
const payload = {
  meta: {
    experiment: 'P6', batch: 'V4.2 批次 6 第一阶段(观察/统计/归因)', generatedAt: new Date().toISOString(),
    data: 'backtest/data15tr/(49 股,2010-01~2026-08,总回报复权)+ P5-0 基座引擎复跑',
    口径声明: [
      '纯观察研究:引擎零改动,不做门控/减仓/规则;§19 第一阶段原则,结论仅决定是否提议第二阶段',
      'ρᵢⱼ=截至t-1 的 W 日滚动日收益 Pearson(共同交易日,W∈{60,120,250},主窗 120,不足 30 样本的对剔除)',
      '权重=持仓市值占比(主仓+T 并入同股);N_eff=1/(Σwᵢ²+2Σᵢ<ⱼwᵢwⱼρᵢⱼ),缺对用当日 ρ̄ 填充(披露 missing)',
      '前向窗口 20/60 日:vol 年化(std×√250)/区间最大回撤/区间收益;末端不足整窗的样本剔除',
      '五分位边界基于全期分布(描述性统计口径,非规则输入);分组样本高度重叠,不做 p 值检验(G 区功效红线)',
      '静态全期相关系数不作为结论依据(§18);交易层对照仅已平仓笔(浮动笔无退出边界)',
    ],
  },
  anchors: { p5: { pass: ckPass } },
  basis: {
    days: navSeries.length, multiPosDays: daily.length, validDays: valid.length,
    pairs: pairSet.size, rhoMean: mean(rhoAll120), nEffMean: mean(nEffAll),
    qBounds: QBOUNDS,
  },
  daily: daily.map((d) => ({
    date: d.date, positions: d.positions,
    w60: d.w60.rhoBar != null ? { rhoBar: +d.w60.rhoBar.toFixed(4), nEff: +d.w120.nEff?.toFixed(3), corrMax: +d.w60.corrMax.toFixed(4), missing: d.w60.missing } : null,
    w120: d.w120.rhoBar != null ? { rhoBar: +d.w120.rhoBar.toFixed(4), nEff: +d.w120.nEff.toFixed(3), corrMax: +d.w120.corrMax.toFixed(4), missing: d.w120.missing } : null,
    w250: d.w250.rhoBar != null ? { rhoBar: +d.w250.rhoBar.toFixed(4), nEff: +d.w250.nEff?.toFixed(3), corrMax: +d.w250.corrMax.toFixed(4), missing: d.w250.missing } : null,
    fwd20: d.fwd[20] ? { vol: +d.fwd[20].vol.toFixed(5), maxDD: +d.fwd[20].maxDD.toFixed(4), ret: +d.fwd[20].ret.toFixed(4) } : null,
    fwd60: d.fwd[60] ? { vol: +d.fwd[60].vol.toFixed(5), maxDD: +d.fwd[60].maxDD.toFixed(4), ret: +d.fwd[60].ret.toFixed(4) } : null,
  })),
  q1, q2, q3, q4, trades, yearly,
  hardYears,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'p6_correlation.json');
fs.writeFileSync(outPath, JSON.stringify(payload, null, 1), 'utf8');
console.log(`【落盘】${outPath}(${Math.round(fs.statSync(outPath).size / 1024)} KB)`);
console.log('\n===== P6 第一阶段观察完成 =====');
