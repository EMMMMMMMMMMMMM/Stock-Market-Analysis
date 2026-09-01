/**
 * 做T设计空间研究：倒T / 正T多单位（金字塔）/ 减少次数（2026-09-01，回应用户新提案）
 * 已有结论（本脚本不重复验证，仅复现基线防漂移）：
 *   3D 正T 锚B k8/j5 次日开盘执行：450 次 69% +1.76%/次（OOS 71%/+1.99%，IS 61%/+0.89%）
 *   t_cost：过半触发笔仅 1 轮；IS 段仅首轮 +0.89%/笔 > 全部轮 +0.64%/笔；成本极稳健
 *   t_vwap：执行层 open/VWAP/low 边际已量化
 * 新问题（本脚本回答）：
 *   Q1 倒T（先卖后买）能否盈利？——涨势动量持仓里"卖反弹"是否结构性吃亏
 *   Q2 正T 多单位金字塔（-8% 买1单位，每再跌5%加1单位，各单位独立+5%止盈）能否增厚？
 *   Q3 减少次数（更严阈值 k=10/15%）与仅首T，单次质量是否提升？
 *   Q4 双向组合（跌买正T + 涨卖倒T，互斥状态机）能否兼顾？
 * 设计：
 *   倒T 锚定 = 最近 20 日收盘最低点（滚动低谷，镜像于正T的滚动峰值锚）：
 *   收盘 ≥ 低谷×(1+u) → 次日开盘卖出；收盘 ≤ 卖价×(1-v) → 次日开盘买回；
 *   主仓退出日收盘强制买回（踏空成本如实计入）
 *   笔级合成 = 主仓净收益 + Σ T 轮净收益（T 单位=主仓等额，w=1.0 上界口径）
 * 判定：单次 T 净收益 OOS/IS 双段为正 = "盈利"；笔级合成双段期望改善 = "增厚"
 * 用法：node backtest/research_t_variants.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data15tr');
const FILE_RE = /^(d|idx)_\d{6}_.*_日K_总回报\.csv$/;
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
    if (last >= bars.length) return { status: '持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, exitIdx, reason };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_.+\.csv$/.test(f) && FILE_RE.test(f));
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
    trades.push({ s, sig, tr, netReturn: tr.netReturn, date: sig.date, code: s.code, name: s.name });
  }
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0);
  const losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const fmt = (st) => st ? `${st.n}次 ${(st.wr * 100).toFixed(0)}% ${(st.mean * 100).toFixed(2)}%` : '0次';
const fmtT = (st) => st ? `${st.n}笔 ${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}%` : '0笔';

const baseAll = stat(trades.map((t) => t.netReturn));
const baseOos = stat(trades.filter((t) => t.date < OOS_END).map((t) => t.netReturn));
const baseIs = stat(trades.filter((t) => t.date >= OOS_END).map((t) => t.netReturn));
console.log(`主配置交易: ${trades.length} 笔 | 基线 全期 ${fmtT(baseAll)} | OOS ${fmtT(baseOos)} | IS ${fmtT(baseIs)}（应为 354/46%/5.19% | 265/49%/6.60% | 89/35%/1.01%）\n`);

// ---------- 通用 T 模拟器（正T 金字塔 / 倒T / 双向，次日开盘执行） ----------
function tSim(trade, cfg) {
  const s = trade.s, tr = trade.tr;
  const di = s.dateIdx.get(s.bars[trade.sig.i + 1].date);
  const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
  if (di == null || dj == null || dj <= di) return { cycles: [], fired: false };
  const cycles = [];
  const BUYF = (1 + BASE.slippage) * (1 + BASE.buyCost);
  const SELLF = (1 - BASE.slippage) * (1 - BASE.sellCost);
  let longUnits = [];   // 正T 持有单位 {raw: 成交价}
  let shortUnit = null; // 倒T 卖出单位 {raw: 成交价}
  let pending = [];     // 收盘信号 → 次日开盘执行
  let peak = s.daily[di].open;
  const win20 = [];     // 滚动 20 日收盘窗口（倒T 低谷锚）
  let fired = false;
  for (let d = di; d <= dj; d++) {
    const bar = s.daily[d];
    for (const p of pending) {
      if (p.op === 'buyLong') { longUnits.push({ raw: bar.open }); fired = true; }
      else if (p.op === 'sellLong') { cycles.push((bar.open * SELLF) / (p.unit.raw * BUYF) - 1); longUnits = longUnits.filter((x) => x !== p.unit); }
      else if (p.op === 'sellShort') { shortUnit = { raw: bar.open }; fired = true; }
      else if (p.op === 'buyback') { cycles.push((shortUnit.raw * SELLF) / (bar.open * BUYF) - 1); shortUnit = null; }
    }
    pending = [];
    peak = Math.max(peak, bar.close);
    win20.push(bar.close); if (win20.length > 20) win20.shift();
    const tmin = Math.min(...win20);
    const busy = longUnits.length > 0 || shortUnit != null || pending.length > 0;
    const capped = cfg.maxCycles != null && cycles.length >= cfg.maxCycles;
    if (!busy && !capped) {
      // 空闲状态：跌买（正T）或涨卖（倒T），先到先得
      if (cfg.long && bar.close <= peak * (1 - cfg.k)) pending.push({ op: 'buyLong' });
      else if (cfg.short && bar.close >= tmin * (1 + cfg.u)) pending.push({ op: 'sellShort' });
    } else if (longUnits.length > 0 && pending.length === 0) {
      // 正T 持仓管理：各单位独立止盈；金字塔加仓（距最近单位再跌 step）
      for (const u of longUnits) if (bar.close >= u.raw * (1 + cfg.j)) pending.push({ op: 'sellLong', unit: u });
      if (pending.length === 0 && cfg.maxUnits > 1 && longUnits.length < cfg.maxUnits) {
        const last = longUnits[longUnits.length - 1];
        if (bar.close <= last.raw * (1 - cfg.step)) pending.push({ op: 'buyLong' });
      }
    } else if (shortUnit != null && pending.length === 0) {
      // 倒T 持仓管理：回落买回
      if (bar.close <= shortUnit.raw * (1 - cfg.v)) pending.push({ op: 'buyback' });
    }
  }
  // 主仓退出日收盘强平（踏空/套牢成本如实计入）
  for (const u of longUnits) cycles.push((s.daily[dj].close * SELLF) / (u.raw * BUYF) - 1);
  if (shortUnit) cycles.push((shortUnit.raw * SELLF) / (s.daily[dj].close * BUYF) - 1);
  return { cycles, fired: fired || cycles.length > 0 };
}

// ---------- 变体清单 ----------
const VARIANTS = [
  // A. 正T 阈值扫描（单单位，锚B 滚动峰值，含 3D 基线）
  { id: 'A1 正T k8/j5（3D基线）', long: true, k: 0.08, j: 0.05, maxUnits: 1 },
  { id: 'A2 正T k3/j3（高频）', long: true, k: 0.03, j: 0.03, maxUnits: 1 },
  { id: 'A3 正T k3/j5（高频）', long: true, k: 0.03, j: 0.05, maxUnits: 1 },
  { id: 'A4 正T k5/j3', long: true, k: 0.05, j: 0.03, maxUnits: 1 },
  { id: 'A5 正T k5/j5', long: true, k: 0.05, j: 0.05, maxUnits: 1 },
  { id: 'A6 正T k8/j3', long: true, k: 0.08, j: 0.03, maxUnits: 1 },
  { id: 'A7 正T k10/j5（低频）', long: true, k: 0.10, j: 0.05, maxUnits: 1 },
  { id: 'A8 正T k15/j5（低频）', long: true, k: 0.15, j: 0.05, maxUnits: 1 },
  // B. 正T 金字塔多单位（"多次做T"并发形态）
  { id: 'B1 金字塔2单位 k8/步5/j5', long: true, k: 0.08, j: 0.05, step: 0.05, maxUnits: 2 },
  { id: 'B2 金字塔3单位 k8/步5/j5', long: true, k: 0.08, j: 0.05, step: 0.05, maxUnits: 3 },
  // C. 倒T（滚动20日低谷锚：涨u%卖、回落v%买回）
  { id: 'C1 倒T u8/v3', short: true, u: 0.08, v: 0.03 },
  { id: 'C2 倒T u8/v5', short: true, u: 0.08, v: 0.05 },
  { id: 'C3 倒T u12/v3', short: true, u: 0.12, v: 0.03 },
  { id: 'C4 倒T u12/v5', short: true, u: 0.12, v: 0.05 },
  { id: 'C5 倒T u20/v3', short: true, u: 0.20, v: 0.03 },
  { id: 'C6 倒T u20/v5', short: true, u: 0.20, v: 0.05 },
  // D. 双向（互斥状态机：跌买 or 涨卖，先到先得）
  { id: 'D1 双向 k8/j5 + u12/v5', long: true, k: 0.08, j: 0.05, short: true, u: 0.12, v: 0.05 },
  { id: 'D2 双向 k5/j5 + u20/v5', long: true, k: 0.05, j: 0.05, short: true, u: 0.20, v: 0.05 },
  // E. 减少次数：仅首T（每笔最多 1 轮）
  { id: 'E1 仅首T k8/j5', long: true, k: 0.08, j: 0.05, maxUnits: 1, maxCycles: 1 },
  { id: 'E2 仅首T k3/j5', long: true, k: 0.03, j: 0.05, maxUnits: 1, maxCycles: 1 },
];

const results = [];
for (const v of VARIANTS) {
  const perTrade = []; // {date, tSum, fired}
  const cyc = { all: [], oos: [], is: [] };
  for (const t of trades) {
    const { cycles, fired } = tSim(t, v);
    cyc.all.push(...cycles);
    if (t.date < OOS_END) cyc.oos.push(...cycles); else cyc.is.push(...cycles);
    perTrade.push({ date: t.date, tSum: cycles.reduce((a, b) => a + b, 0), fired });
  }
  const sAll = stat(cyc.all), sOos = stat(cyc.oos), sIs = stat(cyc.is);
  // 笔级合成 = 主仓 + Σ T 轮（单位等额 w=1.0，按索引对齐避免同日多笔错配）
  const combAll = stat(perTrade.map((x, i) => trades[i].netReturn + x.tSum));
  const combOos = stat(perTrade.filter((_, i) => trades[i].date < OOS_END).map((x, i) => x.tSum + trades.filter((t) => t.date < OOS_END)[i].netReturn));
  const combIs = stat(perTrade.filter((_, i) => trades[i].date >= OOS_END).map((x, i) => x.tSum + trades.filter((t) => t.date >= OOS_END)[i].netReturn));
  const firedN = perTrade.filter((x) => x.fired).length;
  const passCycle = sOos && sIs && sOos.mean > 0 && sIs.mean > 0;
  const passTrade = combOos && combIs && combOos.mean > baseOos.mean && combIs.mean > baseIs.mean;
  results.push({ id: v.id, sAll, sOos, sIs, combAll, combOos, combIs, firedN, passCycle, passTrade });
  const dwr = (a, b) => ((a.wr - b.wr) * 100).toFixed(1);
  const dm = (a, b) => ((a.mean - b.mean) * 100).toFixed(2);
  console.log(`[${v.id}] 触发 ${firedN}/${trades.length} 笔`);
  console.log(`  单轮: 全 ${fmt(sAll)} | OOS ${fmt(sOos)} | IS ${fmt(sIs)} → ${passCycle ? '双段盈利' : '非双段盈利'}`);
  console.log(`  笔级合成(w=1): 全 ${fmtT(combAll)}(Δwr ${dwr(combAll, baseAll)}pp ΔE ${dm(combAll, baseAll)}pp) | OOS ΔE ${dm(combOos, baseOos)}pp | IS Δwr ${dwr(combIs, baseIs)}pp ΔE ${dm(combIs, baseIs)}pp → ${passTrade ? '**双段增厚**' : '未双段增厚'}\n`);
}

console.log('===== 汇总 =====');
const ok = results.filter((r) => r.passCycle);
const okT = results.filter((r) => r.passTrade);
console.log(`双段盈利（单轮 OOS&IS 均值>0）：${ok.length}/${results.length} → ${ok.map((r) => r.id.split(' ')[0]).join('、') || '无'}`);
console.log(`双段增厚（笔级 OOS&IS 期望均升）：${okT.length}/${results.length} → ${okT.map((r) => r.id.split(' ')[0]).join('、') || '无'}`);

fs.writeFileSync(path.resolve('backtest/output_v33/research_t_variants.json'), JSON.stringify({ baseline: { all: baseAll, oos: baseOos, is: baseIs }, results }, null, 2));
console.log('\n已导出: backtest/output_v33/research_t_variants.json');
