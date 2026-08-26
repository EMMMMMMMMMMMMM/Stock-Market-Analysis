/**
 * 大样本入场组合重搜：基于 648 笔单因子结论，测试组合条件
 * 验证方式：发现段(D+A: 2021-11~2024-11) vs 验证段(B+C: 2024-11~2026-08)
 * 用法：node backtest/pool_combo.mjs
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
    cands.push({
      symbol: code, i: t, date: bar.date, side, level, close: bar.close, ma60: m,
      bias: m ? (bar.close - m) / m : null, adx: adx[t], atr: atr[t], atrRatio, confirm, counterTrend,
      zeroAbove, volRatio: vma5[t] && vma5[t] > 0 ? bar.volume / vma5[t] : null,
    });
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

function simulate(bars, sig, entryIdx, entryRaw, code) {
  const pct = limitPct(code);
  const entry = entryRaw * (1 + BASE.slippage) * (1 + BASE.buyCost);
  const R = BASE.stopAtr * sig.atr;
  let stop = entryRaw - R;
  let exitIdx = -1, exitRaw = 0, reason = '';
  let hi = entryRaw, beDone = false;
  const last = entryIdx + BASE.timeExit - 1;
  for (let j = entryIdx; j < Math.min(bars.length, entryIdx + BASE.timeExit); j++) {
    const b = bars[j];
    if (isOneWordLimitDown(b, bars[j - 1].close, pct)) continue;
    if (b.open <= stop) { exitIdx = j; exitRaw = b.open; reason = '止损(跳空)' ; break; }
    if (b.low <= stop) { exitIdx = j; exitRaw = stop; reason = stop < entryRaw ? '止损' : (stop >= entryRaw * 1.015 ? '追踪止盈' : '保本退出'); break; }
    hi = Math.max(hi, b.high);
    if (!beDone && hi >= entryRaw + R) { stop = Math.max(stop, entryRaw * 1.001); beDone = true; }
    if (hi >= entryRaw + 2 * R) stop = Math.max(stop, hi - R);
  }
  if (exitIdx < 0) {
    if (last >= bars.length) return { status: '样本末端持仓中' };
    exitIdx = last; exitRaw = bars[last].close; reason = '时间退出';
  }
  const exitNet = exitRaw * (1 - BASE.slippage) * (1 - BASE.sellCost);
  return { status: '成交', netReturn: exitNet / entry - 1, reason, exitIdx, reached1R: ['追踪止盈', '保本退出'].includes(reason) };
}

function stat(list) {
  if (!list.length) return null;
  const wins = list.filter((v) => v > 0), losses = list.filter((v) => v <= 0);
  const gw = wins.reduce((a, b) => a + b, 0), gl = Math.abs(losses.reduce((a, b) => a + b, 0));
  let eq = 1; for (const v of list) eq *= 1 + v;
  return { n: list.length, wr: wins.length / list.length, mean: list.reduce((a, b) => a + b, 0) / list.length, pf: gl > 0 ? gw / gl : null, eq };
}

const files = fs.readdirSync(DATA_DIR).filter((f) => /^d_\d{6}_.*_日K_前复权\.csv$/.test(f));
const stocks = files.map((f) => {
  const m = f.match(/_(\d{6})_(.+)_日K_/);
  const bars = readCsv(f);
  return { code: m[1], name: m[2], bars, cands: buildAll(bars, m[1]) };
});
const allRatios = stocks.flatMap((s) => s.cands.map((c) => c.atrRatio).filter((v) => v != null)).sort((a, b) => a - b);
const q4 = (p) => allRatios[Math.min(allRatios.length - 1, Math.floor(p * allRatios.length))];
const TIERS = { t1: q4(1 / 3), t2: q4(2 / 3) };

function runFiltered(filterFn) {
  const trades = [];
  for (const s of stocks) {
    const fired = applyCooldown(s.cands.map((c) => ({ ...c })), TIERS);
    let lastExitI = -Infinity;
    for (const sig of fired) {
      if (sig.side !== 'B' || sig.level === 'weak') continue;
      if (sig.i <= lastExitI) continue;
      if (!filterFn(sig)) continue;
      if (sig.i + 1 >= s.bars.length) continue;
      const e = s.bars[sig.i + 1];
      if (isOneWordLimitUp(e, s.bars[sig.i].close, limitPct(sig.symbol))) continue;
      const tr = simulate(s.bars, sig, sig.i + 1, e.open, s.code);
      if (tr.status !== '成交') continue;
      lastExitI = tr.exitIdx;
      trades.push({ ...tr, date: sig.date, code: s.code, name: s.name, level: sig.level });
    }
  }
  return trades;
}

const TRAIN_END = '2024-11-30';
const pfmt = (st) => st ? `${st.n}笔 胜率${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';

const COMBOS = [
  ['V3.2 基线（全部信号）', () => true],
  ['零轴上金叉', (s) => s.zeroAbove],
  ['零轴上 + 量比≤1.2', (s) => s.zeroAbove && s.volRatio != null && s.volRatio <= 1.2],
  ['零轴上 + 量比≤1.5', (s) => s.zeroAbove && s.volRatio != null && s.volRatio <= 1.5],
  ['零轴上 + 量比≤1.2 + 顺趋势', (s) => s.zeroAbove && s.volRatio <= 1.2 && !s.counterTrend],
  ['零轴上 + 量比≤1.2 + 乖离<10%', (s) => s.zeroAbove && s.volRatio <= 1.2 && s.bias != null && s.bias < 0.10],
  ['零轴上 + 量比≤1.2 + ADX<25', (s) => s.zeroAbove && s.volRatio <= 1.2 && s.adx != null && s.adx < 25],
  ['量比≤1.2 单因子', (s) => s.volRatio != null && s.volRatio <= 1.2],
  ['量比≤1.2 + 零轴上 或 (确认≤1)', (s) => (s.volRatio <= 1.2) && (s.zeroAbove || s.confirm <= 1)],
  ['零轴上 + 量比≤1.2 + 距高≥-1%', (s) => s.zeroAbove && s.volRatio <= 1.2 && s.nearHighOk],
  ['V3.3 规则（对照，被证伪）', (s) => s.volRatio != null && s.volRatio <= 1.5 && s.nearHighOk],
];

// 补充 nearHigh 到信号（buildAll 未含，这里在 filter 里重算不便 → 单独预计算）
for (const s of stocks) {
  for (const c of s.cands) {
    const t = c.i;
    if (t < 20) { c.nearHighOk = false; continue; }
    let hh = -Infinity;
    for (let j = t - 20; j < t; j++) hh = Math.max(hh, s.bars[j].high);
    c.nearHighOk = s.bars[t].close >= hh * 0.99;
  }
}

console.log(`发现段 = 2021-11 ~ ${TRAIN_END}（D+A） | 验证段 = ${TRAIN_END} ~ 2026-08（B+C）\n`);
const rows = [];
for (const [name, fn] of COMBOS) {
  const trades = runFiltered(fn);
  const train = stat(trades.filter((t) => t.date < TRAIN_END).map((t) => t.netReturn));
  const test = stat(trades.filter((t) => t.date >= TRAIN_END).map((t) => t.netReturn));
  const all = stat(trades.map((t) => t.netReturn));
  console.log(`${name.padEnd(26)} | 发现: ${pfmt(train)} | 验证: ${pfmt(test)} | 全期: ${pfmt(all)} 复合${((all?.eq ?? 1) * 100 - 100).toFixed(1)}%`);
  rows.push({ name, train, test, all, trades });
}

// 最佳组合的分年稳定性
const best = rows.find((r) => r.name.startsWith('零轴上 + 量比≤1.2 + 顺')) || rows.find((r) => r.name.startsWith('零轴上 + 量比≤1.2 '));
if (best) {
  console.log(`\n===== ${best.name} 分年 =====`);
  const byYear = {};
  for (const t of best.trades) (byYear[t.date.slice(0, 4)] ??= []).push(t.netReturn);
  for (const [y, list] of Object.entries(byYear)) console.log(`${y}: ${pfmt(stat(list))}`);
}

// 导出供报告使用
const OUT_DIR = path.resolve('backtest/output_v33');
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'pool_combo.json'), JSON.stringify(rows.map((r) => ({
  name: r.name,
  train: r.train ? { n: r.train.n, wr: +r.train.wr.toFixed(4), mean: +r.train.mean.toFixed(4), pf: r.train.pf == null ? null : +r.train.pf.toFixed(2) } : null,
  test: r.test ? { n: r.test.n, wr: +r.test.wr.toFixed(4), mean: +r.test.mean.toFixed(4), pf: r.test.pf == null ? null : +r.test.pf.toFixed(2) } : null,
  all: r.all ? { n: r.all.n, wr: +r.all.wr.toFixed(4), mean: +r.all.mean.toFixed(4), pf: r.all.pf == null ? null : +r.all.pf.toFixed(2), eq: +(r.all.eq * 100 - 100).toFixed(1) } : null,
})), null, 2));
console.log(`\n已导出: ${OUT_DIR}/pool_combo.json`);
