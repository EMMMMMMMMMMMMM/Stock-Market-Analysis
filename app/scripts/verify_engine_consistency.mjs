/**
 * 一致性验证脚本：前端 engineWeeklySignals（TS 移植版）与回测引擎 pool_weekly15.mjs 同口径对比
 * 做法：从 backtest/data15tr 读同一只股票 15 年数据 → 聚合周K → 分别用两套实现跑
 * 前端实现直接 import TS 源（Node ≥23.6 原生类型剥离，type-only import 自动擦除），避免手抄两份产生漂移
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------- 回测引擎侧（逐行照搬 pool_weekly15.mjs 相关函数） ----------
const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.0005 + 0.00001,
};

function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }

function readCsv(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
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
    const win = oscEvents.filter((e) => !e.used && e.dir === side && e.i >= t - (BASE.confirmWindow - 1) && e.i <= t);
    if (win.length > 0) win.forEach((e) => { e.used = true; });
    const volScore = vma5[t] != null && bar.volume > vma5[t] ? 1 : 0;
    const trendOk = side === 'B' ? (bar.close > m || slopeUp) : (bar.close < m || slopeDown);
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

function simulateWeekly(bars, sig, entryIdx, entryRaw, stopAtr, timeExit) {
  const R = stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + timeExit); j++) {
    const b = bars[j];
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '跳空止损'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    const last = entryIdx + timeExit - 1;
    if (last >= bars.length) return { status: '持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  return { status: '成交', exitIdx, exitRaw, reason };
}

function runBacktest(bars, TIERS) {
  const cands = buildAll(bars, 'x');
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= TIERS.t1 ? 'low' : c.atrRatio <= TIERS.t2 ? 'mid' : 'high';
    const r = cd[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) continue;
    if (c.side === 'S' && c.i - lastB < r.rev) continue;
    if (c.side === 'B' && c.i - lastB < r.same && c.level !== 'strong') continue;
    if (c.side === 'S' && c.i - lastS < r.same && c.level !== 'strong') continue;
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  const trades = [];
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') continue;
    if (sig.i <= lastExitI) continue;
    if (!sig.zeroAbove) continue;
    if (sig.i + 1 >= bars.length) continue;
    const tr = simulateWeekly(bars, sig, sig.i + 1, bars[sig.i + 1].open, 2.5, 20);
    if (tr.status !== '成交') continue;
    lastExitI = tr.exitIdx;
    trades.push({ signalDate: bars[sig.i].date, entryDate: bars[sig.i + 1].date, exitIdx: tr.exitIdx, exitDate: bars[tr.exitIdx].date, exitRaw: tr.exitRaw, reason: tr.reason, entryRaw: bars[sig.i + 1].open });
  }
  return trades;
}

// ---------- 前端实现侧（直接 import indicators.ts 源文件） ----------
const fe = await import(pathToFileURL(path.resolve('src/core/indicators.ts')).href);

// 全池分位（与回测一致的 TIERS 计算）—— 用与 pool_weekly15 相同方式从全部 51 只股票标定
const DATA_DIR = path.resolve('../backtest/data15tr');
const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_总回报\.csv$/.test(f));
const allStocks = files.map((f) => {
  const m = f.match(/_(\d{6})_/);
  return { code: m[1], bars: toWeekly(readCsv(path.join(DATA_DIR, f))) };
});
const allRatios = [];
for (const s of allStocks) {
  const c = buildAll(s.bars, s.code);
  c.forEach((x) => { if (x.atrRatio != null) allRatios.push(x.atrRatio); });
}
allRatios.sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
console.log(`全池分位阈值（回测口径）：t1=${TIERS.t1.toFixed(4)} t2=${TIERS.t2.toFixed(4)}（V4.1 前端固定档 0.053/0.069）`);

// ---------- 逐股对比 ----------
// 两组对照：逻辑一致性 = 回测侧传入与前端相同的固定档 0.053/0.069（strict 含出场价/净收益）；
// 口径差 = 回测研究口径池内分位 vs 前端单股近似固定档（non-strict，量化冷却阈值近似的影响）
function compareStock(s, tiers, strict) {
  const feRes = fe.engineWeeklySignals(s.bars);
  const btRes = runBacktest(s.bars, tiers);
  const feDone = feRes.trades.filter((t) => t.exitDate != null);
  const diffs = [];
  if (feDone.length !== btRes.length) {
    diffs.push(`笔数 前端 ${feDone.length} vs 回测 ${btRes.length}`);
    return diffs;
  }
  for (let i = 0; i < btRes.length; i++) {
    const a = feDone[i], b = btRes[i];
    if (a.signalDate !== b.signalDate || a.entryDate !== b.entryDate || a.exitDate !== b.exitDate || a.exitReason !== b.reason) {
      diffs.push(`第${i + 1}笔 FE(${a.signalDate}/${a.entryDate}/${a.exitDate}/${a.exitReason}) vs BT(${b.signalDate}/${b.entryDate}/${b.exitDate}/${b.reason})`);
      break;
    }
    if (strict) {
      if (a.exitPrice != null && Math.abs(a.exitPrice - b.exitRaw) > 0.006) {
        diffs.push(`第${i + 1}笔出场价 ${a.exitPrice} vs ${b.exitRaw}`);
        break;
      }
      const btNet = b.exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost) / (b.entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost)) - 1;
      if (a.netReturn != null && Math.abs(a.netReturn - btNet) > 0.0001) {
        diffs.push(`第${i + 1}笔净收益 ${a.netReturn} vs ${btNet.toFixed(4)}`);
        break;
      }
    }
  }
  return diffs;
}

let mismatchLogic = 0, mismatchCaliber = 0, total = 0, stocksChecked = 0;
const detailsCaliber = [];
for (const s of allStocks) {
  stocksChecked++;
  total += runBacktest(s.bars, TIERS).length;
  // 逻辑一致性：两侧同用固定档 0.053/0.069，strict 全字段比对（日期/原因/出场价/净收益）
  if (compareStock(s, { t1: 0.053, t2: 0.069 }, true).length > 0) mismatchLogic++;
  // 口径差报告：回测研究口径（池内分位）vs 前端单股近似（固定档），仅报告笔数/日期差异来源
  const dCal = compareStock(s, TIERS, false);
  if (dCal.length > 0) { mismatchCaliber++; detailsCaliber.push(`${s.code}: ${dCal[0]}`); }
}
console.log(`\n对比 ${stocksChecked} 股 · 回测研究口径（池内分位）总笔数 ${total}`);
console.log(`逻辑一致性（两侧同用固定档 0.053/0.069 · 逐笔含出场价/净收益全等）：不一致股票 ${mismatchLogic}`);
if (mismatchLogic === 0) console.log('✓ 前端 engineWeeklySignals 与回测引擎逻辑完全一致');
console.log(`口径差（回测池内分位 vs 前端固定档）：不一致股票 ${mismatchCaliber}（阈值近似带来的笔数差异，非逻辑差异）`);
if (mismatchCaliber > 0) detailsCaliber.slice(0, 8).forEach((d) => console.log('  ' + d));
