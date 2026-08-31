/**
 * 拥挤度纳入 V4.1 分级体系研究（3C 节遗留议题终结，2026-08-31）
 * 背景：3C 节四类 regime 代理变量中，动量拥挤度（过去 13 周全池金叉数 expanding 分位）
 *       是唯一对 IS 段有实质改善的变量（主仓口径 IS PF 1.18→1.35）；3E 节将其列为分级
 *       体系候选因子。本脚本验证"拥挤时降仓"叠加在 V4.1 组合（ATR 分级 + A/B 做T）上的效果。
 *
 * 结论（2026-08-31，354 笔主配置，双段口径）：
 *   1) 主仓口径复现 3C：不拥挤 IS 期望 +1.77%（PF 1.35）vs 拥挤 +0.08%（PF 1.01）——变量本身有效
 *   2) 组合口径证伪：θ×d 全 32 个降仓配置 IS 期望全部低于 V4.1 基准（2.38%），0/32 通过
 *   3) 机制：IS 段拥挤组 40 笔主仓打平（+0.08%）但做T贡献 +1.12%/笔——降仓压掉的是 T 的正收益
 *      （日线均值回归与周线动量独立，T 在动量拥挤衰减期照样工作，正是 3D 节"对 2021 后衰减
 *       免疫性更好"的体现）
 *   4) 次级发现：B 级（中波动）拥挤时全期归零（-0.04%/60笔 vs 不拥挤 +5.09%/64笔）——
 *      拥挤识别对 B 级主仓有效，但该效应用降仓实现会连 T 一起压掉
 *   5) 全期 PF 有改善（θ0.7~0.8 d0.4 → PF 2.45 vs 2.31）但 IS 期望下降，按"IS 期望优先"
 *      原则不采纳——拥挤降仓正式终结，与过滤规则同命运（3C 裁定重申：降仓方向也失效于组合层）
 *
 * 设计：先复现三基准（基线 PF1.92 / 做T IS+0.89% / V4.1 组合），再做 6 格矩阵 + θ×d 扫描。
 * 口径注：[3] V4.1 组合复现值（PF2.31/56%/IS 2.38%）与 3E 文档记载（PF2.26/54%/IS 1.89%）的出入
 *       系口径差：阈值（池内候选三分位 vs 固定 0.053/0.069）+ T 记账（全次数求和×仓位 vs 每笔
 *       一次均值×1.0，见 research_tier_rule15.mjs）。扫描与基准同口径对比，结论不受影响。
 * 用法：node backtest/research_crowd_tier.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^d_\d{6}_.*_日K_总回报\.csv$/;
const IDX_RE = /^idx_000300_.*_日K_总回报\.csv$/;
const OOS_END = '2021-08-01';

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5], amount: +p[6] });
  }
  return bars;
}
function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    const newWeek = prevDow == null || dow < prevDow;
    if (newWeek) { if (cur) out.push(cur); cur = { date: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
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
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', used: false });
    }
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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, atr: atr[t], atrRatio, confirm, zeroAbove });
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
    if (last >= bars.length) return { status: '持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}
// 做T（锚B k8%/j5%，次日开盘执行——3D/3F 确认的最优口径），T 单位 = 主仓同规模
function tOverlay(trade, k, j) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return [];
  const anchor0 = s.daily[di].open;
  const results = [];
  const settle = (sellRaw, buyRaw) => {
    const buyNet = buyRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
    const sellNet = sellRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
    results.push(sellNet / buyNet - 1);
  };
  let held = null;
  let pending = false;
  let pendingSell = false;
  let peak = anchor0;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    peak = Math.max(peak, bar.close);
    const anchor = peak;
    if (pending && held == null) { held = { raw: bar.open }; pending = false; }
    else if (pendingSell && held != null) { settle(bar.open, held.raw); held = null; pendingSell = false; }
    if (held == null) {
      if (bar.close <= anchor * (1 - k)) pending = true;
    } else if (bar.close >= held.raw * (1 + j)) pendingSell = true;
  }
  if (held != null) settle(s.daily[dj].close, held.raw);
  return results;
}

// ---- 加载 ----
const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const daily = readCsv(f);
  const weekly = toWeekly(daily);
  return { code: m[1], name: m[2], daily, bars: weekly, cands: buildAll(weekly, m[1]) };
});
for (const s of stocks) s.dateIdx = new Map(s.daily.map((b, i) => [b.date, i]));
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

// ---- 354 笔主配置 ----
const trades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
    if (sig.i <= lastExitI) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') continue;
    lastExitI = tr.exitIdx;
    trades.push({ s, sig, tr, date: sig.date, code: s.code, name: s.name, netReturn: tr.netReturn });
  }
}

// ---- 拥挤度序列（与 research_regime15.mjs 完全同口径）----
const idxFile = fs.readdirSync(DATA_DIR).find((f) => IDX_RE.test(f));
const idxWeekly = toWeekly(readCsv(idxFile));
const crossDates = stocks.flatMap((s) => s.cands.filter((c) => c.side === 'B').map((c) => c.date)).sort();
const crossCount13 = idxWeekly.map((b, i) => {
  const cur = b.date;
  let lo = 0, hi = crossDates.length - 1, curIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] <= cur) { curIdx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (curIdx < 0) return null;
  const startDate = i >= 12 ? idxWeekly[i - 12].date : idxWeekly[0].date;
  lo = 0; hi = curIdx;
  let startIdx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (crossDates[mid] >= startDate) { startIdx = mid; hi = mid - 1; } else lo = mid + 1; }
  if (startIdx < 0) return null;
  return curIdx - startIdx + 1;
});
const expandingPct = (series) => {
  const out = new Array(series.length).fill(null);
  const hist = [];
  for (let i = 0; i < series.length; i++) {
    if (series[i] != null) {
      hist.push(series[i]);
      const sorted = [...hist].sort((a, b) => a - b);
      out[i] = sorted.filter((v) => v <= series[i]).length / sorted.length;
    }
  }
  return out;
};
const crowdPct = expandingPct(crossCount13);

// ---- 逐笔标注：ATR 级 + 拥挤度 + 做T收益 ----
for (const t of trades) {
  const ar = t.sig.atrRatio;
  t.tier = ar == null ? 'B' : ar <= TIERS.t1 ? 'A' : ar <= TIERS.t2 ? 'B' : 'C';
  let j = -1;
  for (let i = idxWeekly.length - 1; i >= 0; i--) { if (idxWeekly[i].date <= t.date) { j = i; break; } }
  t.crowdPct = j >= 0 ? crowdPct[j] : null;
  t.tRets = tOverlay(t, 0.08, 0.05);
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return {
    n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length,
    pf: gl > 0 ? gw / gl : null,
  };
}
const pfmt = (st) => st ? `${st.n}笔 胜率${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const seg = (list, a, b) => list.filter((t) => t.date >= a && t.date < b);
const segStat = (list, a, b) => stat(seg(list, a, b).map((t) => t.netReturn));

// ---- 口径验证：三基准 ----
console.log('===== 口径验证（应复现文档数字）=====');
const baseStat = { oos: segStat(trades, '0000', OOS_END), is: segStat(trades, OOS_END, '9999'), all: stat(trades.map((t) => t.netReturn)) };
console.log(`[1] 不分仓基线  全期 ${pfmt(baseStat.all)} | OOS ${pfmt(baseStat.oos)} | IS ${pfmt(baseStat.is)}`);
console.log('    预期: 全期 354笔 胜率46% 期望5.19% PF1.92 | IS 89笔 胜率35% 期望1.01% PF1.18');

const tAll = [], tSeg = { oos: [], is: [] };
for (const t of trades) {
  tAll.push(...t.tRets);
  (t.date < OOS_END ? tSeg.oos : tSeg.is).push(...t.tRets);
}
console.log(`[2] 全仓做T     全部 ${pfmt(stat(tAll))} | OOS ${pfmt(stat(tSeg.oos))} | IS ${pfmt(stat(tSeg.is))}`);
console.log('    预期: 全部 450次 胜率69% 期望1.76% | IS 93次 胜率61% 期望0.89%');

// 加权组合：每笔贡献 = w×(主仓 + T收益和)；A/B 级开 T，C 级免 T（V4.1）
const W41 = { A: 1.0, B: 0.7, C: 0.4 };
function combo(list, wOf) {
  const out = { oos: [], is: [], all: [] };
  for (const t of list) {
    const w = wOf(t);
    const tR = (t.tier === 'C') ? 0 : t.tRets.reduce((a, b) => a + b, 0);
    const v = w * (t.netReturn + tR);
    (t.date < OOS_END ? out.oos : out.is).push(v);
    out.all.push(v);
  }
  return { oos: stat(out.oos), is: stat(out.is), all: stat(out.all) };
}
const v41 = combo(trades, (t) => W41[t.tier]);
console.log(`[3] V4.1 加权组合(A1.0/B0.7/C0.4+A/B做T) 全期 ${pfmt(v41.all)} | OOS ${pfmt(v41.oos)} | IS ${pfmt(v41.is)}`);
console.log('    预期: 全期 PF2.26 胜率54% | IS 期望1.89%');

// ---- 6 格矩阵：ATR 级 × 拥挤/不拥挤（主仓口径，看条件结构）----
console.log('\n===== A/B/C 级 × 拥挤度（crowdPct≥0.7 为拥挤）主仓收益结构 =====');
const out = { verify: { base: baseStat, tFull: { all: stat(tAll), oos: stat(tSeg.oos), is: stat(tSeg.is) }, v41 } };
out.matrix = {};
for (const tier of ['A', 'B', 'C']) {
  for (const cr of [false, true]) {
    const g = trades.filter((t) => t.tier === tier && (t.crowdPct != null && t.crowdPct >= 0.7) === cr);
    const s = { all: stat(g.map((t) => t.netReturn)), oos: segStat(g, '0000', OOS_END), is: segStat(g, OOS_END, '9999') };
    const key = `${tier}${cr ? '_拥挤' : '_不拥挤'}`;
    out.matrix[key] = s;
    console.log(`${key.padEnd(6)} 全期 ${pfmt(s.all)} | OOS ${pfmt(s.oos)} | IS ${pfmt(s.is)}`);
  }
}

// ---- 主仓口径全池拥挤二分（对齐 3C 节验证：确认拥挤变量本身在主仓层有效）----
console.log('\n===== 主仓口径全池拥挤二分（无 T、无分级仓位，对齐 3C 节）=====');
const crowdNot = trades.filter((t) => !(t.crowdPct != null && t.crowdPct >= 0.7));
const crowdYes = trades.filter((t) => t.crowdPct != null && t.crowdPct >= 0.7);
const ms = { not: { all: stat(crowdNot.map((t) => t.netReturn)), oos: segStat(crowdNot, '0000', OOS_END), is: segStat(crowdNot, OOS_END, '9999') }, yes: { all: stat(crowdYes.map((t) => t.netReturn)), oos: segStat(crowdYes, '0000', OOS_END), is: segStat(crowdYes, OOS_END, '9999') } };
out.mainOnly = ms;
console.log(`不拥挤(${crowdNot.length}笔) 全期 ${pfmt(ms.not.all)} | OOS ${pfmt(ms.not.oos)} | IS ${pfmt(ms.not.is)}`);
console.log(`拥挤(${crowdYes.length}笔)   全期 ${pfmt(ms.yes.all)} | OOS ${pfmt(ms.yes.oos)} | IS ${pfmt(ms.yes.is)}`);

// 拥挤组的组合贡献拆解（主仓 vs T）：解释为什么降仓在组合口径下失效
const crowdYesIS = crowdYes.filter((t) => t.date >= OOS_END);
const mMean = stat(crowdYesIS.map((t) => t.netReturn))?.mean ?? 0;
const tSum = crowdYesIS.reduce((a, t) => a + t.tRets.reduce((x, y) => x + y, 0), 0);
const tCnt = crowdYesIS.reduce((a, t) => a + t.tRets.length, 0);
out.crowdISDecomp = { n: crowdYesIS.length, mainMean: mMean, tCount: tCnt, tSum, comboMean: (mMean * crowdYesIS.length + tSum) / crowdYesIS.length };
console.log(`\nIS 段拥挤组拆解(${crowdYesIS.length}笔): 主仓均值${(mMean * 100).toFixed(2)}% + T收益合计${(tSum * 100).toFixed(1)}%(${tCnt}次) → 组合均值${(out.crowdISDecomp.comboMean * 100).toFixed(2)}%/笔`);
console.log('（组合口径为正 → 压仓压掉的是正贡献，这就是 0/32 的机制）');

// ---- 方案扫描：拥挤时降仓（全局折扣 / 降一档）----
console.log('\n===== 方案扫描：拥挤（crowdPct≥θ）时降仓 =====');
function weightOf(mode, theta, d) {
  return (t) => {
    let w = W41[t.tier];
    const crowded = t.crowdPct != null && t.crowdPct >= theta;
    if (!crowded) return w;
    if (mode === 'mul') return w * d;
    if (mode === 'down') { // 降一档：A→B、B→C、C→0.4×d
      const map = { A: W41.B, B: W41.C, C: W41.C * d };
      return map[t.tier];
    }
    return w;
  };
}
const years = (t) => t.date.slice(0, 4);
out.scan = [];
const scanRows = [];
for (const mode of ['mul', 'down']) {
  for (const theta of [0.5, 0.6, 0.7, 0.8]) {
    for (const d of [0.4, 0.5, 0.6, 0.7, 0.8]) {
      if (mode === 'down' && (d === 0.7 || d === 0.8)) continue; // 降档方案的 d 只作用于 C 级兜底
      const wOf = weightOf(mode, theta, d);
      const c = combo(trades, wOf);
      // 拥挤命中笔数
      const hit = trades.filter((t) => t.crowdPct != null && t.crowdPct >= theta).length;
      const row = {
        mode, theta, d, hitN: hit,
        isMean: c.is?.mean ?? 0, oosMean: c.oos?.mean ?? 0,
        allPF: c.all?.pf ?? 0, allWR: c.all?.wr ?? 0, isPF: c.is?.pf ?? 0,
        c,
      };
      scanRows.push(row);
      out.scan.push({ mode, theta, d, hitN: hit, all: c.all, oos: c.oos, is: c.is });
    }
  }
}
// V4.1 基准线
const v41Row = { mode: 'v41', isMean: v41.is?.mean ?? 0, oosMean: v41.oos?.mean ?? 0, allPF: v41.all?.pf ?? 0, allWR: v41.all?.wr ?? 0, isPF: v41.is?.pf ?? 0 };
console.log(`V4.1 基准        IS期望${(v41Row.isMean * 100).toFixed(2)}% OOS期望${(v41Row.oosMean * 100).toFixed(2)}% 全期PF${v41Row.allPF.toFixed(2)} 胜率${(v41Row.allWR * 100).toFixed(0)}% IS PF${v41Row.isPF.toFixed(2)}`);
for (const r of scanRows) {
  const better = r.isMean > v41Row.isMean;
  console.log(
    `${(r.mode === 'mul' ? '折扣' : '降档')} θ${r.theta.toFixed(1)} d${r.d.toFixed(1)} 命中${r.hitN}笔`
    + ` | IS期望${(r.isMean * 100).toFixed(2)}% OOS期望${(r.oosMean * 100).toFixed(2)}% 全期PF${r.allPF.toFixed(2)} 胜率${(r.allWR * 100).toFixed(0)}% IS PF${r.isPF.toFixed(2)}`
    + `${better ? '  ← IS改善' : ''}`
  );
}

// ---- 判定：IS 改善 + OOS 不大幅劣化 + 全期 PF 不劣化，且 θ-d 平原 ----
const pass = scanRows.filter((r) =>
  r.isMean > v41Row.isMean
  && r.oosMean > v41Row.oosMean * 0.85
  && r.allPF >= v41Row.allPF * 0.95
);
out.pass = pass.map((r) => ({ mode: r.mode, theta: r.theta, d: r.d, hitN: r.hitN, all: r.c.all, oos: r.c.oos, is: r.c.is }));
console.log(`\n通过筛选（IS 期望 > V4.1 且 OOS 不大幅劣化且全期 PF 不劣化）的配置: ${pass.length}/${scanRows.length}`);
if (pass.length) {
  const best = pass.reduce((a, b) => (b.isMean > a.isMean ? b : a));
  console.log(`最优: ${best.mode === 'mul' ? '折扣' : '降档'} θ${best.theta} d${best.d}（命中 ${best.hitN} 笔）`);
  console.log(`  全期 ${pfmt(best.c.all)} | OOS ${pfmt(best.c.oos)} | IS ${pfmt(best.c.is)}`);
  out.best = { mode: best.mode, theta: best.theta, d: best.d, hitN: best.hitN, ...best.c };

  // 平原检验：最优配置的邻域（θ±0.1 × d±0.1）
  const near = scanRows.filter((r) => Math.abs(r.theta - best.theta) <= 0.1 && Math.abs(r.d - best.d) <= 0.1);
  const nearPass = near.filter((r) => r.isMean > v41Row.isMean).length;
  console.log(`  邻域平原: ${nearPass}/${near.length} 个邻域配置 IS 期望同样优于 V4.1`);
  out.plateau = { near: near.length, nearPass };

  // 分年对照：V4.1 vs 最优（弱年改善是 3C 的核心动机）
  const wBest = weightOf(best.mode, best.theta, best.d);
  const contrib = (t, wOf) => wOf(t) * (t.netReturn + (t.tier === 'C' ? 0 : t.tRets.reduce((a, b) => a + b, 0)));
  const yr = (wOf) => {
    const by = {};
    for (const t of trades) { const y = years(t); (by[y] = by[y] || []).push(contrib(t, wOf)); }
    const res = {};
    for (const y of Object.keys(by).sort()) { const st = stat(by[y]); if (y >= '2020') res[y] = st; }
    return res;
  };
  out.years = { v41: yr((t) => W41[t.tier]), best: yr(wBest) };
  console.log('\n分年对照（加权贡献口径，2020 起）:');
  console.log('年份   V4.1                    最优拥挤方案');
  for (const y of Object.keys(out.years.v41)) {
    const a = out.years.v41[y], b = out.years.best[y];
    console.log(`${y}  ${pfmt(a)}  |  ${pfmt(b)}`);
  }
} else {
  console.log('无配置通过筛选——拥挤度降仓在加权组合口径下无改善，方向存疑');
}

fs.writeFileSync(path.resolve('backtest/output_v33/research_crowd_tier.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_crowd_tier.json');
