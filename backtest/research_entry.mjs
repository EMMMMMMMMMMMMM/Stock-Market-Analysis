/**
 * V3.3 前置研究：V3.2 的 79 笔交易按出场结果分组，对比入场时点特征
 * 目标：找出区分"有动能（触及1R）"与"无动能（止损/时间退出）"的入场特征
 * 用法：node backtest/research_entry.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001, stopAtr: 1.5, timeExit: 10, strongAdxMin: 20,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001,
};
const DATA_DIR = path.resolve('backtest/data');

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
function ema(vals, n) { const k = 2 / (n + 1), out = []; let prev = vals[0]; for (let i = 0; i < vals.length; i++) { prev = i === 0 ? vals[0] : vals[i] * k + prev * (1 - k); out.push(prev); } return out; }
function macdSeries(closes) { const e12 = ema(closes, BASE.macdFast), e26 = ema(closes, BASE.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, BASE.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - BASE.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = BASE.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = BASE.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = BASE.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }
function limitPct(code) { return code.startsWith('30') || code.startsWith('68') ? 0.2 : 0.1; }
function isOneWordLimitUp(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose >= pct * 0.985; }
function isOneWordLimitDown(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose <= -pct * 0.985; }

function buildCandidates(bars, code) {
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
    if (k[i] > d[i] && k[i - 1] < d[i - 1] && k[i - 1] < 20) oscEvents.push({ i, dir: 'B', type: 'KDJ', used: false });
    if (k[i] < d[i] && k[i - 1] > d[i - 1] && k[i - 1] > 80) oscEvents.push({ i, dir: 'S', type: 'KDJ', used: false });
    if (rsi[i - 1] != null && rsi[i] != null) {
      if (rsi[i - 1] <= 25 && rsi[i] > 25) oscEvents.push({ i, dir: 'B', type: 'RSI', used: false });
      if (rsi[i - 1] >= 75 && rsi[i] < 75) oscEvents.push({ i, dir: 'S', type: 'RSI', used: false });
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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, close: bar.close, ma60: m, bias: m ? (bar.close - m) / m : null, adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend });
  }
  return { cands, dif, dea, k, rsi, adx, atr, ma60, vma5, ema10: ema(closes, 10) };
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

/** V3.2 混合退出模拟（入口固定 t+1 开盘，用于复现 79 笔基线） */
function simulateHybrid(bars, sig, code) {
  const t = sig.i;
  if (t + 1 >= bars.length) return { status: '样本末端待执行' };
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return { status: '一字涨停未成交' };
  const entryRaw = eBar.open;
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = BASE.stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  for (let j = t + 1; j < Math.min(bars.length, t + 1 + BASE.timeExit); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = stop < entryRaw ? '止损(跳空)' : '保护性退出(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (t + BASE.timeExit >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = t + BASE.timeExit; exitRaw = bars[exitIdx].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', entryIdx: t + 1, entryRaw, netReturn: exitNet / entry - 1, reason, exitIdx };
}

/** 信号柱入场时点特征（全部只用 ≤t 数据） */
function entryCtx(bars, ind, t) {
  const { dif, dea, atr, ma60, k, rsi, adx, vma5, ema10 } = ind;
  const b = bars[t], close = b.close;
  const atrV = atr[t] ?? close * 0.02;
  const hist = dif[t] - dea[t];
  const histP1 = dif[t - 1] - dea[t - 1];
  const histP2 = dif[t - 2] - dea[t - 2];
  let hh = -Infinity;
  for (let j = Math.max(0, t - 20); j < t; j++) hh = Math.max(hh, bars[j].high);
  let difMinI = t;
  for (let j = Math.max(1, t - 30); j <= t; j++) if (dif[j] < dif[difMinI]) difMinI = j;
  let ma60Age = null;
  if (ma60[t] != null && ma60[t - 1] != null && ma60[t] > ma60[t - 1]) {
    ma60Age = 1;
    for (let j = t - 1; j > Math.max(59, t - 60); j--) {
      if (ma60[j] == null || ma60[j - 1] == null || ma60[j] <= ma60[j - 1]) break;
      ma60Age++;
    }
  }
  return {
    histNorm: hist / atrV,
    histImprove: histP1 > histP2,
    difSlopeNorm: (dif[t] - dif[t - 1]) / atrV,
    difNorm: dif[t] / atrV,
    reboundBars: t - difMinI,
    breakout20: close > hh,
    nearHigh20: close / hh - 1,
    ma60Age,
    bias: ma60[t] ? close / ma60[t] - 1 : null,
    adx: adx[t],
    volRatio: vma5[t] && vma5[t] > 0 ? b.volume / vma5[t] : null,
    kdjK: k[t], rsi: rsi[t],
    closePos: b.high > b.low ? (b.close - b.low) / (b.high - b.low) : 0.5,
    prev5Ret: close / bars[t - 5].close - 1,
    ema10Dist: ema10[t] ? close / ema10[t] - 1 : null,
  };
}

