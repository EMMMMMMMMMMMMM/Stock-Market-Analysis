/**
 * 验证段诊断：V3.1 vs V3.2 逐笔对比 + 参数维度稳健性分析
 * 用法：node backtest/diag_test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

// 复用 v32 引擎的导出（通过动态 import 不方便，直接复制关键函数太长——改为把 v32 引擎模块化）
// 这里直接 import v32 引擎：把网格部分跳过，只跑两个配置
// v32 文件顶层就执行网格，不能直接 import。改为：v32 引擎重构为可导出模块（见 bs_backtest_v32.mjs 的 runConfig）。
// 简单起见：此诊断脚本独立实现（逻辑与 v32 一致）。

const BASE = {
  macdFast: 12, macdSlow: 26, macdSignal: 9, kdjN: 9, rsiN: 14, ma60: 60, adxN: 14, atrN: 14,
  confirmWindow: 6, slippage: 0.001,
  buyCost: 0.00025 + 0.00001, sellCost: 0.00025 + 0.005 + 0.00001, strongAdxMin: 20,
};
const DATA_DIR = path.resolve('backtest/data');
const TRAIN_END = '2025-08-25';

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
    cands.push({ symbol: code, i: t, date: bar.date, side, level, close: bar.close, dif: dif[t], dea: dea[t], zeroAbove: side === 'B' ? zeroAbove : zeroBelow, ma60: m, bias: m ? (bar.close - m) / m : null, adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend });
  }
  return { cands, dif, dea };
}
function applyCooldown(cands, tiers) {
  const cd = { low: { same: 6, rev: 2 }, mid: { same: 8, rev: 3 }, high: { same: 10, rev: 4 } };
  const fired = [], dropped = [];
  let lastB = -Infinity, lastS = -Infinity;
  for (const c of cands) {
    const tier = c.atrRatio == null ? 'mid' : c.atrRatio <= tiers.t1 ? 'low' : c.atrRatio <= tiers.t2 ? 'mid' : 'high';
    c.tier = tier;
    const r = cd[tier];
    if (c.side === 'B' && c.i - lastS < r.rev) { dropped.push(c); continue; }
    if (c.side === 'S' && c.i - lastB < r.rev) { dropped.push(c); continue; }
    if (c.side === 'B' && c.i - lastB < r.same) { if (c.level !== 'strong') { dropped.push(c); continue; } }
    if (c.side === 'S' && c.i - lastS < r.same) { if (c.level !== 'strong') { dropped.push(c); continue; } }
    if (c.side === 'B') lastB = c.i; else lastS = c.i;
    fired.push(c);
  }
  return { fired, dropped };
}
function simulateB(bars, sig, code, P) {
  const t = sig.i;
  if (t + 1 >= bars.length) return { status: '末端' };
  const pct = limitPct(code);
  const eBar = bars[t + 1];
  if (isOneWordLimitUp(eBar, bars[t].close, pct)) return { status: '一字涨停未成交' };
  const atr = sig.atr;
  const entryRaw = eBar.open;
  if (P.useFilter) {
    if (P.adxMax < 900 && (sig.adx == null || sig.adx >= P.adxMax)) return { status: '过滤:ADX', adx: sig.adx };
    if (P.biasMax < 9 && (sig.bias == null || sig.bias >= P.biasMax)) return { status: '过滤:乖离', bias: sig.bias };
  }
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const stopMult = P.stopByTier ? P.stopByTier[sig.tier] : 1.5;
  const R = stopMult * atr;
  let stop = entryRaw - R;
  const tpFixed = P.exit === 'legacy' ? entryRaw + 2 * atr : null;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const maxBars = P.timeExit || 10;
  const deadCross = (j) => {
    if (!P.macdExit || j + 1 >= bars.length) return false;
    return sig._dif[j] < sig._dea[j] && sig._dif[j - 1] >= sig._dea[j - 1];
  };
  for (let j = t + 1; j < Math.min(bars.length, t + 1 + maxBars); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '止损(跳空)'; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : '保护退出'; break; }
    if (tpFixed != null) {
      if (b.open >= tpFixed) { exitIdx = j; exitRaw = b.open; reason = '止盈(跳空)'; break; }
      if (b.high >= tpFixed) { exitIdx = j; exitRaw = tpFixed; reason = '止盈'; break; }
    }
    hi = Math.max(hi, b.high);
    if (P.exit === 'hybrid') {
      if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
      if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
    }
    if (deadCross(j) && j + 1 < bars.length) { exitIdx = j + 1; exitRaw = bars[j + 1].open; reason = 'MACD反向退出'; break; }
  }
  if (exitIdx < 0) {
    if (t + maxBars >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = t + maxBars; exitRaw = bars[exitIdx].close; reason = '时间退出';
  }
  const exit = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return {
    status: '成交', netReturn: exit / entry - 1, reason, holdBars: exitIdx - t,
    entryDate: eBar.date, entryPrice: +entryRaw.toFixed(2), exitDate: bars[exitIdx].date,
    mfe: 0, mae: 0, level: sig.level, confirm: sig.confirm, tier: sig.tier, adx: sig.adx, bias: sig.bias,
  };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.csv'));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  const { cands, dif, dea } = buildCandidates(bars, m[1]);
  cands.forEach((c) => { c._dif = dif; c._dea = dea; });
  return { code: m[1], name: m[2], bars, cands };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q2 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q2(1 / 3), t2: q2(2 / 3) };

function runConfig(P) {
  const trades = [];
  for (const s of stocks) {
    const { fired } = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      const tr = simulateB(s.bars, sig, s.code, P);
      if (tr.status === '成交') {
        lastExitI = sig.i + tr.holdBars;
        trades.push({ code: s.code, name: s.name, date: sig.date, seg: sig.date <= TRAIN_END ? 'train' : 'test', ...tr });
      }
    }
  }
  return trades;
}

// ===== 验证段逐笔对比 =====
const v31 = runConfig({ exit: 'legacy', timeExit: 10 });
const v32 = runConfig({ exit: 'hybrid', useFilter: true, adxMax: 25, biasMax: 0.10, stopByTier: { low: 1.5, mid: 1.5, high: 3.0 }, timeExit: 10, macdExit: false });

const v31T = v31.filter((t) => t.seg === 'test'), v32T = v32.filter((t) => t.seg === 'test');
const key = (t) => `${t.code}-${t.date}`;
const v31Map = new Map(v31T.map((t) => [key(t), t]));

console.log('===== 验证段 V3.2 逐笔（vs V3.1 同信号） =====');
for (const t of v32T) {
  const old = v31Map.get(key(t));
  const diff = old ? ` (V3.1: ${(old.netReturn * 100).toFixed(2)}% ${old.reason})` : ' (V3.1 未交易)';
  console.log(`${t.date} ${t.name} ${t.level === 'strong' ? '强' : '中'}${t.confirm}分 ${t.tier}层 ADX${t.adx?.toFixed(0)} 乖离${(t.bias * 100).toFixed(0)}% → ${(t.netReturn * 100).toFixed(2)}% ${t.reason}${diff}`);
}
console.log('\n===== V3.1 有、V3.2 过滤掉的验证段信号 =====');
const v32Keys = new Set(v32T.map(key));
for (const t of v31T) {
  if (!v32Keys.has(key(t))) console.log(`${t.date} ${t.name} ${t.level === 'strong' ? '强' : '中'} ADX${t.adx?.toFixed(0)} 乖离${(t.bias * 100).toFixed(0)}% V3.1收益${(t.netReturn * 100).toFixed(2)}% ${t.reason}`);
}

// ===== 参数维度稳健性：固定其他维度，逐维取值在 train/test 的平均表现 =====
console.log('\n===== 参数维度稳健性（该维度所有网格组合的平均 PF/期望） =====');
const grid = {
  adxMax: [20, 25, 30, 999], biasMax: [0.08, 0.10, 0.15, 999],
  stopHigh: [1.5, 2.0, 2.5, 3.0], timeExit: [10, 15],
};
function dimStats(dim) {
  console.log(`--- ${dim} ---`);
  for (const val of grid[dim]) {
    const sub = [];
    for (const adxMax of grid.adxMax) for (const biasMax of grid.biasMax)
      for (const stopHigh of grid.stopHigh) for (const timeExit of grid.timeExit) {
        if (dim === 'adxMax' && adxMax !== val) continue;
        if (dim === 'biasMax' && biasMax !== val) continue;
        if (dim === 'stopHigh' && stopHigh !== val) continue;
        if (dim === 'timeExit' && timeExit !== val) continue;
        const P = { exit: 'hybrid', useFilter: true, adxMax, biasMax, stopByTier: { low: 1.5, mid: 1.5, high: stopHigh }, timeExit, macdExit: false };
        sub.push(P);
      }
    // 每个配置跑 train/test
    let trPF = [], tePF = [], trN = 0, teN = 0;
    for (const P of sub) {
      const tr = runConfig(P);
      const a = tr.filter((t) => t.seg === 'train').map((t) => t.netReturn);
      const b = tr.filter((t) => t.seg === 'test').map((t) => t.netReturn);
      const sA = a.length ? a.reduce((x, y) => x + y, 0) : 0;
      const wA = a.filter((v) => v > 0).reduce((x, y) => x + y, 0);
      const lA = Math.abs(a.filter((v) => v <= 0).reduce((x, y) => x + y, 0));
      const wB = b.filter((v) => v > 0).reduce((x, y) => x + y, 0);
      const lB = Math.abs(b.filter((v) => v <= 0).reduce((x, y) => x + y, 0));
      trPF.push(lA > 0 ? wA / lA : 9); tePF.push(lB > 0 ? wB / lB : 9);
      trN += a.length; teN += b.length;
    }
    const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
    console.log(`${dim}=${val}: 组合数${sub.length} 平均PF train=${avg(trPF).toFixed(2)} test=${avg(tePF).toFixed(2)} 平均笔数 train=${(trN / sub.length).toFixed(1)} test=${(teN / sub.length).toFixed(1)}`);
  }
}
dimStats('adxMax');
dimStats('biasMax');
dimStats('stopHigh');
dimStats('timeExit');
