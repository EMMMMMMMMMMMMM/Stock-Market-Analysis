/**
 * V3.2 特征研究：对 3 年样本的全部生效 B 信号做特征分组统计
 * 目标：为入场过滤、中B细分、退出结构改造提供数据依据
 * 用法：node backtest/research_features.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve('backtest/data');
const TRAIN_END = '2025-08-25';   // 训练段截止（验证段 2025-08-26 起对齐原报告）

// —— 与 V3.1 引擎一致的基础设施（复制保持独立） ——
const CFG = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, stopAtr: 1.5, tpAtr: 2.0, timeExitBars: 10, slippage: 0.001,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001, strongAdxMin: 20,
};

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
function macdSeries(closes) { const e12 = ema(closes, CFG.macdFast), e26 = ema(closes, CFG.macdSlow); const dif = e12.map((v, i) => v - e26[i]); return { dif, dea: ema(dif, CFG.macdSignal) }; }
function kdjSeries(bars) { const k = [], d = []; let ck = 50, cd = 50; for (let i = 0; i < bars.length; i++) { const s = Math.max(0, i - CFG.kdjN + 1); let hn = -Infinity, ln = Infinity; for (let j = s; j <= i; j++) { hn = Math.max(hn, bars[j].high); ln = Math.min(ln, bars[j].low); } const rsv = hn === ln ? 50 : ((bars[i].close - ln) / (hn - ln)) * 100; ck = (2 / 3) * ck + (1 / 3) * rsv; cd = (2 / 3) * cd + (1 / 3) * ck; k.push(ck); d.push(cd); } return { k, d }; }
function rsiWilder(closes, n = CFG.rsiN) { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d >= 0) g += d; else l -= d; } let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function sma(vals, n) { const out = new Array(vals.length).fill(null); let sum = 0; for (let i = 0; i < vals.length; i++) { sum += vals[i]; if (i >= n) sum -= vals[i - n]; if (i >= n - 1) out[i] = sum / n; } return out; }
function trSeries(bars) { return bars.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))); }
function atrWilder(bars, n = CFG.atrN) { const tr = trSeries(bars); const out = new Array(bars.length).fill(null); if (bars.length <= n) return out; let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; out[n] = a; for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; out[i] = a; } return out; }
function adxWilder(bars, n = CFG.adxN) { const len = bars.length; const out = new Array(len).fill(null); if (len < 2 * n + 1) return out; const tr = trSeries(bars); const pdm = [0], ndm = [0]; for (let i = 1; i < len; i++) { const up = bars[i].high - bars[i - 1].high; const dn = bars[i - 1].low - bars[i].low; pdm.push(up > dn && up > 0 ? up : 0); ndm.push(dn > up && dn > 0 ? dn : 0); } let str = 0, sp = 0, sn = 0; for (let i = 1; i <= n; i++) { str += tr[i]; sp += pdm[i]; sn += ndm[i]; } const dxs = []; const pushDx = () => { const dip = str === 0 ? 0 : (100 * sp) / str; const din = str === 0 ? 0 : (100 * sn) / str; const sum = dip + din; dxs.push(sum === 0 ? 0 : (100 * Math.abs(dip - din)) / sum); }; pushDx(); for (let i = n + 1; i < len; i++) { str = str - str / n + tr[i]; sp = sp - sp / n + pdm[i]; sn = sn - sn / n + ndm[i]; pushDx(); } let adx = dxs.slice(0, n).reduce((a, b) => a + b, 0) / n; out[2 * n - 1] = adx; for (let i = n; i < dxs.length; i++) { adx = (adx * (n - 1) + dxs[i]) / n; out[n + i - 1] = adx; } return out; }
function volMa5Prev(volumes) { const out = new Array(volumes.length).fill(null); for (let t = 5; t < volumes.length; t++) { let s = 0; for (let j = t - 5; j < t; j++) s += volumes[j]; out[t] = s / 5; } return out; }
function limitPct(code) { return code.startsWith('30') || code.startsWith('68') ? 0.2 : 0.1; }
function isOneWordLimitUp(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose >= pct * 0.985; }
function isOneWordLimitDown(bar, prevClose, pct) { const eq = Math.abs(bar.open - bar.high) < 1e-9 && Math.abs(bar.high - bar.low) < 1e-9 && Math.abs(bar.low - bar.close) < 1e-9; return eq && prevClose > 0 && (bar.close - prevClose) / prevClose <= -pct * 0.985; }

// 与 V3.1 相同的候选生成 + 冷却（含波动分层）
function buildCandidates(bars, code) {
  const closes = bars.map((b) => b.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(bars);
  const rsi = rsiWilder(closes);
  const ma60 = sma(closes, CFG.ma60);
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
    const win = oscEvents.filter((e) => !e.used && e.dir === side && e.i >= t - (CFG.confirmWindow - 1) && e.i <= t);
    if (win.length > 0) win.forEach((e) => { e.used = true; });
    const volScore = vma5[t] != null && bar.volume > vma5[t] ? 1 : 0;
    const confirm = (trendOk ? 1 : 0) + (win.length > 0 ? 1 : 0) + volScore;
    const zeroAbove = golden && dea[t] > 0;
    const zeroBelow = dead && dea[t] < 0;
    const counterTrend = side === 'B' ? bar.close < m : bar.close > m;
    let level;
    if (counterTrend) level = confirm >= 3 ? 'mid' : 'weak';
    else if (side === 'B') {
      if (zeroAbove && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= CFG.strongAdxMin) level = 'strong';
      else if (zeroAbove && confirm === 1) level = 'mid';
      else if (!zeroAbove && confirm >= 2) level = 'mid';
      else level = 'weak';
    } else {
      if (zeroBelow && trendOk && confirm >= 2 && adx[t] != null && adx[t] >= CFG.strongAdxMin) level = 'strong';
      else if (zeroBelow && confirm === 1) level = 'mid';
      else if (!zeroBelow && confirm >= 2) level = 'mid';
      else level = 'weak';
    }
    cands.push({
      symbol: code, i: t, date: bar.date, side, level, close: bar.close, dif: dif[t], dea: dea[t],
      hist: dif[t] - dea[t], histPrev: dif[t - 1] - dea[t - 1],
      zeroAbove: side === 'B' ? zeroAbove : zeroBelow,
      ma60: m, bias: m ? (bar.close - m) / m : null,
      adx: adx[t], atr: atr[t], atrRatio,
      volRatio: vma5[t] != null && vma5[t] > 0 ? bar.volume / vma5[t] : null,
      kdjK: k[t], rsi: rsi[t], confirm, counterTrend,
    });
  }
  return { cands, dif, dea, atr };
}

// 简化交易模拟（无冷却交互，逐信号独立模拟，与 V3.1 simulateB 相同逻辑）
function simulateB(bars, sig, code) {
  const t = sig.i;
  if (t + 1 >= bars.length) return null;
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return null;
  const atr = sig.atr;
  const entryRaw = eBar.open;
  const entry = entryRaw * (1 + CFG.slippage) * (1 + CFG.buyCost);
  const stop = entryRaw - CFG.stopAtr * atr;
  const tp = entryRaw + CFG.tpAtr * atr;
  let exitIdx = -1, exitRaw = 0, reason = '';
  for (let j = t + 1; j < Math.min(bars.length, t + 1 + CFG.timeExitBars); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '止损(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = '止损'; break; }
    if (b.open >= tp) { exitIdx = j; exitRaw = b.open; reason = '止盈(跳空)'; break; }
    if (b.high >= tp) { exitIdx = j; exitRaw = tp; reason = '止盈'; break; }
  }
  if (exitIdx < 0) {
    if (t + CFG.timeExitBars >= bars.length) return null;
    exitIdx = t + CFG.timeExitBars; exitRaw = bars[exitIdx].close; reason = '时间退出';
  }
  const exit = exitRaw * (1 - CFG.slippage) * (1 - CFG.sellCost);
  const ret = exit / entry - 1;
  let hi = -Infinity, lo = Infinity;
  for (let j = t + 1; j <= exitIdx; j++) { hi = Math.max(hi, bars[j].high); lo = Math.min(lo, bars[j].low); }
  return { netReturn: ret, reason, holdBars: exitIdx - t, mfe: hi / entryRaw - 1, mae: lo / entryRaw - 1 };
}

// ============ 分析 ============
const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const pool = [];
for (const f of files) {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const code = m[1], name = m[2];
  const bars = readCsv(f);
  const { cands } = buildCandidates(bars, code);
  for (const c of cands) {
    if (c.side !== 'B' || c.level === 'weak') continue;
    const tr = simulateB(bars, c, code);
    if (!tr) continue;
    pool.push({ ...c, name, ...tr, seg: c.date <= TRAIN_END ? 'train' : 'test' });
  }
}

function group(label, list) {
  if (!list.length) return console.log(`${label}: 0 笔`);
  const wins = list.filter((t) => t.netReturn > 0);
  const mean = list.reduce((a, b) => a + b.netReturn, 0) / list.length;
  const grossWin = wins.reduce((a, b) => a + b.netReturn, 0);
  const grossLoss = Math.abs(list.filter((t) => t.netReturn <= 0).reduce((a, b) => a + b.netReturn, 0));
  console.log(`${label}: ${list.length}笔 胜率${((wins.length / list.length) * 100).toFixed(0)}% 期望${(mean * 100).toFixed(2)}% PF${grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : '∞'}`);
}

const train = pool.filter((t) => t.seg === 'train');
const test = pool.filter((t) => t.seg === 'test');
console.log(`总生效B信号(强+中，独立模拟): ${pool.length} 笔  [训练段 ${train.length} / 验证段 ${test.length}]\n`);

console.log('===== 训练段分组分析 =====');
group('全部', train);
group('强信号', train.filter((t) => t.level === 'strong'));
group('中信号', train.filter((t) => t.level === 'mid'));
console.log('');
group('强·零上', train.filter((t) => t.level === 'strong' && t.zeroAbove));
group('中·零上(1分)', train.filter((t) => t.level === 'mid' && t.zeroAbove));
group('中·零下(≥2分)', train.filter((t) => t.level === 'mid' && !t.zeroAbove));
group('中·逆势(3分)', train.filter((t) => t.level === 'mid' && t.counterTrend));
console.log('');

console.log('--- 按确认分 ---');
group('确认1分', train.filter((t) => t.confirm === 1));
group('确认2分', train.filter((t) => t.confirm === 2));
group('确认3分', train.filter((t) => t.confirm === 3));
console.log('');

console.log('--- 按入场乖离率(Close-MA60)/MA60 ---');
for (const [lo, hi] of [[-1, -0.15], [-0.15, -0.10], [-0.10, -0.05], [-0.05, 0], [0, 0.05], [0.05, 0.10], [0.10, 1]]) {
  group(`乖离[${lo.toFixed(2)},${hi.toFixed(2)})`, train.filter((t) => t.bias != null && t.bias >= lo && t.bias < hi));
}
console.log('');

console.log('--- 按量比(当日量/前5日均量) ---');
for (const [lo, hi] of [[0, 0.8], [0.8, 1.0], [1.0, 1.2], [1.2, 1.6], [1.6, 99]]) {
  group(`量比[${lo},${hi})`, train.filter((t) => t.volRatio != null && t.volRatio >= lo && t.volRatio < hi));
}
console.log('');

console.log('--- 按ADX ---');
for (const [lo, hi] of [[0, 15], [15, 20], [20, 25], [25, 99]]) {
  group(`ADX[${lo},${hi})`, train.filter((t) => t.adx != null && t.adx >= lo && t.adx < hi));
}
console.log('');

console.log('--- 按波动层(ATR比) ---');
group('低波动(<0.0192)', train.filter((t) => t.atrRatio < 0.0192));
group('中波动(0.0192~0.0250)', train.filter((t) => t.atrRatio >= 0.0192 && t.atrRatio < 0.0250));
group('高波动(≥0.0250)', train.filter((t) => t.atrRatio >= 0.0250));
console.log('');

console.log('--- 按退出原因 ---');
for (const r of ['止盈', '止损', '止损(跳空)', '时间退出']) {
  group(r, train.filter((t) => t.reason === r));
}
console.log('');

console.log('--- 浮盈转亏统计（MFE 达标后仍亏损） ---');
for (const mfeTh of [0.02, 0.03, 0.05]) {
  const reach = train.filter((t) => t.mfe >= mfeTh);
  const reachButLoss = reach.filter((t) => t.netReturn <= 0);
  console.log(`MFE≥${(mfeTh * 100).toFixed(0)}%: ${reach.length}笔 触及，其中 ${reachButLoss.length}笔 仍亏损(${reachButLoss.length ? ((reachButLoss.length / reach.length) * 100).toFixed(0) : 0}%)，平均亏${reachButLoss.length ? (reachButLoss.reduce((a, b) => a + b.netReturn, 0) / reachButLoss.length * 100).toFixed(2) : '-'}%`);
}
console.log('');
console.log('--- 入场即败统计（MFE<1% 且亏损） ---');
const instantLoss = train.filter((t) => t.mfe < 0.01 && t.netReturn <= 0);
console.log(`MFE<1%且亏损: ${instantLoss.length}笔, 平均${(instantLoss.reduce((a, b) => a + b.netReturn, 0) / instantLoss.length * 100).toFixed(2)}%`);
group('  其中零下金叉', instantLoss.filter((t) => !t.zeroAbove));
group('  其中零上金叉', instantLoss.filter((t) => t.zeroAbove));
group('  其中乖离<-10%', instantLoss.filter((t) => t.bias < -0.10));
group('  其中ADX<20', instantLoss.filter((t) => t.adx < 20));
console.log('');
console.log('--- MACD 柱形态（金叉前柱体收敛 vs 深度） ---');
group('金叉前hist > -0.5×ATR%（浅水区）', train.filter((t) => t.atr > 0 && t.histPrev > -0.5 * t.atr / 100 * t.close / t.close)); // 占位，实际看DIF深度
const difDepth = (t) => t.atr > 0 ? Math.abs(t.dif) / (t.atr / 100 * t.close) : null; // DIF 深度按 ATR 归一
for (const [lo, hi] of [[0, 0.3], [0.3, 0.6], [0.6, 1.0], [1.0, 99]]) {
  group(`|DIF|/ATR [${lo},${hi})`, train.filter((t) => { const v = difDepth(t); return v != null && v >= lo && v < hi; }));
}