// ===== 主流程 =====
const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  const ind = buildCandidates(bars, m[1]);
  return { code: m[1], name: m[2], bars, ind };
});
const allRatios = stocks.flatMap((s) => s.ind.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };
const SPLIT_A_END = '2024-11-30', SPLIT_B_END = '2025-08-25';
const segOf = (date) => date <= SPLIT_A_END ? 'A' : date <= SPLIT_B_END ? 'B' : 'C';

const trades = [];
for (const s of stocks) {
  const fired = applyCooldown(s.ind.cands.map((c) => ({ ...c })), TIERS);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak') continue;
    if (sig.i <= lastExitI) continue;
    const tr = simulateHybrid(s.bars, sig, s.code);
    if (tr.status === '成交') {
      lastExitI = tr.exitIdx;
      const ctx = entryCtx(s.bars, s.ind, sig.i);
      const e = tr.entryIdx;
      const fwd20 = Math.min(e + 20, s.bars.length - 1) > e ? s.bars[Math.min(e + 20, s.bars.length - 1)].close / tr.entryRaw - 1 : null;
      trades.push({ code: s.code, name: s.name, date: sig.date, seg: segOf(sig.date), level: sig.level, ...tr, ...ctx, fwd20, reached1R: ['追踪止盈', '保本退出', '保护性退出(跳空)'].includes(tr.reason) });
    }
  }
}

const grpOf = (r) => r === '追踪止盈' ? '大赢' : ['保本退出', '保护性退出(跳空)'].includes(r) ? '保本' : ['止损', '止损(跳空)'].includes(r) ? '止损' : '时间退出';
trades.forEach((t) => { t.grp = grpOf(t.reason); });
const groups = ['大赢', '保本', '止损', '时间退出'];
const med = (arr) => { const s = arr.filter((v) => v != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const fmt = (v, d = 2, pct = false) => v == null ? '  -  ' : (pct ? (v * 100).toFixed(1) + '%' : v.toFixed(d));

console.log(`===== 样本：${trades.length} 笔（V3.2 基线复现）=====`);
for (const g of groups) console.log(`${g}: ${trades.filter((t) => t.grp === g).length} 笔`);
console.log(`触及1R（大赢+保本）: ${trades.filter((t) => t.reached1R).length} 笔 / ${trades.length}`);

console.log('\n===== 入场特征中位数（按出场结果分组） =====');
const feats = [
  ['动能柱/ATR', 'histNorm', 2], ['DIF斜率/ATR', 'difSlopeNorm', 2], ['DIF/ATR', 'difNorm', 2],
  ['DIF反弹根数', 'reboundBars', 0], ['距20日高', 'nearHigh20', 3, true], ['MA60上行年龄', 'ma60Age', 0],
  ['乖离', 'bias', 3, true], ['ADX', 'adx', 1], ['量比', 'volRatio', 2], ['KDJ-K', 'kdjK', 0], ['RSI', 'rsi', 0],
  ['信号柱收盘位置', 'closePos', 2], ['前5日涨幅', 'prev5Ret', 3, true], ['距EMA10', 'ema10Dist', 3, true],
  ['出场后20日走势', 'fwd20', 3, true],
];
console.log('特征'.padEnd(14) + groups.map((g) => g.padStart(10)).join('') + '全体'.padStart(10));
for (const [label, key, d, pct] of feats) {
  const row = groups.map((g) => fmt(med(trades.filter((t) => t.grp === g).map((t) => t[key])), d, pct).padStart(10)).join('');
  console.log(label.padEnd(14) + row + fmt(med(trades.map((t) => t[key])), d, pct).padStart(10));
}
console.log('\n布尔特征占比（按组）');
for (const [label, key] of [['信号柱突破20日高', 'breakout20'], ['交叉前动能改善', 'histImprove']]) {
  const row = groups.map((g) => {
    const sel = trades.filter((t) => t.grp === g);
    return ((sel.filter((t) => t[key]).length / sel.length) * 100).toFixed(0) + '%';
  }).map((v) => v.padStart(10)).join('');
  console.log(label.padEnd(14) + row);
}

// ===== 条件切分：哪个特征区分"触及1R" =====
function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null };
}
const show = (label, sel) => {
  const st = stat(sel.map((t) => t.netReturn));
  const r1 = sel.length ? (sel.filter((t) => t.reached1R).length / sel.length * 100).toFixed(0) + '%' : '-';
  if (!st) { console.log(`${label}: 0笔`); return; }
  console.log(`${label}: ${st.n}笔 触及1R率${r1} 胜率${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf?.toFixed(2) ?? '∞'}`);
};

