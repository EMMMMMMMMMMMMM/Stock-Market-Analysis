/**
 * 强势度 × 趋势健康 叠加检验（3M V2 追问，2026-09-01）
 * 问题：V2 的两个方案——①登顶分按"强势度"解读（高分→后续更优，三段同向），
 *       ②趋势健康维度（距 20 日高点回撤 dd20 / MA60 乖离，全场最稳信号族）——
 *       单独均无规则潜力（|ρ|<0.2、与 2.5ATR 追踪止损部分重叠）。
 *       二者叠加（组合评分 / 组合早退）能否提升胜率？
 * 两层检验：
 *   ① 信息层（时点级，样本与 V2 同口径）：组合分（段内秩合成：强势度↑ − 回撤深度↓）
 *       的 Spearman 是否强于任一单方案 —— 检验信息叠加是否 1+1>2
 *   ② 规则层（笔级）：早退叠加规则（条件触发→次日收盘退出，含滑点与费用）
 *       对 354 笔主配置胜率/期望的影响 —— 检验规则叠加能否兑现为胜率提升
 * 判定（沿用 3K/3L 标准）：双段同向 + IS 期望必须改善 + 触发样本 ≥20 笔
 * 无未来函数：评分只用截至当日数据；早退成交 = 次日收盘 × (1−滑点) × (1−卖出费率)
 * 边界：每 5 个交易日评估一次（与 V2 一致）；早退仅在引擎出场周前触发；
 *       阈值先验固定（档位'低'即 prob<25、dd20 7.5%/10%），不做穷举拟合（防数据窥探）；
 *       引擎出场价为周内路径价，日K映射取出场周首日，早退判定偏保守
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_stack_overlay.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 前端 V4.2 模块直引（与详情页零漂移） ----------
const core = (f) => import(pathToFileURL(path.resolve(`app/src/core/${f}.ts`)).href);
const { topSignal } = await core('top_scoring');
const { resistanceLevels } = await core('resistance');
const { detectTopPatterns } = await core('patterns');
const { topDivergences } = await core('divergence');

// ---------- 回测引擎侧（逐行照搬 pool_weekly15.mjs，TR 口径） ----------
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    const b = { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] };
    if (b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0) throw new Error(`${file} ${b.date} 非法价格`);
    bars.push(b);
  }
  return bars;
}
function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    const newWeek = prevDow == null || dow < prevDow;
    if (newWeek) {
      if (cur) out.push(cur);
      cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    }
    prevDow = dow;
  }
  if (cur) out.push(cur);
  return out;
}
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }

function buildAll(bars, code) {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(bars);
  const rsi = rsiWilder(closes);
  const ma60 = sma(closes, BASE.ma60);
  const atr = atrWilder(bars);
  const adx = adxWilder(bars);
  const vma5 = volMa5Prev(bars.map((b) => b.volume));
  const oscEvents = [];
  for (let i = 1; i < bars.length; i++) {
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) { if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', used: false }); if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', used: false }); }
  }
  const cands = [];
  for (let t = 64; t < bars.length; t++) {
    const golden = dif[t] > dea[t] && dif[t - 1] <= dea[t - 1];
    const dead = dif[t] < dea[t] && dif[t - 1] >= dea[t - 1];
    if (!golden && !dead) continue;
    const side = golden ? 'B' : 'S';
    const bar = bars[t], m = ma60[t];
    const slopeUp = ma60[t - 5] != null && m > ma60[t - 5];
    const slopeDown = ma60[t - 5] != null && m < ma60[t - 5];
    const atrRatio = atr[t] != null && bar.close > 0 ? atr[t] / bar.close : null;
    const trendOk = side === 'B' ? (bar.close > m || slopeUp) : (bar.close < m || slopeDown);
    const win = oscEvents.filter((e) => !e.used && e.dir === side && e.i >= t - (BASE.confirmWindow - 1) && e.i <= t);
    if (win.length > 0) win.forEach((e) => { e.used = true; });
    const volScore = vma5[t] != null && bar.volume > vma5[t] ? 1 : 0;
    const confirm = (trendOk ? 1 : 0) + (win.length > 0 ? 1 : 0) + volScore;
    const zeroAbove = golden && dea[t] > 0;
    const zeroBelow = dead && dea[t] < 0;
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;
    let level;
    if (counterTrend) level = confirm >= 3 ? 'mid' : 'weak';
    else if (side === 'B') {
      if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (zeroBelow && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= BASE.strongAdxMin) level = 'strong';
      else if (zeroBelow && confirm === 1) level = 'mid';
      else if (!zeroBelow && confirm >= 2) level = 'mid';
      else level = 'weak';
    }
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, counterTrend, zeroAbove, close: bar.close });
  }
  return cands;
}
function applyCooldown(cands, tiers) {
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= tiers.t1 ? 'low' : c.atrRatio <= tiers.t2 ? 'mid' : 'high';
    const r = cd[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) continue;
    if (c.side === 'S' && c.i - lastB < r.rev) continue;
    if (c.side === 'B' && c.i - lastB < r.same && c.level !== 'strong') continue;
    if (c.side === 'S' && c.i - lastS < r.same && c.level !== 'strong') continue;
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return fired;
}
function simulateWeekly(bars, sig, entryIdx, entryRaw, stopAtr, timeExit) {
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const last = entryIdx + timeExit - 1;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + timeExit); j++) {
    const b = bars[j];
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '跳空止损'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '持仓中', entry };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, exitRaw, reason, exitNet };
}
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  return {
    code: m[1], name: m[2], bars: weekly, cands: buildAll(weekly, m[1]),
    daily, dailyIdx: new Map(daily.map((b, i) => [b.date, i])),
  };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// 主配置交易：记录入场成本基（早退收益计算用）
const trades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') continue;
    if (sig.i <= lastExitI) continue;
    if (!sig.zeroAbove) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') { lastExitI = s.bars.length - 1; continue; }
    lastExitI = tr.exitIdx;
    const entryDI = s.dailyIdx.get(e.date);
    const exitDI = s.dailyIdx.get(s.bars[tr.exitIdx].date);
    if (entryDI == null || exitDI == null) continue;
    trades.push({
      code: s.code, name: s.name, date: sig.date, netReturn: tr.netReturn,
      entry: e.open * (1 + BASE.slippage) * (1 + BASE.buyCost),
      entryDI, exitDI, reason: tr.reason,
    });
  }
}

const OOS_END = '2021-08-01';
const pfmt = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const baseAll = stat(trades.map((t) => t.netReturn));
const baseOos = stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const baseIs = stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
console.log('===== 口径验证（应复现文档主配置基线）=====');
console.log(`基线  全期 ${pfmt(baseAll)} | OOS ${pfmt(baseOos)} | IS ${pfmt(baseIs)}`);
console.log(`预期  全期 354笔 46% 5.19% PF1.92 | OOS 265笔 49% 6.60% 2.16 | IS 89笔 35% 1.01% 1.18\n`);

// ---------- 持仓期采样（每 5 个交易日一次；信息层与规则层共用一次评分计算） ----------
const SCORE_WIN = 320;
const HORIZON = 20;
const samples = [];       // 信息层：有 20 日前瞻目标的时点（与 V2 同口径）
const overlayPts = [];    // 规则层：每笔的触发点序列
for (const t of trades) {
  const s = stocks.find((x) => x.code === t.code);
  const pts = [];
  for (let di = t.entryDI; di <= t.exitDI; di += 5) {
    const win = s.daily.slice(Math.max(0, di - SCORE_WIN + 1), di + 1);
    if (win.length < 40) continue;
    const closeNow = s.daily[di].close;
    const res = resistanceLevels(win, closeNow);
    const pats = detectTopPatterns(win);
    const divs = topDivergences(win);
    const sig = topSignal(win, res, pats, divs);
    const hi20 = Math.max(...win.slice(-20).map((b) => b.high));
    const wc = win.map((b) => b.close).slice(-Math.min(60, win.length));
    const pt = {
      di, date: s.daily[di].date,
      prob: sig.probability, grade: sig.grade,
      dd20: 1 - closeNow / hi20,
      ma60Bias: closeNow / (wc.reduce((a, b) => a + b, 0) / wc.length) - 1,
      // 早退触发约束：入场 5 日后才可触发（纯持仓管理，不构成入场过滤）；且须在引擎出场周前完成退出
      canTrigger: di >= t.entryDI + 5 && di + 1 < t.exitDI && di + 1 < s.daily.length,
      exitClose: di + 1 < s.daily.length ? s.daily[di + 1].close : null,
    };
    pts.push(pt);
    if (di + HORIZON < s.daily.length) {
      const fut20 = s.daily.slice(di + 1, di + HORIZON + 1);
      samples.push({ ...pt, fwdRet: s.daily[di + HORIZON].close / closeNow - 1, fwdDd: 1 - Math.min(...fut20.map((b) => b.low)) / closeNow });
    }
  }
  overlayPts.push({ trade: t, pts });
}

console.log(`===== 采样规模 =====`);
console.log(`${trades.length} 笔持仓 → 信息层 ${samples.length} 时点（与 V2 同口径）| 规则层 ${overlayPts.reduce((a, x) => a + x.pts.filter((p) => p.canTrigger).length, 0)} 个可触发时点\n`);

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const bySeg = (arr) => ({ all: arr, oos: arr.filter((x) => x.date < OOS_END), is: arr.filter((x) => x.date >= OOS_END) });

// ---------- Spearman（手写秩相关） ----------
function spearman(xs, ys) {
  const n = xs.length;
  if (n < 10) return NaN;
  const rank = (v) => {
    const idx = v.map((x, i) => i).sort((a, b) => v[a] - v[b]);
    const r = new Array(n);
    let i = 0;
    while (i < n) {
      let j = i;
      while (j + 1 < n && v[idx[j + 1]] === v[idx[i]]) j++;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[idx[k]] = avg;
      i = j + 1;
    }
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return num / Math.sqrt(dx * dy);
}
// 段内秩合成：强势度升序秩 + （1 − 回撤深度升序秩）→ 组合分（段内标准化，无跨段泄漏）
function rankArr(v) {
  const n = v.length;
  const idx = v.map((x, i) => i).sort((a, b) => v[a] - v[b]);
  const r = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && v[idx[j + 1]] === v[idx[i]]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k]] = avg;
    i = j + 1;
  }
  return r;
}

// ---------- ① 信息层：组合分是否强于单方案（1+1>2?） ----------
console.log('===== ① 信息层：组合分 vs 单方案（Spearman，段内秩合成）=====');
const infoSegs = bySeg(samples);
const infoRows = [];
for (const [segName, seg] of Object.entries(infoSegs)) {
  const rkProb = rankArr(seg.map((x) => x.prob));
  const rkDd = rankArr(seg.map((x) => x.dd20));
  const rkBias = rankArr(seg.map((x) => x.ma60Bias));
  const n = seg.length;
  const comp2 = seg.map((_, i) => 0.5 * rkProb[i] + 0.5 * (n + 1 - rkDd[i]));
  const comp3 = seg.map((_, i) => (rkProb[i] + (n + 1 - rkDd[i]) + (n + 1 - rkBias[i])) / 3);
  infoRows.push({
    seg: segName,
    probRet: spearman(seg.map((x) => x.prob), seg.map((x) => x.fwdRet)),
    ddRet: spearman(seg.map((x) => x.dd20), seg.map((x) => x.fwdRet)),
    comp2Ret: spearman(comp2, seg.map((x) => x.fwdRet)),
    comp3Ret: spearman(comp3, seg.map((x) => x.fwdRet)),
    probDd: spearman(seg.map((x) => x.prob), seg.map((x) => x.fwdDd)),
    ddDd: spearman(seg.map((x) => x.dd20), seg.map((x) => x.fwdDd)),
    comp2Dd: spearman(comp2, seg.map((x) => x.fwdDd)),
    comp3Dd: spearman(comp3, seg.map((x) => x.fwdDd)),
   冗余: spearman(seg.map((x) => x.prob), seg.map((x) => x.dd20)),
  });
}
for (const r of infoRows) {
  console.log(`--- ${r.seg.toUpperCase()}（信息冗余：强势度×dd20 秩相关 ${r.冗余.toFixed(3)}）---`);
  console.log(`  vs 后续收益：强势度 ${r.probRet.toFixed(3)} | dd20 ${r.ddRet.toFixed(3)} | 组合2(强势+回撤) ${r.comp2Ret.toFixed(3)} | 组合3(+乖离) ${r.comp3Ret.toFixed(3)}`);
  console.log(`  vs 后续回撤：强势度 ${r.probDd.toFixed(3)} | dd20 ${r.ddDd.toFixed(3)} | 组合2 ${r.comp2Dd.toFixed(3)} | 组合3 ${r.comp3Dd.toFixed(3)}`);
}

// ---------- ② 规则层：早退叠加规则对胜率的影响 ----------
console.log('\n===== ② 规则层：早退叠加规则（触发→次日收盘退出，含成本）=====');
const VARIANTS = [
  { id: 'A   仅强势度（档位=低，prob<25）', trig: (p) => p.grade === '低' },
  { id: 'B10 仅趋势健康（dd20>10%）', trig: (p) => p.dd20 > 0.10 },
  { id: 'B7  仅趋势健康（dd20>7.5%）', trig: (p) => p.dd20 > 0.075 },
  { id: 'AND 叠加：低档 且 dd20>10%', trig: (p) => p.grade === '低' && p.dd20 > 0.10 },
  { id: 'OR  叠加：低档 或 dd20>10%', trig: (p) => p.grade === '低' || p.dd20 > 0.10 },
];
const ruleRows = [];
for (const v of VARIANTS) {
  const mod = [];
  const trigSub = { engine: [], overlay: [] };
  let nTrig = 0;
  for (const { trade, pts } of overlayPts) {
    const hit = pts.find((p) => p.canTrigger && v.trig(p));
    if (hit) {
      nTrig++;
      const ret = (hit.exitClose * (1 - BASE.slippage) * (1 - BASE.sellCost)) / trade.entry - 1;
      trigSub.engine.push(trade.netReturn);
      trigSub.overlay.push(ret);
      mod.push({ date: trade.date, netReturn: ret, trig: true });
    } else {
      mod.push({ date: trade.date, netReturn: trade.netReturn, trig: false });
    }
  }
  const all = stat(mod.map((x) => x.netReturn));
  const oos = stat(mod.filter((x) => x.date < OOS_END).map((x) => x.netReturn));
  const is = stat(mod.filter((x) => x.date >= OOS_END).map((x) => x.netReturn));
  const dWr = (a, b) => ((a.wr - b.wr) * 100).toFixed(1);
  const dMean = (a, b) => ((a.mean - b.mean) * 100).toFixed(2);
  const pass = is.mean > baseIs.mean && oos.mean > baseOos.mean && nTrig >= 20;
  console.log(`[${v.id}]  触发 ${nTrig}/${trades.length} 笔`);
  console.log(`  全期 ${pfmt(all)}（Δ胜率 ${dWr(all, baseAll)}pp Δ期望 ${dMean(all, baseAll)}pp）`);
  console.log(`  OOS  ${pfmt(oos)}（Δ胜率 ${dWr(oos, baseOos)}pp Δ期望 ${dMean(oos, baseOos)}pp）| IS ${pfmt(is)}（Δ胜率 ${dWr(is, baseIs)}pp Δ期望 ${dMean(is, baseIs)}pp）`);
  if (nTrig > 0) {
    const e = stat(trigSub.engine), o = stat(trigSub.overlay);
    console.log(`  触发子集机制：引擎口径 ${pfmt(e)} → 早退后 ${pfmt(o)}（${o.mean > e.mean ? '改善' : '恶化'} ${(Math.abs(o.mean - e.mean) * 100).toFixed(2)}pp）`);
  }
  console.log(`  判定：${nTrig < 20 ? '触发样本不足' : pass ? '**通过**（双段期望改善 + 样本足量）' : '未通过'}\n`);
  ruleRows.push({ id: v.id, nTrig, all, oos, is, trigEngine: stat(trigSub.engine), trigOverlay: stat(trigSub.overlay), pass });
}

// ---------- 汇总 ----------
const passed = ruleRows.filter((r) => r.pass);
console.log('===== 汇总 =====');
console.log(`信息层：组合分是否稳定强于单方案 → ${infoRows.map((r) => `${r.seg}: 组合2 ${r.comp2Ret.toFixed(3)} vs 单 ${Math.max(Math.abs(r.probRet), Math.abs(r.ddRet)).toFixed(3)}`).join(' | ')}`);
console.log(`规则层：${ruleRows.length} 个变体通过（双段期望改善+触发≥20笔）的：${passed.length} 个${passed.length ? ' → ' + passed.map((r) => r.id).join('、') : ''}`);

// ---------- JSON 导出 ----------
const out = {
  meta: { trades: trades.length, samples: samples.length, horizon: HORIZON, sampleStep: 5 },
  baseline: { all: baseAll, oos: baseOos, is: baseIs },
  infoLayer: infoRows,
  ruleLayer: ruleRows,
};
fs.writeFileSync(path.resolve('backtest/output_v33/research_stack_overlay.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_stack_overlay.json');