console.log('\n===== 条件切分（全期79笔，按特征二分） =====');
const cuts = [
  ['信号柱突破20日高', (t) => t.breakout20 === true, (t) => t.breakout20 === false],
  ['交叉前动能改善', (t) => t.histImprove === true, (t) => t.histImprove === false],
  ['DIF上行(斜率>0)', (t) => t.difSlopeNorm > 0, (t) => t.difSlopeNorm <= 0],
  ['MA60上行年龄≤25', (t) => t.ma60Age != null && t.ma60Age <= 25, (t) => t.ma60Age == null || t.ma60Age > 25],
  ['MA60下行(无年龄)', (t) => t.ma60Age == null, (t) => t.ma60Age != null],
  ['乖离<5%', (t) => t.bias != null && t.bias < 0.05, (t) => t.bias == null || t.bias >= 0.05],
  ['信号柱收在上半区', (t) => t.closePos > 0.5, (t) => t.closePos <= 0.5],
  ['量比>1.2', (t) => t.volRatio != null && t.volRatio > 1.2, (t) => t.volRatio == null || t.volRatio <= 1.2],
  ['DIF深度<-1ATR', (t) => t.difNorm < -1, (t) => t.difNorm >= -1],
  ['DIF反弹≤5根', (t) => t.reboundBars <= 5, (t) => t.reboundBars > 5],
  ['距20日高<2%', (t) => t.nearHigh20 != null && t.nearHigh20 > -0.02, (t) => t.nearHigh20 == null || t.nearHigh20 <= -0.02],
  ['ADX<20', (t) => t.adx != null && t.adx < 20, (t) => t.adx == null || t.adx >= 20],
  ['前5日涨幅<5%', (t) => t.prev5Ret < 0.05, (t) => t.prev5Ret >= 0.05],
];
for (const [label, fTrue, fFalse] of cuts) {
  console.log(`--- ${label} ---`);
  show('  是', trades.filter(fTrue));
  show('  否', trades.filter(fFalse));
}

console.log('\n===== 触及1R vs 未触及：核心特征中位数对比 =====');
const g1 = trades.filter((t) => t.reached1R), g0 = trades.filter((t) => !t.reached1R);
console.log(`触及1R组 ${g1.length} 笔 vs 未触及组 ${g0.length} 笔`);
for (const [label, key, d, pct] of feats.slice(0, 13)) {
  console.log(`${label.padEnd(14)} 触及=${fmt(med(g1.map((t) => t[key])), d, pct).padStart(8)} 未触及=${fmt(med(g0.map((t) => t[key])), d, pct).padStart(8)}`);
}
